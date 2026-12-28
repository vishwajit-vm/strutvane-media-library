/**
 * The media service provider: validates `config/media.ts`, binds the service, registers the
 * conversion job on the framework queue, adds the routes and `media:clean`, and checks at boot
 * that the disk exists and is private and that the table is migrated.
 *
 * Connections used (integration map): container tokens (`PolicyRegistryToken`, `LoggerToken`,
 * `ClockToken`, `StorageManagerToken`, `UrlSignerToken`, `QueueManagerToken`; its own
 * `MediaServiceToken` and `MediaImageDriverToken`), HTTP routes (`app.addRoutes`), a console
 * command and the installer.
 *
 * @module
 */
import {
  type Application,
  PolicyRegistryToken,
  ServiceProvider,
  StorageManagerToken,
  UrlSignerToken,
} from '@strutvane/framework'
import { ClockToken, LoggerToken } from '@strutvane/framework/core'
import { defineJob, QueueManagerToken } from '@strutvane/framework/queue'
import { cleanCommand } from './commands.ts'
import { MediaError } from './errors.ts'
import { createHandlers, type MediaHandlers } from './http/handlers.ts'
import { type ImageDriver, loadDriver } from './image/driver.ts'
import { MEDIA_TABLE } from './names.ts'
import { hasTable, mediaIsTenantScoped } from './orm.ts'
import { MediaService, unscopedMedia } from './service.ts'
import { CONFIG_KEY, isPlainObject, type MediaSettings, resolveSettings } from './settings.ts'
import { MediaImageDriverToken, MediaServiceToken } from './tokens.ts'

export { MEDIA_TARGET } from './policy.ts'
export { MediaImageDriverToken, MediaServiceToken } from './tokens.ts'

/** The conversion job's name. */
export const CONVERSION_JOB = 'media-library.conversions'

/**
 * List it in `bootstrap/providers.ts` (`node strut install:media-library` does).
 *
 * @example
 * export default [AppServiceProvider, MediaServiceProvider]
 */
export class MediaServiceProvider extends ServiceProvider {
  #settings: MediaSettings | undefined
  #driver: Promise<ImageDriver> | undefined

