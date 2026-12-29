---
"@strutvane/media-library": patch
---

Teams apps get the tenant column again (acceptance A-16): `install:media-library` now reads `config/tenancy.ts` the way the framework's generators do, so the JSON shape create-strutvane writes (`"enabled": true`, quoted keys) counts as teams on, as do single-quoted and bare keys; comments are still ignored. `node strut media:clean` is now found by the CLI (package.json `strutvane.commands`): it boots the app and runs the provider's command.
