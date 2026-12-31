/**
 * Conversions on a real queued connection (the framework's `database` driver, on SQLite and on
 * PGlite with and without teams), as an app runs them (issue #14): the upload queues one job, a
 * real worker runs it, and the conversions end `done`; with no driver that resizes they are
 * `skipped` at once (no job); a job the queue refuses leaves them `failed` (`not_queued`), never
 * `pending` for ever.
 */
import { sql } from '@strutvane/framework/database'
import { QueueManagerToken, Worker } from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import { pureDriver } from '../src/image/driver.ts'
import { CONVERSION_JOB_TIMEOUT_SECONDS } from '../src/service.ts'
import {
  actor,
  type EngineName,
  form,
  type MediaApp,
  mediaApp,
  Product,
  TENANT_A,
} from './helpers/app.ts'
import { image } from './helpers/images.ts'

/** A fresh app's `config/queue.ts` shape: the `database` connection with its default retryAfter. */
const QUEUE = Object.freeze({
  default: 'database',
  connections: { database: { driver: 'database' } },
})

async function upload(
  fx: MediaApp,
  tenant: string | undefined,
): Promise<{ status: number; conversions: Record<string, unknown> }> {
  const product = await fx.as(tenant, async () =>
    Number((await Product.forceCreate({ title: 'Bike', owner_id: '1' }))['id']),
  )
  const res = await fx.json('POST', `/api/_media/products/${product}/gallery`, {
    actor: actor('1', [], tenant),
    form: form(await image('jpeg', 64, 48)),
  })
  const data = res.body['data'] as { conversions?: Record<string, unknown> } | undefined
  return { status: res.status, conversions: data?.conversions ?? {} }
}

async function jobs(fx: MediaApp): Promise<number> {
  return (await fx.raw(sql`SELECT id FROM jobs`)).length
}

async function stored(fx: MediaApp): Promise<Record<string, { state: string; reason?: string }>> {
  const [row] = await fx.raw(sql`SELECT conversions FROM media`)
  return JSON.parse(String(row?.['conversions'])) as Record<string, { state: string }>
}

describe.each<EngineName>(['sqlite', 'pglite'])(
  'conversions on a database queue (%s)',
  (engine) => {
    for (const tenancy of [false, true])
      it(`an upload queues one job and a worker makes the conversions (tenancy ${tenancy})`, async () => {
        const fx = await mediaApp({ engine, tenancy, queue: QUEUE })
        const tenant = tenancy ? TENANT_A : undefined
        const res = await upload(fx, tenant)
        expect(res.status).toBe(201)
        expect(res.conversions['thumb']).toBe('pending')
        expect(await jobs(fx)).toBe(1)
        expect(fx.logger.messages('warn')).not.toContain('media: conversions could not be started')

        const manager = fx.app.make(QueueManagerToken)
        const result = await fx.app.run(() => new Worker(manager, { stopWhenEmpty: true }).run())
        expect(result.processed).toBe(1)
        expect(await jobs(fx)).toBe(0)
        const conversions = await stored(fx)
        expect(Object.keys(conversions).sort()).toEqual([
          'card',
          'responsive-16',
          'responsive-32',
          'thumb',
        ])
        for (const record of Object.values(conversions)) expect(record.state).toBe('done')
      })

    it('without a driver that resizes, conversions are skipped in the upload and no job is queued', async () => {
      const fx = await mediaApp({ engine, tenancy: true, driver: pureDriver, queue: QUEUE })
      const res = await upload(fx, TENANT_A)
      expect(res.status).toBe(201)
      expect(Object.values(res.conversions)).toEqual(['skipped', 'skipped', 'skipped', 'skipped'])
      expect(await jobs(fx)).toBe(0)
      for (const record of Object.values(await stored(fx)))
        expect(record).toEqual({ state: 'skipped', reason: 'no_image_driver' })
    })

    it('a job the queue refuses leaves the conversions failed (not_queued), with a hint', async () => {
      // A retryAfter the job's timeout doesn't fit under: the framework refuses the dispatch.
      const fx = await mediaApp({
        engine,
        queue: {
          default: 'database',
          connections: {
            database: { driver: 'database', retryAfter: CONVERSION_JOB_TIMEOUT_SECONDS },
          },
        },
      })
      const res = await upload(fx, undefined)
      expect(res.status).toBe(201)
      expect(Object.values(res.conversions)).toEqual(['failed', 'failed', 'failed', 'failed'])
      expect(await jobs(fx)).toBe(0)
      for (const record of Object.values(await stored(fx)))
        expect(record).toEqual({ state: 'failed', reason: 'not_queued' })
      const warning = fx.logger.entries.find(
        (e) => e.message === 'media: conversions could not be started',
      )
      expect(warning?.fields).toMatchObject({
        code: 'queue_timeout_not_below_retry_after',
        hint: expect.stringContaining('retryAfter'),
      })
    })
  },
)
