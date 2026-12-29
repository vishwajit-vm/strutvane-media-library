---
"@strutvane/media-library": patch
---

The package.json `strutvane` block now follows the catalogue manifest format: each `installs.env` entry is an object with `key`, `description`, `secret` and the default as `example` (`MEDIA_DISK=local`, `MEDIA_QUEUE=default`) instead of a bare key name, and the one-line `description` fits the catalogue's 60 characters. The hub catalogue and `npm create strutvane` can show what the package installs again. The installer is unchanged; a new test checks the block against the catalogue rules and against what the installer really writes to `.env` and `.env.example`.
