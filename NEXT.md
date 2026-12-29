# NEXT: `feat/media-library-0.1`

## `fix/installs-manifest` (2026-12-29): 0.1.1, catalogue manifest shape

- `strutvane.installs.env` entries are objects (`key`, `description`, `secret`, `example` = the installer's default) instead of bare names; `strutvane.description` shortened to the catalogue's 60 characters. Hub `check-manifest` passes.
- New `test/manifest.test.ts` + `test/helpers/catalogue-manifest.ts`: the block against the catalogue rules (copied from the hub catalogue tool, PR #107) and against what the installer really writes to `.env` / `.env.example`.
- **A-16 (#13):** `install:media-library` read `config/tenancy.ts` with a bare-key regex, so the JSON file create-strutvane writes (`"enabled": true`) counted as teams off and the `media` table had no tenant column. New `src/install/tenancy.ts` reads it the way the framework's generators do (framework `console/make/app-tenancy.ts`, not exported on 0.5.9; shared helper proposed in framework#151): comments dropped, key bare or quoted, `column` too. Tests: `test/tenancy.test.ts` and an installer test with create-strutvane 0.5.7's exact file.
- **Commands (same defect as A-14):** `node strut media:clean` answered "Unknown command": the CLI only loads `strutvane.commands`, never provider `app.addCommand()` commands. New `src/cli.ts` (+ tsdown entry, `"commands": "./dist/cli.mjs"`): same name/help/flags, boots the app and runs the provider's command, always shuts down. `test/cli.test.ts` runs the framework's real `runCli` against an app with the package in `node_modules`.
- Not taken here (reported to the coordinator): #14 (conversion stays pending, A-19), #15 (config models need register(), A-18), #16 (about:blank, A-03, shared with 8 add-ons).
- Patch changesets; version PR `release/0.1.1` stacked on the feature PR.

Branch: `feat/media-library-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0033 (draft hub#91).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md. `sharp` 0.35.6 installs under `strict-allow-scripts` with no `allowScripts` entry (it has no install script; only prebuilt `@img/sharp-*` optional packages).
- Source per RFC-0033: settings, service (add/list/find/update/reorder/delete/clear/read/temporaryUrl/srcset/convert/browse/clean), pure-TS image probe and metadata stripper (JPEG/PNG/GIF/WebP), sharp driver + pure fallback, HTTP handlers, conversion job, `media:clean`, installer, provider.
- Tests (213): image probe/strip with fast-check fuzzing, service lifecycle, HTTP (authorization, uploads, attacks, signed links), tenancy on SQLite and PGlite (runtime role, RLS), installer, provider, settings, units, type-level.
- README.

- Security review (agent) done: every finding fixed with a regression test (tenant-column boot/clean check, raw-table orphan sweep, single-file replacement order, folder-wide deletes, derived keys everywhere, allowlist JPEG stripping and rebuilt JFIF/Adobe segments, WebP frame sub-chunks, frame limits, unstrippable image types, conversion progress and time budget, browse authorizes first, a CSRF test). RFC-0033 revised to match.

- Gate 3× green on 746893f (lane a, 2026-12-28): 179 passed each run, no type errors; coverage 96.4/93.4/97.7/97.6 (statements/branches/functions/lines).

- RFC-0033 accepted (hub#91, decision #165). §17 amendments adopted (4e1f3c0 and the review fixes after it): record sources (catalog when bound / `register()` / `plainRows` with explicit `model`, else boot fails); canonical `model_id` by key type; pending row in its own transaction, rollback cleanup, deferred deletes inside caller transactions, `media:clean --files` (≥ 1 h old, anchored keys); exact `video/mp4` for ISO media; redacted manager list; RFC-0029 §5.3 disk rules (links/junctions and case resolved); streamed non-raster uploads (source failures → `file_corrupt`, cleaned up); one conversion at a time per service with cancellation; `sharp.cache(false)`, missing vs broken sharp; `urlTtlMaxSeconds`; manager-list index.
- Security review of the delta: no critical/high; every medium/low finding fixed with a regression test (`test/followups.test.ts`).

- Gate 3× green on 26eb406 (lane a, 2026-12-29): 213 passed each run, no type errors; coverage 95.7/92.9/94.3/97.2, 95.6/92.8/94.3/97.2, 95.7/92.8/94.3/97.2 (statements/branches/functions/lines).

## Next
- PR #1 is ready for review (do not merge until the lead's go).
- Then (needs the lead): npm trusted publisher + `RELEASE_ENABLED`, and the 0.1.0 version PR.

## Deviations from RFC-0033 to carry into the hub
- §4: a catalog/config model mismatch can't stop the boot (the catalog's `forTable()` throws before the kernel has booted); the table is refused (404) with one warning instead.
- §9: framework 0.5.8 can't open a transaction separate from the caller's; inside one, the row joins it and its files are removed on rollback (`afterCommit` `onRollback`).

## Framework gaps (designed around in 0.1; RFC-0033 §11)
- No model-deleted hook: `media().clear()` + the orphan sweep in `media:clean`.
- The v2 Application mounts no disk signed-link route: the package signs and serves its own links through `UrlSigner`.
- No `StorageManager` "is this disk private" API: the provider reads `config/filesystems.ts`.
- No tenant directory: `media:clean --tenant` runs once per tenant.
- `detectMime` reports HEIC/AVIF as `video/mp4`: ISO media is accepted only by an exact `video/mp4` rule while stripping is on.
- No API to run work in a transaction separate from the caller's (the pending row joins a caller's transaction).
- The local disk's `list()` throws on a file name it considers unsafe and skips files without a metadata sidecar, so `media:clean --files` stops (with a warning) on such a folder.
- `servedType()` (RFC-0033 §3) isn't in 0.5.8; serving uses `isActiveContent()` and narrows inline to the four raster types.

## How to verify
- `npm ci` then `npm run ci`.
