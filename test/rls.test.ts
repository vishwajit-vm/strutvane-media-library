/**
 * Tenancy: row-level security on PostgreSQL (PGlite) as a non-owner runtime role (ADR-0007
 * rule 4), files under each tenant's prefix, signed links bound to the tenant, and the same
 * checks on SQLite through the ORM's tenant scope.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { runWithoutTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { MediaError } from '../src/errors.ts'
import {
  actor,
  form,
  type MediaApp,
  mediaApp,
  Product,
  runCommand,
  TENANT_A,
  TENANT_B,
} from './helpers/app.ts'
import { image } from './helpers/images.ts'

async function seed(fx: MediaApp, tenant: string): Promise<{ product: number; item: string }> {
  return fx.as(tenant, async (service) => {
    const product = Number((await Product.forceCreate({ title: tenant, owner_id: '1' }))['id'])
    const item = await service.add({ table: 'products', id: product }, 'gallery', {
      bytes: await image('png', 40, 40),
      name: 'p.png',
    })
    return { product, item: item.id }
  })
}

describe.each(['sqlite', 'pglite'] as const)('tenancy on %s', (engine) => {
  it('keeps rows and files per tenant; another tenant sees the same 404', async () => {
    const fx = await mediaApp({ engine, tenancy: true, runtimeRole: engine === 'pglite' })
    const a = await seed(fx, TENANT_A)
    const b = await seed(fx, TENANT_B)
    const root = join(fx.basePath, 'storage', 'app', 'private', 'tenants')
    expect(readdirSync(root).sort()).toEqual([TENANT_A, TENANT_B])
    expect(existsSync(join(root, TENANT_A, 'media', a.item, 'original.png'))).toBe(true)
    expect(existsSync(join(root, TENANT_A, 'media', b.item))).toBe(false)
    const asA = actor('1', [], TENANT_A)
    expect((await fx.json('GET', `/api/_media/items/${a.item}`, { actor: asA })).status).toBe(200)
    expect((await fx.json('GET', `/api/_media/items/${b.item}`, { actor: asA })).status).toBe(404)
    expect((await fx.json('GET', `/api/_media/products/${b.product}`, { actor: asA })).status).toBe(
      404,
    )
    expect((await fx.call('GET', `/api/_media/items/${b.item}/file`, { actor: asA })).status).toBe(
      404,
    )
    expect((await fx.json('DELETE', `/api/_media/items/${b.item}`, { actor: asA })).status).toBe(
      404,
    )
    expect(await fx.as(TENANT_A, (s) => s.find(b.item))).toBeUndefined()
    const listed = await fx.json('GET', '/api/_media', { actor: actor('9', ['admin'], TENANT_A) })
    expect((listed.body['data'] as { id: string }[]).map((i) => i.id)).toEqual([a.item])
  })

  it('needs a tenant on every route but the signed one, and in app code', async () => {
    const fx = await mediaApp({ engine, tenancy: true, runtimeRole: engine === 'pglite' })
    const a = await seed(fx, TENANT_A)
    const res = await fx.json('GET', `/api/_media/items/${a.item}`, { actor: actor('1') })
    expect([res.status, res.body['code']]).toEqual([403, 'media_tenant_required'])
    const upload = await fx.json('POST', `/api/_media/products/${a.product}/gallery`, {
      actor: actor('1'),
      form: form(await image('png')),
    })
    expect(upload.status).toBe(403)
    await expect(
      fx.as(undefined, (s) =>
        s.add({ table: 'products', id: a.product }, 'gallery', { bytes: new Uint8Array([1]) }),
      ),
    ).rejects.toThrow(MediaError)
    await expect(
      fx.as(undefined, async (s) =>
        s.add({ table: 'products', id: a.product }, 'gallery', { bytes: await image('png') }),
      ),
    ).rejects.toMatchObject({
      code: 'media_tenant_required',
    })
  })

  it('signed links carry and enforce their tenant', async () => {
    const fx = await mediaApp({ engine, tenancy: true, runtimeRole: engine === 'pglite' })
    const a = await seed(fx, TENANT_A)
    const res = await fx.json('GET', `/api/_media/items/${a.item}/url`, {
      actor: actor('1', [], TENANT_A),
    })
    const url = String(res.body['url'])
    expect(url).toContain(`tenant=${TENANT_A}`)
    expect((await fx.call('GET', url)).status).toBe(200)
    // From a session in another tenant the link still serves only its own tenant's file.
    expect((await fx.call('GET', url, { actor: actor('1', [], TENANT_B) })).status).toBe(200)
    for (const bad of [
      url.replace(TENANT_A, TENANT_B),
      url.replace(`tenant=${TENANT_A}&`, ''),
      url.replace(TENANT_A, 'x'),
    ])
      expect((await fx.json('GET', bad)).body['code']).toBe('media_link_invalid')
  })

  it('media:clean needs --tenant and cleans only that tenant', async () => {
    const fx = await mediaApp({ engine, tenancy: true, runtimeRole: engine === 'pglite' })
    const a = await seed(fx, TENANT_A)
    const b = await seed(fx, TENANT_B)
    // Both records go away behind the package's back (a hard delete with no media().clear()).
    for (const [tenant, id] of [
      [TENANT_A, a.product],
      [TENANT_B, b.product],
    ] as const)
      await fx.app.run(() =>
        runWithoutTenant('test', () =>
          fx.connection.run(unsafeRaw('test', sql`DELETE FROM products WHERE id = ${id}`), {
            tenantId: tenant,
          }),
        ),
      )
    await expect(runCommand(fx, 'media:clean').result).rejects.toThrow(/--tenant/)
    await expect(runCommand(fx, 'media:clean', { tenant: 'x' }).result).rejects.toThrow(
      /lowercase UUID/,
    )
    await expect(
      runCommand(fx, 'media:clean', { tenant: TENANT_A, 'older-than': '1.5' }).result,
    ).rejects.toThrow(/whole number/)
    const run = runCommand(fx, 'media:clean', { tenant: TENANT_A })
    expect((await run.result).data).toMatchObject({ orphans: 1, dryRun: false })
    expect(run.lines[0]).toContain('1 orphaned item(s)')
    expect(await fx.as(TENANT_A, (s) => s.find(a.item))).toBeUndefined()
    expect(
      existsSync(
        join(fx.basePath, 'storage', 'app', 'private', 'tenants', TENANT_B, 'media', b.item),
      ),
    ).toBe(true)
  })
})

describe('row-level security (PGlite, runtime role)', () => {
  it('hides every media row from SQL that names no tenant, and refuses writes into another tenant', async () => {
    const fx = await mediaApp({ engine: 'pglite', tenancy: true, runtimeRole: true })
    await seed(fx, TENANT_A)
    const who = await fx.connection.run(sql`SELECT current_user AS u`)
    expect(who.rows[0]?.['u']).toBe('app_runtime')
    const count = async (tenantId?: string): Promise<number> => {
      const result = await fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(
            unsafeRaw('attack test', sql`SELECT COUNT(*) AS n FROM media`),
            tenantId === undefined ? {} : { tenantId },
          ),
        ),
      )
      return Number(result.rows[0]?.['n'])
    }
    // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
    // statement instead of answering 0 (framework#188).
    await expect(count()).rejects.toMatchObject({ code: 'tenant_bypass_blocked_by_rls' })
    expect(await count(TENANT_A)).toBe(1)
    expect(await count(TENANT_B)).toBe(0)
    await expect(
      fx.app.run(() =>
        runWithoutTenant('attack test', () =>
          fx.connection.run(
            unsafeRaw(
              'attack test',
              sql`INSERT INTO media (tenant_id, uuid, model_type, model_id, collection, name, file_name, mime_type, disk, storage_key, size, sha256, custom_properties, conversions, order_column, status) VALUES (${TENANT_A}, 'x', 'products', '1', 'g', 'n', 'f', 'image/png', 'local', 'k', 1, 's', '{}', '{}', 1, 'ready')`,
            ),
            { tenantId: TENANT_B },
          ),
        ),
      ),
    ).rejects.toThrow()
  })
})
