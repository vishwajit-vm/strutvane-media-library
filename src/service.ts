/**
 * The media service: everything the API, the job, the clean command and app code do with media.
 *
 * Callers are trusted app code (`media()`), so the service checks rules and tenancy but not
 * policies; the HTTP handlers check policies before they call it (deny by default, `policy.ts`).
 *
 * **Lifecycle (RFC-0033 §9):** the row comes first (`pending`), then the file, then `ready`; a
 * delete marks the row `deleting`, removes every file, then the row. A crash at any point leaves
 * a row that knows its keys, never an untracked file, and `media:clean` finishes the work.
 *
 * **Tenancy:** with tenancy on, rows are written and read through the ORM (which fills and checks
 * the tenant column; PostgreSQL also applies row-level security), and files go to the tenant's
 * prefix of the disk (`StorageManager.forTenant`). No current tenant: `media_tenant_required`.
 *
 * @module
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  FileNotFoundError,
  type StorageManager,
  sanitizeFileName,
  type UrlSigner,
} from '@strutvane/framework'
import type { Logger, StorageDisk } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { describe, invalid, issue, isTenantRequired, MediaError } from './errors.ts'
import type { ImageDriver } from './image/driver.ts'
import { formatOf } from './image/probe.ts'
import { extensionFor, inspectFile } from './inspect.ts'
import { MEDIA_UUID, ORIGINAL, RECORD_KEY, RESPONSIVE_PREFIX } from './names.ts'
import {
  type ModelClassLike,
  type MutableRow,
  mediaIsTenantScoped,
  mediaModel,
  type RowModel,
  rowModel,
} from './orm.ts'
import { checkProperties, type Properties } from './properties.ts'
import type {
  CollectionSettings,
  ConversionSpec,
  MediaModelSettings,
  MediaSettings,
} from './settings.ts'
import { readCapped, TooLarge } from './streams.ts'
import { hasHiddenCharacters } from './text.ts'
import {
  type ConversionRecord,
  type Conversions,
  isConversionName,
  itemOf,
  type MediaItem,
  readConversions,
  timeOf,
} from './view.ts'

/** The signing purpose of media links. */
export const LINK_PURPOSE = 'media:serve'

/** How long a driver may work on one conversion. */
export const CONVERSION_TIMEOUT_SECONDS = 30

/** The longest display name. */
export const MAX_NAME_LENGTH = 255

/** The extensions conversions can be written with (webp, jpeg, png). */
const OUTPUT_EXTENSIONS: readonly string[] = Object.freeze(['webp', 'jpg', 'png'])

/** A file name this package writes inside an item's folder (`thumb.webp`, `original.jpg`). */
const SAFE_LEAF = /^[a-z][a-z0-9_-]{0,63}\.[a-z0-9]{1,8}$/

/** Pages of a folder listing read when deleting an item (100 names each). */
const MAX_LIST_PAGES = 10

/** The share of a conversion job's 300 s timeout spent before the rest is marked failed. */
export const CONVERSION_BUDGET_MS = 240_000

/** Rows handled per batch by `clean`. */
export const CLEAN_BATCH = 500

/** The format responsive widths are made in. */
const RESPONSIVE_SPEC: Omit<ConversionSpec, 'width'> = Object.freeze({
  fit: 'inside',
  format: 'webp',
  quality: 80,
})

/**
 * The owner of media: a table listed in `config/media.ts` and a record key.
 *
 * @example
 * const owner: MediaOwner = { table: 'products', id: 42 }
 */
export interface MediaOwner {
  readonly table: string
  readonly id: string | number
}

/**
 * A file to add.
 *
 * @example
 * const file: MediaFile = { bytes, name: 'photo.jpg' }
 */
export interface MediaFile {
  readonly bytes: Uint8Array
  /** The client's file name: shown and offered on download, never used in a storage key. */
  readonly name?: string
}

/**
 * Options for {@link MediaService.add}.
 *
 * @example
 * const options: AddOptions = { name: 'Front view', customProperties: { alt: 'A red bicycle' } }
 */
export interface AddOptions {
  readonly name?: string
  readonly customProperties?: unknown
}

/**
 * A change to an item.
 *
 * @example
 * const change: MediaChange = { customProperties: { alt: 'Updated' } }
 */
export interface MediaChange {
  readonly name?: string
  readonly customProperties?: unknown
}

/**
 * Bytes to serve.
 *
 * @example
 * new Response(file.stream, { headers: { 'content-type': file.mime } })
 */
export interface MediaBytes {
  readonly stream: ReadableStream<Uint8Array>
  readonly mime: string
  readonly size: number
  /** The name offered on download. */
  readonly fileName: string
}

