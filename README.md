# strutvane-media-library

> **Status: 0.1 in development** (branch `feat/media-library-0.1`, not on npm yet). Design: hub [RFC-0033](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0033-media-library.md) (draft, hub#91).

**Media attached to any record** for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps, in the spirit of spatie/laravel-medialibrary: named collections with rules, ordering, custom properties, thumbnails and responsive widths, metadata stripping, and policy-checked serving with signed temporary links.

| | |
|---|---|
| Package | `@strutvane/media-library` |
| Needs | `@strutvane/framework` `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0` (peer); `sharp` `^0.35.0` (optional peer, for conversions) |
| License | MIT © Vishwajit Mall |

## What you get

- One `media` table for every model: a file belongs to a record (`products` #42), a **collection** (`gallery`, `avatar`, `manuals`) and an **order**, and carries a name and **custom properties** (alt text, captions, focal points).
- **Collection rules decided from the bytes**, never from the file name or the browser's type: an allowlist of MIME types (images by default), a size limit, single-file collections that replace their item, and a file count limit.
- **Metadata stripped by default**: EXIF (camera, GPS, owner), XMP, IPTC, comments and anything appended after the image end are removed from JPEG, PNG, GIF and WebP without re-encoding. A JPEG's orientation is kept, so photos still display upright.
- **Conversions** (`thumb: { width: 200, height: 200, fit: 'cover' }`) and **responsive widths** (`[320, 640, 960]`) made on the framework queue after the upload commits. With `sharp` installed they are WebP/JPEG/PNG files; without it they are recorded as `skipped` in the upload itself (no job is queued) and the original is served. The conversion job's timeout is 80 s, so the queue connection's `retryAfter` must be above 85 s (the framework's default, 90 s, is); if the queue refuses the job, the conversions are recorded as `failed` (`not_queued`) and a warning names the fix.
- A JSON API under `/api/_media`: upload, list, reorder, rename, delete, download, signed links, and a manager list. Every record route asks the record's own policy. Deny by default.
- **Signed temporary links** (`temporaryUrl()`, `srcset()`) for `<img>` tags, served without a session but only for the item, the variant and the team they were signed for.
- `media:clean`: removes unfinished uploads, finishes interrupted deletions and removes media whose record is gone. `--files` also removes item folders on the disk that no row knows (only files older than an hour).
- Large files that aren't raster images (PDFs, videos) are **streamed** to the disk while they are counted and hashed; only images, which are probed and stripped, are read into memory.

### How it relates to `@strutvane/storage`

`@strutvane/storage` stores single uploads on a field with its own variants. The media library adds collections, ordering, custom properties, named conversions, responsive images and a manager. The two never import each other; both use only the framework's `StorageManager`. Pick one per field. RFC-0033 §3 has the full comparison.

## Install

```text
node strut install:media-library   # config/media.ts, app/policies/media.policy.ts, the media migration, .env keys, the provider
node strut migrate
npm install sharp                  # optional: thumbnails and responsive images
```

`install:media-library` detects tenancy from `config/tenancy.ts` (or `--tenancy` / `--no-tenancy`): with tenancy on, the table gets the tenant column (and row-level security on PostgreSQL), and files are stored under each team's own prefix. It adds `MEDIA_DISK=local` and `MEDIA_QUEUE=default` to `.env` and `.env.example`. Installing twice changes nothing; uninstalling removes the provider, the config entry and the keys, and keeps your files and data.

Then list the tables that take media in `config/media.ts`:

```ts
export default defineConfig((env) => ({
  disk: env.string('MEDIA_DISK', 'local'),         // a PRIVATE disk from config/filesystems.ts
  queue: { queue: env.string('MEDIA_QUEUE', 'default') }, // or false: convert inside the upload request
  maxFileSize: '10MB',                             // the cap for any collection (at most 50MB)
  urlTtlSeconds: 300,                              // the default signed link lifetime
  urlTtlMaxSeconds: 86_400,                        // the longest link app code may ask for (at most 7 days)
  conversions: {
    thumb: { width: 200, height: 200, fit: 'cover' },        // format webp, quality 80 by default
    card: { width: 640, format: 'jpeg', quality: 75 },
  },
  models: {
    products: {
      collections: {
        gallery: { conversions: ['thumb', 'card'], responsive: true, maxFiles: 20 },
        avatar: { single: true, conversions: ['thumb'] },
        manuals: { accept: ['application/pdf'], maxSize: '20MB' },
      },
    },
    deals: { model: 'Opportunity', collections: { files: { accept: ['application/pdf', 'image/*'] } } },
    notes: { model: 'Note', plainRows: true, collections: { files: {} } },
  },
  images: { stripMetadata: true, maxPixels: 40_000_000, maxDimension: 12_000, maxFrames: 300, driver: 'auto' },
}))
```

Unknown settings are refused at boot with the setting named. `model` is the policy name (default: the singular of the table, `Product`).

**The disk must be private:** declared in `config/filesystems.ts`, with no `url`, not `visibility: 'public'`, not named `public`, and with its folder outside `public/` and every `storage:link` target (symbolic links and junctions resolved, case ignored). A disk added only with `extend()` is refused until the framework can say it is private (`StorageManager.isPrivate()`, framework 0.6).

**How records are loaded.** A record's media follows the record's own model class and policy, so the package must load records the app's way:

- with the framework's model catalog (framework 0.6), the class and policy the API serves the table under, and nothing else; a table the catalog can't name is refused (404);
- on framework 0.5.8, register your class in a provider's `register()` or `boot()` that runs before the media provider boots, for example the `boot()` of `app/providers/app.provider.ts`: `media().register(Product)` or `app.make(MediaServiceToken).register(Product)` (deprecated: it goes when the catalog ships), or set `plainRows: true` with an explicit `model` on a table whose model has no global scopes or accessors its policy relies on.

With neither, the app refuses to boot and names the table.

## App code

```ts
import { media, ownerOf } from '@strutvane/media-library'

const photo = await media().add(ownerOf(product), 'gallery', { bytes, name: 'front.jpg' }, {
  customProperties: { alt: 'The bike from the front' },
})
await media().list({ table: 'products', id: product.id }, 'gallery')     // ready items, in order
await media().reorder(ownerOf(product), 'gallery', [b.id, a.id])          // exactly the collection's ids
await media().update(photo.id, { name: 'Front', customProperties: { alt: 'Front view' } })
const { url } = await media().temporaryUrl(photo, { conversion: 'thumb' }) // a signed link
const srcset = await media().srcset(photo)                                  // finished responsive widths
await media().delete(photo.id)
await media().clear(ownerOf(product))                                       // call this when you hard-delete a record
```

App code is trusted like the ORM (no policy checks) but always runs in the current tenant. Mistakes are `MediaError`s with a `code`; for input, every issue at once (`media_validation_failed`).

`add()` takes `{ bytes }` or `{ stream }` (a stream that isn't a raster image is written as it is read). Inside your own transaction, the item's row joins it: if it rolls back, the new files are deleted, and deletes made in it wait for the commit.

## HTTP API

Mounted in the `api` group (CSRF on unsafe methods, rate limiting). Problems are RFC 9457 with `media_*` codes.

| Route | Body | Needs |
|---|---|---|
| `GET /api/_media?model=&collection=&cursor=&limit=` | | `viewAny` on `Media` |
| `GET /api/_media/{table}/{id}?collection=` | | `view` on the record |
| `POST /api/_media/{table}/{id}/{collection}` | multipart: `file`, `name?`, `custom_properties?` (JSON) | `view` + `update` on the record |
| `PUT /api/_media/{table}/{id}/{collection}/order` | `{ ids: [...] }` | `view` + `update` on the record |
| `GET /api/_media/items/{media}` | | `view` on the record |
| `PATCH /api/_media/items/{media}` | `{ name?, custom_properties? }` | `view` + `update` on the record |
| `DELETE /api/_media/items/{media}` | | `view` + `update` on the record |
| `GET /api/_media/items/{media}/file?conversion=` | | `view` on the record |
| `GET /api/_media/items/{media}/url?conversion=` | | `view` on the record |
| `GET /api/_media/signed/{media}/{variant}?…` | | a valid signed link (no session) |

- **Deny by default.** No policy, a missing method, an error or any answer but `true` denies. The installer's `app/policies/media.policy.ts` denies the manager list until you edit it.
- **The same 404** for an unlisted table, a malformed id, a missing, trashed, hidden or other team's record or item.
- **Files are served safely:** the stored type with `nosniff`, a sandboxing CSP, `Cross-Origin-Resource-Policy: same-origin`, `inline` only for raster images (SVG and everything else download as attachments), RFC 6266 file names.
- **The manager list** shows that media exists on every record of the team; its name, file name and custom properties only where the reader may `view` the record (`redacted: true` otherwise).
- **Strict queries:** unknown or repeated parameters are a `400`; unknown body fields are `422` issues, so `model_id`, `disk` or a tenant can never be sent.
- **Without a team** (tenancy on), every route but the signed one answers `403 media_tenant_required`.

## Security notes

- Types come from the bytes (`detectMime`); wildcards like `image/*` never match active content such as SVG. Allow `image/svg+xml` explicitly only if you need it; it is stored as uploaded and always served as an attachment.
- Image sizes are read from the headers before anything is decoded: a file declaring more than `maxPixels` pixels or a side over `maxDimension` is refused (`image_too_large`), so is an animation with more than `maxFrames` frames (`too_many_frames`) or more than a billion pixels over all frames; sharp decodes with the same pixel limit, one frame only and a timeout.
- With stripping on, image types the stripper can't clean (TIFF, BMP, …) are accepted only when a collection names them exactly (`accept: ['image/tiff']`), never through `image/*`; they are then stored as uploaded.
- Client file names are reduced to a safe base name; storage keys are always derived as `media/<uuid>/<variant>.<ext>`, never taken from the request or read back from the database.
- Use a private disk. Media is reachable only through a policy check or a signed link.
- With tenancy on, the media table must have the tenant column: the app refuses to boot otherwise (install with teams on, or add `t.tenant()` in a migration).
- In a single-file collection the newest upload wins, whatever order concurrent uploads finish in.
- ISO media files the stripper can't clean (MP4 and MOV videos, HEIC photos) are accepted only by a rule naming their exact type while stripping is on (`'video/mp4'`, `'video/quicktime'`, `'image/heic'`), never by `video/*`, `image/*` or `*/*`; they are stored as uploaded. Framework 0.6+ names HEIC photos `image/heic` by their brand (0.5.8 reported them as `video/mp4`).
- Each process converts one item at a time (two 40 MP decodes never share its memory), and the package turns sharp's cache off with `sharp.cache(false)`. That setting is process-wide: it applies to any other sharp use in the app too.
- `media:clean --files` assumes the media disk's `media/` folder belongs to this package; don't write your own files there.

Threat model and residual risks: RFC-0033 §12.

## Not in 0.1

UI screens, automatic clean-up when a record is deleted (the framework has no model-deleted hook yet: call `media().clear()` or run `media:clean`), regenerating conversions after a config change, video/PDF previews, and remote URL imports. Framework gaps: RFC-0033 §11.

## Development

```text
npm ci
npm run ci      # Biome, tsc, Vitest with coverage (SQLite and PGlite in process, real sharp, no Docker), tsdown
```

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).

## License

[MIT](LICENSE) © Vishwajit Mall. See also [TRADEMARKS.md](TRADEMARKS.md).
