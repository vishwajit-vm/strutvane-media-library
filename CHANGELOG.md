# @strutvane/media-library

## 0.1.6

### Patch Changes

- 3d5a086: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.5

### Patch Changes

- cb1486d: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.1.4

### Patch Changes

- 30c281d: On framework 0.5, an app whose `config/media.ts` lists a table refuses to boot until the table's model class is registered, and the only place that said how was the README. The boot error now names the exact step (`media().register(Order)` in the `boot()` of `app/providers/app.provider.ts`, with the import), and says that framework 0.6 and later need no registration. `node strut add media-library` prints the same step, and the `config/media.ts` it writes shows it as code (#15).

## 0.1.3

### Patch Changes

- 2e4eae4: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.2

### Patch Changes

- 9275fdf: Conversions are queued again on a real queue connection (#14). The conversion job's 300 s timeout didn't stay below the framework's default `retryAfter` (90 s), so every dispatch was refused and conversions stayed `pending` with an empty `jobs` table. The job's timeout is now 80 s (each job starts conversions for 40 s at most). Without a driver that resizes (sharp not installed), conversions are recorded as `skipped` in the upload itself and no job is queued. If the queue still refuses the job, the conversions are recorded as `failed` with the reason `not_queued`, and the warning carries a hint naming the fix.

## 0.1.1

### Patch Changes

- 0eeb061: The package.json `strutvane` block now follows the catalogue manifest format: each `installs.env` entry is an object with `key`, `description`, `secret` and the default as `example` (`MEDIA_DISK=local`, `MEDIA_QUEUE=default`) instead of a bare key name, and the one-line `description` fits the catalogue's 60 characters. The hub catalogue and `npm create strutvane` can show what the package installs again. The installer is unchanged; a new test checks the block against the catalogue rules and against what the installer really writes to `.env` and `.env.example`.
- 8940496: Teams apps get the tenant column again (acceptance A-16): `install:media-library` now reads `config/tenancy.ts` the way the framework's generators do, so the JSON shape create-strutvane writes (`"enabled": true`, quoted keys) counts as teams on, as do single-quoted and bare keys; comments are still ignored. `node strut media:clean` is now found by the CLI (package.json `strutvane.commands`): it boots the app and runs the provider's command.

## 0.1.0

### Minor Changes

- 286fb2c: First release of `@strutvane/media-library`, media attached to any record for `@strutvane/framework` 0.5, in the spirit of spatie/laravel-medialibrary (RFC-0033). Records of the tables listed in `config/media.ts` get named collections with rules: the allowed types are decided from the file's bytes (never its name or the browser's claim, and `image/*` never matches SVG), a size limit, single-file collections and a maximum count. Items keep their order and carry bounded custom properties. Images are checked from their header before any decoding (a pixel and dimension limit against decompression bombs), and their metadata (EXIF, GPS, XMP, comments) is stripped before they are stored. Named conversions (thumbnails) and responsive widths with a `srcset` helper are made on the framework queue through an image driver: sharp when it is installed (an optional peer, no install script), otherwise a pure-JS driver that probes and strips but doesn't resize. Files are stored under server-made keys on the app's disks, per tenant, and served only after the owning record's policy allows it (deny by default, the same 404 for everything hidden) or through short-lived signed links bound to the tenant, the item and the variant. Records are loaded and authorized through the framework's model catalog when it is bound (framework 0.6), otherwise through a class registered with `register()` or an explicit `plainRows` opt-in, and the app refuses to boot without one. Files that aren't raster images are streamed to the disk. A pending, ready, deleting lifecycle and `node strut media:clean` (with `--files` for untracked folders) keep the disk and the table in step. `node strut install:media-library` writes the config, the media policy, the migration, the `.env` keys and the provider.