/**
 * A signed link.
 *
 * @example
 * const link: MediaLink = { url: '/api/_media/signed/…', expiresAt: 1767000000000 }
 */
export interface MediaLink {
  readonly url: string
  readonly expiresAt: number
}

/**
 * What `clean` did (or would do, with `dryRun`).
 *
 * @example
 * const report: CleanReport = { pending: 1, deleting: 0, orphans: 2, failed: 0 }
 */
export interface CleanReport {
  readonly pending: number
  readonly deleting: number
  readonly orphans: number
  /** Rows whose files couldn't be removed this time (kept `deleting` for the next run). */
  readonly failed: number
}

/**
 * A page of the media manager list.
 *
 * @example
 * const page: MediaPage = { data: [], nextCursor: null }
 */
export interface MediaPage {
  readonly data: readonly MediaItem[]
  readonly nextCursor: string | null
}

/** What the service needs from the app (resolved lazily: the provider registers before boot). */
export interface MediaServiceDeps {
  readonly settings: MediaSettings
  readonly tenancy: boolean
  readonly storage: () => StorageManager
  readonly driver: () => Promise<ImageDriver>
  readonly signer: () => UrlSigner
  readonly now: () => number
  readonly logger: () => Logger
  /** Queue the conversions of one item. Without it they are made before `add` returns. */
  readonly dispatch?: ((uuid: string) => Promise<void>) | undefined
}

/**
 * The media service, bound under `MediaServiceToken`; app code reaches it through `media()`.
 *
 * @example
 * const photo = await media().add({ table: 'products', id: 42 }, 'gallery', { bytes, name: 'front.jpg' })
 */
export class MediaService {
  readonly settings: MediaSettings
  readonly #deps: MediaServiceDeps
  readonly #models = new Map<string, RowModel>()

  constructor(deps: MediaServiceDeps) {
    this.settings = deps.settings
    this.#deps = deps
  }

  /**
   * Use the app's own model class for a table (its global scopes, soft deletes and connection
   * then apply when the package looks records up).
   *
   * @throws MediaError `media_invalid_collection` for a table not listed in `config/media.ts`
   * @example
   * media().register(Product)
   */
  register(model: ModelClassLike): void {
    const candidate: unknown = model
    if (typeof candidate !== 'function' || typeof model.table !== 'string')
      throw new MediaError('media_invalid_collection', {
        message: 'register() needs a model class.',
      })
    this.owner(model.table)
    this.#models.set(model.table, model as unknown as RowModel)
  }

  /**
   * The settings of a listed table.
   *
   * @throws MediaError `media_invalid_collection`
   * @example
   * media().owner('products').model // 'Product'
   */
  owner(table: string): MediaModelSettings {
    const found = Object.hasOwn(this.settings.models, table)
      ? this.settings.models[table]
      : undefined
    if (found === undefined)
      throw new MediaError('media_invalid_collection', {
        message: 'This table is not listed under models in config/media.ts.',
      })
    return found
  }

  /**
   * The settings of a collection.
   *
   * @throws MediaError `media_invalid_collection`
   * @example
   * media().collection('products', 'gallery').maxSize
   */
  collection(table: string, name: string): CollectionSettings {
    const owner = this.owner(table)
    const found = Object.hasOwn(owner.collections, name) ? owner.collections[name] : undefined
    if (found === undefined)
      throw new MediaError('media_invalid_collection', {
        message: 'This collection is not listed for the table in config/media.ts.',
      })
    return found
  }

  /**
   * The owner record by key, in the current tenant (`undefined` when missing, trashed, another
   * tenant's, or the key isn't one).
   *
   * @example
   * await media().record('products', '42')
   */
  async record(table: string, key: string | number): Promise<MutableRow | undefined> {
    this.owner(table)
    const value = keyOf(key)
    if (value === undefined) return undefined
    try {
      return await this.#owner(table).query().find(value)
    } catch (error) {
      // A key the engine can't compare with the table's key type (a UUID for an integer id).
      if (error instanceof Error && error.name === 'CastError') return undefined
      throw this.#failure(error)
    }
  }

