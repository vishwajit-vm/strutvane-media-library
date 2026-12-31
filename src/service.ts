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
import type { Logger, StorageDisk, ValidationIssue } from '@strutvane/framework/contracts'
import { currentTenant } from '@strutvane/framework/database'
import { describe, invalid, issue, isTenantRequired, MediaError } from './errors.ts'
import { type ImageDriver, OneAtATime } from './image/driver.ts'
import { formatOf } from './image/probe.ts'
import { checkType, extensionFor, type InspectedFile, inspectFile, SNIFF_BYTES } from './inspect.ts'
import { canonicalKey, lookupKey, typedKey } from './keys.ts'
import { MEDIA_UUID, ORIGINAL, RESPONSIVE_PREFIX } from './names.ts'
import {
  type ModelClassLike,
  type MutableRow,
  mediaIsTenantScoped,
  mediaModel,
  primaryKeyOf,
  rowModel,
} from './orm.ts'
import type { OwnerSource, Owners } from './owners.ts'
import { checkProperties, type Properties } from './properties.ts'
import {
  type CollectionSettings,
  type ConversionSpec,
  type MediaModelSettings,
  type MediaSettings,
  MIN_URL_TTL,
} from './settings.ts'
import { causedBy, meter, readCapped, SourceFailed, splitHead, TooLarge } from './streams.ts'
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

/** The most pages (of {@link WALK_PAGE} keys) one `media:clean --files` run walks. */
const MAX_WALK_PAGES = 200
const WALK_PAGE = 500

/** A key under `media/` as the disk lists it: the item's uuid and the file's name. */
const MEDIA_FILE = /^media\/([0-9a-f-]{36})\/([^/]+)$/

/**
 * The youngest a file may be for `media:clean --files` to remove it, whatever `--older-than`
 * says: an upload inside a caller's open transaction has files but no visible row yet.
 */
const FILES_MIN_AGE_MS = 60 * 60_000

/**
 * The conversion job's timeout, in seconds. The framework refuses to dispatch a job whose timeout
 * doesn't stay 5 s below its connection's `retryAfter` (default 90 s), so it is 80: a fresh app's
 * `database` or `redis` connection takes the job as configured (issue #14: a 300 s timeout made
 * every dispatch fail, and conversions stayed `pending`).
 */
export const CONVERSION_JOB_TIMEOUT_SECONDS = 80

/**
 * How long one job keeps starting conversions before the rest is marked failed: one more
 * conversion ({@link CONVERSION_TIMEOUT_SECONDS}) and saving its record still fit in the job's
 * timeout (40 s).
 */
export const CONVERSION_BUDGET_MS: number =
  (CONVERSION_JOB_TIMEOUT_SECONDS - CONVERSION_TIMEOUT_SECONDS - 10) * 1000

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
 * A file to add: its bytes, or a stream of them. A stream that isn't a raster image is written
 * to the disk as it is read (never held in memory); raster images are read whole, because they
 * are probed and stripped before storage.
 *
 * @example
 * const file: MediaFile = { bytes, name: 'photo.jpg' }
 * const large: MediaFile = { stream: upload.stream(), name: 'manual.pdf' }
 */
export type MediaFile =
  | {
      readonly bytes: Uint8Array
      /** The client's file name: shown and offered on download, never used in a storage key. */
      readonly name?: string
    }
  | {
      readonly stream: ReadableStream<Uint8Array>
      readonly name?: string
    }

/**
 * A listed table's record, loaded the app's way, with its source (class and policy).
 *
 * @example
 * const owned = await media().resolve('products', '42')
 * if (owned.status === 'found') await owned.source.may('view', user, owned.row)
 */
