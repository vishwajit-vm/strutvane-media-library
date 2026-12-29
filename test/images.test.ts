/**
 * The pure-TS image code: the header probe, the metadata stripper and the EXIF orientation,
 * against real files from sharp, hand-built attack headers and fuzzed input.
 */
import * as fc from 'fast-check'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { concat } from '../src/image/bytes.ts'
import { exifOrientation, orientationSegment } from '../src/image/exif.ts'
import { formatOf, probeImage } from '../src/image/probe.ts'
import { stripMetadata } from '../src/image/strip.ts'
import {
  animatedGif,
  animatedWebp,
  apng,
  contains,
  gifWithComments,
  gifWithFrame,
  image,
  plantedJpeg,
  pngHeader,
  polyglot,
} from './helpers/images.ts'

const FORMATS = ['jpeg', 'png', 'webp', 'gif'] as const

describe('probeImage', () => {
  it.each(FORMATS)('reads the size of a real %s', async (format) => {
    const bytes = await image(format, 123, 45)
    expect(probeImage(bytes)).toEqual({
      format,
      width: 123,
      height: 45,
      animated: false,
      frames: 1,
    })
  })

  it('reads a declared size without decoding (a 50,000 × 50,000 PNG of 57 bytes)', () => {
    expect(probeImage(pngHeader(50_000, 50_000))).toMatchObject({
      format: 'png',
      width: 50_000,
      height: 50_000,
    })
  })

  it('takes a GIF frame larger than its logical screen into account', () => {
    expect(probeImage(gifWithFrame(30_000, 20_000))).toMatchObject({
      width: 30_000,
      height: 20_000,
    })
  })

  it('reads lossless and extended WebP headers', async () => {
    const lossless = new Uint8Array(
      await sharp({ create: { width: 33, height: 17, channels: 4, background: '#0f0' } })
        .webp({ lossless: true })
        .toBuffer(),
    )
    expect(probeImage(lossless)).toMatchObject({ width: 33, height: 17 })
    const alpha = new Uint8Array(
      await sharp({
        create: { width: 21, height: 9, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } },
      })
        .webp()
        .toBuffer(),
    )
    expect(probeImage(alpha)).toMatchObject({ width: 21, height: 9 })
  })

  it('flags animation', async () => {
    expect(probeImage(animatedGif(2))).toMatchObject({ animated: true, frames: 2 })
    expect(probeImage(animatedGif(1))).toMatchObject({ animated: false, frames: 1 })
  })

  it('refuses zero sizes, unknown formats, truncation and inconsistent headers', async () => {
    expect(probeImage(pngHeader(0, 10))).toBeUndefined()
    expect(probeImage(new Uint8Array([1, 2, 3]))).toBeUndefined()
    const jpeg = await image('jpeg')
    expect(probeImage(jpeg.subarray(0, 20))).toBeUndefined()
    expect(probeImage(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]))).toBeUndefined()
    expect(
      probeImage(
        Uint8Array.from([
          ...new TextEncoder().encode('RIFF'),
          0,
          0,
          0,
          0,
          ...new TextEncoder().encode('WEBPJUNK'),
        ]),
      ),
    ).toBeUndefined()
  })

  it('maps MIME types to formats', () => {
    expect(formatOf('image/png')).toBe('png')
    expect(formatOf('image/svg+xml')).toBeUndefined()
  })

  it('never throws and never reports an impossible size on fuzzed input', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
        const found = probeImage(bytes)
        if (found !== undefined) expect(found.width * found.height).toBeGreaterThan(0)
      }),
      { numRuns: 2000 },
    )
  })

  it('never throws on mutated real headers', async () => {
    const seeds = await Promise.all(FORMATS.map((format) => image(format, 20, 20)))
    await fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.array(fc.tuple(fc.nat(400), fc.nat(255)), { maxLength: 8 }),
        fc.nat(600),
        (which, edits, cut) => {
          const seed = Uint8Array.from(seeds[which] ?? [])
          for (const [at, value] of edits) if (at < seed.length) seed[at] = value
          const bytes = seed.subarray(0, Math.min(seed.length, cut + 1))
          probeImage(bytes)
          for (const format of FORMATS) stripMetadata(bytes, format)
        },
      ),
      { numRuns: 1500 },
    )
  })
})

