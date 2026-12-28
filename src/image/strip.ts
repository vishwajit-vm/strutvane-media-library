/**
 * Lossless metadata stripping for JPEG, PNG, GIF and WebP, in plain TypeScript.
 *
 * **What goes:** EXIF (GPS, camera and owner data, embedded thumbnails), XMP, IPTC, comments,
 * text chunks, timestamps, unknown and private chunks, and every byte after the image's end
 * marker (where polyglot payloads usually hide: a ZIP or script appended to a valid picture).
 * **What stays:** the pixels, unchanged (no re-encoding, so no quality loss and animation
 * survives), colour profiles and colour-space markers (dropping them shifts colours), and a JPEG's
 * orientation (see `exif.ts`).
 *
 * Every parser here walks a bounded structure with bounds-checked reads; a structure that breaks
 * its own rules makes the result `undefined`, and the caller refuses the file as corrupt.
 *
 * @module
 */
import { byte, concat, fourcc, hasAscii, slice, Truncated, u16be, u32be, u32le } from './bytes.ts'
import { exifOrientation, orientationSegment } from './exif.ts'
import { walkGif } from './gif.ts'
import type { ImageFormat } from './probe.ts'

/**
 * Strip metadata from an image of a known format. `undefined` when its structure is broken.
 *
 * @example
 * const clean = stripMetadata(bytes, 'jpeg')
 */
export function stripMetadata(bytes: Uint8Array, format: ImageFormat): Uint8Array | undefined {
  try {
    switch (format) {
      case 'jpeg':
        return stripJpeg(bytes)
      case 'png':
        return stripPng(bytes)
      case 'gif':
        return stripGif(bytes)
      case 'webp':
        return stripWebp(bytes)
    }
  } catch (error) {
    if (error instanceof Truncated) return undefined
    throw error
  }
}

/**
 * Markers whose segments are kept whole: frame headers (SOF0–3, 5–7, 9–11, 13–15), Huffman and
 * quantisation tables, restart interval, arithmetic conditioning and the scan header. Everything
 * else (APPn, COM, JPGn, DNL, EXP, reserved markers) is dropped unless rebuilt below: an allowlist,
 * so a marker nobody thought of can't carry a payload through.
 */
const JPEG_KEEP: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, 0xc4, 0xdb, 0xdd,
  0xcc, 0xda,
])

/**
 * The segment to write for a marker, or `undefined` to drop it. The JFIF and Adobe segments are
 * rebuilt from their fixed fields only (their tails can hold a thumbnail or any payload); an ICC
 * profile is kept whole, because dropping it shifts colours.
 */
function jpegSegment(
  marker: number,
  segment: Uint8Array,
  payload: Uint8Array,
): Uint8Array | undefined {
  if (marker === 0xe0) {
    // JFIF\0, version (2), units (1), densities (2 + 2), then a 0 × 0 thumbnail. JFXX goes.
    if (payload.length < 14 || !hasAscii(payload, 0, 'JFIF\0')) return undefined
    return concat([
      Uint8Array.of(0xff, 0xe0, 0x00, 0x10),
      slice(payload, 0, 12),
      Uint8Array.of(0, 0),
    ])
  }
  if (marker === 0xee) {
    // Adobe, version, flags0, flags1, colour transform: 12 bytes, the transform matters for CMYK.
    if (payload.length < 12 || !hasAscii(payload, 0, 'Adobe')) return undefined
    return concat([Uint8Array.of(0xff, 0xee, 0x00, 0x0e), slice(payload, 0, 12)])
  }
  if (marker === 0xe2) return hasAscii(payload, 0, 'ICC_PROFILE\0') ? segment : undefined
  return JPEG_KEEP.has(marker) ? segment : undefined
}

function stripJpeg(bytes: Uint8Array): Uint8Array | undefined {
  if (byte(bytes, 0) !== 0xff || byte(bytes, 1) !== 0xd8) return undefined
  const out: Uint8Array[] = [Uint8Array.of(0xff, 0xd8)]
  let orientation: number | undefined
  let at = 2
  let inScan = false
  for (let guard = 0; guard < bytes.length; guard++) {
    if (inScan) {
      // Entropy-coded data: copy until a marker that is not stuffing (FF00), a restart (FFD0–D7)
      // or fill (FFFF).
      const start = at
      for (;;) {
        if (byte(bytes, at) !== 0xff) {
          at++
          continue
        }
        const next = byte(bytes, at + 1)
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          at += 2
          continue
        }
        if (next === 0xff) {
          at++
          continue
        }
        break
      }
      out.push(bytes.subarray(start, at))
      inScan = false
    }
    if (byte(bytes, at) !== 0xff) return undefined
    while (byte(bytes, at + 1) === 0xff) at++ // fill bytes before a marker
    const marker = byte(bytes, at + 1)
    if (marker === 0xd9) {
      out.push(Uint8Array.of(0xff, 0xd9))
      if (orientation !== undefined) {
        // Right after SOI, or after a JFIF APP0, which must come first.
        const jfif = out[1] !== undefined && out[1][1] === 0xe0
        out.splice(jfif ? 2 : 1, 0, orientationSegment(orientation))
      }
      return concat(out) // everything after EOI is dropped
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) return undefined
    const length = u16be(bytes, at + 2)
    if (length < 2) return undefined
    const end = at + 2 + length
    const payload = slice(bytes, at + 4, end)
    if (marker === 0xe1 && orientation === undefined) orientation = exifOrientation(payload)
    const kept = jpegSegment(marker, bytes.subarray(at, end), payload)
    if (kept !== undefined) out.push(kept)
    at = end
    if (marker === 0xda) inScan = true
  }
  return undefined
}

