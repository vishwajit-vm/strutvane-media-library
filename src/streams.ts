/**
 * Reading bytes with a hard cap, so a file larger than expected can never be buffered whole.
 *
 * @module
 */
import { concat } from './image/bytes.ts'

/** The stream had more bytes than allowed. */
export class TooLarge extends Error {
  override readonly name = 'TooLarge'
}

/**
 * Read a stream into memory, stopping (and cancelling the stream) at `max + 1` bytes.
 *
 * @throws TooLarge when the stream holds more than `max` bytes
 * @example
 * const bytes = await readCapped(file.stream(), 10 * 1024 * 1024)
 */
export async function readCapped(
  stream: ReadableStream<Uint8Array>,
  max: number,
): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > max) {
        await reader.cancel().catch(() => undefined)
        throw new TooLarge('too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return concat(chunks)
}
