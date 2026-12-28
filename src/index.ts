/**
 * `@strutvane/media-library`: media attached to any record (RFC-0033).
 *
 * @example
 * import { media } from '@strutvane/media-library'
 * const photo = await media().add({ table: 'products', id: 42 }, 'gallery', { bytes, name: 'front.jpg' })
 *
 * @module
 */
export {
  ISSUE_MESSAGES,
  isMediaError,
  MediaError,
  type MediaErrorCode,
  PROBLEMS,
} from './errors.ts'
export {
  type ConvertedImage,
  type DecodeLimits,
  type ImageDriver,
  pureDriver,
} from './image/driver.ts'
export { type ImageFormat, type ImageProbe, probeImage } from './image/probe.ts'
export { stripMetadata } from './image/strip.ts'
export { media, ownerOf } from './media.ts'
export { MEDIA_TARGET } from './policy.ts'
export type { Properties, PropertyValue } from './properties.ts'
export type {
  AddOptions,
  CleanReport,
  MediaBytes,
  MediaChange,
  MediaFile,
  MediaLink,
  MediaOwner,
  MediaPage,
  MediaService,
} from './service.ts'
export type {
  CollectionSettings,
  ConversionSpec,
  ImageSettings,
  MediaModelSettings,
  MediaSettings,
} from './settings.ts'
export { MediaImageDriverToken, MediaServiceToken } from './tokens.ts'
export type { ConversionRecord, ConversionState, Conversions, MediaItem } from './view.ts'
