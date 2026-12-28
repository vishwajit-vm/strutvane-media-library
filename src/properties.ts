/**
 * Custom properties: small, typed, app-defined facts on one media item (`alt`, `caption`,
 * `credit`, a focal point).
 *
 * **Why bounded?** They are stored as JSON next to the item and returned on every list: an
 * unbounded object would let one client grow every response and every row. Keys must look like
 * identifiers (no `__proto__`, no dots, no paths), values are JSON scalars, arrays or objects of
 * them, at most three levels deep, strings at most 1,000 characters, at most 50 keys and 8 KB in
 * all. Invisible and control characters are refused (they hide text from a reviewer).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { issue } from './errors.ts'
import { isPlainObject } from './settings.ts'
import { hasHiddenCharacters } from './text.ts'

/** The limits. */
export const PROPERTY_LIMITS: Readonly<{
  keys: number
  depth: number
  string: number
  bytes: number
  items: number
}> = Object.freeze({ keys: 50, depth: 3, string: 1000, bytes: 8192, items: 50 })

const KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/

/** A JSON value as custom properties hold it. */
export type PropertyValue =
  | string
  | number
  | boolean
  | null
  | readonly PropertyValue[]
  | { readonly [key: string]: PropertyValue }

/** Custom properties. */
export type Properties = Readonly<Record<string, PropertyValue>>

/** The outcome of {@link checkProperties}. */
export type PropertiesCheck =
  | { readonly ok: true; readonly value: Properties }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

/**
 * Validate custom properties (from JSON a client sent, or from app code).
 *
 * @example
 * checkProperties({ alt: 'A red bicycle' }) // { ok: true, value: { alt: 'A red bicycle' } }
 */
export function checkProperties(input: unknown, field = 'custom_properties'): PropertiesCheck {
  const issues: ValidationIssue[] = []
  if (!isPlainObject(input))
    return { ok: false, issues: [issue([field], 'invalid_json', {}, field)] }
  const keys = Object.keys(input)
  if (keys.length > PROPERTY_LIMITS.keys)
    return { ok: false, issues: [issue([field], 'too_many', { max: PROPERTY_LIMITS.keys }, field)] }
  const out = Object.create(null) as Record<string, PropertyValue>
  for (const key of keys) {
    const path = [field, key.slice(0, 64)]
    if (!KEY.test(key)) {
      issues.push(issue([field], 'invalid_key', {}, field))
      continue
    }
    const value = checkValue(input[key], path, 1, issues)
    if (value !== undefined) out[key] = value
  }
  if (
    issues.length === 0 &&
    new TextEncoder().encode(JSON.stringify(out)).length > PROPERTY_LIMITS.bytes
  )
    issues.push(issue([field], 'too_big', { max: PROPERTY_LIMITS.bytes }, field))
  return issues.length === 0 ? { ok: true, value: out } : { ok: false, issues }
}

function checkValue(
  value: unknown,
  path: readonly string[],
  depth: number,
  issues: ValidationIssue[],
): PropertyValue | undefined {
  const field = path.join('.')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value
    issues.push(issue(path, 'invalid_value', {}, field))
    return undefined
  }
  if (typeof value === 'string') {
    if (value.length > PROPERTY_LIMITS.string) {
      issues.push(issue(path, 'too_long', { max: PROPERTY_LIMITS.string }, field))
      return undefined
    }
    if (hasHiddenCharacters(value)) {
      issues.push(issue(path, 'invalid_characters', {}, field))
      return undefined
    }
    return value.normalize('NFC')
  }
  if (depth >= PROPERTY_LIMITS.depth && (Array.isArray(value) || isPlainObject(value))) {
    issues.push(issue(path, 'too_deep', { max: PROPERTY_LIMITS.depth }, field))
    return undefined
  }
  if (Array.isArray(value)) {
    if (value.length > PROPERTY_LIMITS.items) {
      issues.push(issue(path, 'too_many', { max: PROPERTY_LIMITS.items }, field))
      return undefined
    }
    const items: PropertyValue[] = []
    for (const [index, item] of value.entries()) {
      const checked = checkValue(item, [...path, String(index)], depth + 1, issues)
      if (checked !== undefined) items.push(checked)
    }
    return items
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
    if (keys.length > PROPERTY_LIMITS.keys) {
      issues.push(issue(path, 'too_many', { max: PROPERTY_LIMITS.keys }, field))
      return undefined
    }
    const out = Object.create(null) as Record<string, PropertyValue>
    for (const key of keys) {
      if (!KEY.test(key)) {
        issues.push(issue(path, 'invalid_key', {}, field))
        continue
      }
      const checked = checkValue(value[key], [...path, key], depth + 1, issues)
      if (checked !== undefined) out[key] = checked
    }
    return out
  }
  issues.push(issue(path, 'invalid_value', {}, field))
  return undefined
}

/**
 * Parse stored properties (a JSON column written by this package). Anything unreadable becomes
 * `{}`: a hand-edited row must not break a list.
 *
 * @example
 * readProperties('{"alt":"x"}') // { alt: 'x' }
 */
export function readProperties(stored: unknown): Properties {
  if (typeof stored !== 'string' || stored === '') return {}
  try {
    const parsed: unknown = JSON.parse(stored)
    const checked = checkProperties(parsed)
    return checked.ok ? checked.value : {}
  } catch {
    return {}
  }
}
