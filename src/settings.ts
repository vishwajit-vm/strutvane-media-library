/**
 * `config/media.ts`, validated once at boot.
 *
 * Unknown keys are refused (a typo such as `collection` for `collections` must not silently accept
 * every file type), and so is every value outside its documented shape: a wrong media setup is a
 * boot error that names the setting, never a quiet hole.
 *
 * @module
 */
import { parseBytes } from '@strutvane/framework'
import { MediaError } from './errors.ts'
import {
  COLLECTION_NAME,
  CONVERSION_NAME,
  isInternalTable,
  MEDIA_TABLE,
  MODEL_NAME,
  modelNameFor,
  ORIGINAL,
  RESPONSIVE_PREFIX,
  TABLE_NAME,
} from './names.ts'

/** The config key (`config/media.ts`). */
export const CONFIG_KEY = 'media'

/** The default API path. Its last segment starts with `_` so it never meets a resource route. */
export const DEFAULT_PATH = '/api/_media'

/** The default per-file limit, and the hard cap (the bytes of one file are held in memory). */
export const DEFAULT_MAX_FILE_SIZE: number = 10 * 1024 * 1024
export const MAX_FILE_SIZE: number = 50 * 1024 * 1024

/** The default image limits (decompression-bomb guard, RFC-0033 §5.2). */
export const DEFAULT_MAX_PIXELS = 40_000_000
export const DEFAULT_MAX_DIMENSION = 12_000

/** The default frame limit of an animated image. */
export const DEFAULT_MAX_FRAMES = 300

/** The most pixels all frames of an animation may hold together (frames × width × height). */
export const ANIMATION_PIXEL_BUDGET = 1_000_000_000

/** Signed link lifetimes: default, shortest, default longest and hard longest (seconds). */
export const DEFAULT_URL_TTL = 300
export const MIN_URL_TTL = 30
export const DEFAULT_URL_TTL_MAX: number = 24 * 3600
export const MAX_URL_TTL: number = 7 * 24 * 3600

/** The responsive widths `responsive: true` makes. */
export const DEFAULT_RESPONSIVE_WIDTHS: readonly number[] = Object.freeze([
  320, 640, 960, 1280, 1920,
])

/** The types a collection accepts when it names none: the four web raster formats. */
export const DEFAULT_ACCEPT: readonly string[] = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
])

/** The largest side of a conversion. */
export const MAX_CONVERSION_SIDE = 4000

/**
 * One conversion, resolved.
 *
 * @example
 * const thumb: ConversionSpec = { width: 200, height: 200, fit: 'cover', format: 'webp', quality: 80 }
 */
export interface ConversionSpec {
  readonly width?: number
  readonly height?: number
  /** `cover` crops to fill, `contain` letterboxes, `inside` keeps the aspect ratio within the box. */
  readonly fit: 'cover' | 'contain' | 'inside'
  readonly format: 'webp' | 'jpeg' | 'png'
  readonly quality: number
}

/**
 * One collection of a table, resolved.
 *
 * @example
 * const gallery: CollectionSettings = { name: 'gallery', accept: ['image/*'], maxSize: 8_388_608, single: false, maxFiles: null, conversions: ['thumb'], responsive: [320, 640] }
 */
export interface CollectionSettings {
  readonly name: string
  /** Detected MIME types allowed (`image/*` wildcards; never matching SVG or HTML). */
  readonly accept: readonly string[]
  readonly maxSize: number
  /** Adding replaces the current item. */
  readonly single: boolean
  readonly maxFiles: number | null
  readonly conversions: readonly string[]
  readonly responsive: readonly number[]
}

/**
 * One owner table, resolved.
 *
 * @example
 * const products: MediaModelSettings = { table: 'products', model: 'Product', modelConfigured: false, plainRows: false, collections: {} }
 */
