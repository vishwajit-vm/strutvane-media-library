/**
 * Small modules on their own: properties, hidden characters, the stored-column readers, query
 * parsing, response headers, capped reads, errors, names, the driver loader and the policy checks.
 */
import * as fc from 'fast-check'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import {
  describe as describeError,
  invalid,
  isMediaError,
  issue,
  isTenantRequired,
  MAX_ISSUES,
  MediaError,
  PROBLEMS,
} from '../src/errors.ts'
import {
  isMediaId,
  parseBrowseQuery,
  parseCollectionQuery,
  parseNoQuery,
  parseSignedQuery,
  parseVariantQuery,
} from '../src/http/query.ts'
import { disposition, fileResponse, json, problem, problemFrom } from '../src/http/respond.ts'
import { loadDriver, pureDriver, type SharpFactory, sharpDriver } from '../src/image/driver.ts'
import { extensionFor } from '../src/inspect.ts'
import { isInternalTable, modelNameFor } from '../src/names.ts'
import { mayBrowse, mayRecord } from '../src/policy.ts'
import { checkProperties, PROPERTY_LIMITS, readProperties } from '../src/properties.ts'
import { readCapped, TooLarge } from '../src/streams.ts'
import { hasHiddenCharacters } from '../src/text.ts'
import { isConversionName, isoOf, itemJson, itemOf, readConversions, timeOf } from '../src/view.ts'
import { image } from './helpers/images.ts'

const codes = (input: unknown): string[] => {
  const result = checkProperties(input)
  return result.ok ? [] : result.issues.map((i) => `${i.path.join('.')}:${i.code}`)
}

describe('custom properties', () => {
  it('accepts JSON values within the limits and normalises strings', () => {
    const result = checkProperties({
      alt: 'Cafe\u0301',
      n: 1.5,
      ok: true,
      none: null,
      tags: ['a', 1],
      focal: { x: 0.5, y: [1] },
    })
    expect(result).toEqual({
      ok: true,
      value: {
        alt: 'Café',
        n: 1.5,
        ok: true,
        none: null,
        tags: ['a', 1],
        focal: { x: 0.5, y: [1] },
      },
    })
  })

  it('refuses every unsafe shape with its own issue', () => {
    expect(codes([])).toEqual(['custom_properties:invalid_json'])
    expect(codes(Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 1])))).toEqual([
      'custom_properties:too_many',
    ])
    expect(codes({ 'a-b': 1, constructor: 1 })).toEqual(['custom_properties:invalid_key'])
    expect(codes({ n: Number.NaN })).toEqual(['custom_properties.n:invalid_value'])
    expect(codes({ s: 'x'.repeat(1001) })).toEqual(['custom_properties.s:too_long'])
    expect(codes({ s: 'a\u200Bb' })).toEqual(['custom_properties.s:invalid_characters'])
    expect(codes({ a: { b: { c: 1 } } })).toEqual([])
    expect(codes({ a: { b: { c: { d: 1 } } } })).toEqual(['custom_properties.a.b.c:too_deep'])
    expect(codes({ a: Array.from({ length: 51 }, () => 1) })).toEqual([
      'custom_properties.a:too_many',
    ])
    expect(
      codes({ a: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, 1])) }),
    ).toEqual(['custom_properties.a:too_many'])
    expect(codes({ a: { 'b c': 1 } })).toEqual(['custom_properties.a:invalid_key'])
    expect(codes({ a: () => 1 })).toEqual(['custom_properties.a:invalid_value'])
    expect(codes({ a: [undefined] })).toEqual(['custom_properties.a.0:invalid_value'])
    const big = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'x'.repeat(900)]))
    expect(codes(big)).toEqual(['custom_properties:too_big'])
    expect(PROPERTY_LIMITS.bytes).toBe(8192)
  })

  it('reads stored JSON defensively', () => {
    expect(readProperties('{"alt":"x"}')).toEqual({ alt: 'x' })
    expect(readProperties('{nope')).toEqual({})
    expect(readProperties('[]')).toEqual({})
    expect(readProperties(null)).toEqual({})
    expect(readProperties('')).toEqual({})
  })

  it('never throws on fuzzed JSON', async () => {
    await fc.assert(
      fc.property(fc.jsonValue(), (value) => void checkProperties(value)),
      { numRuns: 500 },
    )
  })
})

