/**
 * How a media row looks to callers: the public item (never the disk, the storage key or the
 * tenant) and the conversions column, parsed defensively.
 *
 * @module
 */
import { CONVERSION_NAME, RESPONSIVE_PREFIX } from './names.ts'
import type { MutableRow } from './orm.ts'
import { type Properties, readProperties } from './properties.ts'

/** A conversion's state. */
export type ConversionState = 'pending' | 'done' | 'failed' | 'skipped'

/**
 * One generated file, as the `conversions` column records it.
 *
 * @example
 * const thumb: ConversionRecord = { state: 'done', mime: 'image/webp', width: 200, height: 200, size: 6180 }
 */
export interface ConversionRecord {
  readonly state: ConversionState
  readonly mime?: string
  readonly width?: number
  readonly height?: number
  readonly size?: number
  /**
   * `skipped` and `failed` only: a code of ours (`no_image_driver`, `not_an_image`,
   * `conversion_failed`, or `not_queued` when the conversion job couldn't be dispatched).
   */
  readonly reason?: string
}

/** The conversions of one item, by name. */
export type Conversions = Readonly<Record<string, ConversionRecord>>

const STATES: ReadonlySet<string> = new Set(['pending', 'done', 'failed', 'skipped'])
const REASONS: ReadonlySet<string> = new Set([
  'no_image_driver',
  'conversion_failed',
  'not_an_image',
  'not_queued',
])
const MIMES: ReadonlySet<string> = new Set(['image/webp', 'image/jpeg', 'image/png'])

/**
 * Is `name` a conversion name (a configured one, or `responsive-<width>`)?
 *
 * @example
 * isConversionName('responsive-640') // true
 */
export function isConversionName(name: string): boolean {
  if (name.startsWith(RESPONSIVE_PREFIX)) return /^responsive-[1-9][0-9]{1,3}$/.test(name)
  return CONVERSION_NAME.test(name)
}

/**
 * Parse the stored conversions column. Unknown names, states and fields are dropped: the column
 * is written only by this package, and a hand-edited row must neither break a list nor point the
 * server at another file (keys are always derived, never read from here).
 *
 * @example
 * readConversions('{"thumb":{"state":"pending"}}') // { thumb: { state: 'pending' } }
 */
export function readConversions(stored: unknown): Conversions {
  if (typeof stored !== 'string' || stored === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(stored)
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const out = Object.create(null) as Record<string, ConversionRecord>
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!isConversionName(name) || typeof value !== 'object' || value === null) continue
    const record = value as Record<string, unknown>
    const state = record['state']
    if (typeof state !== 'string' || !STATES.has(state)) continue
    out[name] = {
      state: state as ConversionState,
      ...(typeof record['mime'] === 'string' && MIMES.has(record['mime'])
        ? { mime: record['mime'] }
        : {}),
      ...dimension(record, 'width'),
      ...dimension(record, 'height'),
      ...dimension(record, 'size'),
      ...(typeof record['reason'] === 'string' && REASONS.has(record['reason'])
        ? { reason: record['reason'] }
        : {}),
    }
  }
  return out
}

function dimension(
  record: Record<string, unknown>,
  key: 'width' | 'height' | 'size',
): Record<string, number> {
  const value = record[key]
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? { [key]: value }
    : {}
}

/**
 * A media item as callers see it.
 *
 * @example
 * item.conversions.thumb?.state // 'done'
 */
export interface MediaItem {
  /** The public id (a UUID). */
  readonly id: string
  /** The owner's table and key. */
  readonly model: string
  readonly record: string
  readonly collection: string
  readonly name: string
  readonly fileName: string
  /** The type detected from the bytes. */
  readonly mimeType: string
  readonly size: number
  readonly width: number | null
  readonly height: number | null
  readonly customProperties: Properties
  readonly order: number
  readonly conversions: Conversions
  readonly createdAt: string | null
  readonly updatedAt: string | null
}

/**
 * The item for a row.
 *
 * @example
 * const item = itemOf(row)
 */
export function itemOf(row: MutableRow): MediaItem {
  return {
    id: String(row['uuid']),
    model: String(row['model_type']),
    record: String(row['model_id']),
    collection: String(row['collection']),
    name: String(row['name']),
    fileName: String(row['file_name']),
    mimeType: String(row['mime_type']),
    size: Number(row['size']),
    width: nullableNumber(row['width']),
    height: nullableNumber(row['height']),
    customProperties: readProperties(row['custom_properties']),
    order: Number(row['order_column']),
    conversions: readConversions(row['conversions']),
    createdAt: isoOf(row['created_at']),
    updatedAt: isoOf(row['updated_at']),
  }
}

/**
 * The JSON an API answers for an item (snake_case, conversions reduced to name → state).
 *
 * @example
 * itemJson(item).file_name // 'photo.jpg'
 */
export function itemJson(item: MediaItem): Record<string, unknown> {
  const conversions = Object.create(null) as Record<string, ConversionState>
  for (const [name, record] of Object.entries(item.conversions)) conversions[name] = record.state
  return {
    id: item.id,
    model: item.model,
    record: item.record,
    collection: item.collection,
    name: item.name,
    file_name: item.fileName,
    mime_type: item.mimeType,
    size: item.size,
    width: item.width,
    height: item.height,
    custom_properties: item.customProperties,
    order: item.order,
    conversions,
    created_at: item.createdAt,
    updated_at: item.updatedAt,
  }
}

/**
 * An item in the media manager list for a reader who may not view its record: that it exists,
 * where and what type, but not its name, file name, custom properties or picture details
 * (RFC-0033 §8.1).
 *
 * @example
 * redactedItemJson(item).name // null
 */
export function redactedItemJson(item: MediaItem): Record<string, unknown> {
  return {
    id: item.id,
    model: item.model,
    record: item.record,
    collection: item.collection,
    name: null,
    file_name: null,
    mime_type: item.mimeType,
    size: item.size,
    custom_properties: null,
    created_at: item.createdAt,
    redacted: true,
  }
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** A timestamp as ISO text (the ORM hands `Date` objects; drivers may hand text). */
export function isoOf(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string' && value !== '') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

/** A timestamp as epoch milliseconds, or `undefined`. */
export function timeOf(value: unknown): number | undefined {
  const iso = isoOf(value)
  return iso === null ? undefined : Date.parse(iso)
}