export type Resolved =
  /** The table is refused: no model catalog entry, or no class and no `plainRows`. */
  | { readonly status: 'refused' }
  /** No such record in the current tenant (missing, trashed, scoped out, or not a key). */
  | { readonly status: 'missing' }
  | {
      readonly status: 'found'
      readonly row: MutableRow
      /** The record's primary key in canonical text form (what `model_id` stores). */
      readonly key: string
      readonly source: OwnerSource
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
 * const report: CleanReport = { pending: 1, deleting: 0, orphans: 2, files: 0, failed: 0 }
 */
export interface CleanReport {
  readonly pending: number
  readonly deleting: number
  readonly orphans: number
  /** Item folders on the disk with no row at all (only counted with `files: true`). */
  readonly files: number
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
  /** Where each table's records come from, and which policy guards them. */
  readonly owners: Owners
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
  readonly #lane = new OneAtATime()

  constructor(deps: MediaServiceDeps) {
    this.settings = deps.settings
    this.#deps = deps
  }

  /**
   * Use the app's own model class for a table (its global scopes, soft deletes and connection
   * then apply when the package looks records up, and the policy of its name guards them). For
   * framework 0.5.8, which has no model catalog; **deprecated**: it goes once the catalog ships.
   * Call it in a provider's `register()` or `boot()` before the media provider boots.
   *
   * @throws MediaError `media_invalid_collection` (an unlisted table), `media_invalid_config`
   *   (after boot, or a class name other than `models.<table>.model`)
   * @example
   * media().register(Product)
   */
  register(model: ModelClassLike): void {
    this.#deps.owners.register(model)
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
   * Load a listed table's record the app's way (the model catalog's class, a registered class,
   * or a plain row by opt-in), in the current tenant.
   *
   * @throws MediaError `media_invalid_collection` (an unlisted table), `media_unavailable`
   * @example
   * const owned = await media().resolve('products', '42')
   */
  async resolve(table: string, key: string | number): Promise<Resolved> {
    this.owner(table)
    const source = await this.#guard(() => this.#deps.owners.source(table))
    if (source === undefined) return { status: 'refused' }
    const primary = primaryKeyOf(source.model)
    const value = lookupKey(key, primary.kind)
    if (value === undefined) return { status: 'missing' }
    let row: MutableRow | undefined
    try {
      row = await source.model.query().find(value)
    } catch (error) {
      // A key the engine can't compare with the table's key type (a UUID for an integer id).
      if (error instanceof Error && error.name === 'CastError') return { status: 'missing' }
      throw this.#failure(error)
    }
    if (row === undefined) return { status: 'missing' }
    const canonical = canonicalKey(row[primary.name], primary.kind)
    if (canonical === undefined) return { status: 'missing' }
    return { status: 'found', row, key: canonical, source }
  }

  /**
   * The owner record by key, in the current tenant (`undefined` when missing, trashed, scoped
   * out, another tenant's, the key isn't one, or the table is refused).
   *
   * @example
   * await media().record('products', '42')
   */
  async record(table: string, key: string | number): Promise<MutableRow | undefined> {
    const owned = await this.resolve(table, key)
    return owned.status === 'found' ? owned.row : undefined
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
    const issues: ValidationIssue[] = []
    const name = options.name === undefined ? undefined : checkName(options.name, 'name')
    if (name !== undefined && !name.ok) issues.push(name.issue)
    let properties: Properties = {}
    if (options.customProperties !== undefined) {
      const checked = checkProperties(options.customProperties)
      if (checked.ok) properties = checked.value
      else issues.push(...checked.issues)
    }
    const prepared = await this.#prepare(file, collection)
    if (!prepared.ok) issues.push(...prepared.issues)
    if (issues.length > 0 || !prepared.ok) {
      if (prepared.ok) await discard(prepared.file)
      throw invalid(issues)
    }
    const incoming = prepared.file
    let row: MutableRow
    let uuid: string
    let disk: StorageDisk
    let recordKey: string
    try {
      disk = this.#disk()
      const owned = await this.resolve(owner.table, owner.id)
      if (owned.status === 'refused')
        throw new MediaError('media_invalid_collection', {
          message: 'This table has no model to load its records with (see the boot warning).',
        })
      if (owned.status === 'missing') throw new MediaError('media_not_found')
      recordKey = owned.key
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
      uuid = randomUUID()
      const fileName = sanitizeFileName(file.name)
      const buffered = incoming.kind === 'buffer' ? incoming.file : undefined
      row = await this.#insertPending(disk, uuid, {
        uuid,
        model_type: owner.table,
        model_id: recordKey,
        collection: collection.name,
        name: name?.ok === true ? name.value : baseName(fileName),
        file_name: fileName,
        mime_type: incoming.mime,
        disk: this.settings.disk,
        storage_key: keyFor(uuid, ORIGINAL, incoming.extension),
        // A streamed file's size and hash are known once it is written (set with `ready`).
        size: buffered?.bytes.length ?? 0,
        sha256:
          buffered === undefined ? '' : createHash('sha256').update(buffered.bytes).digest('hex'),
        width: buffered?.width ?? null,
        height: buffered?.height ?? null,
        custom_properties: JSON.stringify(properties),
        conversions: JSON.stringify(
          buffered === undefined ? {} : this.#planned(collection, buffered.mime, buffered.width),
        ),
        order_column: last === undefined ? 1 : Number(last['order_column']) + 1,
        status: 'pending',
      })
    } catch (error) {
      await discard(incoming)
      throw error
    }
    const written = await this.#write(disk, row, uuid, incoming, collection.maxSize)
    await this.#guard(() => set(row, { status: 'ready', ...written }))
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
    if (Object.keys(readConversions(row['conversions'])).length > 0) await this.#queue(uuid)
    // Re-read: conversions made in the request (or by a sync queue) show in the answer.
    const fresh = await this.#row(uuid).catch(() => undefined)
    return itemOf(fresh ?? row)
  }

  /**
   * Run the file checks: a buffer is checked whole; a stream is sniffed from its first bytes,
   * then read whole only when it is a raster image (probed and stripped), else kept as a stream.
   */
  async #prepare(
    file: MediaFile,
    collection: CollectionSettings,
  ): Promise<
    | { readonly ok: true; readonly file: Incoming }
    | { readonly ok: false; readonly issues: readonly ValidationIssue[] }
  > {
    const images = this.settings.images
    const buffered = (bytes: Uint8Array) => {
      const inspected = inspectFile(bytes, collection, images)
      return inspected.ok
        ? {
            ok: true as const,
            file: {
              kind: 'buffer' as const,
              mime: inspected.file.mime,
              extension: inspected.file.extension,
              file: inspected.file,
            },
          }
        : inspected
    }
    if ('bytes' in file) return buffered(file.bytes)
    const incomplete = {
      ok: false as const,
      issues: [issue(['file'], 'file_corrupt', {}, 'file')],
    }
    let split: Awaited<ReturnType<typeof splitHead>>
    try {
      split = await splitHead(file.stream, SNIFF_BYTES)
    } catch {
      return incomplete
    }
    const { head, body } = split
    const type = checkType(head, collection, images)
    if (!type.ok || type.format === undefined) {
      if (type.ok)
        return {
          ok: true,
          file: { kind: 'stream', mime: type.mime, extension: extensionFor(type.mime), body },
        }
      await body.cancel().catch(() => undefined)
      return type
    }
    try {
      return buffered(await readCapped(body, collection.maxSize))
    } catch (error) {
      if (error instanceof TooLarge)
        return {
          ok: false,
          issues: [issue(['file'], 'file_too_large', { max: collection.maxSize }, 'file')],
        }
      // The sender went away mid-file: nothing was stored.
      return incomplete
    }
  }

  /**
   * Write the pending row in its own short transaction, so it is committed before any byte is
   * written and a crash leaves a row that knows the file (RFC-0033 §9). Inside the caller's
   * transaction framework 0.5.8 can't open a separate one (RFC-0033 §11): the row then joins it,
   * and if that transaction rolls back, the files written for the row are deleted with it.
   */
  async #insertPending(
    disk: StorageDisk,
    uuid: string,
    values: Readonly<Record<string, unknown>>,
  ): Promise<MutableRow> {
    const media = mediaModel()
    const connection = media.connection()
    if (!connection.inTransaction())
      return this.#guard(() => media.transaction(() => media.forceCreate(values)))
    const row = await this.#guard(() => media.forceCreate(values))
    await connection.afterCommit(() => undefined, {
      onRollback: async () => {
        for (const key of await this.#folderKeys(disk, uuid))
          await disk.delete(key).catch(() => undefined)
      },
    })
    return row
  }

  /**
   * Store the original: a buffer as is, a stream counted and hashed as it is written. A stream
   * over the limit is removed with its row (`file_too_large`); a disk failure leaves the row
   * pending for `media:clean` (`media_unavailable`).
   */
  async #write(
    disk: StorageDisk,
    row: MutableRow,
    uuid: string,
    incoming: Incoming,
    max: number,
  ): Promise<{ readonly size?: number; readonly sha256?: string }> {
    const key = keyFor(uuid, ORIGINAL, incoming.extension)
    const options = { contentType: incoming.mime, visibility: 'private' as const }
    if (incoming.kind === 'buffer') {
      try {
        await disk.put(key, incoming.file.bytes, options)
        return {}
      } catch (error) {
        return this.#writeFailed(error)
      }
    }
    const metered = meter(incoming.body, max)
    try {
      await disk.put(key, metered.stream, options)
      return metered.result()
    } catch (error) {
      const tooLarge = causedBy(error, TooLarge)
      if (!tooLarge && !causedBy(error, SourceFailed)) return this.#writeFailed(error)
      // The sender's fault (too much, or gone mid-file): the row and partial file go at once.
      await this.#remove(row).catch(() => undefined)
      this.#log().debug('media: an upload stream ended early or was too large')
      throw invalid([
        tooLarge
          ? issue(['file'], 'file_too_large', { max }, 'file')
          : issue(['file'], 'file_corrupt', {}, 'file'),
      ])
    }
  }

  #writeFailed(error: unknown): never {
    this.#log().warn('media: storing a file failed', describe(error))
    // The row stays pending; media:clean removes it (and any partial file).
    throw new MediaError('media_unavailable')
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
    const key = this.#storedKey(owner)
    if (key === undefined) return []
    let query = mediaModel()
      .query()
      .where('model_type', owner.table)
      .where('model_id', key)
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
    const key = this.#storedKey(owner)
    if (key === undefined) return 0
    let query = mediaModel().query().where('model_type', owner.table).where('model_id', key)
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
   *   (an expiry outside 30 s – `urlTtlMaxSeconds`, 24 h by default)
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
    if (!Number.isInteger(ttl) || ttl < MIN_URL_TTL || ttl > this.settings.urlTtlMaxSeconds)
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
  convert(uuid: string, signal?: AbortSignal): Promise<void> {
    // One item at a time per process, whoever asks: two 40 MP decodes never share its memory.
    return this.#lane.run(() => this.#convert(uuid, signal), signal)
  }

  async #convert(uuid: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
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
    /** Also walk `media/` on the disk for item folders with no row (`media:clean --files`). */
    readonly files?: boolean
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
      const primary = primaryKeyOf(owners)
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
        // Keys typed like the owner's primary key, so its index is used. A stored id that can't
        // be such a key is left alone: only a record proven gone makes media an orphan.
        const typed = new Map<string, number | string>()
        for (const row of rows) {
          const key = typedKey(String(row['model_id']), primary.kind)
          if (key !== undefined) typed.set(String(row['model_id']), key)
        }
        const query = trashed ? owners.query().withTrashed() : owners.query()
        const found =
          typed.size === 0
            ? []
            : await this.#guard(() =>
                query.whereIn(primary.name, [...new Set(typed.values())]).get(),
              )
        const alive = new Set(
          found.map((record) => canonicalKey(record[primary.name], primary.kind)),
        )
        // Fail closed: a record whose key can't be read back proves nothing; sweep no one.
        if (alive.has(undefined)) {
          if (rows.length < CLEAN_BATCH) break
          continue
        }
        for (const row of rows) {
          const stored = String(row['model_id'])
          if (!typed.has(stored) || alive.has(canonicalKey(stored, primary.kind))) continue
          orphans++
          await sweep(row)
        }
        if (rows.length < CLEAN_BATCH) break
      }
    }
    const files =
      options.files === true
        ? await this.#sweepFiles(
            Math.min(cutoff, this.#deps.now() - FILES_MIN_AGE_MS),
            options.dryRun,
          )
        : 0
    return { pending, deleting, orphans, files, failed }
  }

  /**
   * Remove item folders that no row knows (any status), in the current tenant's part of the
   * disk: what a crash between a caller's transaction and its commit can leave behind. Only
   * files older than the cutoff go, so an upload whose row isn't committed yet is never touched.
   * Keys are rebuilt as `media/<uuid>/<name>` from what the disk lists; nothing else is deleted.
   */
  async #sweepFiles(cutoff: number, dryRun: boolean): Promise<number> {
    const disk = this.#disk()
    let removed = 0
    let cursor: string | undefined
    for (let page = 0; ; page++) {
      if (page === MAX_WALK_PAGES) {
        this.#log().warn('media: the file sweep stopped at its page limit', {
          hint: 'Run node strut media:clean --files again to continue.',
        })
        break
      }
      let listed: Awaited<ReturnType<StorageDisk['list']>>
      try {
        listed = await disk.list('media/', {
          limit: WALK_PAGE,
          ...(cursor === undefined ? {} : { cursor }),
        })
      } catch (error) {
        // A disk that can't list (a file under media/ it refuses to name) stops the sweep only.
        this.#log().warn('media: listing the disk for the file sweep failed', describe(error))
        break
      }
      const folders = new Map<string, { keys: string[]; old: boolean }>()
      for (const file of listed.items) {
        const match = MEDIA_FILE.exec(file.key)
        const uuid = match?.[1]
        const leaf = match?.[2]
        if (uuid === undefined || leaf === undefined || !MEDIA_UUID.test(uuid)) continue
        if (!SAFE_LEAF.test(leaf)) continue
        const folder = folders.get(uuid) ?? { keys: [], old: true }
        const written = Date.parse(file.createdAt)
        folder.old &&= Number.isFinite(written) && written <= cutoff
        folder.keys.push(`media/${uuid}/${leaf}`)
        folders.set(uuid, folder)
      }
      if (folders.size > 0) {
        const known = await this.#guard(() =>
          mediaModel()
            .query()
            .whereIn('uuid', [...folders.keys()])
            .get(),
        )
        const tracked = new Set(known.map((row) => String(row['uuid'])))
        for (const [uuid, folder] of folders) {
          if (tracked.has(uuid) || !folder.old) continue
          removed++
          if (dryRun) continue
          for (const key of folder.keys)
            await disk.delete(key).catch((error: unknown) => {
              this.#log().warn('media: removing an untracked file failed', describe(error))
            })
        }
      }
      cursor = listed.nextCursor
      if (cursor === undefined) break
    }
    return removed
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
    const connection = mediaModel().connection()
    if (!connection.inTransaction()) return this.#purge(row)
    // Inside the caller's transaction: hide the item now (a rollback brings it back, files and
    // all) and delete its files and row only once that transaction has committed.
    if (row['status'] !== 'deleting') await this.#guard(() => set(row, { status: 'deleting' }))
    await connection.afterCommit(async () => {
      await this.#purge(row).catch((error: unknown) => {
        // The row stays deleting (hidden); media:clean finishes it.
        this.#log().warn('media: deleting an item after commit failed', describe(error))
      })
    })
  }

  /** Delete an item's files, then its row (claimed first by its `deleting` status). */
  async #purge(row: MutableRow): Promise<void> {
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
    for (const key of await this.#folderKeys(disk, uuid)) keys.add(key)
    return [...keys]
  }

  /**
   * Whatever the disk lists under an item's own folder, each name rebuilt under
   * `media/<uuid>/` (never used as given). Nothing for a uuid that isn't one.
   */
  async #folderKeys(disk: StorageDisk, uuid: string): Promise<string[]> {
    if (!MEDIA_UUID.test(uuid)) return []
    const prefix = `media/${uuid}/`
    const keys: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const listed = await disk.list(prefix, {
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      })
      for (const file of listed.items) {
        const leaf = file.key.slice(file.key.lastIndexOf('/') + 1)
        if (SAFE_LEAF.test(leaf)) keys.push(`${prefix}${leaf}`)
      }
      cursor = listed.nextCursor
      if (cursor === undefined) break
    }
    return keys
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

  /**
   * Start an item's conversions: on the queue, or in the request when there is no queue or the
   * driver can't resize (then they are only recorded as `skipped`: no decode, so no job is
   * needed, and the answer never says `pending` for work no worker would do).
   */
  async #queue(uuid: string): Promise<void> {
    const dispatch = this.#deps.dispatch
    try {
      if (dispatch === undefined || !(await this.#resizes())) await this.convert(uuid)
      else await dispatch(uuid)
    } catch (error) {
      // The file is stored. Its conversions are marked failed (not left pending for a job that
      // was never queued); convert() makes them once the queue is fixed.
      this.#log().warn('media: conversions could not be started', {
        ...describe(error),
        hint: `Check the queue connection of config/media.ts in config/queue.ts: it must exist, and its retryAfter must be above ${CONVERSION_JOB_TIMEOUT_SECONDS + 5} s (the conversion job's timeout is ${CONVERSION_JOB_TIMEOUT_SECONDS} s).`,
      })
      await this.#markNotQueued(uuid).catch((reason: unknown) => {
        this.#log().warn('media: marking conversions as not queued failed', describe(reason))
      })
    }
  }

  /** Can the driver resize? `true` when it fails to load: the queued job then fails visibly. */
  async #resizes(): Promise<boolean> {
    return this.#deps.driver().then(
      (driver) => driver.resizes,
      () => true,
    )
  }

  /** Mark an item's pending conversions failed (`not_queued`). */
  async #markNotQueued(uuid: string): Promise<void> {
    const row = await this.#row(uuid)
    if (row === undefined) return
    const next = Object.assign(
      Object.create(null) as Record<string, ConversionRecord>,
      readConversions(row['conversions']),
    )
    let changed = false
    for (const [name, record] of Object.entries(next))
      if (record.state === 'pending') {
        next[name] = { state: 'failed', reason: 'not_queued' }
        changed = true
      }
    if (changed) await this.#guard(() => set(row, { conversions: JSON.stringify(next) }))
  }

  async #row(uuid: string): Promise<MutableRow | undefined> {
    if (!MEDIA_UUID.test(uuid)) return undefined
    const row = await this.#guard(() => mediaModel().query().where('uuid', uuid).first())
    return row !== undefined && row['status'] === 'ready' ? row : undefined
  }

  /** The `model_id` an owner's media is stored under (the key canonical for its table's type). */
  #storedKey(owner: MediaOwner): string | undefined {
    const kind = primaryKeyOf(rowModel(owner.table)).kind
    return canonicalKey(lookupKey(owner.id, kind), kind)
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

/** A checked file on its way to the disk: bytes in memory, or a stream written as it is read. */
type Incoming =
  | {
      readonly kind: 'buffer'
      readonly mime: string
      readonly extension: string
      readonly file: InspectedFile
    }
  | {
      readonly kind: 'stream'
      readonly mime: string
      readonly extension: string
      readonly body: ReadableStream<Uint8Array>
    }

/** Let go of a stream that won't be written (a refused upload): the source stops reading. */
async function discard(incoming: Incoming): Promise<void> {
  if (incoming.kind === 'stream') await incoming.body.cancel().catch(() => undefined)
}

export { keyOf } from './keys.ts'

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
