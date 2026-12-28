/**
 * The JSON API through a real booted Application: authorization (deny by default, the same 404
 * for everything hidden), uploads, serving headers, signed links, strict parsing, and
 * attack-style requests (active content, polyglots, traversal names, mass assignment, prototype
 * pollution, tampered links, oversized input).
 */
import { describe, expect, it } from 'vitest'
import { actor, form, type MediaApp, mediaApp, Product } from './helpers/app.ts'
import { contains, HTML, image, PDF, pngHeader, polyglot, SCRIPT_SVG } from './helpers/images.ts'

const OWNER = actor('1')
const OTHER = actor('2')
const ADMIN = actor('9', ['admin'])
const READONLY = actor('1', ['readonly'])
const NO_ID = '00000000-0000-4000-8000-000000000000'

async function seed(fx: MediaApp): Promise<{ product: number; item: string }> {
  return fx.as(undefined, async (service) => {
    const product = Number((await Product.forceCreate({ title: 'Bike', owner_id: '1' }))['id'])
    const item = await service.add({ table: 'products', id: product }, 'gallery', {
      bytes: await image('jpeg', 64, 48),
      name: 'front.jpg',
    })
    return { product, item: item.id }
  })
}

function issues(body: Record<string, unknown>): string[] {
  return ((body['issues'] as { field: string; code: string }[] | undefined) ?? []).map(
    (i) => `${i.field}=${i.code}`,
  )
}

describe('media API: authorization', () => {
  it('answers 401 to guests on every route but the signed one', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    for (const [method, path] of [
      ['GET', '/api/_media'],
      ['GET', `/api/_media/products/${product}`],
      ['POST', `/api/_media/products/${product}/gallery`],
      ['PUT', `/api/_media/products/${product}/gallery/order`],
      ['GET', `/api/_media/items/${item}`],
      ['PATCH', `/api/_media/items/${item}`],
      ['DELETE', `/api/_media/items/${item}`],
      ['GET', `/api/_media/items/${item}/file`],
      ['GET', `/api/_media/items/${item}/url`],
    ] as const) {
      const res = await fx.json(
        method,
        path,
        method === 'PATCH' || method === 'PUT' ? { body: {} } : {},
      )
      expect([method, path, res.status, res.body['code']]).toEqual([
        method,
        path,
        401,
        'media_unauthenticated',
      ])
    }
  })

  it('denies everything without policies (deny by default), with the same 404', async () => {
    const fx = await mediaApp({ policies: {} })
    const { product, item } = await seed(fx)
    expect((await fx.json('GET', '/api/_media', { actor: ADMIN })).status).toBe(403)
    expect((await fx.json('GET', `/api/_media/products/${product}`, { actor: ADMIN })).status).toBe(
      404,
    )
    expect((await fx.json('GET', `/api/_media/items/${item}`, { actor: ADMIN })).status).toBe(404)
    expect((await fx.call('GET', `/api/_media/items/${item}/file`, { actor: ADMIN })).status).toBe(
      404,
    )
  })

  it('answers the same 404 for unlisted tables, bad ids, hidden, trashed and missing records and media', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    const trashed = await fx.as(undefined, async () => {
      const row = await Product.forceCreate({ title: 'Old', owner_id: '1' })
      await row.delete()
      return Number(row['id'])
    })
    const bodies = new Set<string>()
    for (const path of [
      `/api/_media/users/1`,
      `/api/_media/media/1`,
      `/api/_media/products/999`,
      `/api/_media/products/abc`,
      `/api/_media/products/${trashed}`,
      `/api/_media/items/${NO_ID}`,
      `/api/_media/items/not-a-uuid`,
      `/api/_media/products/${product}?collection=nope`,
    ]) {
      const res = await fx.json('GET', path, { actor: OWNER })
      expect([path, res.status]).toEqual([path, 404])
      bodies.add(JSON.stringify(res.body))
    }
    for (const path of [
      `/api/_media/products/${product}`,
      `/api/_media/items/${item}`,
      `/api/_media/items/${item}/file`,
    ]) {
      const res = await fx.json('GET', path, { actor: OTHER })
      expect([path, res.status]).toEqual([path, 404])
      bodies.add(JSON.stringify(res.body))
    }
    expect(bodies.size).toBe(1)
  })

  it('a viewer who may not update gets 403 on every change, and nothing changes', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    const png = await image('png')
    expect(
      (
        await fx.json('POST', `/api/_media/products/${product}/gallery`, {
          actor: READONLY,
          form: form(png),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fx.json('PUT', `/api/_media/products/${product}/gallery/order`, {
          actor: READONLY,
          body: { ids: [item] },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fx.json('PATCH', `/api/_media/items/${item}`, {
          actor: READONLY,
          body: { name: 'x' },
        })
      ).status,
    ).toBe(403)
    expect((await fx.json('DELETE', `/api/_media/items/${item}`, { actor: READONLY })).status).toBe(
      403,
    )
    expect(
      (await fx.json('GET', `/api/_media/items/${item}`, { actor: READONLY })).body['data'],
    ).toMatchObject({ name: 'front' })
  })

  it('the manager list needs viewAny on Media and pages newest first', async () => {
    const fx = await mediaApp()
    const { product } = await seed(fx)
    await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id: product }, 'manuals', { bytes: PDF, name: 'm.pdf' }),
    )
    expect((await fx.json('GET', '/api/_media', { actor: OWNER })).status).toBe(403)
    const first = await fx.json('GET', '/api/_media?limit=1', { actor: ADMIN })
    expect(first.status).toBe(200)
    expect((first.body['data'] as { collection: string }[]).map((i) => i.collection)).toEqual([
      'manuals',
    ])
    const second = await fx.json(
      'GET',
      `/api/_media?limit=1&cursor=${String(first.body['next_cursor'])}`,
      { actor: ADMIN },
    )
    expect((second.body['data'] as { collection: string }[]).map((i) => i.collection)).toEqual([
      'gallery',
    ])
    expect(second.body['next_cursor']).toBeNull()
    const filtered = await fx.json('GET', '/api/_media?model=products&collection=manuals', {
      actor: ADMIN,
    })
    expect((filtered.body['data'] as unknown[]).length).toBe(1)
    for (const query of [
      'model=users',
      'model=Bad',
      'limit=0',
      'limit=101',
      'cursor=x',
      'collection=Bad',
      'x=1',
      'limit=1&limit=2',
    ])
      expect([
        query,
        (await fx.json('GET', `/api/_media?${query}`, { actor: ADMIN })).status,
      ]).toEqual([query, 400])
  })
})

