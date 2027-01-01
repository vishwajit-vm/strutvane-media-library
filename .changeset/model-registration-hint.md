---
'@strutvane/media-library': patch
---

On framework 0.5, an app whose `config/media.ts` lists a table refuses to boot until the table's model class is registered, and the only place that said how was the README. The boot error now names the exact step (`media().register(Order)` in the `boot()` of `app/providers/app.provider.ts`, with the import), and says that framework 0.6 and later need no registration. `node strut add media-library` prints the same step, and the `config/media.ts` it writes shows it as code (#15).
