/**
 * The media API's handlers (RFC-0033 §8). Every route:
 *
 * 1. needs a signed-in user (401), except `/signed/…`, which needs a valid signature (403);
 * 2. in a tenancy app needs a current tenant (403), checked before anything that could tell
 *    listed tables or existing records apart;
 * 3. answers the **same 404** for an unlisted table or collection, a malformed id, a missing,
 *    trashed or foreign record, a record the caller may not `view`, and a media id that is
 *    missing, foreign or not ready;
 * 4. checks the record's `update` (403) before reading a request body (an upload is parsed only
 *    for a caller who may store it).
 *
 * Unexpected failures are logged by error name and code only and answer `503 media_unavailable`.
 *
 * @module
 */
import {
  type AuthUser,
  type HttpContext,
  type PolicyRegistry,
  parseMultipart,
  type UrlSigner,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import { currentTenant, runWithTenant } from '@strutvane/framework/database'
import { describe, invalid, isMediaError, issue, isTenantRequired, MediaError } from '../errors.ts'
import { COLLECTION_NAME, TABLE_NAME } from '../names.ts'
import type { MutableRow } from '../orm.ts'
import type { OwnerSource } from '../owners.ts'
import { mayBrowse } from '../policy.ts'
import { LINK_PURPOSE, type MediaService } from '../service.ts'
import { isPlainObject } from '../settings.ts'
import { itemJson, type MediaItem, redactedItemJson } from '../view.ts'
import {
  isMediaId,
  parseBrowseQuery,
  parseCollectionQuery,
  parseNoQuery,
  parseSignedQuery,
  parseVariantQuery,
} from './query.ts'
import { fileResponse, json, problem, problemFrom } from './respond.ts'

/** What the handlers need. */
export interface HandlerOptions {
  readonly service: MediaService
  /** The app's policy registry, resolved per request. */
  readonly policies: () => PolicyRegistry
  readonly signer: () => UrlSigner
  readonly now: () => number
  readonly logger: Logger
  /** The app uses tenancy: every route but `/signed` then needs a current tenant. */
  readonly tenancy: boolean
}

/** One function per route. */
export interface MediaHandlers {
  browse(ctx: HttpContext): Promise<Response>
  recordMedia(ctx: HttpContext): Promise<Response>
  upload(ctx: HttpContext): Promise<Response>
  reorder(ctx: HttpContext): Promise<Response>
  show(ctx: HttpContext): Promise<Response>
  update(ctx: HttpContext): Promise<Response>
  destroy(ctx: HttpContext): Promise<Response>
  file(ctx: HttpContext): Promise<Response>
  link(ctx: HttpContext): Promise<Response>
  signed(ctx: HttpContext): Promise<Response>
}

/** A record the caller may view, with its canonical key and its source (class and policy). */
interface Visible {
  readonly row: MutableRow
  readonly key: string
  readonly source: OwnerSource
}

/** Form fields an upload may carry besides the file. */
const UPLOAD_FIELDS: readonly string[] = ['name', 'custom_properties']
/** The most form fields read from an upload (the known ones plus a few to report as unknown). */
const MAX_FORM_FIELDS = 10
/** The largest JSON text accepted in the `custom_properties` form field. */
const MAX_FIELD_BYTES = 16 * 1024
/** The most ids one reorder takes. */
const MAX_ORDER_IDS = 10_000

/**
 * Build the handlers.
 *
 * @example
 * const handlers = createHandlers({ service, policies, signer, now, logger, tenancy: false })
 */
export function createHandlers(options: HandlerOptions): MediaHandlers {
  const { service } = options

  const fail = (error: unknown): Response => {
    if (isMediaError(error)) return problemFrom(error)
    if (isTenantRequired(error)) return problem('media_tenant_required')
    if (isRequestError(error)) throw error
    options.logger.warn('media: a request failed', describe(error))
    return problem('media_unavailable')
  }

  const serve = async (
    ctx: HttpContext,
    work: (user: AuthUser, registry: PolicyRegistry) => Promise<Response>,
  ): Promise<Response> => {
    try {
      if (ctx.user === null) return problem('media_unauthenticated')
      if (options.tenancy && currentTenant() === undefined) return problem('media_tenant_required')
      return await work(ctx.user, options.policies())
    } catch (error) {
      return fail(error)
    }
  }

  /** The record a table and key name, if the caller may view it (`undefined` otherwise). */
  const viewable = async (
    table: string,
    id: string,
    user: AuthUser,
  ): Promise<Visible | undefined> => {
    if (!TABLE_NAME.test(table) || !Object.hasOwn(service.settings.models, table)) return undefined
    const owned = await service.resolve(table, id)
    if (owned.status !== 'found' || !(await owned.source.may('view', user, owned.row)))
      return undefined
    return { row: owned.row, key: owned.key, source: owned.source }
  }

  /** The record in the URL, if the caller may view it; otherwise the same 404. */
  const visibleRecord = async (table: string, id: string, user: AuthUser): Promise<Visible> => {
    const visible = await viewable(table, id, user)
    if (visible === undefined) throw new MediaError('media_not_found')
    return visible
  }

  /** The item in the URL and its record, if the caller may view the record; otherwise 404. */
  const visibleItem = async (
    ctx: HttpContext,
    user: AuthUser,
  ): Promise<Visible & { readonly item: MediaItem }> => {
    const id = ctx.param('media')
    const item = isMediaId(id) ? await service.find(id) : undefined
    if (item === undefined) throw new MediaError('media_not_found')
    const record = await visibleRecord(item.model, item.record, user)
    // The record found must be the one the item belongs to (never a neighbour an engine's loose
    // comparison matched), or it is the same 404.
    if (record.key !== item.record) throw new MediaError('media_not_found')
    return { item, ...record }
  }

  const mustUpdate = async (visible: Visible, user: AuthUser): Promise<void> => {
    if (!(await visible.source.may('update', user, visible.row)))
      throw new MediaError('media_forbidden')
  }

  const collectionOf = (table: string, name: string): string => {
    if (!COLLECTION_NAME.test(name) || !Object.hasOwn(service.owner(table).collections, name))
      throw new MediaError('media_not_found')
    return name
  }

  return {
    browse: (ctx) =>
      serve(ctx, async (user, registry) => {
        // Authorize first: a caller who may not browse learns nothing from the query checks
        // (not even which tables are listed in config/media.ts).
        if (!(await mayBrowse(registry, user))) return problem('media_forbidden')
        const query = parseBrowseQuery(ctx.query)
        if (query.model !== undefined && !Object.hasOwn(service.settings.models, query.model))
          throw new MediaError('media_invalid_query', {
            message: 'Invalid query: model must be a table listed in config/media.ts.',
          })
        const page = await service.browse({
          ...(query.model === undefined ? {} : { model: query.model }),
          ...(query.collection === undefined ? {} : { collection: query.collection }),
          ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
          limit: query.limit,
        })
        // The list shows that media exists; names, file names and properties only where the
        // reader may view the record itself (one check per record, not per item).
        const verdicts = new Map<string, Promise<boolean>>()
        const data = []
        for (const item of page.data) {
          const id = `${item.model}\u0000${item.record}`
          let verdict = verdicts.get(id)
          if (verdict === undefined) {
            verdict = viewable(item.model, item.record, user).then((v) => v !== undefined)
            verdicts.set(id, verdict)
          }
          data.push(
            (await verdict) ? { ...itemJson(item), redacted: false } : redactedItemJson(item),
          )
        }
        return json(200, { data, next_cursor: page.nextCursor })
      }),

    recordMedia: (ctx) =>
      serve(ctx, async (user) => {
        const collection = parseCollectionQuery(ctx.query)
        const table = ctx.param('table')
        const { key } = await visibleRecord(table, ctx.param('id'), user)
        if (collection !== undefined) collectionOf(table, collection)
        const items = await service.list({ table, id: key }, collection)
        return json(200, { data: items.map(itemJson) })
      }),

    upload: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const table = ctx.param('table')
        const visible = await visibleRecord(table, ctx.param('id'), user)
        const collection = service.collection(table, collectionOf(table, ctx.param('collection')))
        await mustUpdate(visible, user)
        const form = await parseMultipart(ctx.request, {
          maxFileSize: collection.maxSize,
          maxTotalSize: collection.maxSize,
          maxFiles: 1,
          fileFields: ['file'],
          // Room for a few unexpected fields, so they are reported as issues instead of a 413.
          maxFields: MAX_FORM_FIELDS,
          maxFieldSize: MAX_FIELD_BYTES,
          maxParts: MAX_FORM_FIELDS + 2,
          idleTimeoutMs: 30_000,
          totalTimeoutMs: 120_000,
        })
        try {
          const issues = []
          for (const [field, values] of Object.entries(form.fields)) {
            if (!UPLOAD_FIELDS.includes(field)) issues.push(issue([], 'unknown_key', {}, 'field'))
            else if (values.length !== 1) issues.push(issue([field], 'invalid_type', {}, field))
          }
          const file = form.file('file')
          if (file === undefined) issues.push(issue(['file'], 'file_required', {}, 'file'))
          let properties: unknown
          const rawProperties = form.fields['custom_properties']?.[0]
          if (rawProperties !== undefined) {
            try {
              properties = JSON.parse(rawProperties)
            } catch {
              issues.push(issue(['custom_properties'], 'invalid_json', {}, 'custom_properties'))
            }
          }
          if (issues.length > 0 || file === undefined) throw invalid(issues)
          const name = form.fields['name']?.[0]
          // Streamed: only a raster image (probed and stripped) is read into memory.
          const item = await service.add(
            { table, id: visible.key },
            collection.name,
            { stream: file.stream(), name: file.clientName },
            {
              ...(name === undefined ? {} : { name }),
              ...(properties === undefined ? {} : { customProperties: properties }),
            },
          )
          return json(201, { data: itemJson(item) })
        } finally {
          await form.cleanup()
        }
      }),

    reorder: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const table = ctx.param('table')
        const visible = await visibleRecord(table, ctx.param('id'), user)
        const collection = collectionOf(table, ctx.param('collection'))
        await mustUpdate(visible, user)
        const body: unknown = await ctx.body()
        const ids = orderBody(body)
        const items = await service.reorder({ table, id: visible.key }, collection, ids)
        return json(200, { data: items.map(itemJson) })
      }),

    show: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const { item } = await visibleItem(ctx, user)
        return json(200, { data: itemJson(item) })
      }),

    update: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const visible = await visibleItem(ctx, user)
        const { item } = visible
        await mustUpdate(visible, user)
        const body: unknown = await ctx.body()
        const change = changeBody(body)
        const updated = await service.update(item.id, change)
        return json(200, { data: itemJson(updated) })
      }),

    destroy: (ctx) =>
      serve(ctx, async (user) => {
        parseNoQuery(ctx.query)
        const visible = await visibleItem(ctx, user)
        const { item } = visible
        await mustUpdate(visible, user)
        await service.delete(item.id)
        return json(204, null)
      }),

    file: (ctx) =>
      serve(ctx, async (user) => {
        const variant = parseVariantQuery(ctx.query)
        const { item } = await visibleItem(ctx, user)
        return fileResponse(await service.read(item, variant), 'private, no-store')
      }),

    link: (ctx) =>
      serve(ctx, async (user) => {
        const variant = parseVariantQuery(ctx.query)
        const { item } = await visibleItem(ctx, user)
        const link = await service.temporaryUrl(item, { conversion: variant })
        return json(200, { url: link.url, expires_at: new Date(link.expiresAt).toISOString() })
      }),

    async signed(ctx) {
      try {
        const now = options.now()
        const url = new URL(ctx.request.url)
        let tenant: string | undefined
        let expires: number
        try {
          ;({ tenant, expires } = parseSignedQuery(url.searchParams, options.tenancy))
        } catch {
          return problem('media_link_invalid')
        }
        const verdict = options.signer().verifySync(url, { purpose: LINK_PURPOSE, now })
        const id = ctx.param('media')
        const variant = ctx.param('variant')
        if (verdict !== 'valid' || !isMediaId(id)) return problem('media_link_invalid')
        const serveIt = async (): Promise<Response> => {
          const item = await service.find(id)
          if (item === undefined) return problem('media_not_found')
          const seconds = Math.max(0, Math.floor(expires - now / 1000))
          return fileResponse(await service.read(item, variant), `private, max-age=${seconds}`)
        }
        return await (tenant === undefined ? serveIt() : runWithTenant(tenant, serveIt))
      } catch (error) {
        return fail(error)
      }
    },
  }
}