export interface MediaModelSettings {
  readonly table: string
  /** The policy (model class) name for the table's records. */
  readonly model: string
  /** `model` was set in `config/media.ts` (then it must match the class the app's catalog names). */
  readonly modelConfigured: boolean
  /**
   * Load records as plain rows of the table when the framework has no model catalog and no class
   * was registered: the class's global scopes and accessors then don't apply (an explicit opt-in).
   */
  readonly plainRows: boolean
  readonly collections: Readonly<Record<string, CollectionSettings>>
}

/**
 * Image handling, resolved.
 *
 * @example
 * const images: ImageSettings = { driver: 'auto', stripMetadata: true, maxPixels: 40_000_000, maxDimension: 12_000, maxFrames: 300 }
 */
export interface ImageSettings {
  /** `auto` uses sharp when it is installed, else the pure-JS driver. */
  readonly driver: 'auto' | 'sharp' | 'pure'
  readonly stripMetadata: boolean
  readonly maxPixels: number
  readonly maxDimension: number
  /**
   * The most frames an animated image may have. Animations are served inline, so every viewer's
   * browser decodes all of them (the server only ever decodes the first).
   */
  readonly maxFrames: number
}

/**
 * The resolved settings.
 *
 * @example
 * resolveSettings({ models: { products: { collections: { gallery: {} } } } }).disk // 'local'
 */
export interface MediaSettings {
  readonly disk: string
  readonly path: string
  readonly routes: boolean
  readonly maxFileSize: number
  readonly urlTtlSeconds: number
  /** The longest link app code may ask for (`temporaryUrl({ expiresIn })`). */
  readonly urlTtlMaxSeconds: number
  /** Where conversions are queued, or `false` to make them in the request. */
  readonly queue: { readonly connection?: string; readonly queue: string } | false
  readonly images: ImageSettings
  readonly conversions: Readonly<Record<string, ConversionSpec>>
  readonly models: Readonly<Record<string, MediaModelSettings>>
}

const KNOWN_KEYS = [
  'disk',
  'path',
  'routes',
  'maxFileSize',
  'urlTtlSeconds',
  'urlTtlMaxSeconds',
  'queue',
  'images',
  'conversions',
  'models',
] as const
const MODEL_KEYS = ['model', 'plainRows', 'collections'] as const
const COLLECTION_KEYS = [
  'accept',
  'maxSize',
  'single',
  'maxFiles',
  'conversions',
  'responsive',
] as const
const CONVERSION_KEYS = ['width', 'height', 'fit', 'format', 'quality'] as const
const IMAGE_KEYS = ['driver', 'stripMetadata', 'maxPixels', 'maxDimension', 'maxFrames'] as const
const QUEUE_KEYS = ['connection', 'queue'] as const
const MIME_PATTERN = /^(?:\*\/\*|[a-z]+\/(?:\*|[a-z0-9][a-z0-9.+-]{0,99}))$/
const QUEUE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/

/**
 * Validate `config/media.ts` (or nothing: every value has a default).
 *
 * @throws MediaError `media_invalid_config`, naming the setting
 * @example
 * resolveSettings({ conversions: { thumb: { width: 200 } }, models: { products: { collections: { gallery: { conversions: ['thumb'] } } } } })
 */
export function resolveSettings(input: unknown): MediaSettings {
  const raw = input ?? {}
  if (!isPlainObject(raw)) throw setting('(root)', 'an object')
  known(raw, KNOWN_KEYS, '')
  const maxFileSize = bytes(raw['maxFileSize'], 'maxFileSize', DEFAULT_MAX_FILE_SIZE)
  const conversions = conversionsOf(raw['conversions'])
  const urlTtlMaxSeconds = whole(
    raw['urlTtlMaxSeconds'],
    'urlTtlMaxSeconds',
    MIN_URL_TTL,
    MAX_URL_TTL,
    DEFAULT_URL_TTL_MAX,
  )
  return Object.freeze({
    disk: name(raw['disk'], 'disk', /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'a disk name', 'local'),
    path: path(raw['path']),
    routes: bool(raw['routes'], 'routes', true),
    maxFileSize,
    urlTtlSeconds: whole(
      raw['urlTtlSeconds'],
      'urlTtlSeconds',
      MIN_URL_TTL,
      urlTtlMaxSeconds,
      Math.min(DEFAULT_URL_TTL, urlTtlMaxSeconds),
    ),
    urlTtlMaxSeconds,
    queue: queueOf(raw['queue']),
    images: imagesOf(raw['images']),
    conversions,
    models: modelsOf(raw['models'], maxFileSize, conversions),
  })
}