describe('media API: uploads', () => {
  it('stores an upload, answers the item without internals, and lists it', async () => {
    const fx = await mediaApp()
    const { product } = await seed(fx)
    const res = await fx.json('POST', `/api/_media/products/${product}/gallery`, {
      actor: OWNER,
      form: form(await image('png', 30, 20, { exif: true }), '..\\..\\x/<b>evil</b>.png', {
        name: 'Side',
        custom_properties: '{"alt":"Side view"}',
      }),
    })
    expect(res.status).toBe(201)
    const data = res.body['data'] as Record<string, unknown>
    expect(data).toMatchObject({
      name: 'Side',
      mime_type: 'image/png',
      width: 30,
      height: 20,
      custom_properties: { alt: 'Side view' },
      order: 2,
    })
    expect(Object.keys(data)).not.toContain('storage_key')
    expect(Object.keys(data)).not.toContain('disk')
    expect(Object.keys(data)).not.toContain('tenant_id')
    expect(String(data['file_name'])).not.toMatch(/[\\/]/)
    const list = await fx.json('GET', `/api/_media/products/${product}?collection=gallery`, {
      actor: OWNER,
    })
    expect((list.body['data'] as unknown[]).length).toBe(2)
  })

  it('refuses by content: script SVG, HTML named .png, polyglot stripped, bombs, wrong field, unknown fields', async () => {
    const fx = await mediaApp()
    const { product } = await seed(fx)
    const post = (data: FormData, collection = 'gallery') =>
      fx.json('POST', `/api/_media/products/${product}/${collection}`, { actor: OWNER, form: data })
    expect(issues((await post(form(SCRIPT_SVG, 'cat.png'))).body)).toEqual([
      'file=file_type_not_allowed',
    ])
    expect(issues((await post(form(HTML, 'cat.png'))).body)).toEqual(['file=file_type_not_allowed'])
    expect(issues((await post(form(pngHeader(60_000, 60_000), 'bomb.png'))).body)).toEqual([
      'file=image_too_large',
    ])
    expect(
      issues(
        (await post(form(await image('png'), 'a.png', { tenant_id: 'x', storage_key: '../../x' })))
          .body,
      ),
    ).toEqual(['=unknown_key', '=unknown_key'])
    expect(
      issues((await post(form(await image('png'), 'a.png', { custom_properties: '{nope' }))).body),
    ).toEqual(['custom_properties=invalid_json'])
    expect(
      issues(
        (
          await post(
            form(await image('png'), 'a.png', {
              custom_properties: '{"__proto__":{"admin":true}}',
            }),
          )
        ).body,
      ),
    ).toEqual(['custom_properties=invalid_key'])
    const noFile = new FormData()
    noFile.append('name', 'x')
    expect(issues((await post(noFile)).body)).toEqual(['file=file_required'])
    expect(
      (await post(form(await image('png'), 'a.png', {}, 'other'))).status,
    ).toBeGreaterThanOrEqual(400)
    expect(
      (await post(form(Uint8Array.from([...PDF, ...new Uint8Array(5000)]), 'big.pdf'), 'manuals'))
        .status,
    ).toBe(413)
    const glued = await post(form(polyglot(await image('jpeg')), 'x.jpg'))
    expect(glued.status).toBe(201)
    const id = String((glued.body['data'] as { id: string }).id)
    const bytes = new Uint8Array(
      await (await fx.call('GET', `/api/_media/items/${id}/file`, { actor: OWNER })).arrayBuffer(),
    )
    expect(contains(bytes, '<?php')).toBe(false)
    expect(
      (
        await fx.json('POST', `/api/_media/products/${product}/gallery?x=1`, {
          actor: OWNER,
          form: form(await image('png')),
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await fx.json('POST', `/api/_media/products/${product}/nope`, {
          actor: OWNER,
          form: form(await image('png')),
        })
      ).status,
    ).toBe(404)
  })

  it('takes the actor’s tenancy-free record key only, never a body record or table', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    const res = await fx.json('PATCH', `/api/_media/items/${item}`, {
      actor: OWNER,
      body: { model_id: '2', name: 'x' },
    })
    expect(issues(res.body)).toEqual(['=unknown_key'])
    const ok = await fx.json('PATCH', `/api/_media/items/${item}`, {
      actor: OWNER,
      body: { name: 'Renamed', custom_properties: { alt: 'A' } },
    })
    expect(ok.body['data']).toMatchObject({
      name: 'Renamed',
      record: String(product),
      custom_properties: { alt: 'A' },
    })
    expect(
      (await fx.json('PATCH', `/api/_media/items/${item}`, { actor: OWNER, body: { name: 5 } }))
        .status,
    ).toBe(422)
    expect(
      (await fx.json('PATCH', `/api/_media/items/${item}`, { actor: OWNER, body: [] })).status,
    ).toBe(422)
  })
})

describe('media API: order, delete, files and links', () => {
  it('reorders and deletes through the API', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    const second = await fx.json('POST', `/api/_media/products/${product}/gallery`, {
      actor: OWNER,
      form: form(await image('png')),
    })
    const other = String((second.body['data'] as { id: string }).id)
    const order = await fx.json('PUT', `/api/_media/products/${product}/gallery/order`, {
      actor: OWNER,
      body: { ids: [other, item] },
    })
    expect((order.body['data'] as { id: string }[]).map((i) => i.id)).toEqual([other, item])
    expect(
      issues(
        (
          await fx.json('PUT', `/api/_media/products/${product}/gallery/order`, {
            actor: OWNER,
            body: { ids: [item] },
          })
        ).body,
      ),
    ).toEqual(['ids=invalid_order'])
    expect(
      issues(
        (
          await fx.json('PUT', `/api/_media/products/${product}/gallery/order`, {
            actor: OWNER,
            body: { ids: ['../x'], x: 1 },
          })
        ).body,
      ),
    ).toEqual(['=unknown_key', 'ids=invalid_order'])
    expect(
      (
        await fx.json('PUT', `/api/_media/products/${product}/gallery/order`, {
          actor: OWNER,
          body: 'x',
        })
      ).status,
    ).toBe(422)
    expect((await fx.call('DELETE', `/api/_media/items/${item}`, { actor: OWNER })).status).toBe(
      204,
    )
    expect((await fx.call('GET', `/api/_media/items/${item}`, { actor: OWNER })).status).toBe(404)
  })

  it('serves images inline and everything else as a sandboxed attachment', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    const res = await fx.call('GET', `/api/_media/items/${item}/file`, { actor: OWNER })
    expect(res.status).toBe(200)
    expect(Object.fromEntries(res.headers)).toMatchObject({
      'content-type': 'image/jpeg',
      'content-disposition': `inline; filename="front.jpg"; filename*=UTF-8''front.jpg`,
      'x-content-type-options': 'nosniff',
      'cross-origin-resource-policy': 'same-origin',
      'cache-control': 'private, no-store',
    })
    expect(res.headers.get('content-security-policy')).toContain('sandbox')
    const svg = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id: product }, 'logos', { bytes: SCRIPT_SVG, name: 'lögo".svg' }),
    )
    const svgRes = await fx.call('GET', `/api/_media/items/${svg.id}/file`, { actor: OWNER })
    expect(svgRes.headers.get('content-type')).toBe('image/svg+xml')
    expect(svgRes.headers.get('content-disposition')).toBe(
      `attachment; filename="l_go_.svg"; filename*=UTF-8''l%C3%B6go%22.svg`,
    )
    const thumb = await fx.call('GET', `/api/_media/items/${item}/file?conversion=thumb`, {
      actor: OWNER,
    })
    expect(thumb.headers.get('content-type')).toBe('image/webp')
    for (const query of [
      'conversion=../original',
      'conversion=Thumb',
      'x=1',
      'conversion=thumb&conversion=card',
    ])
      expect([
        query,
        (await fx.call('GET', `/api/_media/items/${item}/file?${query}`, { actor: OWNER })).status,
      ]).toEqual([query, 400])
    expect(
      (await fx.call('GET', `/api/_media/items/${item}/file?conversion=nope`, { actor: OWNER }))
        .status,
    ).toBe(404)
  })

  it('signed links work without a session, once valid, and are bound to item and variant', async () => {
    const fx = await mediaApp()
    const { item } = await seed(fx)
    const res = await fx.json('GET', `/api/_media/items/${item}/url?conversion=thumb`, {
      actor: OWNER,
    })
    expect(res.status).toBe(200)
    const url = String(res.body['url'])
    expect(res.body['expires_at']).toBe(new Date(fx.clock.now() + 300_000).toISOString())
    const ok = await fx.call('GET', url)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/webp')
    expect(ok.headers.get('cache-control')).toMatch(/^private, max-age=(29\d|300)$/)
    const invalid = [
      url.replace('/thumb?', '/original?'),
      url.replace(item, NO_ID),
      url.replace(/signature=[^&]+/, 'signature=AAAA'),
      `${url}&x=1`,
      url.replace(/expires=\d+/, 'expires=9999999999'),
      url.replace(/&signature=[^&]+/, ''),
      `${url}&tenant=01937e2a-0000-7000-8000-00000000000a`,
    ]
    for (const bad of invalid) {
      const answer = await fx.json('GET', bad)
      expect([bad, answer.status, answer.body['code']]).toEqual([bad, 403, 'media_link_invalid'])
    }
    fx.clock.advance(301_000)
    expect((await fx.json('GET', url)).body['code']).toBe('media_link_invalid')
  })

  it('a link to deleted media is a 404', async () => {
    const fx = await mediaApp()
    const { item } = await seed(fx)
    const url = String(
      (await fx.json('GET', `/api/_media/items/${item}/url`, { actor: OWNER })).body['url'],
    )
    await fx.as(undefined, (s) => s.delete(item))
    expect((await fx.call('GET', url)).status).toBe(404)
  })
})

