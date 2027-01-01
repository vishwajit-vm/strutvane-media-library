/**
 * The RFC-0033 §17 amendments: record sources (register / plainRows, boot refusal), canonical
 * record keys, the pending row's own transaction and the file sweep, the exact `video/mp4` rule
 * for ISO media files, the redacted manager list, the disk privacy rules, streamed uploads, the
 * sharp loader and the link lifetime cap.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Policy, type StorageManager, StorageManagerToken } from '@strutvane/framework'
import type { StorageDisk } from '@strutvane/framework/contracts'
import { Model, sql } from '@strutvane/framework/database'
import { describe, expect, it, vi } from 'vitest'
import { diskIsPrivate } from '../src/disks.ts'
import { MediaError } from '../src/errors.ts'
import { type ImageDriver, loadDriver, OneAtATime, pureDriver } from '../src/image/driver.ts'
import { isIsoMedia } from '../src/inspect.ts'
import { canonicalKey, keyOf, lookupKey, typedKey } from '../src/keys.ts'
import { type ModelClassLike, mediaModel } from '../src/orm.ts'
import { type CatalogLike, catalogOf, Owners } from '../src/owners.ts'
import { resolveSettings } from '../src/settings.ts'
import { meter, readCapped, splitHead, TooLarge } from '../src/streams.ts'
import {
  actor,
  DEFAULT_SETTINGS,
  Document,
  form,
  type MediaApp,
  MemoryLogger,
  mediaApp,
  Product,
  runCommand,
} from './helpers/app.ts'
import { image, PDF } from './helpers/images.ts'

// These amendments are the framework 0.5.8 path (no model catalog: register() / plainRows and the
// boot refusal). The dev dependency is framework 0.8, whose Application binds ModelCatalogToken,
// so this file hides the token: the package (src/owners.ts reads it by name) and the test app
// then see a framework without a catalog. The catalog path has its own test below and in the
// other files.
vi.mock('@strutvane/framework', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ModelCatalogToken: undefined,
}))

const OWNER = actor('1')
const AUDITOR = actor('7', ['auditor'])

async function product(fx: MediaApp, owner = '1', title = 'Bike'): Promise<number> {
  return fx.as(undefined, async () =>
    Number((await Product.forceCreate({ title, owner_id: owner }))['id']),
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

function mediaFiles(fx: MediaApp): string[] {
  const root = join(fx.basePath, 'storage', 'app', 'private', 'media')
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(root.length + 1)
        .replaceAll('\\', '/'),
    )
}

/** A stream of `bytes` in chunks of `size`. */
function chunked(bytes: Uint8Array, size = 7): ReadableStream<Uint8Array> {
  let at = 0
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) controller.close()
      else {
        controller.enqueue(bytes.slice(at, at + size))
        at += size
      }
    },
  })
}

/** An ISO media file head (`ftyp` box) of the given brand: HEIC photos and MP4 videos alike. */
function isoMedia(brand: string): Uint8Array {
  const bytes = new Uint8Array(64)
  bytes.set([0, 0, 0, 24], 0)
  bytes.set(new TextEncoder().encode(`ftyp${brand}`), 4)
  return bytes
}

const products = (DEFAULT_SETTINGS['models'] as Record<string, unknown>)['products']

/** Call `before(body)` ahead of every `put` on the app's disks. */
function spyOnPut(fx: MediaApp, before: (body: unknown) => Promise<void>): void {
  const real: StorageManager = fx.app.make(StorageManagerToken)
  const wrap = <D extends StorageDisk>(disk: D): D =>
    new Proxy(disk, {
      get(target, prop, receiver) {
        const member: unknown = Reflect.get(target, prop, receiver)
        if (typeof member !== 'function') return member
        if (prop !== 'put') return member.bind(target)
        return async (...args: unknown[]) => {
          await before(args[1])
          return member.apply(target, args)
        }
      },
    })
  const spied: StorageManager = {
    defaultDisk: real.defaultDisk,
    names: () => real.names(),
    extend: (disk) => real.extend(disk),
    disk: (name) => wrap(real.disk(name)),
    forTenant: (tenant, name) => wrap(real.forTenant(tenant, name)),
    // Members framework 0.8 added to StorageManager (RFC-0048): the real manager answers them.
    set: (disk) => real.set(disk),
    build: (config, name) => real.build(config, name),
    isPrivate: (name) => real.isPrivate(name),
  }
  fx.app.container.value(StorageManagerToken, spied)
}