function modelsOf(
  raw: unknown,
  maxFileSize: number,
  conversions: Readonly<Record<string, ConversionSpec>>,
): Readonly<Record<string, MediaModelSettings>> {
  if (raw === undefined) return Object.freeze({})
  if (!isPlainObject(raw))
    throw setting(
      'models',
      'an object of tables, such as { products: { collections: { gallery: {} } } }',
    )
  const out = Object.create(null) as Record<string, MediaModelSettings>
  for (const [table, value] of Object.entries(raw)) {
    const where = `models.${table.slice(0, 64)}`
    if (!TABLE_NAME.test(table)) throw setting(where, 'a table name (lowercase, digits, _)')
    if (table === MEDIA_TABLE) throw setting(where, 'another table (media can not own media)')
    if (isInternalTable(table))
      throw setting(where, 'an app table (framework and identity tables can not own media)')
    if (!isPlainObject(value))
      throw setting(where, 'an object, such as { collections: { gallery: {} } }')
    known(value, MODEL_KEYS, `${where}.`)
    const model = value['model']
    if (model !== undefined && (typeof model !== 'string' || !MODEL_NAME.test(model)))
      throw setting(`${where}.model`, 'a PascalCase name')
    const collections = value['collections']
    if (!isPlainObject(collections) || Object.keys(collections).length === 0)
      throw setting(
        `${where}.collections`,
        'an object with at least one collection, such as { gallery: {} }',
      )
    const resolved = Object.create(null) as Record<string, CollectionSettings>
    for (const [collection, spec] of Object.entries(collections))
      resolved[collection] = collectionOf(
        collection,
        spec,
        `${where}.collections.${collection.slice(0, 64)}`,
        maxFileSize,
        conversions,
      )
    out[table] = Object.freeze({
      table,
      model: typeof model === 'string' ? model : modelNameFor(table),
      modelConfigured: typeof model === 'string',
      plainRows: plainRowsOf(value['plainRows'], model, where),
      collections: Object.freeze(resolved),
    })
  }
  return Object.freeze(out)
}

function collectionOf(
  collection: string,
  raw: unknown,
  where: string,
  maxFileSize: number,
  conversions: Readonly<Record<string, ConversionSpec>>,
): CollectionSettings {
  if (!COLLECTION_NAME.test(collection))
    throw setting(where, 'a collection name (lowercase, digits, _ and -)')
  if (!isPlainObject(raw))
    throw setting(where, "an object, such as {} or { accept: ['application/pdf'] }")
  known(raw, COLLECTION_KEYS, `${where}.`)
  const accept = raw['accept']
  if (
    accept !== undefined &&
    (!Array.isArray(accept) ||
      accept.length === 0 ||
      accept.length > 50 ||
      !accept.every((item) => typeof item === 'string' && MIME_PATTERN.test(item)))
  )
    throw setting(
      `${where}.accept`,
      "a non-empty list of types such as 'image/*' or 'application/pdf'",
    )
  const maxSize = bytes(raw['maxSize'], `${where}.maxSize`, maxFileSize)
  const maxFiles = raw['maxFiles']
  if (
    maxFiles !== undefined &&
    (typeof maxFiles !== 'number' ||
      !Number.isInteger(maxFiles) ||
      maxFiles < 1 ||
      maxFiles > 10_000)
  )
    throw setting(`${where}.maxFiles`, 'a whole number from 1 to 10000')
  const single = bool(raw['single'], `${where}.single`, false)
  if (single && maxFiles !== undefined)
    throw setting(`${where}.maxFiles`, 'left out for a single-file collection')
  const names = raw['conversions'] ?? []
  if (
    !Array.isArray(names) ||
    names.length > 20 ||
    !names.every((item) => typeof item === 'string' && Object.hasOwn(conversions, item))
  )
    throw setting(`${where}.conversions`, 'a list of names defined under conversions')
  return Object.freeze({
    name: collection,
    accept: Object.freeze([...new Set((accept as string[] | undefined) ?? DEFAULT_ACCEPT)]),
    maxSize,
    single,
    maxFiles: typeof maxFiles === 'number' ? maxFiles : null,
    conversions: Object.freeze([...new Set(names as string[])]),
    responsive: responsiveOf(raw['responsive'], `${where}.responsive`),
  })
}

