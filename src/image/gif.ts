/**
 * A GIF block walker: every frame's position and size, and the byte ranges of the blocks worth
 * keeping (header, colour tables, graphic control, image data, the looping extension), so the
 * stripper can drop comments and foreign application extensions (XMP lives in one) without
 * decoding LZW data.
 *
 * @module
 */
import { byte, hasAscii, Truncated, u16le } from './bytes.ts'

/** One frame's descriptor. */
export interface GifFrame {
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/** What {@link walkGif} found: the frames, and `[start, end)` ranges to keep, in order. */
export interface GifWalk {
  readonly frames: readonly GifFrame[]
  readonly keep: readonly (readonly [number, number])[]
}

/** The most frames walked (each needs at least a few bytes, so this only bounds pathological files). */
export const MAX_GIF_FRAMES = 10_000

/**
 * Walk a GIF's blocks. `undefined` when the structure is broken (unknown block, missing trailer,
 * too many frames); {@link Truncated} propagates to the caller's catch.
 *
 * @example
 * walkGif(bytes)?.frames.length
 */
export function walkGif(bytes: Uint8Array): GifWalk | undefined {
  const keep: [number, number][] = []
  const frames: GifFrame[] = []
  const packed = byte(bytes, 10)
  let at = 13 + ((packed & 0x80) !== 0 ? 3 * 2 ** ((packed & 0x07) + 1) : 0)
  if (at > bytes.length) throw new Truncated('truncated')
  keep.push([0, at])
  for (;;) {
    const start = at
    const introducer = byte(bytes, at)
    if (introducer === 0x3b) {
      keep.push([at, at + 1])
      return { frames, keep }
    }
    if (introducer === 0x21) {
      const label = byte(bytes, at + 1)
      at += 2
      let wanted = label === 0xf9 || label === 0x01
      if (label === 0xff) {
        const size = byte(bytes, at)
        wanted =
          size === 11 &&
          (hasAscii(bytes, at + 1, 'NETSCAPE2.0') || hasAscii(bytes, at + 1, 'ANIMEXTS1.0'))
      }
      at = skipSubBlocks(bytes, at)
      if (wanted) keep.push([start, at])
      continue
    }
    if (introducer === 0x2c) {
      if (frames.length >= MAX_GIF_FRAMES) return undefined
      frames.push({
        left: u16le(bytes, at + 1),
        top: u16le(bytes, at + 3),
        width: u16le(bytes, at + 5),
        height: u16le(bytes, at + 7),
      })
      const flags = byte(bytes, at + 9)
      at += 10 + ((flags & 0x80) !== 0 ? 3 * 2 ** ((flags & 0x07) + 1) : 0)
      byte(bytes, at) // LZW minimum code size
      at = skipSubBlocks(bytes, at + 1)
      keep.push([start, at])
      continue
    }
    return undefined
  }
}

/** Skip size-prefixed sub-blocks up to and including the zero terminator. */
function skipSubBlocks(bytes: Uint8Array, from: number): number {
  let at = from
  for (;;) {
    const size = byte(bytes, at)
    at += 1 + size
    if (size === 0) return at
    if (at > bytes.length) throw new Truncated('truncated')
  }
}
