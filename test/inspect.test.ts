/**
 * The collection rules on raw bytes (`inspectFile`): frame limits for animations and image types
 * the stripper can't clean (security-review regressions).
 */
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { inspectFile } from '../src/inspect.ts'
import { resolveSettings } from '../src/settings.ts'
import { animatedGif, apng, image } from './helpers/images.ts'

function rules(accept: readonly string[], images: Record<string, unknown> = {}) {
  const settings = resolveSettings({
    images,
    models: { products: { collections: { files: { accept } } } },
  })
  const collection = settings.models['products']?.collections['files']
  if (collection === undefined) throw new Error('no collection')
  return { collection, images: settings.images }
}

function outcome(
  bytes: Uint8Array,
  accept: readonly string[],
  images: Record<string, unknown> = {},
): string {
  const { collection, images: limits } = rules(accept, images)
  const result = inspectFile(bytes, collection, limits)
  return result.ok ? `ok:${result.file.mime}` : result.issues.map((i) => i.code).join(',')
}

describe('animation limits', () => {
  it('refuses more frames than images.maxFrames (GIF, APNG)', async () => {
    expect(outcome(animatedGif(301), ['image/*'])).toBe('too_many_frames')
    expect(outcome(animatedGif(300), ['image/*'])).toBe('ok:image/gif')
    expect(outcome(apng(await image('png', 10, 10), 1_000_000), ['image/*'])).toBe(
      'too_many_frames',
    )
    expect(outcome(animatedGif(20), ['image/*'], { maxFrames: 10 })).toBe('too_many_frames')
  })

  it('refuses animations whose frames hold more than the total pixel budget', () => {
    // 5,000 frames of 500 × 500: 1.25 billion pixels in all, each frame well under maxPixels.
    expect(outcome(animatedGif(5000, 500), ['image/*'], { maxFrames: 10_000 })).toBe(
      'image_too_large',
    )
  })
})

describe('image types the stripper can not clean', () => {
  it('refuses a TIFF (with GPS data) through image/*, and accepts it only when named exactly', async () => {
    const tiff = new Uint8Array(
      await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } })
        .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } })
        .tiff()
        .toBuffer(),
    )
    expect(outcome(tiff, ['image/*'])).toBe('file_type_not_allowed')
    expect(outcome(tiff, ['*/*'])).toBe('file_type_not_allowed')
    expect(outcome(tiff, ['image/tiff'])).toBe('ok:image/tiff')
    expect(outcome(tiff, ['image/*'], { stripMetadata: false })).toBe('ok:image/tiff')
  })
})
