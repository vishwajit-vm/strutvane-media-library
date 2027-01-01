/**
 * The checks every file goes through before it is stored, in this order (RFC-0033 §5.2):
 *
 * 1. size (empty, over the collection's limit);
 * 2. the type, **detected from the bytes** and matched against the collection's `accept` list
 *    (the client's file name and declared type are never consulted; `image/*` never matches SVG);
 * 3. for raster images, the header probe: a corrupt header is refused, and so is any image over
 *    the pixel or side limit, before a decoder ever sees it (decompression bombs);
 * 4. metadata stripping (on by default), which also drops anything after the image's end marker.
 *
 * The result carries the bytes to store (stripped), the detected type, an extension of ours and
 * the image size. Every refusal is a validation issue from the catalog.
 *
 * @module
 */
import { detectMime, mimeMatches } from '@strutvane/framework'
import type { ValidationIssue } from '@strutvane/framework/contracts'
import { issue } from './errors.ts'
import { hasAscii } from './image/bytes.ts'
import { formatOf, type ImageFormat, type ImageProbe, probeImage } from './image/probe.ts'
import { stripMetadata } from './image/strip.ts'
import { ANIMATION_PIXEL_BUDGET, type CollectionSettings, type ImageSettings } from './settings.ts'

/** Extensions for the types we know; anything else is stored as `.bin`. */
const EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/gzip': 'gz',
  'video/mp4': 'mp4',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/json': 'json',
})

/**
 * Our extension for a detected type.
 *
 * @example
 * extensionFor('image/jpeg') // 'jpg'
 */
export function extensionFor(mime: string): string {
  return Object.hasOwn(EXTENSIONS, mime) ? (EXTENSIONS[mime] ?? 'bin') : 'bin'
}

/**
 * A file that passed every check.
 *
 * @example
 * const file: InspectedFile = { bytes, mime: 'image/png', extension: 'png', width: 640, height: 480 }
 */
export interface InspectedFile {
  /** The bytes to store (metadata stripped when it applies). */
  readonly bytes: Uint8Array
  readonly mime: string
  readonly extension: string
  /** Raster images only. */
  readonly width: number | null
  readonly height: number | null
}

/** The outcome: a file, or the issues that refuse it. */
export type Inspection =
  | { readonly ok: true; readonly file: InspectedFile }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

/** How many leading bytes the type detection looks at. */
export const SNIFF_BYTES = 4100

/** The outcome of the type check: the detected type, or the issues that refuse it. */
export type TypeCheck =
  | { readonly ok: true; readonly mime: string; readonly format: ImageFormat | undefined }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] }

/**
 * Is this an ISO base media file (`ftyp` box: MP4, MOV, HEIC, AVIF)? Framework 0.5.8's
 * `detectMime` reports every one as `video/mp4`, photos included (RFC-0033 §11, gap 11); 0.6+
 * names HEIC, AVIF, QuickTime and 3GP by their brand (framework#90).
 *
 * @example
 * isIsoMedia(head) // true for an iPhone HEIC photo
 */
export function isIsoMedia(head: Uint8Array): boolean {
  return head.length >= 8 && hasAscii(head, 4, 'ftyp')
}

/**
 * Check a file's type from its first bytes against a collection (steps 1–2 of RFC-0033 §5.2,
 * without the size limit, which the caller applies while reading).
 *
 * @example
 * const type = checkType(head, collection, settings.images)
 * if (!type.ok) throw invalid(type.issues)
 */
export function checkType(
  head: Uint8Array,
  collection: CollectionSettings,
  images: ImageSettings,
): TypeCheck {
  const refuse = (code: string): TypeCheck => ({
    ok: false,
    issues: [issue(['file'], code, {}, 'file')],
  })
  if (head.length === 0) return refuse('file_empty')
  const sniffed = head.subarray(0, SNIFF_BYTES)
  const mime = detectMime(sniffed)
  if (!mimeMatches(mime, collection.accept)) return refuse('file_type_not_allowed')
  const format = formatOf(mime)
  // A type the stripper can't clean would keep its GPS and camera data. With stripping on, it is
  // accepted only when the collection names it exactly, never via image/* or */*: image types
  // such as TIFF and BMP, and every ISO media file, which may be a HEIC or AVIF photo labelled
  // video/mp4 on framework 0.5.8 (only a rule naming the exact type takes those).
  const unstrippable = format === undefined && (mime.startsWith('image/') || isIsoMedia(sniffed))
  if (unstrippable && images.stripMetadata && !collection.accept.includes(mime))
    return refuse('file_type_not_allowed')
  return { ok: true, mime, format }
}

/**
 * Check a file against a collection's rules and the image limits.
 *
 * @example
 * const result = inspectFile(bytes, settings.models.products.collections.gallery, settings.images)
 * if (!result.ok) throw invalid(result.issues)
 */
export function inspectFile(
  bytes: Uint8Array,
  collection: CollectionSettings,
  images: ImageSettings,
): Inspection {
  const refuse = (code: string, params: Record<string, number> = {}): Inspection => ({
    ok: false,
    issues: [issue(['file'], code, params, 'file')],
  })
  if (bytes.length > collection.maxSize)
    return refuse('file_too_large', { max: collection.maxSize })
  const type = checkType(bytes, collection, images)
  if (!type.ok) return type
  const { mime, format } = type
  if (format === undefined)
    return {
      ok: true,
      file: { bytes, mime, extension: extensionFor(mime), width: null, height: null },
    }
  const probe = probeImage(bytes)
  if (probe === undefined || probe.format !== format) return refuse('file_corrupt')
  if (tooLarge(probe, images))
    return refuse('image_too_large', { max: images.maxPixels, side: images.maxDimension })
  if (probe.frames > images.maxFrames) return refuse('too_many_frames', { max: images.maxFrames })
  if (probe.frames * probe.width * probe.height > ANIMATION_PIXEL_BUDGET)
    return refuse('image_too_large', { max: images.maxPixels, side: images.maxDimension })
  let stored = bytes
  if (images.stripMetadata) {
    const stripped = stripMetadata(bytes, format)
    // The stripped file must still be the same picture: same format, same size.
    const again = stripped === undefined ? undefined : probeImage(stripped)
    if (
      stripped === undefined ||
      again === undefined ||
      again.format !== probe.format ||
      again.width !== probe.width ||
      again.height !== probe.height
    )
      return refuse('file_corrupt')
    stored = stripped
  }
  return {
    ok: true,
    file: {
      bytes: stored,
      mime,
      extension: extensionFor(mime),
      width: probe.width,
      height: probe.height,
    },
  }
}

/**
 * Is the image over the pixel or the side limit?
 *
 * @example
 * tooLarge({ format: 'png', width: 50_000, height: 50_000, animated: false, frames: 1 }, images) // true
 */
export function tooLarge(probe: ImageProbe, images: ImageSettings): boolean {
  return (
    probe.width > images.maxDimension ||
    probe.height > images.maxDimension ||
    probe.width * probe.height > images.maxPixels
  )
}
