---
"@strutvane/media-library": patch
---

Conversions are queued again on a real queue connection (#14). The conversion job's 300 s timeout didn't stay below the framework's default `retryAfter` (90 s), so every dispatch was refused and conversions stayed `pending` with an empty `jobs` table. The job's timeout is now 80 s (each job starts conversions for 40 s at most). Without a driver that resizes (sharp not installed), conversions are recorded as `skipped` in the upload itself and no job is queued. If the queue still refuses the job, the conversions are recorded as `failed` with the reason `not_queued`, and the warning carries a hint naming the fix.
