/**
 * Strict query-string parsing for the media API: unknown or repeated parameters and values
 * outside their documented shape are `400 media_invalid_query`, never ignored.
 *
 * @module
 */
import { MediaError } from '../errors.ts'
import { COLLECTION_NAME, MEDIA_UUID, TABLE_NAME } from '../names.ts'
import { isConversionName } from '../view.ts'

/** The default and largest manager page. */
export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100

/**
 * The manager list's query.
 *
 * @example
 * const query: BrowseQuery = { model: 'products', collection: undefined, cursor: undefined, limit: 50 }
 */
export interface BrowseQuery {
  readonly model: string | undefined
  readonly collection: string | undefined
  readonly cursor: number | undefined
  readonly limit: number
}

/**
 * `?model=&collection=&cursor=&limit=`.
 *
 * @example
 * parseBrowseQuery(new URLSearchParams('limit=20'))
 */
export function parseBrowseQuery(params: URLSearchParams): BrowseQuery {
  const values = single(params, ['model', 'collection', 'cursor', 'limit'])
  const model = values.get('model')
  if (model !== undefined && !TABLE_NAME.test(model)) bad('model must be a table name')
  const collection = values.get('collection')
  if (collection !== undefined && !COLLECTION_NAME.test(collection))
    bad('collection must be a collection name')
  const cursor = values.get('cursor')
  if (cursor !== undefined && !/^[1-9][0-9]{0,14}$/.test(cursor))
    bad('cursor must be the next_cursor of a previous page')
  const limit = values.get('limit')
  if (limit !== undefined && (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > MAX_PAGE_SIZE))
    bad(`limit must be a whole number from 1 to ${MAX_PAGE_SIZE}`)
  return {
    model,
    collection,
    cursor: cursor === undefined ? undefined : Number(cursor),
    limit: limit === undefined ? DEFAULT_PAGE_SIZE : Number(limit),
  }
}

/**
 * `?collection=` (optional).
 *
 * @example
 * parseCollectionQuery(new URLSearchParams('collection=gallery')) // 'gallery'
 */
export function parseCollectionQuery(params: URLSearchParams): string | undefined {
  const collection = single(params, ['collection']).get('collection')
  if (collection !== undefined && !COLLECTION_NAME.test(collection))
    bad('collection must be a collection name')
  return collection
}

/**
 * `?conversion=` (optional): `original` when absent.
 *
 * @example
 * parseVariantQuery(new URLSearchParams('conversion=thumb')) // 'thumb'
 */
export function parseVariantQuery(params: URLSearchParams): string {
  const conversion = single(params, ['conversion']).get('conversion')
  if (conversion === undefined) return 'original'
  if (!isConversionName(conversion)) bad('conversion must be a conversion name')
  return conversion
}

/**
 * The signed link's query: `tenant` (tenancy apps only), `expires`, `signature`.
 *
 * @example
 * parseSignedQuery(url.searchParams, true).tenant
 */
export function parseSignedQuery(
  params: URLSearchParams,
  tenancy: boolean,
): { readonly tenant: string | undefined; readonly expires: number } {
  const values = single(
    params,
    tenancy ? ['tenant', 'expires', 'signature'] : ['expires', 'signature'],
  )
  const tenant = values.get('tenant')
  const expires = values.get('expires')
  if (
    values.get('signature') === undefined ||
    expires === undefined ||
    !/^[1-9][0-9]{0,12}$/.test(expires) ||
    (tenancy &&
      (tenant === undefined ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(tenant)))
  )
    throw new MediaError('media_link_invalid')
  return { tenant, expires: Number(expires) }
}

/**
 * A routes takes no query string.
 *
 * @example
 * parseNoQuery(ctx.query)
 */
export function parseNoQuery(params: URLSearchParams): void {
  single(params, [])
}

/** Is `value` a media id? */
export function isMediaId(value: string): boolean {
  return MEDIA_UUID.test(value)
}

function single(params: URLSearchParams, allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>()
  for (const [name, value] of params) {
    if (!allowed.includes(name))
      bad(
        allowed.length === 0
          ? 'this route takes no query parameters'
          : `unknown parameter (allowed: ${allowed.join(', ')})`,
      )
    if (values.has(name)) bad('each parameter may be given once')
    values.set(name, value)
  }
  return values
}

function bad(message: string): never {
  throw new MediaError('media_invalid_query', { message: `Invalid query: ${message}.` })
}