describe('stripMetadata', () => {
  it.each(['jpeg', 'png', 'webp'] as const)(
    'removes planted EXIF and GPS from a %s and keeps the picture',
    async (format) => {
      const bytes = await image(format, 40, 30, { exif: true })
      expect(contains(bytes, 'SECRET-OWNER')).toBe(true)
      const clean = stripMetadata(bytes, format)
      expect(clean).toBeDefined()
      if (clean === undefined) return
      expect(contains(clean, 'SECRET-OWNER')).toBe(false)
      expect(contains(clean, 'Jane Planted')).toBe(false)
      expect(contains(clean, 'TestCam')).toBe(false)
      const meta = await sharp(clean).metadata()
      expect([meta.width, meta.height, meta.exif]).toEqual([40, 30, undefined])
      // The pixels are untouched: decoding both gives the same raw data.
      expect(await sharp(clean).raw().toBuffer()).toEqual(await sharp(bytes).raw().toBuffer())
    },
  )

  it('drops GIF comments and foreign application extensions but keeps the frame', async () => {
    const bytes = gifWithComments()
    const clean = stripMetadata(bytes, 'gif')
    expect(clean).toBeDefined()
    if (clean === undefined) return
    expect(contains(clean, 'SECRET-COMMENT')).toBe(false)
    expect(contains(clean, 'SECRET-XMP')).toBe(false)
    expect(probeImage(clean)).toMatchObject({ width: 2, height: 2 })
    expect((await sharp(clean).metadata()).width).toBe(2)
  })

  it('keeps a looping animation intact', async () => {
    const animated = animatedGif(3)
    expect((await sharp(animated, { animated: true }).metadata()).pages).toBe(3)
    const clean = stripMetadata(animated, 'gif')
    expect(
      clean === undefined ? undefined : (await sharp(clean, { animated: true }).metadata()).pages,
    ).toBe(3)
  })

  it.each(FORMATS)('drops anything appended after a %s ends (polyglots)', async (format) => {
    const bytes = polyglot(await image(format))
    const clean = stripMetadata(bytes, format)
    expect(clean).toBeDefined()
    if (clean === undefined) return
    expect(contains(clean, '<?php')).toBe(false)
    expect(contains(clean, 'PK')).toBe(false)
  })

  it('keeps a JPEG orientation as a minimal EXIF block, and nothing else of the EXIF', async () => {
    const bytes = await image('jpeg', 40, 20, { exif: true, orientation: 6 })
    const clean = stripMetadata(bytes, 'jpeg')
    if (clean === undefined) throw new Error('strip failed')
    const meta = await sharp(clean).metadata()
    expect(meta.orientation).toBe(6)
    expect(contains(clean, 'SECRET-OWNER')).toBe(false)
  })

  it('removes JPEG comments and drops a JFXX thumbnail segment', async () => {
    const jpeg = await image('jpeg')
    const comment = Uint8Array.from([
      0xff,
      0xfe,
      0x00,
      0x0f,
      ...new TextEncoder().encode('SECRET-COMMNT'),
    ])
    const jfxx = Uint8Array.from([
      0xff,
      0xe0,
      0x00,
      0x0a,
      ...new TextEncoder().encode('JFXX\0'),
      0x10,
      0,
      0,
    ])
    const planted = concat([jpeg.subarray(0, 2), comment, jfxx, jpeg.subarray(2)])
    const clean = stripMetadata(planted, 'jpeg')
    if (clean === undefined) throw new Error('strip failed')
    expect(contains(clean, 'SECRET-COMMNT')).toBe(false)
    expect(contains(clean, 'JFXX')).toBe(false)
    expect((await sharp(clean).metadata()).width).toBe(64)
  })

  it('keeps a progressive JPEG decodable', async () => {
    const progressive = new Uint8Array(
      await sharp({ create: { width: 50, height: 50, channels: 3, background: '#123456' } })
        .withExif({ IFD0: { Artist: 'SECRET-OWNER' } })
        .jpeg({ progressive: true })
        .toBuffer(),
    )
    const clean = stripMetadata(progressive, 'jpeg')
    if (clean === undefined) throw new Error('strip failed')
    expect(contains(clean, 'SECRET-OWNER')).toBe(false)
    expect(await sharp(clean).raw().toBuffer()).toEqual(await sharp(progressive).raw().toBuffer())
  })

  it('refuses broken structures', async () => {
    expect(stripMetadata(new Uint8Array([0xff, 0xd8, 0x00]), 'jpeg')).toBeUndefined()
    expect(stripMetadata(new Uint8Array([0x89, 0x50]), 'png')).toBeUndefined()
    const png = await image('png')
    const wrongFirst = Uint8Array.from(png)
    wrongFirst.set(new TextEncoder().encode('tEXt'), 12)
    expect(stripMetadata(wrongFirst, 'png')).toBeUndefined()
    expect(stripMetadata(png.subarray(0, png.length - 12), 'png')).toBeUndefined()
    expect(stripMetadata(gifWithComments().subarray(0, 30), 'gif')).toBeUndefined()
    const webp = await image('webp')
    expect(stripMetadata(webp.subarray(0, 20), 'webp')).toBeUndefined()
    expect(
      stripMetadata(new TextEncoder().encode('RIFF\u0004\u0000\u0000\u0000WEBP'), 'webp'),
    ).toBeUndefined()
    expect(stripMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xd8]), 'jpeg')).toBeUndefined()
  })
})