describe('hidden characters', () => {
  it('finds controls, bidi and zero-width characters; newlines only in single-line text', () => {
    expect(hasHiddenCharacters('plain text')).toBe(false)
    expect(hasHiddenCharacters('a\nb')).toBe(false)
    expect(hasHiddenCharacters('a\nb', true)).toBe(true)
    expect(hasHiddenCharacters('a\u0000b')).toBe(true)
    expect(hasHiddenCharacters('a\u202Eb')).toBe(true)
    expect(hasHiddenCharacters('a\uFEFFb')).toBe(true)
    expect(hasHiddenCharacters('a\u007Fb')).toBe(true)
  })
})

describe('stored columns and the item view', () => {
  it('drops unknown names, states, mimes and fields from conversions', () => {
    expect(
      readConversions(
        JSON.stringify({
          thumb: {
            state: 'done',
            mime: 'image/webp',
            width: 10,
            height: 5,
            size: 100,
            key: '../../etc/passwd',
          },
          bad: { state: 'hacked' },
          'responsive-5': { state: 'done' },
          'responsive-640': {
            state: 'failed',
            reason: 'conversion_failed',
            mime: 'text/html',
            width: -1,
          },
          Thumb: { state: 'done' },
          x: 5,
        }),
      ),
    ).toEqual({
      thumb: { state: 'done', mime: 'image/webp', width: 10, height: 5, size: 100 },
      'responsive-640': { state: 'failed', reason: 'conversion_failed' },
    })
    expect(readConversions('nope')).toEqual({})
    expect(readConversions('[1]')).toEqual({})
    expect(readConversions(5)).toEqual({})
    expect(isConversionName('responsive-10000')).toBe(false)
    expect(isConversionName('card')).toBe(true)
  })

  it('reads timestamps from dates and text', () => {
    expect(isoOf(new Date(0))).toBe('1970-01-01T00:00:00.000Z')
    expect(isoOf(new Date(Number.NaN))).toBeNull()
    expect(isoOf('2026-01-01 00:00:00Z')).toBe('2026-01-01T00:00:00.000Z')
    expect(isoOf('soon')).toBeNull()
    expect(isoOf(5)).toBeNull()
    expect(timeOf('1970-01-01T00:00:01Z')).toBe(1000)
    expect(timeOf(null)).toBeUndefined()
  })

  it('shows no storage internals and tolerates odd rows', () => {
    const item = itemOf({
      uuid: 'u',
      model_type: 'products',
      model_id: 7,
      collection: 'g',
      name: 'n',
      file_name: 'f.png',
      mime_type: 'image/png',
      size: '12',
      width: null,
      height: 'x',
      custom_properties: '{"a":1}',
      conversions: '{"thumb":{"state":"pending"}}',
      order_column: 3,
      status: 'ready',
      disk: 'local',
      storage_key: 'media/u/original.png',
      tenant_id: 't',
      created_at: 'bad',
      updated_at: new Date(0),
      save: async () => undefined,
      delete: async () => undefined,
    })
    const shown = itemJson(item)
    expect(shown).toMatchObject({
      id: 'u',
      record: '7',
      size: 12,
      width: null,
      height: null,
      conversions: { thumb: 'pending' },
      created_at: null,
    })
    expect(JSON.stringify(shown)).not.toMatch(/storage_key|local|"t"|tenant/)
  })
})

describe('query parsing', () => {
  const q = (text: string) => new URLSearchParams(text)
  it('parses the browse query strictly', () => {
    expect(parseBrowseQuery(q(''))).toEqual({ limit: 50 })
    expect(parseBrowseQuery(q('limit=100&model=products&collection=gallery&cursor=10'))).toEqual({
      limit: 100,
      model: 'products',
      collection: 'gallery',
      cursor: 10,
    })
    for (const bad of [
      'limit=a',
      'cursor=-1',
      'cursor=01',
      'model=a b',
      'collection=',
      'limit=1&limit=1',
      'other=1',
    ])
      expect(() => parseBrowseQuery(q(bad))).toThrow(MediaError)
  })

  it('parses collection, variant, signed and empty queries', () => {
    expect(parseCollectionQuery(q(''))).toBeUndefined()
    expect(parseCollectionQuery(q('collection=gallery'))).toBe('gallery')
    expect(() => parseCollectionQuery(q('collection=Bad'))).toThrow(MediaError)
    expect(parseVariantQuery(q(''))).toBe('original')
    expect(parseVariantQuery(q('conversion=responsive-640'))).toBe('responsive-640')
    expect(parseVariantQuery(q('conversion=original'))).toBe('original')
    expect(() => parseVariantQuery(q('conversion=../x'))).toThrow(MediaError)
    expect(() => parseNoQuery(q('a=1'))).toThrow(MediaError)
    expect(parseSignedQuery(q('expires=1&signature=abc'), false)).toEqual({
      tenant: undefined,
      expires: 1,
    })
    const tenant = '01937e2a-0000-7000-8000-00000000000a'
    expect(parseSignedQuery(q(`expires=1&signature=abc&tenant=${tenant}`), true)).toEqual({
      tenant,
      expires: 1,
    })
    // The handler answers every one of these with the same 403 media_link_invalid.
    for (const [text, tenancy] of [
      ['expires=1', false],
      ['expires=0&signature=a', false],
      ['signature=a', false],
      [`expires=1&signature=a&tenant=${tenant}`, false],
      ['expires=1&signature=a', true],
      ['expires=1&signature=a&tenant=X', true],
      ['expires=1&signature=a&x=1', false],
      ['expires=1&expires=2&signature=a', false],
    ] as const)
      expect(() => parseSignedQuery(q(text), tenancy)).toThrow(MediaError)
    expect(isMediaId('0193aaaa-0000-4000-8000-000000000001')).toBe(true)
    expect(isMediaId('0193AAAA-0000-4000-8000-000000000001')).toBe(false)
  })
})

