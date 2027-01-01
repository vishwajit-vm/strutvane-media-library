/**
 * `node strut install:media-library`: config, the media policy, the `media` migration, the
 * `.env` keys and the provider (RFC-0033 §10). Idempotent: existing files and keys are kept.
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import { registrationStep } from './install/registration.ts'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from './install/stubs.ts'
import { DEFAULT_TENANT_COLUMN, readTenancy } from './install/tenancy.ts'

const PROVIDER = { specifier: '@strutvane/media-library/provider', name: 'MediaServiceProvider' }
const CONFIG = { specifier: './media.ts', name: 'media' }
const ENV_KEYS: readonly string[] = ['MEDIA_DISK', 'MEDIA_QUEUE']

/**
 * The installer the framework's `install:media-library` runs.
 *
 * @example
 * await runInstaller(installer, { projectRoot })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/media-library',
  description: 'Media library: config, media policy, media migration, .env keys and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    await writeOnce(ctx, CONFIG_PATH, CONFIG_SOURCE)
    await writeOnce(ctx, POLICY_PATH, POLICY_SOURCE)
    if (!(await ctx.fs.exists(MIGRATION_PATH))) {
      const { tenancy, column } = await tenancyOf(ctx)
      await ctx.fs.write(MIGRATION_PATH, migrationSource(tenancy, column))
      ctx.log.info(
        tenancy
          ? `Tenancy is on: media gets the tenant column ${column} (and row-level security on PostgreSQL); files are kept per team.`
          : 'Tenancy is off: media is shared by the whole app. If the app has teams, run install:media-library --tenancy before migrating.',
      )
    }
    await ctx.env.add('Media library (@strutvane/media-library)', [
      {
        key: 'MEDIA_DISK',
        value: 'local',
        comment: 'The disk media is stored on (config/filesystems.ts); keep it private',
      },
      { key: 'MEDIA_QUEUE', value: 'default', comment: 'The queue image conversions run on' },
    ])
    await ctx.app.addProvider(PROVIDER)
    await ctx.app.addConfig(CONFIG)
    ctx.log.info('Run `node strut migrate` to create the media table.')
    ctx.log.info(
      'List the tables that take media under models in config/media.ts; their own policies decide who sees and changes the media.',
    )
    ctx.log.info(`For each table you list: ${registrationStep('Product')}`)
    ctx.log.info(
      'For thumbnails and responsive images run `npm install sharp` (without it, originals are served).',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await ctx.app.removeProvider(PROVIDER)
    await ctx.app.removeConfig(CONFIG)
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, ${POLICY_PATH}, the migration, the media table and the stored files. Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function writeOnce(ctx: DevkitInstallContext, path: string, source: string): Promise<void> {
  if (await ctx.fs.exists(path)) ctx.log.info(`${path} exists; kept as it is.`)
  else await ctx.fs.write(path, source)
}

/**
 * Tenancy from `--tenancy` / `--no-tenancy`, else from `config/tenancy.ts` read as text (key bare
 * or quoted, comments ignored; see `install/tenancy.ts`). No file means no teams.
 */
async function tenancyOf(
  ctx: DevkitInstallContext,
): Promise<{ readonly tenancy: boolean; readonly column: string }> {
  const text = (await ctx.fs.exists('config/tenancy.ts'))
    ? readTenancy(await ctx.fs.read('config/tenancy.ts'))
    : { enabled: undefined, column: DEFAULT_TENANT_COLUMN, computed: false }
  const answer = ctx.answers['tenancy']
  return {
    tenancy: typeof answer === 'boolean' ? answer : text.enabled === true,
    column: text.column,
  }
}
