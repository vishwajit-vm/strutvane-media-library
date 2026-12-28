/**
 * Image drivers: what makes conversions (thumbnails, responsive widths).
 *
 * Two ship with the package:
 *
 * - **sharp** (libvips), when the app has it installed. It is an optional peer dependency:
 *   sharp 0.35 ships prebuilt binaries as optional packages and has no install script, so it
 *   installs under the `strict-allow-scripts` guard every Strutvane app uses.
 * - **pure**, always available: it can't resize (there is no decoder in plain TypeScript that is
 *   fast and safe enough), so conversions are recorded as `skipped` and the original is served.
 *
 * Probing and metadata stripping never need a driver: they run in plain TypeScript on every
 * upload (`probe.ts`, `strip.ts`), so the upload rules hold even without sharp.
 *
 * @module
 */
import type { ConversionSpec } from '../settings.ts'
import { FORMAT_MIME } from './probe.ts'

/**
 * One converted image.
 *
 * @example
 * const out: ConvertedImage = { bytes, mime: 'image/webp', width: 200, height: 150 }
 */
export interface ConvertedImage {
  readonly bytes: Uint8Array
  readonly mime: string
  readonly width: number
  readonly height: number
}

/**
 * Limits every driver must apply to its input (the same ones the upload probe checked, applied
 * again by the decoder in case the probe and the decoder disagree about a file).
 *
 * @example
 * const limits: DecodeLimits = { maxPixels: 40_000_000, timeoutSeconds: 30 }
 */
export interface DecodeLimits {
  readonly maxPixels: number
  readonly timeoutSeconds: number
}

/**
 * Makes conversions. Bind your own under `MediaImageDriverToken` (another library, a remote
 * service) and the package uses it.
 *
 * @example
 * const driver: ImageDriver = { name: 'mine', resizes: true, async convert(bytes, spec, limits) { … } }
 */
export interface ImageDriver {
  /** For logs and `media:clean` output. */
  readonly name: string
  /** `false`: conversions are recorded as `skipped` and never attempted. */
  readonly resizes: boolean
  /**
   * Make one conversion of a raster image. Must never enlarge, must honour `limits`, must drop
   * all metadata from the output, and should stop early when `signal` aborts.
   */
  convert(
    bytes: Uint8Array,
    spec: ConversionSpec,
    limits: DecodeLimits,
    signal?: AbortSignal,
  ): Promise<ConvertedImage>
}

/**
 * The driver that can't resize: conversions are `skipped`, and the original is served instead.
 *
 * @example
 * pureDriver.resizes // false
 */
export const pureDriver: ImageDriver = Object.freeze({
  name: 'pure',
  resizes: false,
  convert(): Promise<ConvertedImage> {
    return Promise.reject(new Error('The pure image driver cannot resize images.'))
  },
})

/** The part of sharp's API this package uses (typed here, so sharp's types never leak into ours). */
interface SharpPipeline {
  rotate(): SharpPipeline
  resize(options: {
    readonly width?: number
    readonly height?: number
    readonly fit: 'cover' | 'contain' | 'inside'
    readonly withoutEnlargement: boolean
  }): SharpPipeline
  toFormat(format: 'webp' | 'jpeg' | 'png', options: { readonly quality: number }): SharpPipeline
  timeout(options: { readonly seconds: number }): SharpPipeline
  toBuffer(options: { readonly resolveWithObject: true }): Promise<{
    readonly data: Uint8Array
    readonly info: { readonly width: number; readonly height: number }
  }>
}

/** sharp's default export, as this package calls it. */
export type SharpFactory = (
  input: Uint8Array,
  options: {
    readonly limitInputPixels: number
    readonly failOn: 'error'
    readonly animated: false
    readonly sequentialRead: true
  },
) => SharpPipeline

/**
 * A driver over sharp. `factory` is sharp's default export.
 *
 * @example
 * const driver = sharpDriver((await import('sharp')).default)
 */
