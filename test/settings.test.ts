/**
 * `config/media.ts`: defaults, every refusal naming its setting, and normalisation.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ACCEPT,
  DEFAULT_RESPONSIVE_WIDTHS,
  isPlainObject,
  resolveSettings,
} from '../src/settings.ts'

describe('resolveSettings', () => {
  it('has a safe default for everything', () => {
    expect(resolveSettings(undefined)).toEqual({
      disk: 'local',
      path: '/api/_media',
      routes: true,
      maxFileSize: 10 * 1024 * 1024,
      urlTtlSeconds: 300,
      urlTtlMaxSeconds: 86_400,
      queue: { queue: 'default' },
      images: {
        driver: 'auto',
        stripMetadata: true,
        maxPixels: 40_000_000,
        maxDimension: 12_000,
        maxFrames: 300,
      },
      conversions: {},
      models: {},
    })
  })

  it('resolves a full config, normalising lists', () => {
    const settings = resolveSettings({
      disk: 'media',
      path: '/admin/_media',
      routes: false,
      maxFileSize: '2MB',
      urlTtlSeconds: 60,
      queue: { connection: 'redis', queue: 'images' },
      images: {
        driver: 'pure',
        stripMetadata: false,
        maxPixels: 1000,
        maxDimension: 100,
        maxFrames: 5,
      },
      conversions: {
        thumb: { width: 100 },
        banner: { height: 50, fit: 'cover', format: 'png', quality: 90 },
      },
      models: {
        products: {
          model: 'Item',
          collections: {
            gallery: { conversions: ['thumb', 'thumb'], responsive: [640, 320, 320], maxFiles: 5 },
            hero: {
              single: true,
              responsive: true,
              accept: ['image/png', 'image/png'],
              maxSize: 1024,
            },
            docs: { responsive: false },
          },
        },
      },
    })
    expect(settings.queue).toEqual({ connection: 'redis', queue: 'images' })
    expect(settings.maxFileSize).toBe(2 * 1024 * 1024)
    expect(settings.conversions['banner']).toEqual({
      height: 50,
      fit: 'cover',
      format: 'png',
      quality: 90,
    })
    expect(settings.conversions['thumb']).toEqual({
      width: 100,
      fit: 'inside',
      format: 'webp',
      quality: 80,
    })
    const products = settings.models['products']
    expect(products?.model).toBe('Item')
    expect(products?.collections['gallery']).toMatchObject({
      conversions: ['thumb'],
      responsive: [320, 640],
      maxFiles: 5,
      single: false,
      accept: DEFAULT_ACCEPT,
    })
    expect(products?.collections['hero']).toMatchObject({
      single: true,
      maxFiles: null,
      responsive: DEFAULT_RESPONSIVE_WIDTHS,
      accept: ['image/png'],
      maxSize: 1024,
    })
    expect(products?.collections['docs']?.responsive).toEqual([])
    expect(resolveSettings({ queue: false }).queue).toBe(false)
    expect(
      resolveSettings({ models: { blog_posts: { collections: { a: {} } } } }).models['blog_posts']
        ?.model,
    ).toBe('BlogPost')
  })

  it.each([
    [[], '(root)'],
    [{ disc: 'x' }, 'disc must be one of the known settings'],
    [{ disk: '../x' }, 'disk must be a disk name'],
    [{ path: 'api/_media' }, 'path must be a path'],
    [{ path: '/api/media' }, 'last segment starts with _'],
    [{ routes: 'yes' }, 'routes must be true or false'],
    [{ maxFileSize: '10 parsecs' }, "maxFileSize must be a size such as '10MB'"],
    [{ maxFileSize: true }, 'maxFileSize must be a size'],
    [{ maxFileSize: '51MB' }, 'maxFileSize must be a size from 1 byte to 50MB'],
    [{ maxFileSize: 0 }, 'from 1 byte'],
    [{ urlTtlSeconds: 10 }, 'urlTtlSeconds must be a whole number from 30 to 86400'],
    [{ urlTtlSeconds: 1.5 }, 'urlTtlSeconds'],
    [{ queue: 'media' }, 'queue must be false, or an object'],
    [{ queue: { queue: 'a b' } }, 'queue.queue must be a queue name'],
    [{ queue: { connection: 5 } }, 'queue.connection must be a connection name'],
    [{ queue: { name: 'x' } }, 'queue.name must be one of the known settings'],
    [{ images: [] }, 'images must be an object'],
    [{ images: { driver: 'gm' } }, 'images.driver'],
    [{ images: { stripMetadata: 'no' } }, 'images.stripMetadata must be true or false'],
    [{ images: { maxPixels: 0 } }, 'images.maxPixels'],
    [{ images: { maxDimension: 70_000 } }, 'images.maxDimension'],
    [{ images: { maxFrames: 0 } }, 'images.maxFrames'],
    [{ conversions: [] }, 'conversions must be an object'],
    [{ conversions: { original: { width: 1 } } }, 'conversions.original must be a lowercase name'],
    [{ conversions: { 'responsive-1': { width: 1 } } }, 'conversions.responsive-1'],
    [{ conversions: { Thumb: { width: 1 } } }, 'conversions.Thumb'],
    [{ conversions: { thumb: 5 } }, 'conversions.thumb must be an object'],
    [{ conversions: { thumb: {} } }, 'conversions.thumb must be a width, a height or both'],
    [
      { conversions: { thumb: { width: 5000 } } },
      'conversions.thumb.width must be a whole number from 1 to 4000',
    ],
    [{ conversions: { thumb: { width: 10, fit: 'fill' } } }, 'conversions.thumb.fit'],
    [{ conversions: { thumb: { width: 10, format: 'avif' } } }, 'conversions.thumb.format'],
    [{ conversions: { thumb: { width: 10, quality: 0 } } }, 'conversions.thumb.quality'],
    [{ conversions: { thumb: { width: 10, sharpen: true } } }, 'conversions.thumb.sharpen'],
    [{ models: [] }, 'models must be an object of tables'],
    [{ models: { Products: {} } }, 'models.Products must be a table name'],
    [{ models: { media: { collections: { a: {} } } } }, 'models.media must be another table'],
    [{ models: { users: { collections: { a: {} } } } }, 'models.users must be an app table'],
    [{ models: { products: [] } }, 'models.products must be an object'],
    [
      { models: { products: { table: 'x', collections: { a: {} } } } },
      'models.products.table must be one of the known',
    ],
    [
      { models: { products: { model: 'item', collections: { a: {} } } } },
      'models.products.model must be a PascalCase name',
    ],
    [
      { models: { products: { collections: {} } } },
      'models.products.collections must be an object with at least one',
    ],
    [
      { models: { products: { collections: { 'A b': {} } } } },
      'models.products.collections.A b must be a collection name',
    ],
    [
      { models: { products: { collections: { a: 5 } } } },
      'models.products.collections.a must be an object',
    ],
    [
      { models: { products: { collections: { a: { accept: [] } } } } },
      'collections.a.accept must be a non-empty list',
    ],
    [
      { models: { products: { collections: { a: { accept: ['image'] } } } } },
      'collections.a.accept',
    ],
    [{ models: { products: { collections: { a: { maxSize: '1TB' } } } } }, 'collections.a.maxSize'],
    [
      { models: { products: { collections: { a: { maxFiles: 0 } } } } },
      'collections.a.maxFiles must be a whole number',
    ],
    [
      { models: { products: { collections: { a: { single: true, maxFiles: 1 } } } } },
      'left out for a single-file collection',
    ],
    [
      { models: { products: { collections: { a: { single: 1 } } } } },
      'collections.a.single must be true or false',
    ],
    [
      { models: { products: { collections: { a: { conversions: ['nope'] } } } } },
      'collections.a.conversions must be a list of names defined',
    ],
    [
      { models: { products: { collections: { a: { conversions: 'thumb' } } } } },
      'collections.a.conversions',
    ],
    [
      { models: { products: { collections: { a: { responsive: [8] } } } } },
      'collections.a.responsive must be true, false, or a list',
    ],
    [
      { models: { products: { collections: { a: { responsive: [] } } } } },
      'collections.a.responsive',
    ],
    [
      { models: { products: { collections: { a: { disk: 's3' } } } } },
      'collections.a.disk must be one of the known',
    ],
  ])('refuses %j, naming the setting', (input, message) => {
    expect(() => resolveSettings(input)).toThrow(message)
  })

  it('caps the length of a setting name it echoes', () => {
    expect(() => resolveSettings({ [`x${'a'.repeat(500)}`]: 1 })).toThrow(/: xa{63} must/)
  })
})

describe('isPlainObject', () => {
  it('accepts plain and null-prototype objects only', () => {
    expect(isPlainObject({})).toBe(true)
    expect(isPlainObject(Object.create(null))).toBe(true)
    expect(isPlainObject([])).toBe(false)
    expect(isPlainObject(null)).toBe(false)
    expect(isPlainObject(new Date())).toBe(false)
    expect(isPlainObject('x')).toBe(false)
  })
})
