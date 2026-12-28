/**
 * Reading bytes with a hard cap, so a file larger than expected can never be buffered whole, and
 * streaming a file to a disk while counting and hashing it (RFC-0033 §5.2: only raster images,
 * which are probed and stripped, are ever held in memory).
 *
 * @module
 */
import { createHash } from 'node:crypto'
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

/**
 * The first `size` bytes of a stream (fewer when it is shorter), and a stream of **all** its
 * bytes (the head replayed, then the rest), so a file can be sniffed before it is stored
 * without being buffered whole.
 *
 * @example
 * const { head, body } = await splitHead(file.stream(), 4100)
 * detectMime(head)
 */
export async function splitHead(
  stream: ReadableStream<Uint8Array>,
  size: number,
): Promise<{ readonly head: Uint8Array; readonly body: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let read = 0
  let done = false
  try {
    while (read < size) {
      const next = await reader.read()
      if (next.done) {
        done = true
        break
      }
      chunks.push(next.value)
      read += next.value.length
    }
  } catch (error) {
    reader.releaseLock()
    throw error
  }
  const head = concat(chunks)
  let replayed = false
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!replayed) {
        replayed = true
        if (head.length > 0) {
          controller.enqueue(head)
          return
        }
      }
      if (done) {
        controller.close()
        return
      }
      const next = await reader.read()
      if (next.done) controller.close()
      else controller.enqueue(next.value)
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined)
    },
  })
  return { head: head.subarray(0, size), body }
}

/**
 * What {@link meter} counted once the stream was read to its end.
 *
 * @example
 * const { size, sha256 } = metered.result()
 */
export interface MeterResult {
  readonly size: number
  readonly sha256: string
}

/**
 * Pass a stream through, counting and hashing it; one byte over `max` errors the stream with
 * {@link TooLarge}, so a writer reading it stops (the partial file is the caller's to delete).
 *
 * @example
 * const metered = meter(body, collection.maxSize)
 * await disk.put(key, metered.stream)
 * metered.result().sha256
 */
export function meter(
  stream: ReadableStream<Uint8Array>,
  max: number,
): { readonly stream: ReadableStream<Uint8Array>; result(): MeterResult } {
  const hash = createHash('sha256')
  const reader = stream.getReader()
  let size = 0
  let digest: string | undefined
  const counted = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let next: Awaited<ReturnType<typeof reader.read>>
      try {
        next = await reader.read()
      } catch (error) {
        // The sender went away (an aborted upload): not the disk's fault, and not a server error.
        controller.error(new SourceFailed('the source stream failed', { cause: error }))
        return
      }
      if (next.done) {
        digest = hash.digest('hex')
        controller.close()
        return
      }
      size += next.value.length
      if (size > max) {
        await reader.cancel().catch(() => undefined)
        controller.error(new TooLarge('too large'))
        return
      }
      hash.update(next.value)
      controller.enqueue(next.value)
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined)
    },
  })
  return {
    stream: counted,
    result() {
      if (digest === undefined) throw new Error('meter: the stream was not read to its end')
      return { size, sha256: digest }
    },
  }
}

/** The stream a file was read from failed (the sender disconnected), as opposed to the disk. */
export class SourceFailed extends Error {
  override readonly name = 'SourceFailed'
}

/**
 * Is `error`, or one of its causes, an instance of `type` (however a disk wrapped it)?
 *
 * @example
 * causedBy(error, TooLarge)
 */
export function causedBy(error: unknown, type: abstract new (...args: never[]) => Error): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (current instanceof type) return true
    current = (current as Error).cause
  }
  return false
}
