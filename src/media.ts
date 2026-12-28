/**
 * `media()`: the app's media service, like Laravel's `$model->getMedia()` entry points.
 *
 * @module
 */
import { app } from '@strutvane/framework'
import { MediaError } from './errors.ts'
import type { MediaService } from './service.ts'
import { MediaServiceToken } from './tokens.ts'

/**
 * The current app's media service.
 *
 * @throws MediaError `media_not_installed` when `MediaServiceProvider` isn't listed
 * @example
 * const photos = await media().list({ table: 'products', id: product.id }, 'gallery')
 */
export function media(): MediaService {
  const container = app().container
  if (!container.has(MediaServiceToken)) throw new MediaError('media_not_installed')
  return container.make(MediaServiceToken)
}

/**
 * The owner reference for a record of a model class (`Product` → `{ table: 'products', id }`).
 *
 * @throws MediaError `media_invalid_collection` when the value is not a model record with an id
 * @example
 * await media().add(ownerOf(product), 'gallery', { bytes, name })
 */
export function ownerOf(record: object): { readonly table: string; readonly id: string | number } {
  const table = (record.constructor as { readonly table?: unknown }).table
  const id = (record as { readonly id?: unknown }).id
  if (typeof table !== 'string' || (typeof id !== 'string' && typeof id !== 'number'))
    throw new MediaError('media_invalid_collection', {
      message: 'ownerOf() needs a saved model record with an id.',
    })
  return { table, id }
}
