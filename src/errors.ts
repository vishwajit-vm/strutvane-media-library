/**
 * The media package's error codes, issue messages and its error class.
 *
 * Every problem the media API answers with (RFC 9457, RFC-0003) carries a stable, lowercase
 * `snake_case` `code` and a hint that says how to fix it; a validation problem carries every
 * issue at once. Titles, hints and issue messages come from the fixed catalogs below: they never
 * echo request input, file names, storage keys, SQL or stack traces (an issue's `params` hold
 * limits and names of ours only).
 *
 * @module
 */
import type { ValidationIssue } from '@strutvane/framework/contracts'

/**
 * The stable problem codes.
 *
 * @example
 * const code: MediaErrorCode = 'media_not_found'
 */
export type MediaErrorCode =
  | 'media_invalid_config'
  | 'media_not_installed'
  | 'media_invalid_collection'
  | 'media_invalid_query'
  | 'media_validation_failed'
  | 'media_unauthenticated'
  | 'media_forbidden'
  | 'media_tenant_required'
  | 'media_link_invalid'
  | 'media_not_found'
  | 'media_unavailable'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface MediaProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The problem catalog.
 *
 * @example
 * PROBLEMS.media_not_found.status // 404
 */
export const PROBLEMS: Readonly<Record<MediaErrorCode, MediaProblem>> = Object.freeze({
  media_invalid_config: {
    status: 500,
    title: 'Media is misconfigured',
    hint: 'Fix the setting named in the message in config/media.ts.',
  },
  media_not_installed: {
    status: 500,
    title: 'Media is not installed',
    hint: 'List MediaServiceProvider in bootstrap/providers.ts (node strut install:media-library does it).',
  },
  media_invalid_collection: {
    status: 500,
    title: 'This table or collection takes no media',
    hint: 'List the table and the collection under models in config/media.ts.',
  },
  media_invalid_query: {
    status: 400,
    title: 'Invalid query parameter',
    hint: 'Use only the documented parameters, each once, with the documented values.',
  },
  media_validation_failed: {
    status: 422,
    title: 'The media request is invalid',
    hint: 'Fix every issue listed in issues.',
  },
  media_unauthenticated: {
    status: 401,
    title: 'Sign in to use media',
    hint: 'Send the request as a signed-in user.',
  },
  media_forbidden: {
    status: 403,
    title: 'Not allowed',
    hint: 'Ask for update on the record under its own policy, or for viewAny in app/policies/media.policy.ts.',
  },
  media_tenant_required: {
    status: 403,
    title: 'Media is kept per team',
    hint: 'Send the request as a member of a team (tenant).',
  },
  media_link_invalid: {
    status: 403,
    title: 'This link is not valid',
    hint: 'The link is wrong or has expired: ask for a new one.',
  },
  media_not_found: {
    status: 404,
    title: 'Not found',
    hint: 'It does not exist, or you may not view it.',
  },
  media_unavailable: {
    status: 503,
    title: 'Media is not available',
    hint: 'Run node strut migrate to create the media table and check the disk; the app log (module media) has the details.',
  },
})

/**
 * Issue codes and their messages (`:attribute` is the field's label, `:max` a limit of ours).
 *
 * @example
 * ISSUE_MESSAGES.file_too_large // 'The file may be at most :max bytes.'
 */
export const ISSUE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  required: 'The :attribute is required.',
  file_required: 'Send the file in the form field "file".',
  file_empty: 'The file is empty.',
  file_too_large: 'The file may be at most :max bytes.',
  file_type_not_allowed: 'This type of file is not allowed here.',
  file_corrupt: 'The file could not be read as the image it claims to be.',
  image_too_large: 'The image may have at most :max pixels, and at most :side pixels per side.',
  too_many_frames: 'The animation may have at most :max frames.',
  too_many_files: 'This collection holds at most :max files.',
  invalid_order: 'Give every item of the collection exactly once.',
  invalid_type: 'The :attribute has the wrong type.',
  unknown_key: 'This field is not accepted.',
  too_long: 'The :attribute may have at most :max characters.',
  empty: 'The :attribute is empty.',
  invalid_characters: 'The :attribute contains invisible or control characters.',
  invalid_key: 'Property names start with a letter and use letters, digits and _ (at most 64).',
  too_many: 'At most :max items are accepted.',
  too_deep: 'Values may be nested at most :max levels deep.',
  too_big: 'The :attribute may be at most :max bytes as JSON.',
  invalid_json: 'The :attribute must be a JSON object.',
  invalid_value: 'The :attribute must be text, a finite number, true, false or null.',
  nothing_to_change: 'Give at least one field to change.',
})

/** The most issues one problem carries. */
export const MAX_ISSUES = 20

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['file'], 'file_too_large', { max: 1024 }, 'file')
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  attribute = 'value',
): ValidationIssue {
  let message = ISSUE_MESSAGES[code] ?? 'The :attribute is invalid.'
  for (const [name, value] of Object.entries({ attribute, ...params }))
    message = message.replaceAll(`:${name}`, String(value))
  return {
    path: [...path],
    field: path.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message,
  }
}

/**
 * An error the media package raises on purpose: a code, a fixed message, a hint and, for
 * validation, the issues.
 *
 * @example
 * throw new MediaError('media_validation_failed', { issues: [issue(['file'], 'file_empty')] })
 */
export class MediaError extends Error {
  /** The stable, lowercase code. */
  readonly code: MediaErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number
  /** For `media_validation_failed`: every issue (at most {@link MAX_ISSUES}). */
  readonly issues: readonly ValidationIssue[]

  constructor(
    code: MediaErrorCode,
    options: {
      readonly message?: string
      readonly hint?: string
      readonly issues?: readonly ValidationIssue[]
    } = {},
  ) {
    const known = PROBLEMS[code]
    super(options.message ?? known.title)
    this.name = 'MediaError'
    this.code = code
    this.hint = options.hint ?? known.hint
    this.status = known.status
    this.issues = (options.issues ?? []).slice(0, MAX_ISSUES)
  }
}

/**
 * Is `value` a {@link MediaError}?
 *
 * @example
 * if (isMediaError(error)) return problemFrom(error)
 */
export function isMediaError(value: unknown): value is MediaError {
  return value instanceof MediaError
}

/**
 * A validation error for a list of issues.
 *
 * @example
 * throw invalid([issue(['file'], 'file_empty')])
 */
export function invalid(issues: readonly ValidationIssue[]): MediaError {
  return new MediaError('media_validation_failed', { issues })
}

/**
 * Did the ORM refuse a statement because no tenant is active? Checked by name and code: the
 * framework has two `TenantRequiredError` classes on 0.5.8 (RFC-0033 §11 gap 8).
 *
 * @example
 * if (isTenantRequired(error)) return problem('media_tenant_required')
 */
export function isTenantRequired(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return error.name === 'TenantRequiredError' || code === 'tenant_required'
}

/**
 * The name and a safe code of an unexpected error, for logs: never its message, which can quote
 * data (a database error repeating a value, a disk error naming a path).
 *
 * @example
 * logger.warn('media: upload failed', describe(error))
 */
export function describe(error: unknown): { readonly error: string; readonly code?: string } {
  const name = error instanceof Error ? error.name : typeof error
  const raw = error instanceof Error ? (error as { readonly code?: unknown }).code : undefined
  const code = typeof raw === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(raw) ? raw : undefined
  return code === undefined ? { error: name } : { error: name, code }
}
