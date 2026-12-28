/**
 * Bounds-checked reads for the image parsers. Every read past the end throws {@link Truncated},
 * which the parsers turn into "corrupt": a hostile header can never make a parser read outside
 * the buffer or loop forever (every loop below advances by at least one byte).
 *
 * @module
 */

/** A structure ended before its declared length. */
export class Truncated extends Error {
  override readonly name = 'Truncated'
}

/** A big-endian unsigned 16-bit value at `at`. */
export function u16be(bytes: Uint8Array, at: number): number {
  return (byte(bytes, at) << 8) | byte(bytes, at + 1)
}

/** A little-endian unsigned 16-bit value at `at`. */
export function u16le(bytes: Uint8Array, at: number): number {
  return byte(bytes, at) | (byte(bytes, at + 1) << 8)
}

/** A little-endian unsigned 24-bit value at `at`. */
export function u24le(bytes: Uint8Array, at: number): number {
  return byte(bytes, at) | (byte(bytes, at + 1) << 8) | (byte(bytes, at + 2) << 16)
}

/** A big-endian unsigned 32-bit value at `at`. */
export function u32be(bytes: Uint8Array, at: number): number {
  return (
    byte(bytes, at) * 0x1000000 +
    ((byte(bytes, at + 1) << 16) | (byte(bytes, at + 2) << 8) | byte(bytes, at + 3))
  )
}

/** A little-endian unsigned 32-bit value at `at`. */
export function u32le(bytes: Uint8Array, at: number): number {
  return (
    byte(bytes, at + 3) * 0x1000000 +
    ((byte(bytes, at + 2) << 16) | (byte(bytes, at + 1) << 8) | byte(bytes, at))
  )
}

/** Four bytes at `at` as ASCII (`'IHDR'`, `'VP8 '`). */
export function fourcc(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(
    byte(bytes, at),
    byte(bytes, at + 1),
    byte(bytes, at + 2),
    byte(bytes, at + 3),
  )
}

/** Does `bytes` hold `ascii` at `at`? */
export function hasAscii(bytes: Uint8Array, at: number, ascii: string): boolean {
  if (at + ascii.length > bytes.length) return false
  for (let i = 0; i < ascii.length; i++) if (bytes[at + i] !== ascii.charCodeAt(i)) return false
  return true
}

/** The byte at `at`, or {@link Truncated}. */
export function byte(bytes: Uint8Array, at: number): number {
  const value = bytes[at]
  if (value === undefined) throw new Truncated('truncated')
  return value
}

/** `bytes[start, end)`, or {@link Truncated} when `end` is past the end. */
export function slice(bytes: Uint8Array, start: number, end: number): Uint8Array {
  if (start < 0 || end < start || end > bytes.length) throw new Truncated('truncated')
  return bytes.subarray(start, end)
}

/** Joins chunks into one buffer. */
export function concat(chunks: readonly Uint8Array[]): Uint8Array {
  let size = 0
  for (const chunk of chunks) size += chunk.length
  const out = new Uint8Array(size)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}
