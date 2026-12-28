# NEXT: `feat/media-library-0.1`

Branch: `feat/media-library-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0033 (draft hub#91).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md. `sharp` 0.35.6 installs under `strict-allow-scripts` with no `allowScripts` entry (it has no install script; only prebuilt `@img/sharp-*` optional packages).
- Source per RFC-0033: settings, service (add/list/find/update/reorder/delete/clear/read/temporaryUrl/srcset/convert/browse/clean), pure-TS image probe and metadata stripper (JPEG/PNG/GIF/WebP), sharp driver + pure fallback, HTTP handlers, conversion job, `media:clean`, installer, provider.
- Tests (160): image probe/strip with fast-check fuzzing, service lifecycle, HTTP (authorization, uploads, attacks, signed links), tenancy on SQLite and PGlite (runtime role, RLS), installer, provider, settings, units, type-level.
- README.

## Next
- Gate 3× (lane a), security review, fix findings with regression tests, gate 3× again, PR (held until RFC-0033 is accepted).
- Revise RFC-0033 to match the implementation (stripping is the pure-TS stripper for every format; JPEG orientation kept as a minimal EXIF block; signed links use the link's tenant).

## Framework gaps (designed around in 0.1; RFC-0033 §11)
- No model-deleted hook: `media().clear()` + the orphan sweep in `media:clean`.
- The v2 Application mounts no disk signed-link route: the package signs and serves its own links through `UrlSigner`.
- No `StorageManager` "is this disk private" API: the provider reads `config/filesystems.ts`.
- No tenant directory: `media:clean --tenant` runs once per tenant.

## How to verify
- `npm ci` then `npm run ci`.