describe('record sources (RFC-0033 §4, §17 item 1)', () => {
  it('refuses to boot when a listed table has neither a registered class nor plainRows', async () => {
    await expect(mediaApp({ register: false })).rejects.toThrow(
      /products has no model class to load its records with/,
    )
  })

  // media-library#15: the dev server prints only the message, so the message itself carries the
  // exact fix: where to register the class, the import, and that framework 0.6 needs none of it.
  it('the boot error says exactly where and how to register the class', async () => {
    const error = await mediaApp({ register: false }).catch((e: unknown) => e)
    const message = (error as Error).message
    expect(message).toContain('media().register(Product)')
    expect(message).toContain('boot() of app/providers/app.provider.ts')
    expect(message).toContain("import { media } from '@strutvane/media-library'")
    expect(message).toContain('plainRows: true')
    expect(message).toContain('framework 0.6')
  })

  it('register() after boot, or with a class of another name, is a config error', async () => {
    const fx = await mediaApp()
    const Base = (Model as unknown as (table: string) => abstract new () => object)('products')
    const Item = class Item extends Base {} as unknown as ModelClassLike
    expect(await code(fx.as(undefined, async (s) => s.register(Item)))).toBe('media_invalid_config')
    await expect(mediaApp({ register: Item })).rejects.toThrow(/register\(\) got another class/)
    expect(await code(fx.as(undefined, async (s) => s.register({} as ModelClassLike)))).toBe(
      'media_invalid_collection',
    )
  })

  it('a registered class’s global scope hides a record: its media is 404 and add() refuses', async () => {
    type Where = { where(column: string, operator: string, value: unknown): unknown }
    const Base = (Model as unknown as (table: string) => abstract new () => object)('products')
    const Published = class Product extends Base {
      static globalScopes = { visible: (query: Where) => query.where('title', '!=', 'Draft') }
    }
    const fx = await mediaApp({ register: Published as unknown as ModelClassLike })
    const draft = await product(fx, '1', 'Draft')
    const res = await fx.json('GET', `/api/_media/products/${draft}`, { actor: OWNER })
    expect(res.status).toBe(404)
    expect(
      await code(
        fx.as(undefined, async (s) =>
          s.add({ table: 'products', id: draft }, 'gallery', { bytes: await image('png', 8, 8) }),
        ),
      ),
    ).toBe('media_not_found')
  })

  it('catalogOf() finds no catalog on framework 0.5.8', async () => {
    const fx = await mediaApp()
    expect(catalogOf(fx.app)).toBeUndefined()
  })

  it('with a model catalog: its class and policy only; unknown or mismatched tables are refused once', async () => {
    const logger = new MemoryLogger()
    const Base = (Model as unknown as (table: string) => abstract new () => object)('products')
    const Catalogued = class Product extends Base {}
    const policy: Policy<{ owner_id?: unknown }> = {
      view: (user, record) => user !== null && record.owner_id === String(user.id),
      update: () => {
        throw new Error('policy bug')
      },
    }
    const answers = new Map<string, unknown>([['products', { model: Catalogued, policy }]])
    const catalog: CatalogLike = {
      forTable: async (table) => answers.get(table) as Awaited<ReturnType<CatalogLike['forTable']>>,
    }
    const settings = resolveSettings({
      models: {
        products: { collections: { gallery: {} } },
        documents: { collections: { files: {} } },
        countries: { model: 'Nation', collections: { flags: {} } },
      },
    })
    const registry = { allows: async () => true }
    const owners = new Owners({
      settings,
      policies: () => registry as never,
      logger: () => logger,
    })
    owners.useCatalog(catalog)
    owners.register(Catalogued as unknown as ModelClassLike)
    owners.freeze()
    expect(owners.usesCatalog).toBe(true)
    expect(logger.messages('warn')).toContain(
      'media: register() is ignored when the model catalog is bound',
    )
    const source = await owners.source('products')
    expect(source?.kind).toBe('catalog')
    expect(source?.model).toBe(Catalogued)
    expect(await source?.may('view', OWNER, { owner_id: '1' })).toBe(true)
    expect(await source?.may('view', OWNER, { owner_id: '2' })).toBe(false)
    // A policy that throws denies.
    expect(await source?.may('update', OWNER, { owner_id: '1' })).toBe(false)
    // Unknown to the catalog: refused, one warning however often it is asked.
    expect(await owners.source('documents')).toBeUndefined()
    expect(await owners.source('documents')).toBeUndefined()
    // config/media.ts names another class than the catalog's: refused.
    answers.set('countries', { model: Catalogued, policy })
    expect(await owners.source('countries')).toBeUndefined()
    expect(
      logger.messages('warn').filter((m) => m.startsWith('media: the model catalog has no')),
    ).toHaveLength(1)
    expect(logger.messages('warn')).toContain(
      'media: config/media.ts names another model than the catalog',
    )
    expect(() => owners.register(Catalogued as unknown as ModelClassLike)).toThrow(
      /after the media provider booted/,
    )
  })

  it('without a catalog: a registered class or a plain row, each authorized by the policy of its name', async () => {
    const asked: unknown[] = []
    const owners = new Owners({
      settings: resolveSettings({
        models: {
          products: { collections: { gallery: {} } },
          documents: { model: 'Document', plainRows: true, collections: { files: {} } },
        },
      }),
      policies: () =>
        ({
          allows: async (target: unknown, ability: unknown) => {
            asked.push([target, ability])
            return ability === 'view'
          },
        }) as never,
      logger: () => new MemoryLogger(),
    })
    expect(await owners.source('products')).toBeUndefined()
    const plain = await owners.source('documents')
    expect(plain?.kind).toBe('plain')
    expect(await plain?.may('view', OWNER, {})).toBe(true)
    expect(await plain?.may('update', OWNER, {})).toBe(false)
    expect(asked).toEqual([
      [{ name: 'Document' }, 'view'],
      [{ name: 'Document' }, 'update'],
    ])
    expect(() => owners.freeze()).toThrow(/products has no model class/)
  })
})

