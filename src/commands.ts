/**
 * `node strut media:clean`: finishes interrupted uploads and deletions, and removes media whose
 * record is gone (RFC-0033 §9).
 *
 * @module
 */
import type { AnyCommand } from '@strutvane/framework/console'
import { defineCommand } from '@strutvane/framework/console'
import { runWithTenant } from '@strutvane/framework/database'
import { MediaError } from './errors.ts'
import type { CleanReport, MediaService } from './service.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** What the command needs from the app. */
export interface CleanCommandOptions {
  readonly service: () => MediaService
  readonly tenancy: boolean
  /** Runs work inside the app (its database connection). */
  readonly run: <T>(work: () => Promise<T>) => Promise<T>
}

/**
 * The `media:clean` command.
 *
 * @example
 * app.addCommand(cleanCommand({ service: () => service, tenancy: false, run: (work) => app.run(work) }))
 */
export function cleanCommand(options: CleanCommandOptions): AnyCommand {
  return defineCommand({
    name: 'media:clean',
    description:
      'Remove unfinished uploads, finish deletions and remove media whose record is gone',
    details:
      'Safe to run on a schedule and on two workers at once. With tenancy on, name the tenant with --tenant (the framework has no tenant directory yet): run it once per tenant.',
    // --dry-run (count only; change nothing) is the CLI's global flag. Declaring it here too
    // shadowed the global, and framework 0.6.2+ refuses --dry-run for a command that doesn't say
    // it supports it (dry_run_unsupported), so `--dry-run` never reached the command.
    supportsDryRun: true,
    flags: {
      tenant: { type: 'string', description: 'The tenant to clean (required with tenancy)' },
      'older-than': {
        type: 'string',
        description: 'Minutes an upload may stay unfinished (default 60)',
      },
      files: {
        type: 'boolean',
        description:
          'Also remove item folders on the disk that no row knows (older than --older-than)',
      },
    },
    examples: [
      'node strut media:clean --dry-run',
      'node strut media:clean --tenant=0193… --older-than=120',
      'node strut media:clean --files',
    ],
    async run(ctx) {
      const tenant = ctx.flags.tenant
      if (tenant !== undefined && (typeof tenant !== 'string' || !UUID.test(tenant)))
        throw usage('--tenant must be a tenant id (a lowercase UUID)')
      if (options.tenancy && tenant === undefined)
        throw usage('Tenancy is on: name the tenant with --tenant=<id>')
      if (!options.tenancy && tenant !== undefined)
        throw usage('Tenancy is off: leave out --tenant')
      const raw = ctx.flags['older-than']
      if (raw !== undefined && (typeof raw !== 'string' || !/^[0-9]{1,6}$/.test(raw)))
        throw usage('--older-than must be a whole number of minutes')
      const olderThanMinutes = raw === undefined ? 60 : Number(raw)
      const dryRun = ctx.globals.dryRun === true
      const files = ctx.flags.files === true
      const work = (): Promise<CleanReport> =>
        options.service().clean({ olderThanMinutes, dryRun, files })
      const report = await options.run(() =>
        typeof tenant === 'string' ? runWithTenant(tenant, work) : work(),
      )
      const verb = dryRun ? 'Would remove' : 'Removed'
      ctx.out.success(
        `${verb} ${report.pending} unfinished upload(s), ${report.deleting} pending deletion(s) and ${report.orphans} orphaned item(s).`,
      )
      if (files) ctx.out.info(`${verb} ${report.files} untracked item folder(s) on the disk.`)
      if (report.failed > 0)
        ctx.out.info(`${report.failed} item(s) could not be removed this time; run it again later.`)
      return { data: { ...report, dryRun } }
    },
  })
}

function usage(message: string): MediaError {
  return new MediaError('media_invalid_config', {
    message,
    hint: 'See node strut media:clean --help.',
  })
}
