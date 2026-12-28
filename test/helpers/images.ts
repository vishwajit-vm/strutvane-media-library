/**
 * Test images: real files made with sharp (a dev dependency), with metadata planted in them, and
 * hand-built headers for the attacks (decompression bombs, truncation, polyglots).
 */
import sharp from 'sharp'

/** A solid-colour image in a format, optionally with EXIF (camera, GPS, orientation) planted. */
export async function image(
  format: 'jpeg' | 'png' | 'webp' | 'gif',
  width = 64,
  height = 48,
  options: { readonly exif?: boolean; readonly orientation?: number } = {},
): Promise<Uint8Array> {
  let pipeline = sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } },
  })
  if (options.exif === true)
    pipeline = pipeline.withExif({
      IFD0: { Artist: 'Jane Planted', Copyright: 'SECRET-OWNER', Make: 'TestCam' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '51/1 30/1 0/1',
        GPSLongitudeRef: 'W',
        GPSLongitude: '0/1 7/1 0/1',
      },
    })
  if (options.orientation !== undefined)
    pipeline = pipeline.withMetadata({ orientation: options.orientation })
  const out =
    format === 'jpeg'
      ? pipeline.jpeg()
      : format === 'png'
        ? pipeline.png()
        : format === 'webp'
          ? pipeline.webp()
          : pipeline.gif()
  return new Uint8Array(await out.toBuffer())
}

/** Does `bytes` contain the ASCII text? */
export function contains(bytes: Uint8Array, text: string): boolean {
  return Buffer.from(bytes).includes(Buffer.from(text, 'latin1'))
}

function u32be(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

/** A PNG header declaring `width × height` (a decompression bomb's shape): IHDR + IEND only. */
export function pngHeader(width: number, height: number): Uint8Array {
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...u32be(13),
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32be(width),
    ...u32be(height),
    8,
    2,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    ...u32be(0),
    0x49,
    0x45,
    0x4e,
    0x44,
    0xae,
    0x42,
    0x60,
    0x82,
  ])
}

/** A tiny GIF whose logical screen is small but whose frame is `width × height`. */
export function gifWithFrame(width: number, height: number): Uint8Array {
  const le = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff]
  return Uint8Array.from([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    ...le(1),
    ...le(1),
    0x00,
    0,
    0,
    0x2c,
    ...le(0),
    ...le(0),
    ...le(width),
    ...le(height),
    0x00,
    0x02,
    0x02,
    0x4c,
    0x01,
    0x00,
    0x3b,
  ])
}

/** A GIF with a comment and an XMP application extension planted before the frame. */
export function gifWithComments(): Uint8Array {
  const le = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff]
  const comment = [...Buffer.from('SECRET-COMMENT')]
  const xmp = [...Buffer.from('XMP DataXMP')]
  const payload = [...Buffer.from('SECRET-XMP')]
  return Uint8Array.from([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    ...le(2),
    ...le(2),
    0x80,
    0,
    0,
    0,
    0,
    0,
    255,
    255,
    255,
    0x21,
    0xfe,
    comment.length,
    ...comment,
    0x00,
    0x21,
    0xff,
    11,
    ...xmp,
    payload.length,
    ...payload,
    0x00,
    0x21,
    0xf9,
    4,
    0,
    0,
    0,
    0,
    0x00,
    0x2c,
    ...le(0),
    ...le(0),
    ...le(2),
    ...le(2),
    0x00,
    0x02,
    0x02,
    0x44,
    0x01,
    0x00,
    0x3b,
  ])
}

/** An image with a ZIP (or any payload) appended after its end: an image/archive polyglot. */
export function polyglot(
  image: Uint8Array,
  payload = 'PK\u0003\u0004<?php system($_GET["c"]); ?>',
): Uint8Array {
  return Uint8Array.from([...image, ...Buffer.from(payload, 'latin1')])
}

/** An SVG that runs script when opened inline. */
export const SCRIPT_SVG: Uint8Array = new TextEncoder().encode(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(document.cookie)</script></svg>',
)

/** A minimal valid PDF. */
export const PDF: Uint8Array = new TextEncoder().encode(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
)

/** An HTML page that claims to be an image by name only. */
export const HTML: Uint8Array = new TextEncoder().encode(
  '<!DOCTYPE html><html><body><script>alert(1)</script></body></html>',
)

/** A looping animated GIF of `frames` 2 × 2 frames, built by hand. */
export function animatedGif(frames: number): Uint8Array {
  const le = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff]
  const frame = [
    0x21,
    0xf9,
    4,
    0x04,
    10,
    0,
    0,
    0x00,
    0x2c,
    ...le(0),
    ...le(0),
    ...le(2),
    ...le(2),
    0x00,
    0x02,
    0x02,
    0x44,
    0x01,
    0x00,
  ]
  return Uint8Array.from([
    0x47,
    0x49,
    0x46,
    0x38,
    0x39,
    0x61,
    ...le(2),
    ...le(2),
    0x80,
    0,
    0,
    0,
    0,
    0,
    255,
    255,
    255,
    0x21,
    0xff,
    11,
    ...Buffer.from('NETSCAPE2.0'),
    3,
    1,
    0,
    0,
    0x00,
    ...Array.from({ length: frames }, () => frame).flat(),
    0x3b,
  ])
}