describe('canonical record keys (§4, §17 item 2)', () => {
  it('/01 and /1 are one collection, stored under the loaded record’s key', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const upload = await fx.json('POST', `/api/_media/products/00${id}/gallery`, {
      actor: OWNER,
      form: form(await image('png', 12, 12), 'a.png'),
    })
    expect(upload.status).toBe(201)
    const list = await fx.json('GET', `/api/_media/products/${id}`, { actor: OWNER })
    expect((list.body['data'] as unknown[]).length).toBe(1)
    const rows = await fx.raw(sql`SELECT model_id FROM media`)
    expect(rows.map((row) => row['model_id'])).toEqual([String(id)])
  })

  it('an upper-case UUID finds the same record and media as the lower-case one', async () => {
    const fx = await mediaApp()
    const id = '5f0c0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6'
    await fx.as(undefined, () => Document.forceCreate({ id, name: 'Contract' }))
    await fx.as(undefined, (s) =>
      s.add({ table: 'documents', id: id.toUpperCase() }, 'files', { bytes: PDF, name: 'c.pdf' }),
    )
    const listed = await fx.as(undefined, (s) => s.list({ table: 'documents', id }))
    expect(listed.map((item) => item.record)).toEqual([id])
  })

  it('keyOf, canonicalKey and typedKey', () => {
    expect(keyOf('007')).toBe(7)
    expect(keyOf('0')).toBeUndefined()
    expect(keyOf('000')).toBeUndefined()
    expect(keyOf('12345678901234567890')).toBe('12345678901234567890')
    expect(keyOf(0)).toBeUndefined()
    expect(keyOf('1.5')).toBeUndefined()
    expect(keyOf('5F0C0B9E-1D2A-4C3B-8E4F-A1B2C3D4E5F6')).toBe(
      '5f0c0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6',
    )
    expect(canonicalKey(42)).toBe('42')
    expect(canonicalKey(42n)).toBe('42')
    expect(canonicalKey(0n)).toBeUndefined()
    expect(canonicalKey('0042')).toBe('42')
    expect(canonicalKey('000')).toBeUndefined()
    expect(canonicalKey('x')).toBeUndefined()
    expect(canonicalKey(null)).toBeUndefined()
    expect(canonicalKey(1.5)).toBeUndefined()
    expect(typedKey('42', 'id')).toBe(42)
    expect(typedKey('12345678901234567890', 'bigInteger')).toBe('12345678901234567890')
    expect(typedKey('5f0c0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6', 'id')).toBeUndefined()
    expect(typedKey('5F0C0B9E-1D2A-4C3B-8E4F-A1B2C3D4E5F6', 'uuid')).toBe(
      '5f0c0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6',
    )
    expect(typedKey('junk', 'uuid')).toBeUndefined()
  })

  it('the orphan sweep leaves a row whose stored key can’t be the table’s key type alone', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'gallery', { bytes: await image('png', 8, 8) }),
    )
    await fx.raw(
      sql`UPDATE media SET model_id = ${'5f0c0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6'} WHERE uuid = ${item.id}`,
    )
    const report = await fx.as(undefined, (s) => s.clean({ olderThanMinutes: 60, dryRun: false }))
    expect(report.orphans).toBe(0)
    expect(await fx.raw(sql`SELECT uuid FROM media`)).toHaveLength(1)
  })
})

