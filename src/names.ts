/**
 * The name rules for every identifier the media package accepts or derives: owner tables, record
 * keys, collections, conversions, media uuids and model (policy) names.
 *
 * **Why so strict?** These names reach SQL as bound values and identifiers, storage keys, policy
 * discovery by model name, and JSON a client iterates. Anything outside the patterns is refused,
 * never escaped.
 *
 * @module
 */

/** A table name, as `config/media.ts` lists it (`products`, `order_lines`). */
export const TABLE_NAME: RegExp = /^[a-z][a-z0-9_]{0,62}$/

/** A collection name (`gallery`, `avatar`, `contract-pdfs`). */
export const COLLECTION_NAME: RegExp = /^[a-z][a-z0-9_-]{0,63}$/

/**
 * A conversion name (`thumb`, `card_2x`). It becomes a storage key segment, so it is lowercase;
 * `responsive-*` is reserved for the responsive widths and `original` for the file itself.
 */
export const CONVERSION_NAME: RegExp = /^[a-z][a-z0-9_-]{0,31}$/

/** The prefix of responsive-width entries (`responsive-640`). */
export const RESPONSIVE_PREFIX = 'responsive-'

/** The variant name of the stored file itself. */
export const ORIGINAL = 'original'

/** A model class name: PascalCase, the shape the framework's policy discovery accepts. */
export const MODEL_NAME: RegExp = /^[A-Z][A-Za-z0-9]{0,99}$/

/**
 * A record key in a URL or app code: an integer id (leading zeros allowed: `01` and `1` are the
 * same record, see `keys.ts`) or a UUID in either case.
 */
export const RECORD_KEY: RegExp =
  /^(?:[0-9]{1,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/** A media id (the public uuid, always lowercase v4). */
export const MEDIA_UUID: RegExp =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** The media table. */
export const MEDIA_TABLE = 'media'

/**
 * Framework and identity tables that can't own media: their own packages own them, and in a
 * tenancy app most are global (`users`). A copy of the framework's internal list (its
 * `isInternalTable` is not exported on 0.5.8; RFC-0033 §11 gap 8), plus `team_*` tables.
 */
export const INTERNAL_TABLES: ReadonlySet<string> = new Set([
  'migrations',
  'seeders',
  'users',
  'sessions',
  'cache',
  'cache_locks',
  'jobs',
  'job_batches',
  'job_batch_jobs',
  'failed_jobs',
  'queue_locks',
  'queue_outbox',
  'queue_completed',
  'notifications',
  'schedule_locks',
  'password_reset_tokens',
  'personal_access_tokens',
  'passkeys',
  'roles',
  'permissions',
  'user_roles',
  'role_permissions',
  'team_members',
  'team_invitations',
  'teams',
  'audit_events',
  'strutvane_migrations',
])

/**
 * Is `table` a framework or identity table (never an owner of media)?
 *
 * @example
 * isInternalTable('team_members') // true
 */
export function isInternalTable(table: string): boolean {
  return INTERNAL_TABLES.has(table) || table.startsWith('team_')
}

/**
 * The model class name for a table, the way the framework names models: singular, PascalCase
 * (`order_lines` → `OrderLine`). An app whose model is named differently sets `model` for the
 * table in `config/media.ts`.
 *
 * @example
 * modelNameFor('categories') // 'Category'
 */
export function modelNameFor(table: string): string {
  const words = table.split('_').filter((word) => word !== '')
  const last = words.pop() ?? table
  return [...words, singular(last)]
    .map((word) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`)
    .join('')
}

function singular(word: string): string {
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.endsWith('ses')) return word.slice(0, -2)
  return word.endsWith('s') ? word.slice(0, -1) : word
}
