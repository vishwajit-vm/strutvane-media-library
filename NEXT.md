# NEXT: `feat/media-library-0.1`

Branch: `feat/media-library-0.1` (from `origin/main`, which held only README and LICENSE). Design: hub RFC-0033 (draft hub#91).

## Done
- Scaffold: synced files copied verbatim from strutvane-tooling `origin/main` `canonical/` (library profile), package.json, changeset, CLAUDE.md. `sharp` 0.35.6 installs under `strict-allow-scripts` with no `allowScripts` entry (it has no install script).

## Next
- Source per RFC-0033, tests, README, gate 3×, security review, PR.

## How to verify
- `npm ci` then `npm run ci`.