  /**
   * Add a file to a record's collection. The file is checked against the collection's rules,
   * stripped of metadata, stored under a key of ours, and its conversions are queued.
   *
   * @throws MediaError `media_validation_failed` (the issues), `media_not_found` (no such
   *   record), `media_invalid_collection`, `media_tenant_required`, `media_unavailable`
   * @example
   * await media().add({ table: 'products', id: 42 }, 'gallery', { bytes, name: 'front.jpg' }, { customProperties: { alt: 'Front' } })
   */
  async add(
    owner: MediaOwner,
    collectionName: string,
    file: MediaFile,
    options: AddOptions = {},
  ): Promise<MediaItem> {
    const collection = this.collection(owner.table, collectionName)
    const issues = []
    const name = options.name === undefined ? undefined : checkName(options.name, 'name')
    if (name !== undefined && !name.ok) issues.push(name.issue)
    let properties: Properties = {}
    if (options.customProperties !== undefined) {
      const checked = checkProperties(options.customProperties)
      if (checked.ok) properties = checked.value
      else issues.push(...checked.issues)
    }
    const inspected = inspectFile(file.bytes, collection, this.settings.images)
    if (!inspected.ok) issues.push(...inspected.issues)
    if (issues.length > 0 || !inspected.ok) throw invalid(issues)
    const disk = this.#disk()
    const record = await this.record(owner.table, owner.id)
    if (record === undefined) throw new MediaError('media_not_found')
    const recordKey = String(record['id'])
    const media = mediaModel()
    if (!collection.single && collection.maxFiles !== null) {
      const count = await this.#guard(() =>
        media
          .query()
          .where('model_type', owner.table)
          .where('model_id', recordKey)
          .where('collection', collection.name)
          .where('status', 'ready')
          .count(),
      )
      if (count >= collection.maxFiles)
        throw invalid([issue(['file'], 'too_many_files', { max: collection.maxFiles }, 'file')])
    }
    const last = await this.#guard(() =>
      media
        .query()
        .where('model_type', owner.table)
        .where('model_id', recordKey)
        .where('collection', collection.name)
        .orderBy('order_column', 'desc')
        .first(),
    )
    const uuid = randomUUID()
    const fileName = sanitizeFileName(file.name)
    const stored = inspected.file
    const planned = this.#planned(collection, stored.mime, stored.width)
    const row = await this.#guard(() =>
      media.forceCreate({
        uuid,
        model_type: owner.table,
        model_id: recordKey,
        collection: collection.name,
        name: name?.ok === true ? name.value : baseName(fileName),
        file_name: fileName,
        mime_type: stored.mime,
        disk: this.settings.disk,
        storage_key: keyFor(uuid, ORIGINAL, stored.extension),
        size: stored.bytes.length,
        sha256: createHash('sha256').update(stored.bytes).digest('hex'),
        width: stored.width,
        height: stored.height,
        custom_properties: JSON.stringify(properties),
        conversions: JSON.stringify(planned),
        order_column: last === undefined ? 1 : Number(last['order_column']) + 1,
        status: 'pending',
      }),
    )
    try {
      await disk.put(keyFor(uuid, ORIGINAL, stored.extension), stored.bytes, {
        contentType: stored.mime,
        visibility: 'private',
      })
    } catch (error) {
      this.#log().warn('media: storing a file failed', describe(error))
      // The row stays pending; media:clean removes it (and any partial file).
      throw new MediaError('media_unavailable')
    }
    await this.#guard(() => set(row, { status: 'ready' }))
    if (collection.single) {
      const superseded = await this.#replaceOthers(
        owner.table,
        recordKey,
        collection.name,
        Number(row['id']),
      )
      // A newer upload became ready first: it wins, and this one goes (its file too).
      if (superseded) {
        await this.#remove(row).catch((error: unknown) => {
          this.#log().warn('media: removing a superseded item failed', describe(error))
        })
        return itemOf(row)
      }
    }
    if (Object.keys(planned).length > 0) await this.#queue(uuid)
    // Re-read: conversions made in the request (or by a sync queue) show in the answer.
    const fresh = await this.#row(uuid).catch(() => undefined)
    return itemOf(fresh ?? row)
  }

  /**
   * A record's ready media, in order (one collection, or all of the record's collections).
   *
   * @example
   * await media().list({ table: 'products', id: 42 }, 'gallery')
   */
  async list(owner: MediaOwner, collectionName?: string): Promise<MediaItem[]> {
    if (collectionName === undefined) this.owner(owner.table)
    else this.collection(owner.table, collectionName)
    const key = keyOf(owner.id)
    if (key === undefined) return []
    let query = mediaModel()
      .query()
      .where('model_type', owner.table)
      .where('model_id', String(key))
      .where('status', 'ready')
    if (collectionName !== undefined) query = query.where('collection', collectionName)
    const rows = await this.#guard(() =>
      query.orderBy('collection', 'asc').orderBy('order_column', 'asc').orderBy('id', 'asc').get(),
    )
    return rows.map(itemOf)
  }

  /**
   * A ready item by id, in the current tenant.
   *
   * @example
   * await media().find('5f0c…')
   */
  async find(uuid: string): Promise<MediaItem | undefined> {
    const row = await this.#row(uuid)
    return row === undefined ? undefined : itemOf(row)
  }

  /**
   * Rename an item or replace its custom properties.
   *
   * @throws MediaError `media_validation_failed`, `media_not_found`
   * @example
   * await media().update(photo.id, { customProperties: { alt: 'Side view' } })
   */
  async update(uuid: string, change: MediaChange): Promise<MediaItem> {
    const issues = []
    const values: Record<string, unknown> = {}
    if (change.name === undefined && change.customProperties === undefined)
      issues.push(issue([], 'nothing_to_change', {}, 'request'))
    if (change.name !== undefined) {
      const name = checkName(change.name, 'name')
      if (name.ok) values['name'] = name.value
      else issues.push(name.issue)
    }
    if (change.customProperties !== undefined) {
      const checked = checkProperties(change.customProperties)
      if (checked.ok) values['custom_properties'] = JSON.stringify(checked.value)
      else issues.push(...checked.issues)
    }
    if (issues.length > 0) throw invalid(issues)
    const row = await this.#row(uuid)
    if (row === undefined) throw new MediaError('media_not_found')
    await this.#guard(() => set(row, values))
    return itemOf(row)
  }

  /**
   * Put a collection in the given order. `ids` must be exactly the collection's ready items, each
   * once.
   *
   * @throws MediaError `media_validation_failed` (`invalid_order`)
   * @example
   * await media().reorder({ table: 'products', id: 42 }, 'gallery', [b.id, a.id])
   */
  async reorder(
    owner: MediaOwner,
    collectionName: string,
    ids: readonly string[],
  ): Promise<MediaItem[]> {
    const items = await this.list(owner, collectionName)
    const known = new Set(items.map((item) => item.id))
    const unique = new Set(ids)
    if (
      unique.size !== ids.length ||
      unique.size !== known.size ||
      !ids.every((id) => known.has(id))
    )
      throw invalid([issue(['ids'], 'invalid_order', {}, 'ids')])
    const media = mediaModel()
    await this.#guard(() =>
      media.transaction(async () => {
        const rows = await media
          .query()
          .whereIn('uuid', [...ids])
          .where('status', 'ready')
          .get()
        const byId = new Map(rows.map((row) => [String(row['uuid']), row]))
        for (const [index, id] of ids.entries()) {
          const row = byId.get(id)
          if (row !== undefined && Number(row['order_column']) !== index + 1)
            await set(row, { order_column: index + 1 })
        }
      }),
    )
    return this.list(owner, collectionName)
  }

  /**
   * Delete an item: its row is marked `deleting`, every file removed, then the row.
   *
   * @throws MediaError `media_not_found`; `media_unavailable` when the disk failed (the row stays
   *   `deleting`, hidden, for `media:clean`)
   * @example
   * await media().delete(photo.id)
   */
  async delete(uuid: string): Promise<void> {
    const row = await this.#row(uuid)
    if (row === undefined) throw new MediaError('media_not_found')
    await this.#remove(row)
  }

  /**
   * Delete a record's media (one collection, or all). Call it where the app deletes the record:
   * the framework has no model-deleted hook a package can use yet (RFC-0033 §11, gap 2).
   *
   * @example
   * await media().clear({ table: 'products', id: 42 })
   */
  async clear(owner: MediaOwner, collectionName?: string): Promise<number> {
    if (collectionName === undefined) this.owner(owner.table)
    else this.collection(owner.table, collectionName)
    const key = keyOf(owner.id)
    if (key === undefined) return 0
    let query = mediaModel().query().where('model_type', owner.table).where('model_id', String(key))
    if (collectionName !== undefined) query = query.where('collection', collectionName)
    const rows = await this.#guard(() => query.get())
    for (const row of rows) await this.#remove(row)
    return rows.length
  }

  /**
   * The bytes of an item or of one of its finished conversions.
   *
   * @throws MediaError `media_not_found` (no such item, or the conversion isn't `done`)
   * @example
   * const file = await media().read(photo, 'thumb')
   */
  async read(item: MediaItem, variant: string = ORIGINAL): Promise<MediaBytes> {
    const target = this.#variant(item, variant)
    if (target === undefined) throw new MediaError('media_not_found')
    try {
      const stream = await this.#disk().get(target.key)
      return { stream, mime: target.mime, size: target.size, fileName: target.fileName }
    } catch (error) {
      if (error instanceof FileNotFoundError) throw new MediaError('media_not_found')
      if (error instanceof MediaError) throw error
      this.#log().warn('media: reading a file failed', describe(error))
      throw new MediaError('media_unavailable')
    }
  }

  /**
   * A signed link to an item (or a finished conversion) that works without a session until it
   * expires: for `<img src>`, e-mails and downloads. The tenant is part of the signed URL.
   *
   * @throws MediaError `media_not_found` (the conversion isn't `done`), `media_validation_failed`
   *   (an expiry outside 30 s – 7 days)
   * @example
   * const { url } = await media().temporaryUrl(photo, { conversion: 'thumb' })
   */
  async temporaryUrl(
    item: MediaItem,
    options: { readonly conversion?: string; readonly expiresIn?: number } = {},
  ): Promise<MediaLink> {
    const variant = options.conversion ?? ORIGINAL
    if (this.#variant(item, variant) === undefined) throw new MediaError('media_not_found')
    const ttl = options.expiresIn ?? this.settings.urlTtlSeconds
    if (!Number.isInteger(ttl) || ttl < 30 || ttl > 7 * 24 * 3600)
      throw invalid([issue(['expiresIn'], 'invalid_type', {}, 'expiresIn')])
    const tenant = this.#tenant()
    const expiresAt = this.#deps.now() + ttl * 1000
    const path = `${this.settings.path}/signed/${item.id}/${variant}${tenant === undefined ? '' : `?tenant=${tenant}`}`
    const url = this.#deps.signer().sign(path, { purpose: LINK_PURPOSE, expiresAt })
    return { url, expiresAt }
  }

  /**
   * A `srcset` from an item's finished responsive widths (signed links), or `''` when none is
   * done yet.
   *
   * @example
   * `<img src="${thumb}" srcset="${await media().srcset(photo)}" sizes="100vw">`
   */
  async srcset(item: MediaItem, options: { readonly expiresIn?: number } = {}): Promise<string> {
    const entries = Object.entries(item.conversions)
      .filter(
        ([name, record]) =>
          name.startsWith(RESPONSIVE_PREFIX) &&
          record.state === 'done' &&
          record.width !== undefined,
      )
      .sort(([, a], [, b]) => (a.width ?? 0) - (b.width ?? 0))
    const parts: string[] = []
    for (const [name, record] of entries) {
      const link = await this.temporaryUrl(item, { conversion: name, ...options })
      parts.push(`${link.url} ${record.width}w`)
    }
    return parts.join(', ')
  }

  /**
   * Make an item's pending or failed conversions (the queued job's body; idempotent). Does
   * nothing for an item that is gone, not ready, or another tenant's.
   *
   * @example
   * await media().convert(photo.id)
   */
  async convert(uuid: string, signal?: AbortSignal): Promise<void> {
    const row = await this.#row(uuid)
    if (row === undefined) return
    const item = itemOf(row)
    const todo = Object.entries(item.conversions).filter(
      ([, record]) => record.state === 'pending' || record.state === 'failed',
    )
    if (todo.length === 0) return
    const driver = await this.#deps.driver()
    const next = Object.assign(
      Object.create(null) as Record<string, ConversionRecord>,
      item.conversions,
    )
    if (!driver.resizes) {
      for (const [name] of todo) next[name] = { state: 'skipped', reason: 'no_image_driver' }
      await this.#guard(() => set(row, { conversions: JSON.stringify(next) }))
      return
    }
    const disk = this.#disk()
    const original = await readCapped(
      await disk.get(originalKey(item)),
      this.settings.maxFileSize,
    ).catch((error: unknown) => {
      this.#log().warn('media: reading an original for conversion failed', describe(error))
      throw error instanceof TooLarge ? new MediaError('media_unavailable') : error
    })
    const made: string[] = []
    const started = performance.now()
    for (const [name] of todo) {
      signal?.throwIfAborted()
      if (performance.now() - started > CONVERSION_BUDGET_MS) {
        // Out of time: what is left is marked failed (a later convert() retries it) instead of the
        // queue retrying the whole job, so one slow file can't hold a worker three times over.
        this.#log().warn('media: conversions ran out of time', { conversion: name })
        next[name] = { state: 'failed', reason: 'conversion_failed' }
      } else {
        const result = await this.#convertOne(driver, disk, original, uuid, name, signal)
        next[name] = result.record
        if (result.key !== undefined) made.push(result.key)
      }
      // Progress is saved after every conversion, so a retry after a crash or timeout continues
      // instead of starting over. The item may have been deleted meanwhile: then the new files go.
      const current = await this.#row(uuid)
      if (current === undefined) {
        for (const key of made) await disk.delete(key).catch(() => undefined)
        return
      }
      await this.#guard(() => set(current, { conversions: JSON.stringify(next) }))
    }
  }

  /** Make and store one conversion; the record to save and the key written (if any). */
  async #convertOne(
    driver: ImageDriver,
    disk: StorageDisk,
    original: Uint8Array,
    uuid: string,
    name: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly record: ConversionRecord; readonly key?: string }> {
    const spec = this.#spec(name)
    if (spec === undefined) return { record: { state: 'skipped', reason: 'not_an_image' } }
    try {
      const out = await driver.convert(
        original,
        spec,
        { maxPixels: this.settings.images.maxPixels, timeoutSeconds: CONVERSION_TIMEOUT_SECONDS },
        signal,
      )
      const key = keyFor(uuid, name, spec.format === 'jpeg' ? 'jpg' : spec.format)
      await disk.put(key, out.bytes, { contentType: out.mime, visibility: 'private' })
      return {
        key,
        record: {
          state: 'done',
          mime: out.mime,
          width: out.width,
          height: out.height,
          size: out.bytes.length,
        },
      }
    } catch (error) {
      if (signal?.aborted === true) throw error
      this.#log().warn('media: a conversion failed', { conversion: name, ...describe(error) })
      return { record: { state: 'failed', reason: 'conversion_failed' } }
    }
  }

  /**
   * The media manager list: newest first, every record's media of the current tenant.
   *
   * @example
   * await media().browse({ model: 'products', limit: 50 })
   */
  async browse(options: {
    readonly model?: string
    readonly collection?: string
    readonly cursor?: number
    readonly limit: number
  }): Promise<MediaPage> {
    let query = mediaModel().query().where('status', 'ready')
    if (options.model !== undefined) query = query.where('model_type', options.model)
    if (options.collection !== undefined) query = query.where('collection', options.collection)
    if (options.cursor !== undefined) query = query.where('id', '<', options.cursor)
    const rows = await this.#guard(() =>
      query
        .orderBy('id', 'desc')
        .limit(options.limit + 1)
        .get(),
    )
    const page = rows.slice(0, options.limit)
    const last = page.at(-1)
    return {
      data: page.map(itemOf),
      nextCursor: rows.length > options.limit && last !== undefined ? String(last['id']) : null,
    }
  }

  /**
   * Finish interrupted work and remove orphans (RFC-0033 §9): `pending` rows older than
   * `olderThanMinutes`, `deleting` rows, and media whose record no longer exists. Runs in the
   * current tenant (the command enters it).
   *
   * @example
   * await media().clean({ olderThanMinutes: 60, dryRun: true })
   */
  async clean(options: {
    readonly olderThanMinutes: number
    readonly dryRun: boolean
  }): Promise<CleanReport> {
    // Fail closed: an unscoped media table in a tenancy app would make every other tenant's
    // media look orphaned from inside one tenant.
    if (this.#deps.tenancy && !mediaIsTenantScoped()) throw unscopedMedia()
    const media = mediaModel()
    const cutoff = this.#deps.now() - options.olderThanMinutes * 60_000
    let pending = 0
    let deleting = 0
    let orphans = 0
    let failed = 0
    const sweep = async (row: MutableRow): Promise<void> => {
      if (options.dryRun) return
      try {
        await this.#remove(row)
      } catch {
        failed++
      }
    }
    for (const status of ['pending', 'deleting'] as const) {
      let after = 0
      for (;;) {
        const rows = await this.#guard(() =>
          media
            .query()
            .where('status', status)
            .where('id', '>', after)
            .orderBy('id', 'asc')
            .limit(CLEAN_BATCH)
            .get(),
        )
        for (const row of rows) {
          after = Number(row['id'])
          if (status === 'pending') {
            const touched = timeOf(row['updated_at'])
            if (touched !== undefined && touched > cutoff) continue
            pending++
          } else deleting++
          await sweep(row)
        }
        if (rows.length < CLEAN_BATCH) break
      }
    }
    for (const table of Object.keys(this.settings.models)) {
      // The raw table, not a registered model class: an app's global scopes (published only, the
      // current user's rows) must never make a live record look gone and its media deleted.
      const owners = rowModel(table)
      const trashed = owners.info().columns.has('deleted_at')
      let after = 0
      for (;;) {
        const rows = await this.#guard(() =>
          media
            .query()
            .where('model_type', table)
            .where('status', 'ready')
            .where('id', '>', after)
            .orderBy('id', 'asc')
            .limit(CLEAN_BATCH)
            .get(),
        )
        if (rows.length === 0) break
        after = Number(rows.at(-1)?.['id'] ?? after)
        const keys = [
          ...new Set(
            rows.map((row) => keyOf(String(row['model_id']))).filter((key) => key !== undefined),
          ),
        ]
        const query = trashed ? owners.query().withTrashed() : owners.query()
        const found = await this.#guard(() => query.whereIn('id', keys).get())
        const alive = new Set(found.map((record) => String(record['id']).toLowerCase()))
        for (const row of rows)
          if (!alive.has(String(row['model_id']).toLowerCase())) {
            orphans++
            await sweep(row)
          }
        if (rows.length < CLEAN_BATCH) break
      }
    }
    return { pending, deleting, orphans, failed }
  }

  /** The conversions to plan for a new file: none for anything but a raster image. */
  #planned(collection: CollectionSettings, mime: string, width: number | null): Conversions {
    const planned = Object.create(null) as Record<string, ConversionRecord>
    if (formatOf(mime) === undefined || width === null) return planned
    for (const name of collection.conversions) planned[name] = { state: 'pending' }
    // Never enlarge: only widths below the original's.
    for (const responsive of collection.responsive)
      if (responsive < width) planned[`${RESPONSIVE_PREFIX}${responsive}`] = { state: 'pending' }
    return planned
  }

  /** The spec for a conversion name (configured, or a responsive width). */
  #spec(name: string): ConversionSpec | undefined {
    if (name.startsWith(RESPONSIVE_PREFIX)) {
      const width = Number(name.slice(RESPONSIVE_PREFIX.length))
      return Number.isInteger(width) && width > 0 ? { ...RESPONSIVE_SPEC, width } : undefined
    }
    return Object.hasOwn(this.settings.conversions, name)
      ? this.settings.conversions[name]
      : undefined
  }

  /** The key, type and size of a variant of an item, or `undefined` when it isn't served. */
  #variant(
    item: MediaItem,
    variant: string,
  ):
    | {
        readonly key: string
        readonly mime: string
        readonly size: number
        readonly fileName: string
      }
    | undefined {
    if (variant === ORIGINAL)
      return {
        key: originalKey(item),
        mime: item.mimeType,
        size: item.size,
        fileName: item.fileName,
      }
    if (!isConversionName(variant) || !Object.hasOwn(item.conversions, variant)) return undefined
    const record = item.conversions[variant]
    const spec = this.#spec(variant)
    if (record?.state !== 'done' || record.mime === undefined || spec === undefined)
      return undefined
    const extension = spec.format === 'jpeg' ? 'jpg' : spec.format
    return {
      key: keyFor(item.id, variant, extension),
      mime: record.mime,
      size: record.size ?? 0,
      fileName: `${baseName(item.fileName)}-${variant}.${extension}`,
    }
  }

  /**
   * Remove an item's files and row (claiming it first by status). Every file under the item's
   * own `media/<uuid>/` folder goes, whatever the row says about it: a conversion interrupted
   * after its file was written (still `pending`) or made under an older config leaves no file.
   */
  async #remove(row: MutableRow): Promise<void> {
    if (row['status'] !== 'deleting') await this.#guard(() => set(row, { status: 'deleting' }))
    const disk = this.#disk()
    const uuid = String(row['uuid'])
    try {
      // A uuid that isn't one (a hand-edited row) never names a path: its files are left alone.
      if (MEDIA_UUID.test(uuid))
        for (const key of await this.#keysOf(disk, row, uuid)) {
          await disk.delete(key).catch((error: unknown) => {
            if (!(error instanceof FileNotFoundError)) throw error
          })
        }
    } catch (error) {
      this.#log().warn('media: deleting files failed; media:clean will retry', describe(error))
      throw new MediaError('media_unavailable')
    }
    await this.#guard(() => row.delete())
  }

  /**
   * The keys to delete for an item: the derived original and every derivable conversion key
   * (named in the row or configured, in every output format), plus whatever the disk lists under
   * the item's folder. Listed names are rebuilt under `media/<uuid>/`, never used as given.
   */
  async #keysOf(disk: StorageDisk, row: MutableRow, uuid: string): Promise<string[]> {
    const keys = new Set([keyFor(uuid, ORIGINAL, extensionFor(String(row['mime_type'])))])
    const names = new Set([
      ...Object.keys(readConversions(row['conversions'])),
      ...Object.keys(this.settings.conversions),
    ])
    for (const name of names)
      for (const extension of OUTPUT_EXTENSIONS) keys.add(keyFor(uuid, name, extension))
    const prefix = `media/${uuid}/`
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const listed = await disk.list(prefix, {
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      })
      for (const file of listed.items) {
        const leaf = file.key.slice(file.key.lastIndexOf('/') + 1)
        if (SAFE_LEAF.test(leaf)) keys.add(`${prefix}${leaf}`)
      }
      cursor = listed.nextCursor
      if (cursor === undefined) break
    }
    return [...keys]
  }

  /**
   * In a single-file collection, once an item is ready: delete the older ready items, and say
   * whether a newer one is already ready (then the caller removes this one). The newest row
   * always wins, whatever order uploads finish in, and a concurrent upload's pending row is never
   * touched, so two uploads can neither both stay nor remove each other.
   */
  async #replaceOthers(
    table: string,
    key: string,
    collection: string,
    newId: number,
  ): Promise<boolean> {
    const rows = await this.#guard(() =>
      mediaModel()
        .query()
        .where('model_type', table)
        .where('model_id', key)
        .where('collection', collection)
        .where('status', 'ready')
        .get(),
    )
    let superseded = false
    for (const row of rows) {
      const id = Number(row['id'])
      if (id > newId) superseded = true
      if (id >= newId) continue
      try {
        await this.#remove(row)
      } catch (error) {
        // The new file is in place; a leftover is hidden (deleting) and media:clean removes it.
        this.#log().warn('media: removing a replaced item failed', describe(error))
      }
    }
    return superseded
  }

  async #queue(uuid: string): Promise<void> {
    const dispatch = this.#deps.dispatch
    try {
      if (dispatch === undefined) await this.convert(uuid)
      else await dispatch(uuid)
    } catch (error) {
      // The file is stored; conversions stay pending and a later run (or retry) makes them.
      this.#log().warn('media: conversions could not be started', describe(error))
    }
  }

  async #row(uuid: string): Promise<MutableRow | undefined> {
    if (!MEDIA_UUID.test(uuid)) return undefined
    const row = await this.#guard(() => mediaModel().query().where('uuid', uuid).first())
    return row !== undefined && row['status'] === 'ready' ? row : undefined
  }

  #owner(table: string): RowModel {
    let model = this.#models.get(table)
    if (model === undefined) {
      model = rowModel(table)
      this.#models.set(table, model)
    }
    return model
  }

  #tenant(): string | undefined {
    if (!this.#deps.tenancy) return undefined
    const tenant = currentTenant()
    if (tenant === undefined) throw new MediaError('media_tenant_required')
    return tenant
  }

  /** The disk files go to: the tenant's prefix of it when tenancy is on. */
  #disk(): StorageDisk {
    const tenant = this.#tenant()
    const storage = this.#deps.storage()
    return tenant === undefined
      ? storage.disk(this.settings.disk)
      : storage.forTenant(tenant, this.settings.disk)
  }

  #log(): Logger {
    return this.#deps.logger()
  }

  /** Run a database step, mapping the ORM's tenant refusal and unexpected failures. */
  async #guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work()
    } catch (error) {
      throw this.#failure(error)
    }
  }

  #failure(error: unknown): MediaError {
    if (error instanceof MediaError) return error
    if (isTenantRequired(error)) return new MediaError('media_tenant_required')
    this.#log().warn('media: a database step failed', describe(error))
    return new MediaError('media_unavailable')
  }
}