describe('responses', () => {
  it('sets safe headers on JSON and problems', async () => {
    const res = json(200, { a: 1 })
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const p = problem('media_not_found')
    expect([p.status, ((await p.json()) as { code: string }).code]).toEqual([
      404,
      'media_not_found',
    ])
    const many = invalid(Array.from({ length: 30 }, () => issue(['file'], 'file_empty')))
    const body = (await problemFrom(many).json()) as { issues: unknown[]; fieldErrors: unknown }
    expect(body.issues).toHaveLength(MAX_ISSUES)
    expect(body.fieldErrors).toEqual({
      file: Array.from({ length: MAX_ISSUES }, () => expect.any(String)),
    })
  })

  it('builds content dispositions that can not break out of the header', () => {
    expect(disposition('image/png', 'a.png')).toBe(
      `inline; filename="a.png"; filename*=UTF-8''a.png`,
    )
    expect(disposition('image/svg+xml', 'a.svg')).toMatch(/^attachment;/)
    expect(disposition('application/pdf', 'r\u00e9sum\u00e9 "x"\r\n.pdf')).toBe(
      `attachment; filename="r_sum_ _x___.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22x%22%0D%0A.pdf`,
    )
    expect(disposition('text/plain', "a'b(c)*.txt")).toContain(
      "filename*=UTF-8''a%27b%28c%29%2A.txt",
    )
  })

  it('streams files with length and caching', async () => {
    const res = fileResponse(
      { stream: new Blob(['abc']).stream(), mime: 'text/plain', size: 3, fileName: 'a.txt' },
      'private, max-age=10',
    )
    expect([
      res.headers.get('content-length'),
      res.headers.get('cache-control'),
      await res.text(),
    ]).toEqual(['3', 'private, max-age=10', 'abc'])
  })
})

describe('readCapped', () => {
  const stream = (...chunks: number[]) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const size of chunks) controller.enqueue(new Uint8Array(size))
        controller.close()
      },
    })
  it('reads up to the cap and stops one byte over', async () => {
    expect((await readCapped(stream(2, 3), 5)).length).toBe(5)
    await expect(readCapped(stream(2, 4), 5)).rejects.toBeInstanceOf(TooLarge)
    expect((await readCapped(stream(), 5)).length).toBe(0)
  })
})

describe('errors', () => {
  it('every code has a problem with a status and a hint', () => {
    for (const [code, entry] of Object.entries(PROBLEMS)) {
      expect(entry.status).toBeGreaterThanOrEqual(400)
      expect(new MediaError(code as keyof typeof PROBLEMS).status).toBe(entry.status)
    }
    const error = new MediaError('media_invalid_config', { message: 'custom', hint: 'h' })
    expect([error.message, error.hint, isMediaError(error), isMediaError(new Error('x'))]).toEqual([
      'custom',
      'h',
      true,
      false,
    ])
  })

  it('fills issue messages from the catalog and falls back for unknown codes', () => {
    expect(issue(['file'], 'image_too_large', { max: 10, side: 5 }).message).toContain('10')
    expect(issue(['x'], 'no_such_code').message).toBeTypeOf('string')
  })

  it('recognises tenant errors and describes errors by name and code only', () => {
    expect(isTenantRequired(Object.assign(new Error('x'), { code: 'tenant_required' }))).toBe(true)
    expect(isTenantRequired(Object.assign(new Error('x'), { name: 'TenantRequiredError' }))).toBe(
      true,
    )
    expect(isTenantRequired('x')).toBe(false)
    expect(
      describeError(Object.assign(new Error('SELECT secret FROM x'), { code: 'SQLITE_ERROR' })),
    ).toEqual({ error: 'Error', code: 'SQLITE_ERROR' })
    expect(describeError('boom')).toEqual({ error: 'string' })
    expect(describeError({ code: 5 })).toEqual({ error: 'object' })
  })
})

