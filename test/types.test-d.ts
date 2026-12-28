/**
 * Type-level tests: the public API accepts what the docs show and refuses misuse at compile time.
 */
import { describe, expectTypeOf, it } from 'vitest'
import type { ImageDriver, MediaItem, MediaService } from '../src/index.ts'
import { media, ownerOf, probeImage, stripMetadata } from '../src/index.ts'

describe('public types', () => {
  it('media() returns the service; add() takes an owner, a collection and bytes', () => {
    expectTypeOf(media).returns.toEqualTypeOf<MediaService>()
    const service = media()
    expectTypeOf(service.add)
      .parameter(0)
      .toEqualTypeOf<{ readonly table: string; readonly id: string | number }>()
    expectTypeOf(
      service.add({ table: 'products', id: 1 }, 'gallery', { bytes: new Uint8Array() }),
    ).resolves.toEqualTypeOf<MediaItem>()
    // @ts-expect-error bytes are required
    void service.add({ table: 'products', id: 1 }, 'gallery', { name: 'x' })
    // @ts-expect-error the owner needs a table
    void service.add({ id: 1 }, 'gallery', { bytes: new Uint8Array() })
    // @ts-expect-error a record id is a string or a number
    void service.add({ table: 'products', id: true }, 'gallery', { bytes: new Uint8Array() })
  })

  it('items are read-only', () => {
    const item = {} as MediaItem
    // @ts-expect-error items can not be changed in place
    item.name = 'x'
    expectTypeOf(item.conversions).toMatchTypeOf<
      Readonly<Record<string, { readonly state: string }>>
    >()
  })

  it('ownerOf takes objects only; the image helpers take bytes', () => {
    expectTypeOf(ownerOf).returns.toEqualTypeOf<{
      readonly table: string
      readonly id: string | number
    }>()
    // @ts-expect-error not an object
    ownerOf('products')
    // @ts-expect-error bytes, not a string
    probeImage('x')
    // @ts-expect-error the format is one of the known formats
    stripMetadata(new Uint8Array(), 'svg')
  })

  it('a driver has a name, says whether it resizes, and converts', () => {
    const driver: ImageDriver = {
      name: 'mine',
      resizes: true,
      convert: async (bytes) => ({ bytes, mime: 'image/webp', width: 1, height: 1 }),
    }
    expectTypeOf(driver.resizes).toEqualTypeOf<boolean>()
    // @ts-expect-error convert is required
    const broken: ImageDriver = { name: 'x', resizes: false }
    void broken
  })
})