/** `{ ids: [uuid…] }`, nothing else. */
function orderBody(body: unknown): string[] {
  if (!isPlainObject(body)) throw invalid([issue([], 'invalid_json', {}, 'body')])
  const issues = []
  for (const key of Object.keys(body))
    if (key !== 'ids') issues.push(issue([], 'unknown_key', {}, 'field'))
  const ids = body['ids']
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_ORDER_IDS ||
    !ids.every((id) => typeof id === 'string' && isMediaId(id))
  )
    issues.push(issue(['ids'], 'invalid_order', {}, 'ids'))
  if (issues.length > 0) throw invalid(issues)
  return ids as string[]
}

/** `{ name?, custom_properties? }`, nothing else. */
function changeBody(body: unknown): { name?: string; customProperties?: unknown } {
  if (!isPlainObject(body)) throw invalid([issue([], 'invalid_json', {}, 'body')])
  const issues = []
  for (const key of Object.keys(body))
    if (key !== 'name' && key !== 'custom_properties')
      issues.push(issue([], 'unknown_key', {}, 'field'))
  if (issues.length > 0) throw invalid(issues)
  const name = body['name']
  if (name !== undefined && typeof name !== 'string')
    throw invalid([issue(['name'], 'invalid_type', {}, 'name')])
  return {
    ...(name === undefined ? {} : { name }),
    ...(body['custom_properties'] === undefined
      ? {}
      : { customProperties: body['custom_properties'] }),
  }
}

/** A framework request error (413, 415, a malformed body): it keeps the framework's problem. */
function isRequestError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const status = (error as { readonly status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}
