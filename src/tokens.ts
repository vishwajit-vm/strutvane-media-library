/**
 * The media package's container tokens.
 *
 * @module
 */
import { type Token, token } from '@strutvane/framework/core'
import type { ImageDriver } from './image/driver.ts'
import type { MediaService } from './service.ts'

/**
 * The media service, bound by the provider.
 *
 * @example
 * app.make(MediaServiceToken).list({ table: 'products', id: 42 })
 */
export const MediaServiceToken: Token<MediaService> = token<MediaService>('strutvane.media.service')

/**
 * The image driver. Bind your own before the provider boots to replace sharp or the pure driver.
 *
 * @example
 * app.container.value(MediaImageDriverToken, myDriver)
 */
export const MediaImageDriverToken: Token<ImageDriver> = token<ImageDriver>(
  'strutvane.media.image-driver',
)
