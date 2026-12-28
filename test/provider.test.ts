/**
 * The provider in a real booted Application: settings and disks checked at boot, warnings for
 * missing tables and a missing sharp, routes, `media()`, `ownerOf()` and the clean command.
 */
import { Application } from '@strutvane/framework'
import { describe, expect, it } from 'vitest'
import { MediaError } from '../src/errors.ts'
import { pureDriver } from '../src/image/driver.ts'
import { media, ownerOf } from '../src/media.ts'
import { MediaService } from '../src/service.ts'
import { MediaServiceToken } from '../src/tokens.ts'
import { APP_KEY, mediaApp, Product, runCommand } from './helpers/app.ts'

describe('MediaServiceProvider', () => {
  it('binds the service and media() finds it inside the app', async () => {
    const fx = await mediaApp()
    expect(fx.app.make(MediaServiceToken)).toBeInstanceOf(MediaService)
    expect(await fx.as(undefined, async () => media())).toBeInstanceOf(MediaService)
  })

  it('media() in an app without the provider is media_not_installed', async () => {
    const fx = await mediaApp()
    const bare = Application.configure({
      basePath: fx.basePath,
      env: { APP_ENV: 'testing', APP_KEY },
    }).create()
    await bare.boot()
    try {
      await bare.run(async () => {
        expect(() => media()).toThrow(expect.objectContaining({ code: 'media_not_installed' }))
      })
    } finally {
      await bare.shutdown()
    }
  })

  it('refuses an unknown or public disk at boot', async () => {
    await expect(mediaApp({ settings: { disk: 'nope' } })).rejects.toThrow(/disk must name a disk/)
    await expect(
      mediaApp({
        filesystems: {
          default: 'public',
          disks: { public: { driver: 'local', root: 'storage/app/public', visibility: 'public' } },
        },
        settings: { disk: 'public' },
      }),
    ).rejects.toThrow(/private disk/)
  })

  it('refuses bad settings at register with the setting named', async () => {
    await expect(mediaApp({ settings: { disc: 'local' } })).rejects.toThrow(/disc/)
  })

  it('warns about missing tables, no models and a missing driver', async () => {
    const empty = await mediaApp({ settings: null, tables: false })
    expect(empty.logger.messages('warn')).toEqual([
      'media: no table takes media',
      'media: the media table is not in the schema',
    ])
    const missing = await mediaApp({
      settings: {
        models: { invoices: { model: 'Invoice', plainRows: true, collections: { scans: {} } } },
      },
    })
    expect(missing.logger.messages('warn')).toEqual([
      'media: a table listed in config/media.ts is not in the schema',
    ])
  })

  it('uses a bound driver and says nothing when it does not resize but none is needed', async () => {
    const fx = await mediaApp({
      driver: pureDriver,
      settings: { models: { products: { collections: { files: {} } } } },
    })
    expect(fx.logger.messages('warn')).toEqual([])
  })

  it('ownerOf() takes a saved record and refuses anything else', async () => {
    const fx = await mediaApp()
    const owner = await fx.as(undefined, async () =>
      ownerOf(await Product.forceCreate({ title: 'x' })),
    )
    expect(owner).toEqual({ table: 'products', id: 1 })
    expect(() => ownerOf({})).toThrow(MediaError)
  })

  it('media:clean without tenancy refuses --tenant and reports a dry run', async () => {
    const fx = await mediaApp()
    await expect(
      runCommand(fx, 'media:clean', { tenant: '01937e2a-0000-7000-8000-00000000000a' }).result,
    ).rejects.toThrow(/Tenancy is off/)
    const run = runCommand(fx, 'media:clean', { 'dry-run': true, 'older-than': '5' })
    expect((await run.result).data).toEqual({
      pending: 0,
      deleting: 0,
      orphans: 0,
      files: 0,
      failed: 0,
      dryRun: true,
    })
    expect(run.lines).toEqual([
      'Would remove 0 unfinished upload(s), 0 pending deletion(s) and 0 orphaned item(s).',
    ])
  })
})