  /** The resolved settings (after `register`). */
  get settings(): MediaSettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    const settings = resolveSettings(
      repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined,
    )
    this.#settings = settings
    const tenancy = tenancyOn(app)
    const logger = () => app.make(LoggerToken).child({ module: 'media' })
    const driver = (): Promise<ImageDriver> => {
      this.#driver ??= app.container.has(MediaImageDriverToken)
        ? Promise.resolve(app.make(MediaImageDriverToken))
        : loadDriver(settings.images.driver)
      return this.#driver
    }
    const job = defineJob<{ readonly uuid: string }>({
      name: CONVERSION_JOB,
      tries: 3,
      backoff: [10, 60],
      timeout: 300,
      async handle(data, ctx) {
        await app.make(MediaServiceToken).convert(String(data.uuid), ctx.signal)
      },
    })
    const queue = settings.queue
    const service = new MediaService({
      settings,
      tenancy,
      storage: () => app.make(StorageManagerToken),
      driver,
      signer: () => app.make(UrlSignerToken),
      now: () => app.make(ClockToken).now(),
      logger,
      dispatch:
        queue === false
          ? undefined
          : async (uuid) => {
              let call = job.with({ uuid }).onQueue(queue.queue).afterCommit()
              if (queue.connection !== undefined) call = call.onConnection(queue.connection)
              await call.dispatch()
            },
    })
    app.container.value(MediaServiceToken, service)
    if (settings.routes) {
      let handlers: MediaHandlers | undefined
      const ready = (): MediaHandlers => {
        handlers ??= createHandlers({
          service,
          policies: () => app.make(PolicyRegistryToken),
          signer: () => app.make(UrlSignerToken),
          now: () => app.make(ClockToken).now(),
          logger: logger(),
          tenancy,
        })
        return handlers
      }
      app.addRoutes(
        (router) => {
          router.get('/', (ctx) => ready().browse(ctx)).name('media.index')
          router.get('/items/{media}', (ctx) => ready().show(ctx)).name('media.show')
          router.patch('/items/{media}', (ctx) => ready().update(ctx)).name('media.update')
          router.delete('/items/{media}', (ctx) => ready().destroy(ctx)).name('media.destroy')
          router.get('/items/{media}/file', (ctx) => ready().file(ctx)).name('media.file')
          router.get('/items/{media}/url', (ctx) => ready().link(ctx)).name('media.url')
          router.get('/signed/{media}/{variant}', (ctx) => ready().signed(ctx)).name('media.signed')
          router.get('/{table}/{id}', (ctx) => ready().recordMedia(ctx)).name('media.record')
          router
            .post('/{table}/{id}/{collection}', (ctx) => ready().upload(ctx))
            .name('media.store')
          router
            .put('/{table}/{id}/{collection}/order', (ctx) => ready().reorder(ctx))
            .name('media.order')
        },
        { prefix: settings.path, group: 'api' },
      )
    }
    app.addCommand(cleanCommand({ service: () => service, tenancy, run: (work) => app.run(work) }))
    // Registered now, so a worker started from this app knows the job before its first dispatch.
    this.#job = job
  }

  #job: ReturnType<typeof defineJob<{ readonly uuid: string }>> | undefined

  override async boot(app: Application): Promise<void> {
    const settings = this.#settings ?? resolveSettings(undefined)
    const logger = app.make(LoggerToken).child({ module: 'media' })
    if (this.#job !== undefined && app.container.has(QueueManagerToken))
      app.make(QueueManagerToken).jobs.register(this.#job)
    const storage = app.make(StorageManagerToken)
    if (!storage.names().includes(settings.disk))
      throw new MediaError('media_invalid_config', {
        message: `config/media.ts: disk must name a disk from config/filesystems.ts (one of: ${storage.names().join(', ')}).`,
      })
    if (diskIsPublic(app, settings.disk))
      throw new MediaError('media_invalid_config', {
        message:
          'config/media.ts: disk must be a private disk; media is served only after a policy check or through a signed link.',
      })
    if (Object.keys(settings.models).length === 0)
      logger.warn('media: no table takes media', {
        hint: 'List tables under models in config/media.ts, for example models: { products: { collections: { gallery: {} } } }.',
      })
    if (!hasTable(MEDIA_TABLE))
      logger.warn('media: the media table is not in the schema', {
        hint: 'Run node strut migrate (node strut install:media-library writes its migration).',
      })
    // Fail closed: with teams on, an unscoped media table would share every team's media.
    else if (tenancyOn(app) && !mediaIsTenantScoped()) throw unscopedMedia()
    for (const table of Object.keys(settings.models))
      if (!hasTable(table))
        logger.warn('media: a table listed in config/media.ts is not in the schema', {
          table,
          hint: 'Create it in a migration and run node strut migrate, or remove it from config/media.ts.',
        })
    const needsDriver = Object.values(settings.models).some((model) =>
      Object.values(model.collections).some(
        (collection) => collection.conversions.length > 0 || collection.responsive.length > 0,
      ),
    )
    if (
      needsDriver &&
      settings.images.driver !== 'pure' &&
      !app.container.has(MediaImageDriverToken)
    ) {
      this.#driver ??= loadDriver(settings.images.driver)
      const driver = await this.#driver
      if (!driver.resizes)
        logger.warn(
          'media: sharp is not installed; conversions will be skipped and originals served',
          {
            hint: 'Run npm install sharp to make thumbnails and responsive images.',
          },
        )
    }
  }
}

export default MediaServiceProvider

function tenancyOn(app: Application): boolean {
  const repository = app.configRepository
  const tenancy: unknown = repository.has('tenancy') ? repository.get('tenancy') : undefined
  return isPlainObject(tenancy) && tenancy['enabled'] === true
}

/** Does `config/filesystems.ts` mark the disk public? (RFC-0033 §11, gap 4: no `isPrivate()` yet.) */
function diskIsPublic(app: Application, disk: string): boolean {
  const repository = app.configRepository
  const config: unknown = repository.has('filesystems') ? repository.get('filesystems') : undefined
  if (!isPlainObject(config) || !isPlainObject(config['disks'])) return false
  const entry = config['disks'][disk]
  return isPlainObject(entry) && entry['visibility'] === 'public'
}