describe('the pending row and untracked files (§9, §17 item 3)', () => {
  it('the pending row is committed before the file is written', async () => {
    const fx = await mediaApp()
    let seen: Record<string, unknown>[] = []
    spyOnPut(fx, async () => {
      seen = await fx.raw(sql`SELECT status FROM media`)
    })
    const id = await product(fx)
    await fx.as(undefined, (s) => s.add({ table: 'products', id }, 'manuals', { bytes: PDF }))
    expect(seen.map((row) => row['status'])).toEqual(['pending'])
  })

  it('inside a caller’s transaction that rolls back, the row and its files go with it', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const bytes = await image('png', 16, 16)
    await expect(
      fx.as(undefined, (s) =>
        mediaModel().transaction(async () => {
          await s.add({ table: 'products', id }, 'avatar', { bytes })
          throw new Error('the caller changed its mind')
        }),
      ),
    ).rejects.toThrow(/changed its mind/)
    expect(await fx.raw(sql`SELECT uuid FROM media`)).toEqual([])
    expect(mediaFiles(fx)).toEqual([])
  })

  it('media:clean --files removes old item folders no row knows, and nothing else', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const kept = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'manuals', { bytes: PDF }),
    )
    const disk = fx.app.make(StorageManagerToken).disk('local')
    const stray = '0c5f0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6'
    await disk.put(`media/${stray}/original.png`, 'x')
    await disk.put(`media/${stray}/0dd.png`, 'x')
    await disk.put('media/not-a-uuid/original.png', 'x')
    // Too new: an upload whose row may not be committed yet is never touched.
    let run = runCommand(fx, 'media:clean', { files: true })
    expect((await run.result).data['files']).toBe(0)
    fx.clock.advance(61 * 60_000)
    run = runCommand(fx, 'media:clean', { files: true, 'dry-run': true })
    expect((await run.result).data['files']).toBe(1)
    expect(run.lines).toContain('Would remove 1 untracked item folder(s) on the disk.')
    expect(mediaFiles(fx)).toContain(`${stray}/original.png`)
    run = runCommand(fx, 'media:clean', { files: true })
    expect((await run.result).data['files']).toBe(1)
    const left = mediaFiles(fx)
    expect(left).not.toContain(`${stray}/original.png`)
    expect(left).toContain(`${stray}/0dd.png`)
    expect(left).toContain('not-a-uuid/original.png')
    expect(left).toContain(`${kept.id}/original.pdf`)
  })
})

describe('ISO media files need an exact video/mp4 rule (§5.2, §17 item 4)', () => {
  const settings = {
    models: {
      products: {
        ...(products as object),
        collections: {
          anything: { accept: ['*/*'] },
          videos: { accept: ['video/*'] },
          mp4: { accept: ['video/mp4'] },
          heic: { accept: ['image/heic'] },
        },
      },
    },
  }

  // Framework 0.6+ reads the ftyp brand (framework#90): a HEIC photo is image/heic, no longer
  // video/mp4 as on 0.5.8, so no video rule takes it; only a rule naming image/heic does.
  it('a HEIC photo is refused by */*, video/* and video/mp4, accepted by an exact image/heic rule', async () => {
    const fx = await mediaApp({ settings })
    const id = await product(fx)
    const add = (collection: string, brand = 'heic') =>
      fx.as(undefined, (s) =>
        s.add({ table: 'products', id }, collection, { bytes: isoMedia(brand) }),
      )
    expect(await code(add('anything'))).toBe('media_validation_failed:file_type_not_allowed')
    expect(await code(add('videos'))).toBe('media_validation_failed:file_type_not_allowed')
    expect(await code(add('mp4'))).toBe('media_validation_failed:file_type_not_allowed')
    expect(await code(add('heic'))).toBe('ok')
    // A real MP4 still needs the exact video/mp4 rule while stripping is on.
    expect(await code(add('anything', 'mp42'))).toBe(
      'media_validation_failed:file_type_not_allowed',
    )
    expect(await code(add('mp4', 'mp42'))).toBe('ok')
    expect(isIsoMedia(isoMedia('mp42'))).toBe(true)
    expect(isIsoMedia(PDF)).toBe(false)
  })

  it('with stripping off, */* takes it', async () => {
    const fx = await mediaApp({ settings: { ...settings, images: { stripMetadata: false } } })
    const id = await product(fx)
    expect(
      await code(
        fx.as(undefined, (s) =>
          s.add({ table: 'products', id }, 'anything', { bytes: isoMedia('heic') }),
        ),
      ),
    ).toBe('ok')
  })
})

