/**
 * The one EXIF fact worth keeping when metadata is stripped: the orientation.
 *
 * **Why keep it?** Phones store photos sideways and say so in EXIF (tag 0x0112). Dropping EXIF
 * without rotating the pixels shows the photo on its side; rotating needs a decoder, which the
 * pure-JS path doesn't have. So the stripper drops every other tag (GPS, camera serials, owner
 * names, thumbnails, maker notes) and writes back a minimal EXIF block holding only the
 * orientation.
 *
 * @module
 */
import { hasAscii, Truncated, u16be, u16le, u32be, u32le } from './bytes.ts'

/**
 * The orientation (2–8) in an APP1 payload starting with `Exif\0\0`, or `undefined` when absent,
 * normal (1), malformed or out of range.
 *
 * @example
 * exifOrientation(app1Payload) // 6 (rotate 90° clockwise to display)
 */
export function exifOrientation(payload: Uint8Array): number | undefined {
  try {
    if (!hasAscii(payload, 0, 'Exif\0\0')) return undefined
    const tiff = payload.subarray(6)
    const little = hasAscii(tiff, 0, 'II')
    if (!little && !hasAscii(tiff, 0, 'MM')) return undefined
    const read16 = (at: number): number => (little ? u16le(tiff, at) : u16be(tiff, at))
    const read32 = (at: number): number => (little ? u32le(tiff, at) : u32be(tiff, at))
    if (read16(2) !== 42) return undefined
    const ifd = read32(4)
    const count = read16(ifd)
    for (let i = 0; i < count && i < 1000; i++) {
      const entry = ifd + 2 + i * 12
      if (read16(entry) !== 0x0112) continue
      if (read16(entry + 2) !== 3) return undefined
      const value = read16(entry + 8)
      return value >= 2 && value <= 8 ? value : undefined
    }
    return undefined
  } catch (error) {
    if (error instanceof Truncated) return undefined
    throw error
  }
}

/**
 * A complete JPEG APP1 segment (marker included) whose EXIF holds only the orientation.
 *
 * @example
 * orientationSegment(6).length // 36
 */
export function orientationSegment(orientation: number): Uint8Array {
  // "Exif\0\0" + big-endian TIFF header + IFD0 with one SHORT entry + next-IFD offset 0.
  const body = [
    0x45,
    0x78,
    0x69,
    0x66,
    0x00,
    0x00,
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08,
    0x00,
    0x01,
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation & 0xff,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ]
  const length = body.length + 2
  return Uint8Array.from([0xff, 0xe1, length >> 8, length & 0xff, ...body])
}
