/**
 * The media service on a real booted app (SQLite in process; the RLS suite repeats the tenant
 * cases on PostgreSQL): the lifecycle, the collection rules, ordering, custom properties,
 * conversions with sharp and without it, signed links and cleanup.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { type StorageManager, StorageManagerToken } from '@strutvane/framework'
import type { StorageDisk } from '@strutvane/framework/contracts'
import { Model, sql } from '@strutvane/framework/database'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import { MediaError } from '../src/errors.ts'
import { type ImageDriver, pureDriver } from '../src/image/driver.ts'
import type { ModelClassLike } from '../src/orm.ts'
import { CONVERSION_BUDGET_MS, type MediaService } from '../src/service.ts'
import {
  DEFAULT_SETTINGS,
  Document,
  type MediaApp,
  mediaApp,
  Product,
  TENANT_A,
  useUnscopedMediaSchema,
} from './helpers/app.ts'
import { contains, image, PDF, pngHeader, polyglot, SCRIPT_SVG } from './helpers/images.ts'

async function product(fx: MediaApp, tenant?: string): Promise<number> {
  return fx.as(tenant, async () =>
    Number((await Product.forceCreate({ title: 'Bike', owner_id: '1' }))['id']),
  )
}

async function code(work: Promise<unknown>): Promise<string> {
  try {
    await work
    return 'ok'
  } catch (error) {
    if (!(error instanceof MediaError)) throw error
    return error.issues.length > 0
      ? `${error.code}:${error.issues.map((i) => i.code).join(',')}`
      : error.code
  }
}

function files(fx: MediaApp): string[] {
  const root = join(fx.basePath, 'storage', 'app', 'private', 'media')
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(root.length + 1)
        .replaceAll('\\', '/'),
    )
    .sort()
}

describe('add and read', () => {
  it('stores a stripped image, records it ready, makes its conversions and serves them', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const bytes = await image('jpeg', 64, 48, { exif: true })
    const item = await fx.as(undefined, (s) =>
      s.add(
        { table: 'products', id },
        'gallery',
        { bytes, name: '../../etc/passwd.jpg' },
        { customProperties: { alt: 'A red bike' } },
      ),
    )
    expect(item).toMatchObject({
      model: 'products',
      record: String(id),
      collection: 'gallery',
      mimeType: 'image/jpeg',
      width: 64,
      height: 48,
      order: 1,
      customProperties: { alt: 'A red bike' },
    })
    expect(item.fileName).toBe('passwd.jpg')
    const fresh = await fx.as(undefined, (s) => s.find(item.id))
    expect(fresh?.conversions).toMatchObject({
      thumb: { state: 'done', width: 20, height: 20, mime: 'image/webp' },
      card: { state: 'done', width: 40, height: 30, mime: 'image/jpeg' },
      'responsive-16': { state: 'done', width: 16 },
      'responsive-32': { state: 'done', width: 32 },
    })
    expect(files(fx)).toEqual(
      [
        `${item.id}/card.jpg`,
        `${item.id}/original.jpg`,
        `${item.id}/responsive-16.webp`,
        `${item.id}/responsive-32.webp`,
        `${item.id}/thumb.webp`,
      ].sort(),
    )
    const original = await fx.as(
      undefined,
      async (s) => new Uint8Array(await new Response((await s.read(item)).stream).arrayBuffer()),
    )
    expect(contains(original, 'SECRET-OWNER')).toBe(false)
    const thumb = await fx.as(undefined, async (s) => {
      const found = await s.find(item.id)
      if (found === undefined) throw new Error('missing')
      return new Uint8Array(await new Response((await s.read(found, 'thumb')).stream).arrayBuffer())
    })
    expect((await sharp(thumb).metadata()).format).toBe('webp')
  })

  it('plans no conversion wider than the original and none for non-images', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const small = await fx.as(undefined, (s) =>
      s
        .add({ table: 'products', id }, 'gallery', { bytes: new Uint8Array(0), name: 'x' })
        .catch(() => undefined),
    )
    expect(small).toBeUndefined()
    const tiny = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', {
        bytes: await image('png', 20, 20),
        name: 'tiny.png',
      }),
    )
    expect(Object.keys(tiny.conversions).sort()).toEqual(['card', 'responsive-16', 'thumb'])
    const pdf = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'manuals', { bytes: PDF, name: 'manual.pdf' }),
    )
    expect(pdf.conversions).toEqual({})
    expect(pdf.width).toBeNull()
  })

  it('refuses files by their bytes, not their names', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const add = (collection: string, bytes: Uint8Array, name = 'x.jpg') =>
      code(fx.as(undefined, (s) => s.add({ table: 'products', id }, collection, { bytes, name })))
    expect(await add('gallery', new Uint8Array(0))).toBe('media_validation_failed:file_empty')
    expect(await add('gallery', PDF, 'photo.jpg')).toBe(
      'media_validation_failed:file_type_not_allowed',
    )
    expect(await add('gallery', SCRIPT_SVG, 'photo.png')).toBe(
      'media_validation_failed:file_type_not_allowed',
    )
    expect(await add('anything', SCRIPT_SVG, 'a.svg')).toBe(
      'media_validation_failed:file_type_not_allowed',
    )
    expect(await add('manuals', Uint8Array.from([...PDF, ...new Uint8Array(5000)]))).toBe(
      'media_validation_failed:file_too_large',
    )
    expect(await add('gallery', pngHeader(50_000, 50_000))).toBe(
      'media_validation_failed:image_too_large',
    )
    expect(await add('gallery', pngHeader(13_000, 10))).toBe(
      'media_validation_failed:image_too_large',
    )
    const jpeg = await image('jpeg')
    expect(await add('gallery', jpeg.subarray(0, 30))).toBe('media_validation_failed:file_corrupt')
    expect(await add('nope', jpeg)).toBe('media_invalid_collection')
    expect(
      await code(
        fx.as(undefined, (s) => s.add({ table: 'users', id: 1 }, 'gallery', { bytes: jpeg })),
      ),
    ).toBe('media_invalid_collection')
    expect(
      await code(
        fx.as(undefined, (s) => s.add({ table: 'products', id: 999 }, 'gallery', { bytes: jpeg })),
      ),
    ).toBe('media_not_found')
    expect(
      await code(
        fx.as(undefined, (s) => s.add({ table: 'products', id: 'zz' }, 'gallery', { bytes: jpeg })),
      ),
    ).toBe('media_not_found')
    expect(files(fx)).toEqual([])
  })

  it('stores an explicitly allowed SVG as it is, and strips an appended payload from a PNG', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const svg = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'logos', { bytes: SCRIPT_SVG, name: 'logo.svg' }),
    )
    expect(svg).toMatchObject({ mimeType: 'image/svg+xml', conversions: {} })
    const png = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'logos', {
        bytes: polyglot(await image('png')),
        name: 'x.png',
      }),
    )
    const stored = await fx.as(
      undefined,
      async (s) => new Uint8Array(await new Response((await s.read(png)).stream).arrayBuffer()),
    )
    expect(contains(stored, '<?php')).toBe(false)
  })

  it('checks names and custom properties, reporting every issue at once', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const jpeg = await image('jpeg')
    const result = await code(
      fx.as(undefined, (s) =>
        s.add(
          { table: 'products', id },
          'gallery',
          { bytes: jpeg },
          { name: 'a\u202Eb', customProperties: { __proto__x: 1, ok: 'x'.repeat(1001) } },
        ),
      ),
    )
    expect(result).toBe('media_validation_failed:invalid_characters,invalid_key,too_long')
    expect(
      await code(
        fx.as(undefined, (s) =>
          s.add({ table: 'products', id }, 'gallery', { bytes: jpeg }, { name: '   ' }),
        ),
      ),
    ).toBe('media_validation_failed:empty')
    expect(
      await code(
        fx.as(undefined, (s) =>
          s.add({ table: 'products', id }, 'gallery', { bytes: jpeg }, { name: 'x'.repeat(256) }),
        ),
      ),
    ).toBe('media_validation_failed:too_long')
    expect(
      await code(
        fx.as(undefined, (s) =>
          s.add(
            { table: 'products', id },
            'gallery',
            { bytes: jpeg },
            { name: 7 as unknown as string },
          ),
        ),
      ),
    ).toBe('media_validation_failed:invalid_type')
  })
})

describe('collections', () => {
  it('a single-file collection replaces the previous item once the new one is ready', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const first = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png'), name: 'a.png' }),
    )
    const second = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('webp'), name: 'b.webp' }),
    )
    const list = await fx.as(undefined, (s) => s.list({ table: 'products', id }, 'avatar'))
    expect(list.map((item) => item.id)).toEqual([second.id])
    expect(files(fx)).toEqual([`${second.id}/original.webp`])
    expect(await fx.as(undefined, (s) => s.find(first.id))).toBeUndefined()
  })

  it('maxFiles refuses one more file', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const jpeg = await image('jpeg')
    await fx.as(undefined, (s) => s.add({ table: 'products', id }, 'limited', { bytes: jpeg }))
    await fx.as(undefined, (s) => s.add({ table: 'products', id }, 'limited', { bytes: jpeg }))
    expect(
      await code(
        fx.as(undefined, (s) => s.add({ table: 'products', id }, 'limited', { bytes: jpeg })),
      ),
    ).toBe('media_validation_failed:too_many_files')
  })

  it('keeps order, reorders exactly the collection, lists all collections', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const owner = { table: 'products', id }
    const png = await image('png', 10, 10)
    const [a, b, c] = await fx.as(undefined, async (s) => [
      await s.add(owner, 'gallery', { bytes: png, name: 'a.png' }),
      await s.add(owner, 'gallery', { bytes: png, name: 'b.png' }),
      await s.add(owner, 'gallery', { bytes: png, name: 'c.png' }),
    ])
    if (a === undefined || b === undefined || c === undefined) throw new Error('missing')
    expect([a.order, b.order, c.order]).toEqual([1, 2, 3])
    const reordered = await fx.as(undefined, (s) => s.reorder(owner, 'gallery', [c.id, a.id, b.id]))
    expect(reordered.map((item) => item.name)).toEqual(['c', 'a', 'b'])
    for (const bad of [
      [c.id, a.id],
      [c.id, a.id, b.id, b.id],
      [c.id, a.id, '00000000-0000-4000-8000-000000000000'],
    ])
      expect(await code(fx.as(undefined, (s) => s.reorder(owner, 'gallery', bad)))).toBe(
        'media_validation_failed:invalid_order',
      )
    await fx.as(undefined, async (s) => s.add(owner, 'avatar', { bytes: png }))
    const all = await fx.as(undefined, (s) => s.list(owner))
    expect(all.map((item) => item.collection)).toEqual(['avatar', 'gallery', 'gallery', 'gallery'])
    expect(await fx.as(undefined, (s) => s.list({ table: 'products', id: 'bad key' }))).toEqual([])
  })

  it('updates names and properties, replacing the whole object', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add(
        { table: 'products', id },
        'gallery',
        { bytes: await image('png') },
        { customProperties: { alt: 'x', focal: { x: 0.5 } } },
      ),
    )
    const updated = await fx.as(undefined, (s) =>
      s.update(item.id, { name: 'Front', customProperties: { caption: 'New' } }),
    )
    expect(updated).toMatchObject({ name: 'Front', customProperties: { caption: 'New' } })
    expect(await code(fx.as(undefined, (s) => s.update(item.id, {})))).toBe(
      'media_validation_failed:nothing_to_change',
    )
    expect(
      await code(
        fx.as(undefined, (s) => s.update('00000000-0000-4000-8000-000000000000', { name: 'x' })),
      ),
    ).toBe('media_not_found')
    expect(await code(fx.as(undefined, (s) => s.update(item.id, { customProperties: [] })))).toBe(
      'media_validation_failed:invalid_json',
    )
  })
})

describe('delete, clear and clean', () => {
  it('delete removes every file and the row; clear removes a record’s media', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const owner = { table: 'products', id }
    const jpeg = await image('jpeg', 64, 48)
    const item = await fx.as(undefined, (s) => s.add(owner, 'gallery', { bytes: jpeg }))
    await fx.as(undefined, (s) => s.add(owner, 'avatar', { bytes: jpeg }))
    await fx.as(undefined, (s) => s.delete(item.id))
    expect(files(fx).filter((file) => file.startsWith(item.id))).toEqual([])
    expect(await code(fx.as(undefined, (s) => s.delete(item.id)))).toBe('media_not_found')
    expect(await fx.as(undefined, (s) => s.clear(owner))).toBe(1)
    expect(files(fx)).toEqual([])
    expect(await fx.as(undefined, (s) => s.clear({ table: 'products', id: 'x y' }))).toBe(0)
    expect(await fx.as(undefined, (s) => s.clear(owner, 'gallery'))).toBe(0)
  })

  it('clean removes stale pending rows, retries deleting rows and removes orphans; dry run changes nothing', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const doc = await fx.as(undefined, async () =>
      String(
        (await Document.forceCreate({ id: '0193aaaa-0000-4000-8000-000000000001', name: 'x' }))[
          'id'
        ],
      ),
    )
    const jpeg = await image('jpeg')
    const keep = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: jpeg }),
    )
    const orphan = await fx.as(undefined, async (s) =>
      s.add({ table: 'documents', id: doc }, 'files', { bytes: PDF }),
    )
    const stuck = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: jpeg }),
    )
    const going = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'limited', { bytes: jpeg }),
    )
    await fx.raw(sql`UPDATE media SET status = 'pending' WHERE uuid = ${stuck.id}`)
    await fx.raw(sql`UPDATE media SET status = 'deleting' WHERE uuid = ${going.id}`)
    await fx.raw(sql`DELETE FROM documents WHERE id = ${doc}`)
    const fresh = await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false }))
    expect(fresh).toEqual({ pending: 0, deleting: 1, orphans: 1, files: 0, failed: 0 })
    fx.clock.advance(61 * 60_000)
    expect(await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: true }))).toEqual({
      pending: 1,
      deleting: 0,
      orphans: 0,
      files: 0,
      failed: 0,
    })
    expect(await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false }))).toEqual(
      { pending: 1, deleting: 0, orphans: 0, files: 0, failed: 0 },
    )
    expect(files(fx).every((file) => file.startsWith(keep.id))).toBe(true)
    expect(orphan.id).not.toBe(keep.id)
    // Trashed records still own their media.
    await fx.raw(
      sql`UPDATE products SET deleted_at = ${new Date('2026-01-01T00:00:00Z')} WHERE id = ${id}`,
    )
    expect(
      (await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false }))).orphans,
    ).toBe(0)
  })
})

describe('drivers', () => {
  it('without sharp, conversions are skipped and the original is still served', async () => {
    const fx = await mediaApp({ driver: pureDriver })
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: await image('jpeg', 64, 48) }),
    )
    const found = await fx.as(undefined, (s) => s.find(item.id))
    expect(found?.conversions['thumb']).toEqual({ state: 'skipped', reason: 'no_image_driver' })
    expect(await code(fx.as(undefined, async (s) => s.read(found ?? item, 'thumb')))).toBe(
      'media_not_found',
    )
    expect(
      await code(
        fx.as(undefined, async (s) => s.temporaryUrl(found ?? item, { conversion: 'thumb' })),
      ),
    ).toBe('media_not_found')
  })

  it('records a failing conversion as failed, keeps the others, and retries only what is not done', async () => {
    let calls = 0
    const flaky: ImageDriver = {
      name: 'flaky',
      resizes: true,
      async convert(bytes, spec) {
        calls++
        if (spec.width === 20) throw new Error('boom')
        return {
          bytes: bytes.subarray(0, 10),
          mime: 'image/webp',
          width: spec.width ?? 1,
          height: 1,
        }
      },
    }
    const fx = await mediaApp({ driver: flaky })
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: await image('jpeg', 64, 48) }),
    )
    const found = await fx.as(undefined, (s) => s.find(item.id))
    expect(found?.conversions['thumb']).toEqual({ state: 'failed', reason: 'conversion_failed' })
    expect(found?.conversions['card']?.state).toBe('done')
    expect(fx.logger.messages('warn')).toContain('media: a conversion failed')
    calls = 0
    await fx.as(undefined, (s) => s.convert(item.id))
    expect(calls).toBe(1)
    await fx.as(undefined, (s) => s.convert('not-a-uuid'))
  })

  it('a conversion finishing after its item was deleted removes its own files', async () => {
    let release: () => void = () => undefined
    let entered: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    const slow: ImageDriver = {
      name: 'slow',
      resizes: true,
      async convert(bytes, spec) {
        entered()
        await gate
        return {
          bytes: bytes.subarray(0, 10),
          mime: 'image/webp',
          width: spec.width ?? 1,
          height: 1,
        }
      },
    }
    const fx = await mediaApp({
      driver: slow,
      settings: {
        conversions: { thumb: { width: 10 } },
        queue: false,
        models: { products: { collections: { g: { conversions: ['thumb'] } } } },
      },
    })
    const id = await product(fx)
    const jpeg = await image('jpeg', 64, 48)
    const adding = fx.as(undefined, (s) => s.add({ table: 'products', id }, 'g', { bytes: jpeg }))
    // The row is ready and the conversion is running: delete the item under it.
    await inside
    const [row] = await fx.raw(sql`SELECT uuid FROM media`)
    await fx.as(undefined, (s: MediaService) => s.delete(String(row?.['uuid'])))
    release()
    await adding
    expect(files(fx)).toEqual([])
  })
})

describe('links', () => {
  it('signs links with the tenant-free path, refuses bad expiries, builds srcset from done widths', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: await image('jpeg', 64, 48) }),
    )
    const found = await fx.as(undefined, (s) => s.find(item.id))
    if (found === undefined) throw new Error('missing')
    const link = await fx.as(undefined, (s) => s.temporaryUrl(found, { conversion: 'thumb' }))
    expect(link.url).toMatch(
      new RegExp(`^/api/_media/signed/${item.id}/thumb\\?expires=\\d+&signature=`),
    )
    expect(link.expiresAt).toBe(fx.clock.now() + 300_000)
    expect(await code(fx.as(undefined, (s) => s.temporaryUrl(found, { expiresIn: 5 })))).toBe(
      'media_validation_failed:invalid_type',
    )
    expect(await code(fx.as(undefined, (s) => s.temporaryUrl(found, { conversion: 'nope' })))).toBe(
      'media_not_found',
    )
    const srcset = await fx.as(undefined, (s) => s.srcset(found))
    expect(srcset).toMatch(/responsive-16\?[^ ]+ 16w, \S+responsive-32\?[^ ]+ 32w$/)
  })
})

describe('disk failures', () => {
  /** Wrap the app's storage so `put` or `delete` fail on demand (a full disk, a lost share). */
  function failing(fx: MediaApp, fail: { put: boolean; delete: boolean }): void {
    const real: StorageManager = fx.app.make(StorageManagerToken)
    const wrap = (disk: StorageDisk): StorageDisk =>
      new Proxy(disk, {
        get(target, prop, receiver) {
          if (prop === 'put' && fail.put) return () => Promise.reject(new Error('EIO /secret/path'))
          if (prop === 'delete' && fail.delete)
            return () => Promise.reject(new Error('EIO /secret/path'))
          const value: unknown = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    const manager = new Proxy(real, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function') return value
        if (prop === 'disk' || prop === 'forTenant' || prop === 'defaultDisk')
          return (...args: unknown[]) => wrap(value.apply(target, args) as StorageDisk)
        return value.bind(target)
      },
    })
    fx.app.container.value(StorageManagerToken, manager)
  }

  it('a failing write answers media_unavailable, logs no path, and leaves a pending row for clean', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    failing(fx, { put: true, delete: false })
    expect(
      await code(
        fx.as(undefined, async (s) =>
          s.add({ table: 'products', id }, 'gallery', { bytes: await image('png') }),
        ),
      ),
    ).toBe('media_unavailable')
    expect(JSON.stringify(fx.logger.entries)).not.toContain('/secret/path')
    expect(await fx.as(undefined, (s) => s.list({ table: 'products', id }))).toEqual([])
    const [row] = await fx.raw(sql`SELECT status FROM media`)
    expect(row?.['status']).toBe('pending')
  })

  it('a failing delete keeps the row hidden as deleting, and clean finishes it later', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png') }),
    )
    const switches = { put: false, delete: true }
    failing(fx, switches)
    expect(await code(fx.as(undefined, (s) => s.delete(item.id)))).toBe('media_unavailable')
    expect(await fx.as(undefined, (s) => s.find(item.id))).toBeUndefined()
    expect(
      (await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false }))).failed,
    ).toBe(1)
    switches.delete = false
    expect(
      await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false })),
    ).toMatchObject({ deleting: 1, failed: 0 })
    expect(files(fx)).toEqual([])
  })

  it('a hand-edited row can not point a delete at another file', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const victim = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: await image('png', 10, 10) }),
    )
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png', 10, 10) }),
    )
    await fx.raw(
      sql`UPDATE media SET storage_key = ${`media/${victim.id}/original.png`} WHERE uuid = ${item.id}`,
    )
    await fx.as(undefined, (s) => s.delete(item.id))
    expect(files(fx)).toContain(`${victim.id}/original.png`)
  })
})