describe('the manager list redacts records the reader may not view (§8.1, §17 item 5)', () => {
  it('names, file names and properties only where the record’s view passes', async () => {
    const fx = await mediaApp({
      policies: {
        Product: {
          view: (user, record) =>
            user !== null && (record as Record<string, unknown>)['owner_id'] === String(user.id),
          update: () => true,
        } as Policy<never>,
        Document: { view: () => true, update: () => true } as Policy<never>,
        Country: { view: () => true, update: () => true } as Policy<never>,
        Media: {
          viewAny: (user) =>
            user !== null &&
            (user as unknown as { roles: readonly string[] }).roles.includes('auditor'),
        } as Policy<never>,
      },
    })
    const theirs = await product(fx, '1')
    const mine = await product(fx, '7')
    for (const [id, name] of [
      [theirs, 'secret-plan.png'],
      [mine, 'mine.png'],
    ] as const)
      await fx.as(undefined, async (s) =>
        s.add(
          { table: 'products', id },
          'gallery',
          { bytes: await image('png', 8, 8), name },
          { customProperties: { note: name } },
        ),
      )
    const res = await fx.json('GET', '/api/_media', { actor: AUDITOR })
    expect(res.status).toBe(200)
    const data = res.body['data'] as Record<string, unknown>[]
    const byRecord = new Map(data.map((row) => [row['record'], row]))
    expect(byRecord.get(String(theirs))).toMatchObject({
      name: null,
      file_name: null,
      custom_properties: null,
      redacted: true,
      mime_type: 'image/png',
    })
    expect(JSON.stringify(byRecord.get(String(theirs)))).not.toContain('secret')
    expect(byRecord.get(String(mine))).toMatchObject({
      file_name: 'mine.png',
      custom_properties: { note: 'mine.png' },
      redacted: false,
    })
  })
})

describe('the media disk must be provably private (§7, §17 item 6)', () => {
  const storage = {} as StorageManager
  const facts = (filesystems: unknown) => ({ basePath: join('/srv', 'app'), filesystems })

  it('follows RFC-0029 §5.3: url, public visibility, the public name, served folders, undeclared disks', () => {
    expect(diskIsPrivate(storage, 'local', facts(undefined))).toBe(true)
    expect(diskIsPrivate(storage, 'other', facts(undefined))).toBe(false)
    const disks = (entry: Record<string, unknown>) => facts({ disks: { media: entry } })
    expect(diskIsPrivate(storage, 'media', disks({ driver: 'local' }))).toBe(true)
    expect(diskIsPrivate(storage, 'media', disks({ driver: 'memory' }))).toBe(true)
    expect(diskIsPrivate(storage, 'media', disks({ driver: 's3' }))).toBe(false)
    expect(diskIsPrivate(storage, 'media', disks({ driver: 'local', url: '/files' }))).toBe(false)
    expect(diskIsPrivate(storage, 'media', disks({ driver: 'local', visibility: 'public' }))).toBe(
      false,
    )
    expect(
      diskIsPrivate(storage, 'public', facts({ disks: { public: { driver: 'local' } } })),
    ).toBe(false)
    expect(
      diskIsPrivate(storage, 'media', disks({ driver: 'local', root: 'public/uploads' })),
    ).toBe(false)
    expect(
      diskIsPrivate(storage, 'media', disks({ driver: 'local', root: 'storage/app/public/media' })),
    ).toBe(false)
    expect(diskIsPrivate(storage, 'media', disks({ driver: 'local', root: 'storage' }))).toBe(false)
    expect(
      diskIsPrivate(
        storage,
        'media',
        facts({
          disks: { media: { driver: 'local', root: 'storage/media' } },
          links: { 'public/m': 'storage/media' },
        }),
      ),
    ).toBe(false)
    expect(
      diskIsPrivate(
        storage,
        'media',
        facts({
          disks: { media: { driver: 'local' }, public: { driver: 'local', root: 'storage/media' } },
        }),
      ),
    ).toBe(false)
  })

  it('asks StorageManager.isPrivate() when the framework has it', () => {
    const withAnswer = (answer: boolean) =>
      ({ isPrivate: (name: string) => name === 'media' && answer }) as unknown as StorageManager
    expect(diskIsPrivate(withAnswer(true), 'media', facts(undefined))).toBe(true)
    expect(diskIsPrivate(withAnswer(false), 'local', facts(undefined))).toBe(false)
  })

  it('refuses to boot on a disk inside a web-served folder', async () => {
    await expect(
      mediaApp({
        filesystems: {
          default: 'local',
          disks: {
            local: { driver: 'local' },
            uploads: { driver: 'local', root: 'public/uploads' },
          },
        },
        settings: { ...DEFAULT_SETTINGS, disk: 'uploads' },
      }),
    ).rejects.toThrow(/disk must be a private disk/)
  })
})