describe('EXIF orientation', () => {
  it('reads it from both byte orders and ignores the normal value', () => {
    const segment = orientationSegment(8)
    expect(exifOrientation(segment.subarray(4))).toBe(8)
    expect(exifOrientation(orientationSegment(1).subarray(4))).toBeUndefined()
    const little = Uint8Array.from([
      ...new TextEncoder().encode('Exif\0\0'),
      0x49,
      0x49,
      0x2a,
      0x00,
      0x08,
      0,
      0,
      0,
      0x01,
      0x00,
      0x12,
      0x01,
      0x03,
      0x00,
      0x01,
      0,
      0,
      0,
      0x03,
      0x00,
      0,
      0,
      0,
      0,
      0,
      0,
    ])
    expect(exifOrientation(little)).toBe(3)
  })

  it('refuses malformed blocks', () => {
    expect(exifOrientation(new TextEncoder().encode('nope'))).toBeUndefined()
    expect(exifOrientation(new TextEncoder().encode('Exif\0\0XX'))).toBeUndefined()
    expect(
      exifOrientation(
        Uint8Array.from([...new TextEncoder().encode('Exif\0\0MM'), 0, 41, 0, 0, 0, 8]),
      ),
    ).toBeUndefined()
    const wrongType = orientationSegment(6).subarray(4)
    const copy = Uint8Array.from(wrongType)
    copy[19] = 4 // LONG instead of SHORT
    expect(exifOrientation(copy)).toBeUndefined()
    expect(exifOrientation(orientationSegment(6).subarray(4, 20))).toBeUndefined()
    const noTag = Uint8Array.from(orientationSegment(6).subarray(4))
    noTag[16] = 0x01
    noTag[17] = 0x13
    expect(exifOrientation(noTag)).toBeUndefined()
  })
})

describe('frame counts', () => {
  it('reads an APNG’s declared frame count and counts animated WebP frames', async () => {
    expect(probeImage(apng(await image('png', 10, 10), 1_000_000))).toMatchObject({
      animated: true,
      frames: 1_000_000,
    })
    expect(probeImage(apng(await image('png', 10, 10), 0))).toMatchObject({
      animated: false,
      frames: 1,
    })
    const still = await image('webp', 16, 16)
    expect(probeImage(animatedWebp(still, 16, 16, 'x'))).toMatchObject({
      animated: true,
      frames: 2,
      width: 16,
    })
  })
})

describe('payloads inside kept segments (regression)', () => {
  it('rebuilds JFIF and Adobe segments from their fixed fields and drops JPGn markers', async () => {
    const jpeg = await image('jpeg', 40, 30)
    const planted = plantedJpeg(jpeg, 'GPS=51.5;<script>x</script>')
    expect(contains(planted, '<script>')).toBe(true)
    const clean = stripMetadata(planted, 'jpeg')
    if (clean === undefined) throw new Error('strip failed')
    expect(contains(clean, '<script>')).toBe(false)
    expect(contains(clean, 'GPS=')).toBe(false)
    expect(probeImage(clean)).toMatchObject({ width: 40, height: 30 })
    expect(await sharp(clean).raw().toBuffer()).toEqual(await sharp(jpeg).raw().toBuffer())
    // The rebuilt JFIF segment is the fixed 16-byte form, first after SOI.
    expect([...clean.subarray(2, 6)]).toEqual([0xff, 0xe0, 0x00, 0x10])
  })

  it('drops unknown sub-chunks inside animated WebP frames and keeps the animation', async () => {
    const still = await image('webp', 16, 16)
    const animated = animatedWebp(still, 16, 16, 'SECRET-ANMF-XMP')
    expect((await sharp(animated, { animated: true }).metadata()).pages).toBe(2)
    const clean = stripMetadata(animated, 'webp')
    if (clean === undefined) throw new Error('strip failed')
    expect(contains(clean, 'SECRET-ANMF-XMP')).toBe(false)
    expect((await sharp(clean, { animated: true }).metadata()).pages).toBe(2)
    expect(probeImage(clean)).toMatchObject({ frames: 2, width: 16, height: 16 })
  })

  it('refuses a broken animation frame', async () => {
    const still = await image('webp', 16, 16)
    const animated = Uint8Array.from(animatedWebp(still, 16, 16, 'x'))
    // Make the first ANMF claim fewer bytes than its 16-byte header.
    const at = Buffer.from(animated).indexOf('ANMF')
    animated.set([4, 0, 0, 0], at + 4)
    expect(stripMetadata(animated, 'webp')).toBeUndefined()
  })
})