/**
 * The storage key of a variant: `media/<uuid>/<variant>.<ext>`, built only from our own values.
 *
 * @example
 * keyFor('5f0c…', 'thumb', 'webp') // 'media/5f0c…/thumb.webp'
 */
export function keyFor(uuid: string, variant: string, extension: string): string {
  return `media/${uuid}/${variant}.${extension}`
}

/** The original's key: the extension comes from the detected type, exactly as `add` wrote it. */
function originalKey(item: MediaItem): string {
  return keyFor(item.id, ORIGINAL, extensionFor(item.mimeType))
}

function unscopedMedia(): MediaError {
  return new MediaError('media_invalid_config', {
    message:
      'Tenancy is on, but the media table has no tenant column (it was migrated before teams were turned on).',
    hint: 'Add the tenant column to the media table in a migration (t.tenant()) and run node strut migrate.',
  })
}

function set(row: MutableRow, values: Readonly<Record<string, unknown>>): Promise<unknown> {
  Object.assign(row, values)
  return row.save()
}

/** A record key from a URL or app code: an integer id or a UUID, else `undefined`. */
export function keyOf(key: string | number): number | string | undefined {
  if (typeof key === 'number') return Number.isSafeInteger(key) && key > 0 ? key : undefined
  if (!RECORD_KEY.test(key)) return undefined
  return /^[0-9]+$/.test(key) ? Number(key) : key.toLowerCase()
}

/** A display name: trimmed, NFC, at most 255 characters, no hidden characters. */
function checkName(
  value: unknown,
  field: string,
):
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly issue: ReturnType<typeof issue> } {
  if (typeof value !== 'string')
    return { ok: false, issue: issue([field], 'invalid_type', {}, field) }
  const text = value.normalize('NFC').trim()
  if (text === '') return { ok: false, issue: issue([field], 'empty', {}, field) }
  if (text.length > MAX_NAME_LENGTH)
    return { ok: false, issue: issue([field], 'too_long', { max: MAX_NAME_LENGTH }, field) }
  if (hasHiddenCharacters(text, true))
    return { ok: false, issue: issue([field], 'invalid_characters', {}, field) }
  return { ok: true, value: text }
}

/** A file name without its extension (`front.view.jpg` → `front.view`). */
function baseName(fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  return base.slice(0, MAX_NAME_LENGTH)
}

export { unscopedMedia }
