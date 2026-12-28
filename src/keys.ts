/**
 * Record keys in one canonical text form (RFC-0033 §4, §17 item 2).
 *
 * `media.model_id` holds the **loaded record's** primary key, never the URL segment: integers in
 * base 10 without leading zeros, UUIDs in lower case. So `/products/01` and `/products/1` are one
 * gallery, and an upper-case UUID in a link finds the same media as the lower-case one.
 *
 * @module
 */
import { RECORD_KEY } from './names.ts'

const DIGITS = /^[0-9]+$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Column kinds that hold integer ids (the schema snapshot's `ColumnKind`). */
const INTEGER_KINDS: ReadonlySet<string> = new Set(['id', 'integer', 'bigInteger', 'foreignId'])

/**
 * A key from a URL or app code, ready for a primary-key lookup: a safe integer as a number, a
 * larger integer as its canonical digits, a UUID in lower case; `undefined` when it is none of
 * these (or zero, which no Strutvane table uses as an id).
 *
 * @example
 * keyOf('007') // 7
 * keyOf('5F0C…') // '5f0c…'
 */
export function keyOf(key: string | number): number | string | undefined {
  if (typeof key === 'number') return Number.isSafeInteger(key) && key > 0 ? key : undefined
  if (!RECORD_KEY.test(key)) return undefined
  if (!DIGITS.test(key)) return key.toLowerCase()
  const digits = key.replace(/^0+/, '')
  if (digits === '') return undefined
  const value = Number(digits)
  // Past 2^53 a number would round to a neighbouring id: keep the exact digits instead.
  return Number.isSafeInteger(value) ? value : digits
}

/**
 * The canonical text of a loaded record's primary key (what `model_id` stores), or `undefined`
 * when the value isn't an id. For an integer key (`kind` `id`, `integer`, …) leading zeros go;
 * a text key keeps its exact text (`'007'` stays `'007'`: it is another record than `'7'`), and
 * a UUID is lower-cased either way.
 *
 * @example
 * canonicalKey(42) // '42'
 * canonicalKey('0042') // '42'
 * canonicalKey('0042', 'string') // '0042'
 * canonicalKey('5F0C…', 'uuid') // '5f0c…'
 */
export function canonicalKey(value: unknown, kind = 'id'): string | undefined {
  if (typeof value === 'bigint') return value > 0n ? value.toString() : undefined
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  if (typeof value !== 'string') return undefined
  if (UUID.test(value)) return value.toLowerCase()
  if (!DIGITS.test(value) || value.length > 20) return undefined
  if (!INTEGER_KINDS.has(kind)) return value
  const digits = value.replace(/^0+/, '')
  return digits === '' ? undefined : digits
}

/**
 * The value to look a record up with, for a table whose primary key is of `kind`: {@link keyOf}
 * for an integer key; the exact text (a UUID lower-cased) for a text key.
 *
 * @example
 * lookupKey('007', 'id') // 7
 * lookupKey('007', 'string') // '007'
 */
export function lookupKey(key: string | number, kind: string): number | string | undefined {
  if (INTEGER_KINDS.has(kind)) return keyOf(key)
  const text = String(key)
  if (!RECORD_KEY.test(text)) return undefined
  return UUID.test(text) ? text.toLowerCase() : text
}

/**
 * The key to look a stored `model_id` up with, typed like the owner table's primary key: a number
 * for an integer key that fits, otherwise the text, so the key's index is used (RFC-0033 §9).
 * `undefined` when the stored text can't be a key of that type (a UUID for an integer key).
 *
 * @example
 * typedKey('42', 'integer') // 42
 * typedKey('5f0c…', 'uuid') // '5f0c…'
 */
export function typedKey(stored: string, kind: string): number | string | undefined {
  const key = canonicalKey(stored, kind)
  if (key === undefined) return undefined
  if (INTEGER_KINDS.has(kind)) {
    if (!DIGITS.test(key)) return undefined
    const value = Number(key)
    return Number.isSafeInteger(value) ? value : key
  }
  return key
}