function responsiveOf(raw: unknown, where: string): readonly number[] {
  if (raw === undefined || raw === false) return Object.freeze([])
  if (raw === true) return DEFAULT_RESPONSIVE_WIDTHS
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > 12 ||
    !raw.every(
      (w) => typeof w === 'number' && Number.isInteger(w) && w >= 16 && w <= MAX_CONVERSION_SIDE,
    )
  )
    throw setting(
      where,
      `true, false, or a list of at most 12 widths from 16 to ${MAX_CONVERSION_SIDE}`,
    )
  return Object.freeze([...new Set(raw as number[])].sort((a, b) => a - b))
}

function conversionsOf(raw: unknown): Readonly<Record<string, ConversionSpec>> {
  if (raw === undefined) return Object.freeze({})
  if (!isPlainObject(raw))
    throw setting('conversions', 'an object such as { thumb: { width: 200, height: 200 } }')
  const out = Object.create(null) as Record<string, ConversionSpec>
  for (const [name, spec] of Object.entries(raw)) {
    const where = `conversions.${name.slice(0, 64)}`
    if (!CONVERSION_NAME.test(name) || name.startsWith(RESPONSIVE_PREFIX) || name === ORIGINAL)
      throw setting(
        where,
        `a lowercase name (not ${ORIGINAL}, not starting with ${RESPONSIVE_PREFIX})`,
      )
    if (!isPlainObject(spec)) throw setting(where, 'an object such as { width: 200, height: 200 }')
    known(spec, CONVERSION_KEYS, `${where}.`)
    const width = optionalSide(spec['width'], `${where}.width`)
    const height = optionalSide(spec['height'], `${where}.height`)
    if (width === undefined && height === undefined)
      throw setting(where, 'a width, a height or both')
    const fit = spec['fit'] ?? 'inside'
    if (fit !== 'cover' && fit !== 'contain' && fit !== 'inside')
      throw setting(`${where}.fit`, "'cover', 'contain' or 'inside'")
    const format = spec['format'] ?? 'webp'
    if (format !== 'webp' && format !== 'jpeg' && format !== 'png')
      throw setting(`${where}.format`, "'webp', 'jpeg' or 'png'")
    out[name] = Object.freeze({
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      fit,
      format,
      quality: whole(spec['quality'], `${where}.quality`, 1, 100, 80),
    })
  }
  return Object.freeze(out)
}

function imagesOf(input: unknown): ImageSettings {
  const raw = input ?? {}
  if (!isPlainObject(raw)) throw setting('images', 'an object such as { stripMetadata: true }')
  known(raw, IMAGE_KEYS, 'images.')
  const driver = raw['driver'] ?? 'auto'
  if (driver !== 'auto' && driver !== 'sharp' && driver !== 'pure')
    throw setting('images.driver', "'auto', 'sharp' or 'pure'")
  return Object.freeze({
    driver,
    stripMetadata: bool(raw['stripMetadata'], 'images.stripMetadata', true),
    maxPixels: whole(raw['maxPixels'], 'images.maxPixels', 1, 268_402_689, DEFAULT_MAX_PIXELS),
    maxDimension: whole(
      raw['maxDimension'],
      'images.maxDimension',
      1,
      65_535,
      DEFAULT_MAX_DIMENSION,
    ),
    maxFrames: whole(raw['maxFrames'], 'images.maxFrames', 1, 10_000, DEFAULT_MAX_FRAMES),
  })
}

