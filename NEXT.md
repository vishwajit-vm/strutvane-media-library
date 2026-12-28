# NEXT: `feat/media-library-0.1`

Branch: `feat/media-library-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0033 (draft hub#91).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md. `sharp` 0.35.6 installs under `strict-allow-scripts` with no `allowScripts` entry (it has no install script; only prebuilt `@img/sharp-*` optional packages).
- Source per RFC-0033: settings, service (add/list/find/update/reorder/delete/clear/read/temporaryUrl/srcset/convert/browse/clean), pure-TS image probe and metadata stripper (JPEG/PNG/GIF/WebP), sharp driver + pure fallback, HTTP handlers, conversion job, `media:clean`, installer, provider.
- Tests (179): image probe/strip with fast-check fuzzing, service lifecycle, HTTP (authorization, uploads, attacks, signed links), tenancy on SQLite and PGlite (runtime role, RLS), installer, provider, settings, units, type-level.
- README.

- Security review (agent) done: every finding fixed with a regression test (tenant-column boot/clean check, raw-table orphan sweep, single-file replacement order, folder-wide deletes, derived keys everywhere, allowlist JPEG stripping and rebuilt JFIF/Adobe segments, WebP frame sub-chunks, frame limits, unstrippable image types, conversion progress and time budget, browse authorizes first, a CSRF test). RFC-0033 revised to match.

- Gate 3× green on 746893f (lane a, 2026-12-28): 179 passed each run, no type errors; coverage 96.4/93.4/97.7/97.6 (statements/branches/functions/lines).

## Next
- PR open, held until the lead accepts RFC-0033 (hub#91). After acceptance: CI 3-OS green, then merge.
- Then (needs the lead): npm trusted publisher + `RELEASE_ENABLED`, and the 0.1.0 version PR.

## Framework gaps (designed around in 0.1; RFC-0033 §11)
- No model-deleted hook: `media().clear()` + the orphan sweep in `media:clean`.
- The v2 Application mounts no disk signed-link route: the package signs and serves its own links through `UrlSigner`.
- No `StorageManager` "is this disk private" API: the provider reads `config/filesystems.ts`.
- No tenant directory: `media:clean --tenant` runs once per tenant.
- `detectMime` reports HEIC/AVIF as `video/mp4`, so such files aren't stripped when a collection accepts `video/*` or `*/*`.

## How to verify
- `npm ci` then `npm run ci`.
