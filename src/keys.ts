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
 * when the value isn't an integer id or a UUID.
 *
 * @example
 * canonicalKey(42) // '42'
 * canonicalKey(42n) // '42'
 * canonicalKey('5F0C…') // '5f0c…'
 */
export function canonicalKey(value: unknown): string | undefined {
  if (typeof value === 'bigint') return value > 0n ? value.toString() : undefined
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
  if (typeof value !== 'string') return undefined
  if (UUID.test(value)) return value.toLowerCase()
  if (!DIGITS.test(value) || value.length > 20) return undefined
  const digits = value.replace(/^0+/, '')
  return digits === '' ? undefined : digits
}

/** Column kinds that hold integer ids (the schema snapshot's `ColumnKind`). */
const INTEGER_KINDS: ReadonlySet<string> = new Set(['id', 'integer', 'bigInteger', 'foreignId'])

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
  const key = canonicalKey(stored)
  if (key === undefined) return undefined
  if (INTEGER_KINDS.has(kind)) {
    if (!DIGITS.test(key)) return undefined
    const value = Number(key)
    return Number.isSafeInteger(value) ? value : key
  }
  return key
}