describe('streamed uploads (§5.2, §17 item 7)', () => {
  it('a PDF upload is written as a stream, with its size and hash recorded', async () => {
    const fx = await mediaApp({ settings: { ...DEFAULT_SETTINGS } })
    const bodies: string[] = []
    spyOnPut(fx, async (body) => {
      bodies.push(body instanceof ReadableStream ? 'stream' : 'bytes')
    })
    const id = await product(fx)
    const res = await fx.json('POST', `/api/_media/products/${id}/manuals`, {
      actor: OWNER,
      form: form(PDF, 'manual.pdf'),
    })
    expect(res.status).toBe(201)
    const png = await fx.json('POST', `/api/_media/products/${id}/gallery`, {
      actor: OWNER,
      form: form(await image('png', 8, 8), 'p.png'),
    })
    expect(png.status).toBe(201)
    expect(bodies.slice(0, 2)).toEqual(['stream', 'bytes'])
    const [row] = await fx.raw(
      sql`SELECT size, sha256, status FROM media WHERE collection = 'manuals'`,
    )
    expect(row).toMatchObject({
      status: 'ready',
      sha256: createHash('sha256').update(PDF).digest('hex'),
    })
    expect(Number(row?.['size'])).toBe(PDF.length)
  })

  it('a stream over the limit is refused, leaving no row and no file', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const big = new Uint8Array(5000)
    big.set(PDF)
    expect(
      await code(
        fx.as(undefined, (s) =>
          s.add({ table: 'products', id }, 'manuals', { stream: chunked(big, 512) }),
        ),
      ),
    ).toBe('media_validation_failed:file_too_large')
    expect(await fx.raw(sql`SELECT uuid FROM media`)).toEqual([])
    expect(mediaFiles(fx)).toEqual([])
  })

  it('streamed images are read whole and stripped; refused or empty streams store nothing', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const jpeg = await image('jpeg', 20, 10, { exif: true })
    const item = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'avatar', { stream: chunked(jpeg, 100), name: 'p.jpg' }),
    )
    expect(item).toMatchObject({ mimeType: 'image/jpeg', width: 20, height: 10 })
    expect(item.size).toBeLessThan(jpeg.length)
    const add = (collection: string, bytes: Uint8Array, options = {}) =>
      fx.as(undefined, (s) =>
        s.add({ table: 'products', id }, collection, { stream: chunked(bytes) }, options),
      )
    expect(await code(add('manuals', await image('png', 8, 8)))).toBe(
      'media_validation_failed:file_type_not_allowed',
    )
    expect(await code(add('manuals', new Uint8Array()))).toBe('media_validation_failed:file_empty')
    expect(await code(add('manuals', PDF, { name: '\u202Eevil' }))).toBe(
      'media_validation_failed:invalid_characters',
    )
    const huge = await image('png', 200, 200)
    expect(
      await code(
        fx.as(undefined, (s) =>
          s.add({ table: 'products', id }, 'limited', { stream: chunked(huge, 1000) }),
        ),
      ),
    ).toBe('ok')
    expect(await code(add('manuals', PDF, {}).then(() => undefined))).toBe('ok')
  })

  it('splitHead replays the head, and meter counts, hashes and stops at the limit', async () => {
    const bytes = new TextEncoder().encode('hello, streaming world')
    const { head, body } = await splitHead(chunked(bytes, 3), 5)
    expect(new TextDecoder().decode(head)).toBe('hello')
    expect(new TextDecoder().decode(await readCapped(body, 100))).toBe('hello, streaming world')
    const short = await splitHead(chunked(bytes, 50), 100)
    expect(short.head.length).toBe(bytes.length)
    expect((await readCapped(short.body, 100)).length).toBe(bytes.length)
    const empty = await splitHead(chunked(new Uint8Array()), 10)
    expect(empty.head.length).toBe(0)
    expect((await readCapped(empty.body, 10)).length).toBe(0)
    const ok = meter(chunked(bytes), 100)
    await readCapped(ok.stream, 100)
    expect(ok.result()).toEqual({
      size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    const over = meter(chunked(bytes), 10)
    await expect(readCapped(over.stream, 100)).rejects.toBeInstanceOf(TooLarge)
    expect(() => over.result()).toThrow(/not read to its end/)
    const failing = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('network gone')
      },
    })
    await expect(splitHead(failing, 10)).rejects.toThrow(/network gone/)
  })
})

