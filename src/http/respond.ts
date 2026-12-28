/**
 * Responses: JSON with hardened headers, RFC 9457 problems from the catalog, and file responses
 * that can never run script in the app's origin.
 *
 * @module
 */
import { isActiveContent } from '@strutvane/framework'
import { type MediaError, type MediaErrorCode, PROBLEMS } from '../errors.ts'

/** Headers on every response of the media API. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * A JSON response (problem+json for 4xx/5xx).
 *
 * @example
 * return json(200, { data: [] })
 */
export function json(status: number, value: unknown): Response {
  if (status === 204) return new Response(null, { status, headers: { ...BASE_HEADERS } })
  const type = status >= 400 ? 'application/problem+json' : 'application/json; charset=utf-8'
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': type },
  })
}

/**
 * A problem from the catalog, without detail.
 *
 * @example
 * return problem('media_not_found')
 */
export function problem(code: MediaErrorCode): Response {
  const known = PROBLEMS[code]
  return json(known.status, {
    type: 'about:blank',
    title: known.title,
    status: known.status,
    code,
    hint: known.hint,
  })
}

/**
 * The problem for a raised error, with its issues and `fieldErrors` for forms.
 *
 * @example
 * if (isMediaError(error)) return problemFrom(error)
 */
export function problemFrom(error: MediaError): Response {
  const fieldErrors = Object.create(null) as Record<string, string[]>
  for (const item of error.issues) {
    const list = fieldErrors[item.field] ?? []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  return json(error.status, {
    type: 'about:blank',
    title: PROBLEMS[error.code].title,
    status: error.status,
    code: error.code,
    detail: error.message,
    hint: error.hint,
    ...(error.issues.length === 0 ? {} : { issues: error.issues, fieldErrors }),
  })
}

/** Types shown inline: raster web images only. Everything else (SVG and PDF too) downloads. */
const INLINE: ReadonlySet<string> = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

/**
 * The `Content-Disposition` for a stored file: inline only for raster web images, an attachment
 * with the file name otherwise (RFC 6266: an ASCII fallback and the UTF-8 `filename*`).
 *
 * @example
 * disposition('image/svg+xml', 'logo.svg') // `attachment; filename="logo.svg"; filename*=UTF-8''logo.svg`
 */
export function disposition(mime: string, fileName: string): string {
  const kind = INLINE.has(mime) && !isActiveContent(mime) ? 'inline' : 'attachment'
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/**
 * A file response: the stored type, a safe disposition, `nosniff`, a sandboxing CSP and
 * same-origin resource policy, so even a file that is active content can't run in the origin.
 *
 * @example
 * return fileResponse(bytes, 'private, no-store')
 */
export function fileResponse(
  file: {
    readonly stream: ReadableStream<Uint8Array>
    readonly mime: string
    readonly size: number
    readonly fileName: string
  },
  cacheControl: string,
): Response {
  return new Response(file.stream, {
    status: 200,
    headers: {
      'content-type': file.mime,
      ...(file.size > 0 ? { 'content-length': String(file.size) } : {}),
      'content-disposition': disposition(file.mime, file.fileName),
      'x-content-type-options': 'nosniff',
      'content-security-policy':
        "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'cross-origin-resource-policy': 'same-origin',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'cache-control': cacheControl,
    },
  })
}