/** PNG chunks kept: image data, transparency, colour and the APNG animation chunks. */
const PNG_KEEP: ReadonlySet<string> = new Set([
  'IHDR',
  'PLTE',
  'IDAT',
  'IEND',
  'tRNS',
  'gAMA',
  'cHRM',
  'sRGB',
  'iCCP',
  'sBIT',
  'pHYs',
  'bKGD',
  'acTL',
  'fcTL',
  'fdAT',
])

function stripPng(bytes: Uint8Array): Uint8Array | undefined {
  const out: Uint8Array[] = [slice(bytes, 0, 8)]
  let at = 8
  let first = true
  for (let chunks = 0; chunks < 1_000_000; chunks++) {
    const length = u32be(bytes, at)
    if (length > 0x7fffffff) return undefined
    const type = fourcc(bytes, at + 4)
    if (first && type !== 'IHDR') return undefined
    first = false
    const end = at + 12 + length
    const chunk = slice(bytes, at, end)
    if (PNG_KEEP.has(type)) out.push(chunk)
    if (type === 'IEND') return concat(out) // trailing bytes dropped
    at = end
  }
  return undefined
}

function stripGif(bytes: Uint8Array): Uint8Array | undefined {
  const walked = walkGif(bytes)
  if (walked === undefined) return undefined
  return concat(walked.keep.map(([start, end]) => bytes.subarray(start, end)))
}

/** WebP chunks kept: image data, alpha, animation and the colour profile. */
const WEBP_KEEP: ReadonlySet<string> = new Set([
  'VP8 ',
  'VP8L',
  'VP8X',
  'ALPH',
  'ANIM',
  'ANMF',
  'ICCP',
])

function stripWebp(bytes: Uint8Array): Uint8Array | undefined {
  if (!hasAscii(bytes, 0, 'RIFF') || !hasAscii(bytes, 8, 'WEBP')) return undefined
  const riffEnd = 8 + u32le(bytes, 4)
  if (riffEnd > bytes.length || riffEnd < 12) return undefined
  const out: Uint8Array[] = []
  let at = 12
  while (at < riffEnd) {
    const type = fourcc(bytes, at)
    const size = u32le(bytes, at + 4)
    const end = at + 8 + size + (size % 2)
    if (end > riffEnd) return undefined
    if (WEBP_KEEP.has(type)) {
      const chunk = Uint8Array.from(bytes.subarray(at, end))
      // VP8X flags: clear EXIF (0x08) and XMP (0x04), whose chunks are gone.
      if (type === 'VP8X' && chunk.length > 8) chunk[8] = byte(chunk, 8) & ~0x0c
      if (type === 'ANMF') {
        const frame = stripAnimationFrame(chunk)
        if (frame === undefined) return undefined
        out.push(frame)
      } else out.push(chunk)
    }
    at = end
  }
  if (out.length === 0) return undefined
  const body = concat(out)
  const header = new Uint8Array(12)
  header.set(bytes.subarray(0, 4), 0)
  const size = body.length + 4
  header.set([size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >>> 24) & 0xff], 4)
  header.set(bytes.subarray(8, 12), 8)
  return concat([header, body])
}

/** Sub-chunks an animation frame keeps: its image data and alpha, nothing else. */
const ANMF_KEEP: ReadonlySet<string> = new Set(['ALPH', 'VP8 ', 'VP8L'])

/** Rebuild an `ANMF` chunk with its 16-byte frame header and image sub-chunks only. */
function stripAnimationFrame(chunk: Uint8Array): Uint8Array | undefined {
  const end = 8 + u32le(chunk, 4)
  if (end > chunk.length || end < 24) return undefined
  const parts: Uint8Array[] = [slice(chunk, 8, 24)]
  let at = 24
  while (at < end) {
    const type = fourcc(chunk, at)
    const size = u32le(chunk, at + 4)
    const next = at + 8 + size + (size % 2)
    if (next > end) return undefined
    if (ANMF_KEEP.has(type)) parts.push(chunk.subarray(at, next))
    at = next
  }
  const body = concat(parts)
  const header = Uint8Array.of(0x41, 0x4e, 0x4d, 0x46, 0, 0, 0, 0)
  const size = body.length
  header.set([size & 0xff, (size >> 8) & 0xff, (size >> 16) & 0xff, (size >>> 24) & 0xff], 4)
  return concat([header, body, size % 2 === 1 ? new Uint8Array(1) : new Uint8Array(0)])
}
