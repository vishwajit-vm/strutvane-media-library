# @strutvane/media-library

## 0.1.1

### Patch Changes

- 0eeb061: The package.json `strutvane` block now follows the catalogue manifest format: each `installs.env` entry is an object with `key`, `description`, `secret` and the default as `example` (`MEDIA_DISK=local`, `MEDIA_QUEUE=default`) instead of a bare key name, and the one-line `description` fits the catalogue's 60 characters. The hub catalogue and `npm create strutvane` can show what the package installs again. The installer is unchanged; a new test checks the block against the catalogue rules and against what the installer really writes to `.env` and `.env.example`.

## 0.1.0

### Minor Changes

- 286fb2c: First release of `@strutvane/media-library`, media attached to any record for `@strutvane/framework` 0.5, in the spirit of spatie/laravel-medialibrary (RFC-0033). Records of the tables listed in `config/media.ts` get named collections with rules: the allowed types are decided from the file's bytes (never its name or the browser's claim, and `image/*` never matches SVG), a size limit, single-file collections and a maximum count. Items keep their order and carry bounded custom properties. Images are checked from their header before any decoding (a pixel and dimension limit against decompression bombs), and their metadata (EXIF, GPS, XMP, comments) is stripped before they are stored. Named conversions (thumbnails) and responsive widths with a `srcset` helper are made on the framework queue through an image driver: sharp when it is installed (an optional peer, no install script), otherwise a pure-JS driver that probes and strips but doesn't resize. Files are stored under server-made keys on the app's disks, per tenant, and served only after the owning record's policy allows it (deny by default, the same 404 for everything hidden) or through short-lived signed links bound to the tenant, the item and the variant. Records are loaded and authorized through the framework's model catalog when it is bound (framework 0.6), otherwise through a class registered with `register()` or an explicit `plainRows` opt-in, and the app refuses to boot without one. Files that aren't raster images are streamed to the disk. A pending, ready, deleting lifecycle and `node strut media:clean` (with `--files` for untracked folders) keep the disk and the table in step. `node strut install:media-library` writes the config, the media policy, the migration, the `.env` keys and the provider.