describe('the sharp loader and one conversion at a time (§6.1, §17 items 7–8)', () => {
  it('turns sharp’s cache off and tells a missing sharp from a broken one', async () => {
    const calls: boolean[] = []
    const fake = Object.assign(() => ({}), { cache: (on: boolean) => calls.push(on) })
    const failures: string[] = []
    const driver = await loadDriver(
      'auto',
      async () => ({ default: fake }),
      (f) => failures.push(f),
    )
    expect(driver.name).toBe('sharp')
    expect(calls).toEqual([false])
    const missing = Object.assign(new Error("Cannot find package 'sharp' imported from x"), {
      code: 'ERR_MODULE_NOT_FOUND',
    })
    expect(
      await loadDriver(
        'auto',
        async () => {
          throw missing
        },
        (f) => failures.push(f),
      ),
    ).toBe(pureDriver)
    await expect(
      loadDriver(
        'sharp',
        async () => {
          throw new Error('Could not load the "sharp" module using the linux-x64 runtime')
        },
        (f) => failures.push(f),
      ),
    ).rejects.toThrow(/linux-x64/)
    expect(failures).toEqual(['missing', 'broken'])
  })

  it('OneAtATime runs tasks in order, one at a time, past a failure', async () => {
    const lane = new OneAtATime()
    const log: string[] = []
    let running = 0
    const task =
      (name: string, fail = false) =>
      async () => {
        running++
        expect(running).toBe(1)
        log.push(`start ${name}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        log.push(`end ${name}`)
        running--
        if (fail) throw new Error(name)
        return name
      }
    const results = await Promise.allSettled([
      lane.run(task('a')),
      lane.run(task('b', true)),
      lane.run(task('c')),
    ])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'start c', 'end c'])
  })
})

describe('link lifetimes and the manager-list index (§7, §8, §17 item 9)', () => {
  it('temporaryUrl takes at most urlTtlMaxSeconds', async () => {
    const fx = await mediaApp({ settings: { ...DEFAULT_SETTINGS, urlTtlMaxSeconds: 600 } })
    const id = await product(fx)
    const item = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'manuals', { bytes: PDF }),
    )
    expect(await code(fx.as(undefined, (s) => s.temporaryUrl(item, { expiresIn: 600 })))).toBe('ok')
    expect(await code(fx.as(undefined, (s) => s.temporaryUrl(item, { expiresIn: 601 })))).toBe(
      'media_validation_failed:invalid_type',
    )
    expect(() => resolveSettings({ urlTtlMaxSeconds: 8 * 24 * 3600 })).toThrow(/urlTtlMaxSeconds/)
    expect(() => resolveSettings({ urlTtlMaxSeconds: 60, urlTtlSeconds: 120 })).toThrow(
      /urlTtlSeconds must be a whole number from 30 to 60/,
    )
    expect(resolveSettings({ urlTtlMaxSeconds: 60 }).urlTtlSeconds).toBe(60)
  })

  it('the media table has the manager list’s index', async () => {
    const { migrationSource } = await import('../src/install/stubs.ts')
    expect(migrationSource(false)).toContain(
      "t.index(['model_type', 'collection', 'created_at', 'id'])",
    )
  })
})

describe('security review regressions (RFC-0033 §17 delta)', () => {
  it('a disk folder under a linked parent that doesn’t exist yet is judged where it will be', () => {
    const base = mkdtempSync(join(tmpdir(), 'media-disk-'))
    try {
      mkdirSync(join(base, 'public', 'files'), { recursive: true })
      mkdirSync(join(base, 'storage'), { recursive: true })
      symlinkSync(join(base, 'public', 'files'), join(base, 'storage', 'app'), 'junction')
      const storage = {} as StorageManager
      expect(diskIsPrivate(storage, 'local', { basePath: base, filesystems: undefined })).toBe(
        false,
      )
      const disks = (root: string) => ({
        basePath: base,
        filesystems: { disks: { media: { driver: 'local', root } } },
      })
      // Case never hides a served folder, and a folder named `..media` inside public/ is inside.
      expect(diskIsPrivate(storage, 'media', disks('Public/uploads'))).toBe(false)
      expect(diskIsPrivate(storage, 'media', disks('public/..media'))).toBe(false)
      expect(diskIsPrivate(storage, 'media', disks('storage/private-media'))).toBe(true)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('every conversion goes through one lane, and a cancelled wait never starts', async () => {
    let running = 0
    let most = 0
    const driver: ImageDriver = {
      name: 'slow',
      resizes: true,
      async convert(bytes) {
        running++
        most = Math.max(most, running)
        await new Promise((resolve) => setTimeout(resolve, 5))
        running--
        return { bytes, mime: 'image/webp', width: 8, height: 8 }
      },
    }
    const fx = await mediaApp({ driver, settings: { ...DEFAULT_SETTINGS, queue: false } })
    const id = await product(fx)
    await Promise.all(
      [1, 2, 3].map(async () =>
        fx.as(undefined, async (s) =>
          s.add({ table: 'products', id }, 'gallery', { bytes: await image('png', 64, 64) }),
        ),
      ),
    )
    expect(most).toBe(1)
    const lane = new OneAtATime()
    let release: () => void = () => undefined
    const blocker = lane.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const controller = new AbortController()
    let started = false
    const waiting = lane.run(async () => {
      started = true
    }, controller.signal)
    controller.abort(new Error('job timed out'))
    await expect(waiting).rejects.toThrow(/job timed out/)
    release()
    await blocker
    await lane.run(async () => undefined)
    expect(started).toBe(false)
    const aborted = AbortSignal.abort(new Error('already'))
    await expect(lane.run(async () => 'x', aborted)).rejects.toThrow(/already/)
  })

  it('an upload stream that fails midway is a client error and leaves nothing behind', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const failingAfter = (bytes: Uint8Array) => {
      let sent = false
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true
            controller.enqueue(bytes)
          } else controller.error(new Error('client went away'))
        },
      })
    }
    const pdf = new Uint8Array(5000)
    pdf.set(PDF)
    const add = (collection: string, stream: ReadableStream<Uint8Array>) =>
      fx.as(undefined, (s) => s.add({ table: 'products', id }, collection, { stream }))
    expect(await code(add('anything', failingAfter(pdf)))).toBe(
      'media_validation_failed:file_corrupt',
    )
    expect(await code(add('gallery', failingAfter((await image('png', 8, 8)).slice(0, 20))))).toBe(
      'media_validation_failed:file_corrupt',
    )
    const dead = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('gone')
      },
    })
    expect(await code(add('anything', dead))).toBe('media_validation_failed:file_corrupt')
    expect(await fx.raw(sql`SELECT uuid FROM media`)).toEqual([])
    expect(mediaFiles(fx)).toEqual([])
    expect(fx.logger.messages('warn')).not.toContain('media: storing a file failed')
  })

  it('media:clean --files never takes files younger than an hour, nor nested keys', async () => {
    const fx = await mediaApp()
    const disk = fx.app.make(StorageManagerToken).disk('local')
    const stray = '0c5f0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6'
    await disk.put(`media/${stray}/original.png`, 'x')
    await disk.put(`media/${stray}/x/media/1c5f0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6/f.png`, 'x')
    let run = runCommand(fx, 'media:clean', { files: true, 'older-than': '0' })
    expect((await run.result).data['files']).toBe(0)
    fx.clock.advance(61 * 60_000)
    run = runCommand(fx, 'media:clean', { files: true, 'older-than': '0' })
    expect((await run.result).data['files']).toBe(1)
    expect(mediaFiles(fx)).toEqual([`${stray}/x/media/1c5f0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6/f.png`])
  })

  it('deletes inside a caller’s transaction wait for its commit; a rollback keeps the item', async () => {
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'manuals', { bytes: PDF }),
    )
    await expect(
      fx.as(undefined, (s) =>
        mediaModel().transaction(async () => {
          await s.delete(item.id)
          throw new Error('undo')
        }),
      ),
    ).rejects.toThrow(/undo/)
    expect(await fx.as(undefined, (s) => s.find(item.id))).toBeDefined()
    expect(mediaFiles(fx)).toEqual([`${item.id}/original.pdf`])
    // A single-file replacement inside a rolled-back transaction keeps the old file too.
    const first = await fx.as(undefined, async (s) =>
      s.add({ table: 'products', id }, 'avatar', { bytes: await image('png', 8, 8) }),
    )
    await expect(
      fx.as(undefined, (s) =>
        mediaModel().transaction(async () => {
          await s.add({ table: 'products', id }, 'avatar', { bytes: await image('png', 9, 9) })
          throw new Error('undo')
        }),
      ),
    ).rejects.toThrow(/undo/)
    expect(await fx.as(undefined, (s) => s.find(first.id))).toBeDefined()
    expect(mediaFiles(fx)).toContain(`${first.id}/original.png`)
    await fx.as(undefined, (s) => mediaModel().transaction(() => s.delete(item.id)))
    expect(await fx.as(undefined, (s) => s.find(item.id))).toBeUndefined()
    expect(mediaFiles(fx)).not.toContain(`${item.id}/original.pdf`)
  })

  it('plainRows needs an explicit model, so no guessed policy guards a table', () => {
    expect(() =>
      resolveSettings({ models: { invoices: { plainRows: true, collections: { scans: {} } } } }),
    ).toThrow(/models\.invoices\.model must be given with plainRows: true/)
  })

  it('text keys keep their exact text, and an item whose record key differs is 404', async () => {
    expect(canonicalKey('007', 'string')).toBe('007')
    expect(lookupKey('007', 'string')).toBe('007')
    expect(lookupKey('5F0C0B9E-1D2A-4C3B-8E4F-A1B2C3D4E5F6', 'uuid')).toBe(
      '5f0c0b9e-1d2a-4c3b-8e4f-a1b2c3d4e5f6',
    )
    expect(lookupKey('x y', 'string')).toBeUndefined()
    expect(lookupKey('007', 'id')).toBe(7)
    const fx = await mediaApp()
    const id = await product(fx)
    const item = await fx.as(undefined, (s) =>
      s.add({ table: 'products', id }, 'manuals', { bytes: PDF }),
    )
    await fx.raw(sql`UPDATE media SET model_id = ${`0${id}`} WHERE uuid = ${item.id}`)
    const res = await fx.json('GET', `/api/_media/items/${item.id}`, { actor: OWNER })
    expect(res.status).toBe(404)
  })
})