describe('media API: failures', () => {
  it('answers 503 and logs names only when the table is missing', async () => {
    const fx = await mediaApp({ tables: false })
    const res = await fx.json('GET', `/api/_media/items/${NO_ID}`, { actor: OWNER })
    expect(res.status).toBe(503)
    expect(JSON.stringify(fx.logger.entries)).not.toMatch(/SELECT|no such table/i)
  })

  it('routes can be turned off and moved', async () => {
    const off = await mediaApp({ settings: { routes: false } })
    expect((await off.call('GET', '/api/_media', { actor: ADMIN })).status).toBe(404)
    const moved = await mediaApp({ settings: { path: '/api/_files' } })
    expect((await moved.call('GET', '/api/_files', { actor: ADMIN })).status).toBe(200)
  })
})

describe('media API: review regressions', () => {
  it('the manager list answers 403 before it looks at the query (no hint which tables exist)', async () => {
    const fx = await mediaApp()
    for (const query of ['', '?model=users', '?model=products', '?limit=0'])
      expect([
        query,
        (await fx.json('GET', `/api/_media${query}`, { actor: OWNER })).status,
      ]).toEqual([query, 403])
  })

  it('unsafe methods are CSRF-protected (the api group)', async () => {
    const fx = await mediaApp()
    const { product, item } = await seed(fx)
    const upload = await fx.call('POST', `/api/_media/products/${product}/gallery`, {
      actor: OWNER,
      form: form(await image('png')),
      csrf: true,
    })
    const remove = await fx.call('DELETE', `/api/_media/items/${item}`, {
      actor: OWNER,
      csrf: true,
    })
    expect([upload.status, remove.status]).toEqual([419, 419])
    expect(
      (await fx.call('GET', `/api/_media/items/${item}`, { actor: OWNER, csrf: true })).status,
    ).toBe(200)
  })
})