export function sharpDriver(factory: SharpFactory): ImageDriver {
  return Object.freeze({
    name: 'sharp',
    resizes: true,
    async convert(
      bytes: Uint8Array,
      spec: ConversionSpec,
      limits: DecodeLimits,
      signal?: AbortSignal,
    ): Promise<ConvertedImage> {
      signal?.throwIfAborted()
      // animated: false takes the first frame only: an animated GIF's thumbnail is a still, and a
      // many-frame file can't multiply the decoding work.
      const { data, info } = await factory(bytes, {
        limitInputPixels: limits.maxPixels,
        failOn: 'error',
        animated: false,
        sequentialRead: true,
      })
        .rotate() // apply the EXIF orientation, so the output (which has no EXIF) displays upright
        .resize({
          ...(spec.width === undefined ? {} : { width: spec.width }),
          ...(spec.height === undefined ? {} : { height: spec.height }),
          fit: spec.fit,
          withoutEnlargement: true,
        })
        .toFormat(spec.format, { quality: spec.quality })
        .timeout({ seconds: limits.timeoutSeconds })
        .toBuffer({ resolveWithObject: true })
      signal?.throwIfAborted()
      return { bytes: data, mime: FORMAT_MIME[spec.format], width: info.width, height: info.height }
    },
  })
}

/** How the module loader is reached (tests replace it to simulate an app without sharp). */
export type ModuleLoader = (specifier: string) => Promise<unknown>

const nativeImport: ModuleLoader = (specifier) => import(specifier)

/**
 * Why sharp didn't load: it isn't installed (`missing`), or it is installed but its native
 * binary failed to load (`broken`: a wrong platform build, a missing libvips), which must never
 * pass for "not installed" (RFC-0033 §6.1: a boot warning, never a silent fallback).
 */
export type DriverFailure = 'missing' | 'broken'

/**
 * The driver for a setting: `sharp` (must load), `pure`, or `auto` (sharp when it loads, else
 * pure). The specifier is a variable so bundlers never try to include sharp. sharp's own cache is
 * turned off (`sharp.cache(false)`): one 40 MP decode can hold hundreds of MB, and the package
 * never converts the same file twice in a process.
 *
 * @throws Error when `sharp` is asked for and can't be loaded
 * @example
 * const driver = await loadDriver('auto', undefined, (why) => logger.warn(`sharp ${why}`))
 */
export async function loadDriver(
  setting: 'auto' | 'sharp' | 'pure',
  load: ModuleLoader = nativeImport,
  onFailure?: (failure: DriverFailure) => void,
): Promise<ImageDriver> {
  if (setting === 'pure') return pureDriver
  try {
    const loaded = (await load('sharp')) as { readonly default?: unknown }
    const factory = loaded.default
    if (typeof factory !== 'function') throw new TypeError('sharp has no default export')
    const cache: unknown = (factory as { readonly cache?: unknown }).cache
    if (typeof cache === 'function') (cache as (enabled: boolean) => unknown)(false)
    return sharpDriver(factory as SharpFactory)
  } catch (error) {
    onFailure?.(isMissingModule(error) ? 'missing' : 'broken')
    if (setting === 'sharp') throw error
    return pureDriver
  }
}

/** Node's "no such package" error for sharp itself (not for a dependency inside sharp). */
function isMissingModule(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') &&
    /['"]sharp['"]/.test(error.message)
  )
}

/**
 * Runs one task at a time: the media service converts one item at once per process, so two
 * 40 MP decodes never share its memory (RFC-0033 §6.1), whoever asks (a worker, the `sync`
 * queue, an upload with `queue: false`, app code).
 *
 * @example
 * const lane = new OneAtATime()
 * await lane.run(() => convert(uuid), signal)
 */
export class OneAtATime {
  #tail: Promise<unknown> = Promise.resolve()

  /**
   * Run `task` once every task queued before it has settled. When `signal` aborts while it
   * waits, the caller is answered at once and the task never starts.
   */
  run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const turn = this.#tail.then(() => {
      signal?.throwIfAborted()
      return task()
    })
    this.#tail = turn.catch(() => undefined)
    if (signal === undefined) return turn
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => reject(signal.reason)
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      turn.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }
}