describe('security review regressions', () => {
  it('a tenancy app whose media table has no tenant column refuses to boot, and clean refuses too', async () => {
    await expect(mediaApp({ tenancy: true, mediaTenancy: false })).rejects.toThrow(
      /no tenant column/,
    )
    const fx = await mediaApp({ tenancy: true })
    await useUnscopedMediaSchema()
    await expect(
      fx.as(TENANT_A, (s) => s.clean({ olderThanMinutes: 60, dryRun: false })),
    ).rejects.toMatchObject({
      code: 'media_invalid_config',
    })
  })

  it('the orphan sweep ignores the app’s global scopes: a hidden record keeps its media', async () => {
    type Where = { where(column: string, operator: string, value: unknown): unknown }
    const Base = (Model as unknown as (table: string) => abstract new (...args: never[]) => object)(
      'products',
    )
    let visibleOnly = false
    const Published = class Product extends Base {
      static globalScopes = {
        visible: (query: Where) => (visibleOnly ? query.where('title', '!=', 'Hidden') : query),
      }
    }
    const fx = await mediaApp({ register: Published as unknown as ModelClassLike })
    const hidden = await fx.as(undefined, async () =>
      Number((await Product.forceCreate({ title: 'Hidden', owner_id: '1' }))['id']),
    )
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id: hidden }, 'gallery', { bytes: await image('png', 10, 10) }),
    )
    visibleOnly = true
    expect(await fx.as(undefined, (s) => s.record('products', hidden))).toBeUndefined()
    expect(
      (await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false }))).orphans,
    ).toBe(0)
    expect(await fx.as(undefined, (s) => s.find(item.id))).toBeDefined()
  })

  it('two uploads to a single-file collection at once leave exactly the newer one, and no stray file', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const real: StorageManager = fx.app.make(StorageManagerToken)
    let release: () => void = () => undefined
    let entered: () => void = () => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    let first = true
    const pausing = (disk: StorageDisk): StorageDisk =>
      new Proxy(disk, {
        get(target, prop, receiver) {
          const value: unknown = Reflect.get(target, prop, receiver)
          if (typeof value !== 'function') return value
          if (prop !== 'put') return value.bind(target)
          return async (...args: unknown[]) => {
            if (first) {
              first = false
              entered()
              await gate
            }
            return value.apply(target, args)
          }
        },
      })
    fx.app.container.value(
      StorageManagerToken,
      new Proxy(real, {
        get(target, prop, receiver) {
          const value: unknown = Reflect.get(target, prop, receiver)
          if (typeof value !== 'function') return value
          if (prop === 'disk' || prop === 'forTenant' || prop === 'defaultDisk')
            return (...args: unknown[]) => pausing(value.apply(target, args) as StorageDisk)
          return value.bind(target)
        },
      }),
    )
    const older = fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png', 10, 10) }),
    )
    await inside
    const newer = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('webp', 10, 10) }),
    )
    release()
    const late = await older
    const list = await fx.as(undefined, (s) => s.list({ table: 'products', id }, 'avatar'))
    // The newer row wins although the older upload finished last; the older one leaves nothing.
    expect(list.map((item) => item.id)).toEqual([newer.id])
    expect(late.id).not.toBe(newer.id)
    expect(files(fx)).toEqual([`${newer.id}/original.webp`])
  })

  it('deleting an item removes every file in its folder, also ones its row does not list', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png', 10, 10) }),
    )
    const disk = fx.app.make(StorageManagerToken).disk('local')
    await disk.put(`media/${item.id}/thumb.png`, new Uint8Array([1]))
    await disk.put(`media/${item.id}/old-name.jpg`, new Uint8Array([1]))
    await fx.as(undefined, (s) => s.delete(item.id))
    expect(files(fx)).toEqual([])
  })

  it('conversions are made from the item’s own original, never from a stored key', async () => {
    const fx = await mediaApp({ settings: { ...DEFAULT_SETTINGS, queue: false } })
    const id = await product(fx)
    const victim = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png', 100, 100) }),
    )
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: await image('jpeg', 64, 48) }),
    )
    await fx.raw(
      sql`UPDATE media SET storage_key = ${`media/${victim.id}/original.png`}, conversions = ${'{"card":{"state":"pending"}}'} WHERE uuid = ${item.id}`,
    )
    await fx.as(undefined, (s) => s.convert(item.id))
    expect((await fx.as(undefined, (s) => s.find(item.id)))?.conversions['card']).toMatchObject({
      state: 'done',
      width: 40,
      height: 30,
    })
  })

  it('saves progress after each conversion and marks the rest failed once the time budget is spent', async () => {
    let clock = 0
    const calls: string[] = []
    const counting: ImageDriver = {
      name: 'counting',
      resizes: true,
      async convert(bytes, spec) {
        calls.push(String(spec.width))
        clock += CONVERSION_BUDGET_MS + 1 // the first conversion spends the whole budget
        return {
          bytes: bytes.subarray(0, 10),
          mime: 'image/webp',
          width: spec.width ?? 1,
          height: 1,
        }
      },
    }
    const fx = await mediaApp({ driver: counting, settings: { ...DEFAULT_SETTINGS, queue: false } })
    const id = await product(fx)
    const bytes = await image('jpeg', 64, 48)
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
      const item = await fx.as(undefined, (s) =>
        s.add({ table: 'products', id }, 'gallery', { bytes }),
      )
      const states = Object.values(
        (await fx.as(undefined, (s) => s.find(item.id)))?.conversions ?? {},
      ).map((c) => c.state)
      expect(calls).toHaveLength(1)
      expect(states.filter((state) => state === 'done')).toHaveLength(1)
      expect(states.filter((state) => state === 'failed')).toHaveLength(states.length - 1)
      expect(fx.logger.messages('warn')).toContain('media: conversions ran out of time')
    } finally {
      spy.mockRestore()
    }
  })
})
