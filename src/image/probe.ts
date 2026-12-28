/**
 * A header-only image probe in plain TypeScript: the format, the pixel size and whether the image
 * is animated, read **without decoding a pixel**.
 *
 * **Why our own parser?** The dimension check against decompression bombs (a 50 KB PNG declaring
 * 50,000 × 50,000 pixels) must run before any decoder sees the file, and must work when sharp is
 * not installed. For GIF every frame's descriptor is checked, not just the logical screen: a
 * small screen can hold a huge frame.
 *
 * Only the four web raster formats are probed (JPEG, PNG, GIF, WebP); anything else is "not a
 * probeable image" and its bytes are never treated as one.
 *
 * @module
 */
import { byte, fourcc, hasAscii, Truncated, u16be, u16le, u24le, u32be, u32le } from './bytes.ts'
import { walkGif } from './gif.ts'

/** The raster formats the probe reads. */
export type ImageFormat = 'jpeg' | 'png' | 'gif' | 'webp'

/** The MIME type of each probed format. */
export const FORMAT_MIME: Readonly<Record<ImageFormat, string>> = Object.freeze({
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
})

/**
 * What the probe found.
 *
 * @example
 * const probe: ImageProbe = { format: 'png', width: 640, height: 480, animated: false, frames: 1 }
 */
export interface ImageProbe {
  readonly format: ImageFormat
  readonly width: number
  readonly height: number
  /** More than one frame (animated GIF, animated WebP, APNG). */
  readonly animated: boolean
  /** The frame count (APNG: as declared in `acTL`), 1 for a still image. */
  readonly frames: number
}

/**
 * The format a detected MIME type stands for, if it is one the probe reads.
 *
 * @example
 * formatOf('image/png') // 'png'
 */
export function formatOf(mime: string): ImageFormat | undefined {
  for (const [format, type] of Object.entries(FORMAT_MIME))
    if (type === mime) return format as ImageFormat
  return undefined
}

/**
 * Read an image's header. `undefined` when the bytes are not a well-formed JPEG, PNG, GIF or WebP
 * header (truncated, zero-sized, inconsistent): the caller treats that as a corrupt file.
 *
 * @example
 * probeImage(bytes)?.width
 */
export function probeImage(bytes: Uint8Array): ImageProbe | undefined {
  try {
    const found = probe(bytes)
    if (found === undefined || found.width < 1 || found.height < 1) return undefined
    return found
  } catch (error) {
    if (error instanceof Truncated) return undefined
    throw error
  }
}

function probe(bytes: Uint8Array): ImageProbe | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpeg(bytes)
  if (hasAscii(bytes, 1, 'PNG') && bytes[0] === 0x89 && hasAscii(bytes, 4, '\r\n\x1a\n'))
    return png(bytes)
  if (hasAscii(bytes, 0, 'GIF87a') || hasAscii(bytes, 0, 'GIF89a')) return gif(bytes)
  if (hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP')) return webp(bytes)
  return undefined
}

/** SOF markers carry the frame size; C4 (DHT), C8 (JPG) and CC (DAC) share the range but don't. */
function isSof(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
}

function jpeg(bytes: Uint8Array): ImageProbe | undefined {
  let at = 2
  for (;;) {
    if (byte(bytes, at) !== 0xff) return undefined
    while (byte(bytes, at) === 0xff) at++
    const marker = byte(bytes, at)
    at++
    if (marker === 0xd9 || marker === 0xda) return undefined // end or scan before any frame header
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue // no length
    const length = u16be(bytes, at)
    if (length < 2) return undefined
    if (isSof(marker)) {
      const height = u16be(bytes, at + 3)
      const width = u16be(bytes, at + 5)
      return { format: 'jpeg', width, height, animated: false, frames: 1 }
    }
    at += length
  }
}

function png(bytes: Uint8Array): ImageProbe | undefined {
  if (u32be(bytes, 8) !== 13 || fourcc(bytes, 12) !== 'IHDR') return undefined
  const width = u32be(bytes, 16)
  const height = u32be(bytes, 20)
  if (width > 0x7fffffff || height > 0x7fffffff) return undefined
  // An APNG declares acTL before the first IDAT.
  let at = 8
  let frames = 1
  for (let chunks = 0; chunks < 10_000; chunks++) {
    const length = u32be(bytes, at)
    const type = fourcc(bytes, at + 4)
    if (type === 'acTL') frames = Math.max(1, u32be(bytes, at + 8))
    if (type === 'IDAT' || type === 'IEND') break
    at += 12 + length
  }
  return { format: 'png', width, height, animated: frames > 1, frames }
}

function gif(bytes: Uint8Array): ImageProbe | undefined {
  let width = u16le(bytes, 6)
  let height = u16le(bytes, 8)
  const walked = walkGif(bytes)
  if (walked === undefined || walked.frames.length === 0) return undefined
  for (const frame of walked.frames) {
    width = Math.max(width, frame.left + frame.width)
    height = Math.max(height, frame.top + frame.height)
  }
  const frames = walked.frames.length
  return { format: 'gif', width, height, animated: frames > 1, frames }
}

function webp(bytes: Uint8Array): ImageProbe | undefined {
  const chunk = fourcc(bytes, 12)
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes), then the key-frame start code 9d 01 2a, then 14-bit sizes.
    if (byte(bytes, 23) !== 0x9d || byte(bytes, 24) !== 0x01 || byte(bytes, 25) !== 0x2a)
      return undefined
    return {
      format: 'webp',
      width: u16le(bytes, 26) & 0x3fff,
      height: u16le(bytes, 28) & 0x3fff,
      animated: false,
      frames: 1,
    }
  }
  if (chunk === 'VP8L') {
    if (byte(bytes, 20) !== 0x2f) return undefined
    const b0 = byte(bytes, 21)
    const b1 = byte(bytes, 22)
    const b2 = byte(bytes, 23)
    const b3 = byte(bytes, 24)
    const width = 1 + (b0 | ((b1 & 0x3f) << 8))
    const height = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10))
    return { format: 'webp', width, height, animated: false, frames: 1 }
  }
  if (chunk === 'VP8X') {
    const flags = byte(bytes, 20)
    const frames = (flags & 0x02) !== 0 ? webpFrames(bytes) : 1
    if (frames === undefined) return undefined
    return {
      format: 'webp',
      width: 1 + u24le(bytes, 24),
      height: 1 + u24le(bytes, 27),
      animated: frames > 1,
      frames: Math.max(1, frames),
    }
  }
  return undefined
}

/** Count an animated WebP's `ANMF` chunks (bounded by the RIFF size); `undefined` when broken. */
function webpFrames(bytes: Uint8Array): number | undefined {
  const riffEnd = Math.min(bytes.length, 8 + u32le(bytes, 4))
  let frames = 0
  let at = 12
  while (at + 8 <= riffEnd) {
    const size = u32le(bytes, at + 4)
    if (fourcc(bytes, at) === 'ANMF') frames++
    const next = at + 8 + size + (size % 2)
    if (next <= at) return undefined
    at = next
  }
  return frames
}