function queueOf(raw: unknown): MediaSettings['queue'] {
  if (raw === false) return false
  if (raw === undefined) return Object.freeze({ queue: 'default' })
  if (!isPlainObject(raw)) throw setting('queue', "false, or an object such as { queue: 'media' }")
  known(raw, QUEUE_KEYS, 'queue.')
  const queue = name(raw['queue'], 'queue.queue', QUEUE_NAME, 'a queue name', 'default')
  const connection = raw['connection']
  if (connection !== undefined && (typeof connection !== 'string' || !QUEUE_NAME.test(connection)))
    throw setting('queue.connection', 'a connection name from config/queue.ts')
  return Object.freeze(typeof connection === 'string' ? { connection, queue } : { queue })
}

/**
 * `plainRows: true` authorizes with the policy named by `model`, so `model` must then be given:
 * a policy guessed from the table name could belong to another model.
 */
function plainRowsOf(raw: unknown, model: unknown, where: string): boolean {
  const on = bool(raw, `${where}.plainRows`, false)
  if (on && model === undefined)
    throw setting(
      `${where}.model`,
      "given with plainRows: true (the policy's name, such as 'Invoice')",
    )
  return on
}

function bytes(raw: unknown, where: string, fallback: number): number {
  if (raw === undefined) return fallback
  let value: number
  try {
    if (typeof raw !== 'string' && typeof raw !== 'number') throw new TypeError('size')
    value = parseBytes(raw)
  } catch {
    throw setting(where, "a size such as '10MB' or a number of bytes")
  }
  if (!Number.isInteger(value) || value < 1 || value > MAX_FILE_SIZE)
    throw setting(where, `a size from 1 byte to ${MAX_FILE_SIZE / 1024 / 1024}MB`)
  return value
}

function optionalSide(raw: unknown, where: string): number | undefined {
  if (raw === undefined) return undefined
  return whole(raw, where, 1, MAX_CONVERSION_SIDE, 1)
}

function whole(raw: unknown, where: string, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max)
    throw setting(where, `a whole number from ${min} to ${max}`)
  return raw
}

function name(
  raw: unknown,
  where: string,
  pattern: RegExp,
  what: string,
  fallback: string,
): string {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string' || !pattern.test(raw)) throw setting(where, what)
  return raw
}

function path(raw: unknown): string {
  if (raw === undefined) return DEFAULT_PATH
  if (typeof raw !== 'string' || !/^(?:\/[A-Za-z0-9_-]{1,50}){1,5}$/.test(raw))
    throw setting('path', `a path such as ${DEFAULT_PATH} (segments of letters, digits, _ and -)`)
  if (!(raw.split('/').at(-1) ?? '').startsWith('_'))
    throw setting(
      'path',
      `a path whose last segment starts with _ (such as ${DEFAULT_PATH}), so it never shadows a resource route`,
    )
  return raw
}

function bool(raw: unknown, where: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw setting(where, 'true or false')
  return raw
}

function known(
  raw: Readonly<Record<string, unknown>>,
  keys: readonly string[],
  prefix: string,
): void {
  for (const key of Object.keys(raw))
    if (!keys.includes(key))
      throw setting(
        `${prefix}${key.slice(0, 64)}`,
        `one of the known settings (${keys.join(', ')})`,
      )
}

function setting(where: string, expected: string): MediaError {
  return new MediaError('media_invalid_config', {
    message: `config/media.ts: ${where} must be ${expected}.`,
  })
}

/** Is `value` a plain object (not an array, class instance or null-prototype trick)? */
export function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
