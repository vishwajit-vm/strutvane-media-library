# CLAUDE.md: Strutvane Media library (`@strutvane/media-library`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Media attached to any record for Strutvane apps (spatie/laravel-medialibrary): one polymorphic `media` table keyed by table name, named collections with rules decided from the file's bytes, ordering, custom properties, image conversions and responsive widths on the framework queue through an image driver (sharp optional peer, pure-JS probe/strip fallback), metadata stripping, policy-checked serving and signed temporary links under `/api/_media`. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.8.0) through its public subpaths, never on another add-on (not even `@strutvane/storage`; they meet only through the framework's `StorageManager`). Design: hub RFC-0033 (`docs/rfcs/0033-media-library.md`, accepted 2026-12-28, hub#91).

## Status

- 0.1 in development on `feat/media-library-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` `canonical/` (library profile).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; sharp runs for real (dev dependency).

## Boundaries (non-negotiable)

- Connections used: container tokens (`PolicyRegistryToken`, `LoggerToken`, `ClockToken`, `StorageManagerToken`, `UrlSignerToken`, `QueueManagerToken`, `ModelCatalogToken` when bound (framework 0.6+, feature-detected); its own `MediaServiceToken`, `MediaImageDriverToken`), HTTP routes (`app.addRoutes`), console commands, the installer.
- Code map: `src/settings.ts` (config/media.ts), `src/service.ts` (all media operations), `src/owners.ts` (which class and policy load and guard a table's records), `src/keys.ts` (canonical record keys), `src/disks.ts` (private-disk rules), `src/streams.ts` (capped reads, streamed writes), `src/inspect.ts` + `src/image/*` (content checks, header probe, metadata stripper, drivers), `src/http/*` (handlers, strict query parsing, safe responses), `src/provider.ts` (binds, routes, job, boot checks), `src/commands.ts` (`media:clean`), `src/installer.ts` + `src/install/stubs.ts`.
- Storage keys are always derived (`media/<uuid>/<variant>.<ext>`), never read from input or the database; deletion only touches keys under the item's own prefix.