describe('names', () => {
  it('derives model names and knows internal tables', () => {
    expect(modelNameFor('categories')).toBe('Category')
    expect(modelNameFor('order_items')).toBe('OrderItem')
    expect(modelNameFor('news')).toBe('New')
    expect(isInternalTable('sessions')).toBe(true)
    expect(isInternalTable('strutvane_migrations')).toBe(true)
    expect(isInternalTable('products')).toBe(false)
    expect(extensionFor('application/x-unknown')).toBe('bin')
    expect(extensionFor('image/jpeg')).toBe('jpg')
  })
})

describe('image drivers', () => {
  const limits = { maxPixels: 1_000_000, timeoutSeconds: 10 }
  it('sharp converts, keeps aspect ratio, never enlarges, and refuses over-limit input', async () => {
    const driver = await loadDriver('sharp')
    expect(driver.resizes).toBe(true)
    const out = await driver.convert(
      await image('png', 100, 50),
      { width: 40, fit: 'inside', format: 'jpeg', quality: 80 },
      limits,
    )
    expect([out.mime, out.width, out.height, (await sharp(out.bytes).metadata()).format]).toEqual([
      'image/jpeg',
      40,
      20,
      'jpeg',
    ])
    const small = await driver.convert(
      await image('png', 10, 10),
      { width: 40, fit: 'inside', format: 'webp', quality: 80 },
      limits,
    )
    expect(small.width).toBe(10)
    await expect(
      driver.convert(
        await image('png', 2000, 1000),
        { width: 10, fit: 'inside', format: 'webp', quality: 80 },
        limits,
      ),
    ).rejects.toThrow()
    const aborted = new AbortController()
    aborted.abort()
    await expect(
      driver.convert(
        await image('png'),
        { width: 10, fit: 'inside', format: 'webp', quality: 80 },
        limits,
        aborted.signal,
      ),
    ).rejects.toThrow()
  })

  it('auto falls back to pure when sharp is missing; sharp then fails loudly', async () => {
    const missing = () => Promise.reject(new Error('Cannot find module'))
    expect(await loadDriver('auto', missing)).toBe(pureDriver)
    await expect(loadDriver('sharp', missing)).rejects.toThrow('Cannot find module')
    expect(await loadDriver('auto', async () => ({ default: 5 }))).toBe(pureDriver)
    expect(await loadDriver('pure')).toBe(pureDriver)
    await expect(
      pureDriver.convert(new Uint8Array(), { fit: 'inside', format: 'webp', quality: 80 }, limits),
    ).rejects.toThrow(/cannot resize/)
    const fake: SharpFactory = () => {
      throw new Error('decoder')
    }
    await expect(
      sharpDriver(fake).convert(
        new Uint8Array(),
        { width: 1, fit: 'inside', format: 'webp', quality: 1 },
        limits,
      ),
    ).rejects.toThrow('decoder')
  })
})

describe('policy checks', () => {
  type Registry = Parameters<typeof mayBrowse>[0]
  const registry = (answer: unknown): Registry =>
    ({
      allows: async () => {
        if (answer instanceof Error) throw answer
        return answer
      },
    }) as unknown as Registry
  it('treats anything but a plain yes as no', async () => {
    const user = { id: '1' } as never
    expect(await mayBrowse(registry(true), user)).toBe(true)
    expect(await mayBrowse(registry('yes'), user)).toBe(false)
    expect(await mayRecord(registry(true), 'Product', 'view', user, {})).toBe(true)
    expect(await mayRecord(registry(1), 'Product', 'update', user, {})).toBe(false)
    // A policy that throws denies.
    expect(await mayBrowse(registry(new Error('policy bug')), user)).toBe(false)
    expect(await mayRecord(registry(new Error('policy bug')), 'Product', 'view', user, {})).toBe(
      false,
    )
  })
})
