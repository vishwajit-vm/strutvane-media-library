/**
 * Shared test setup: a real booted v2 `Application` with the media provider, a real database
 * (SQLite through `node:sqlite`, or PGlite: real PostgreSQL in WebAssembly), the installer's own
 * `media` migration replayed through the framework's real migration sandbox and run with its real
 * migrator (so the tenant variant gets, on PostgreSQL, the ADR-0007 row-level-security policies),
 * a real local disk in a temp folder and the framework's real queue (the `sync` connection in
 * testing, so conversions run inside the dispatch).
 *
 * Tables: `products` (integer ids, soft deletes, tenant), `documents` (UUID ids, tenant),
 * `countries` (global in the tenancy variant).
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Application,
  type AuthUser,
  DatabaseConnectionToken,
  DEFAULT_SESSION_COOKIE,
  defineConfig,
  ModelCatalogToken,
  type Policy,
  PolicyRegistryToken,
  ServiceProvider,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type LogFields,
  type Logger,
  type LogLevel,
} from '@strutvane/framework/contracts'
import { type Clock, ClockToken, HooksToken, LoggerToken } from '@strutvane/framework/core'
import {
  Connection,
  Model,
  pgliteDriver,
  registerSchema,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  runWithTenant,
  sql,
  sqliteDriver,
  unsafeRaw,
} from '@strutvane/framework/database'
import { createQueueTables } from '@strutvane/framework/queue'
import { afterEach } from 'vitest'
import type { ImageDriver } from '../../src/image/driver.ts'
import { MIGRATION_FILE_NAME, migrationSource } from '../../src/install/stubs.ts'
import { media } from '../../src/media.ts'
import type { ModelClassLike } from '../../src/orm.ts'
import { MediaServiceProvider } from '../../src/provider.ts'
import type { MediaService } from '../../src/service.ts'
import { MediaImageDriverToken, MediaServiceToken } from '../../src/tokens.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** Tenant ids (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'
export const TENANT_B = '01937e2a-0000-7000-8000-00000000000b'

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
}

/** A clock that only moves when told to (starting now, so it agrees with database timestamps). */
export class StepClock implements Clock {
  #now: number
  constructor(start: number = Date.now()) {
    this.#now = start
  }
  now(): number {
    return this.#now
  }
  advance(ms: number): void {
    this.#now += ms
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'media-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** An actor for `call()`; `tenantId` becomes the request's tenant (the test hook below). */
export function actor(id: string, roles: readonly string[] = [], tenantId?: string): Actor {
  return {
    id,
    type: 'user',
    roles: [...roles],
    attrs: {},
    ...(tenantId === undefined ? {} : { tenantId }),
  } as Actor
}

/** A row as the tests read it. */
export interface Row {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
  forceDelete(): Promise<void>
}

/** The model-class members the tests use. */
export interface TestModel {
  readonly table: string
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<Row>
  find(key: unknown): Promise<Row | undefined>
}

type UntypedModel = (table: string) => TestModel
const untyped = Model as unknown as UntypedModel

export const Product: TestModel = untyped('products')
export const Document: TestModel = untyped('documents')
export const Country: TestModel = untyped('countries')
export const MediaRow: TestModel = untyped('media')

/** The app's `Product` class over `products`, as an app writes it (the name is the policy's). */
export const ProductClass: ModelClassLike = (() => {
  const Base = (Model as unknown as (table: string) => abstract new (...args: never[]) => object)(
    'products',
  )
  return class Product extends Base {} as unknown as ModelClassLike
})()

/** Classes over `documents` and `countries`, named like their policies (framework 0.6+ catalog). */
const DocumentClass: ModelClassLike = (() => {
  const Base = (Model as unknown as (table: string) => abstract new (...args: never[]) => object)(
    'documents',
  )
  return class Document extends Base {} as unknown as ModelClassLike
})()
const CountryClass: ModelClassLike = (() => {
  const Base = (Model as unknown as (table: string) => abstract new (...args: never[]) => object)(
    'countries',
  )
  return class Country extends Base {} as unknown as ModelClassLike
})()

function has(user: AuthUser | null, role: string): boolean {
  return user !== null && (user as Actor).roles.includes(role)
}

/** Products: admins everything; owners view theirs and change them unless `readonly`. */
export const productPolicy: Policy<Row> = {
  view(user, product) {
    return has(user, 'admin') || (user !== null && product['owner_id'] === String(user.id))
  },
  update(user, product) {
    return (
      has(user, 'admin') ||
      (user !== null && product['owner_id'] === String(user.id) && !has(user, 'readonly'))
    )
  },
}

/** Documents and countries: every signed-in user. */
export const openPolicy: Policy<Row> = {
  view: (user) => user !== null,
  update: (user) => user !== null,
}

/** The manager list: admins only. */
export const mediaPolicy: Policy<never> = { viewAny: (user) => has(user, 'admin') }

const APP_TABLES = (
  tenancy: boolean,
): string => `import { migration } from '@strutvane/framework/schema'
export default migration({
  up(schema) {
    schema.create('products', (t) => {
      t.id()
${tenancy ? '      t.tenant()\n' : ''}      t.string('title')
      t.string('owner_id').nullable()
      t.timestamps()
      t.softDeletes()
    })
    schema.create('documents', (t) => {
      t.uuid('id').primary()
${tenancy ? '      t.tenant()\n' : ''}      t.string('name')
    })
    schema.create('countries', (t) => {
      t.id()
      t.string('name')
    }${tenancy ? ', { global: true }' : ''})
  },
  down(schema) {
    schema.dropIfExists('countries')
    schema.dropIfExists('documents')
    schema.dropIfExists('products')
  },
})
`

type Replay = Awaited<ReturnType<typeof replayInSandbox>>
const replays = new Map<string, Promise<Replay>>()

/** The migrations replayed: app tables for `tenancy`, the media table for `mediaTenancy`. */
function replayFor(tenancy: boolean, mediaTenancy: boolean = tenancy): Promise<Replay> {
  const cacheKey = `${tenancy}:${mediaTenancy}`
  let found = replays.get(cacheKey)
  if (found === undefined) {
    found = (async () => {
      const dir = mkdtempSync(join(tmpdir(), 'media-migrations-'))
      writeFileSync(join(dir, '2026_01_01_000000_create_app_tables.ts'), APP_TABLES(tenancy))
      writeFileSync(join(dir, MIGRATION_FILE_NAME), migrationSource(mediaTenancy))
      try {
        // 60 s: on a loaded machine the sandbox child alone can take longer than the default 10 s.
        return await replayInSandbox(dir, { timeoutMs: 60_000 })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })()
    replays.set(cacheKey, found)
  }
  return found
}

/** The default `config/media.ts` of the tests. */
export const DEFAULT_SETTINGS: Readonly<Record<string, unknown>> = Object.freeze({
  conversions: {
    thumb: { width: 20, height: 20, fit: 'cover' },
    card: { width: 40, format: 'jpeg', quality: 70 },
  },
  models: {
    products: {
      collections: {
        gallery: { conversions: ['thumb', 'card'], responsive: [16, 32] },
        avatar: { single: true },
        manuals: { accept: ['application/pdf'], maxSize: 4096 },
        logos: { accept: ['image/svg+xml', 'image/png'] },
        limited: { maxFiles: 2 },
        anything: { accept: ['*/*'] },
      },
    },
    documents: {
      model: 'Document',
      plainRows: true,
      collections: { files: { accept: ['application/pdf', 'image/*'] } },
    },
    countries: { model: 'Country', plainRows: true, collections: { flags: {} } },
  },
})

/** Database engines the suites run on. */
export type EngineName = 'sqlite' | 'pglite'

/** Options for {@link mediaApp}. */
export interface MediaAppOptions {
  readonly engine?: EngineName
  readonly tenancy?: boolean
  /** `config/media.ts`; `null`: none at all. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** `config/filesystems.ts` (default: the framework's private local disk). */
  readonly filesystems?: Readonly<Record<string, unknown>>
  /** Policies registered explicitly (default: Product, Document, Country, Media above). */
  readonly policies?: Readonly<Record<string, Policy<never>>>
  /** Skip creating the tables. */
  readonly tables?: boolean
  /** Run as a non-owner role after migrating (PostgreSQL: row-level security applies). */
  readonly runtimeRole?: boolean
  /** An image driver bound before boot (default: the package's own choice, sharp here). */
  readonly driver?: ImageDriver
  /** Migrate the media table with or without a tenant column (default: like `tenancy`). */
  readonly mediaTenancy?: boolean
  /** The class `media().register()` gets for products (default {@link ProductClass}; false: none). */
  readonly register?: false | ModelClassLike
  /** Bind extra container values before the app boots (providers register at boot). */
  readonly bind?: (app: Application) => void
  /**
   * `config/queue.ts` (default: the framework's, the `sync` connection in testing). With a
   * `database` connection the queue tables are created before boot.
   */
  readonly queue?: Readonly<Record<string, unknown>>
}

/** Swap the ORM's schema for one whose media table has no tenant column (the app tables keep theirs). */
export async function useUnscopedMediaSchema(): Promise<void> {
  const replay = await replayFor(true, false)
  registerSchema({
    version: 1,
    tables: Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
}

/** What {@link mediaApp} returns. */
export interface MediaApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly clock: StepClock
  readonly connection: Connection
  readonly basePath: string
  call(
    method: string,
    path: string,
    init?: {
      readonly actor?: Actor | null
      readonly body?: unknown
      readonly form?: FormData
      readonly raw?: string
      /**
       * Keep the CSRF check on and send a session cookie, as a browser would (the default turns
       * the check off, as the framework's test client does).
       */
      readonly csrf?: boolean
    },
  ): Promise<Response>
  json(
    method: string,
    path: string,
    init?: { readonly actor?: Actor | null; readonly body?: unknown; readonly form?: FormData },
  ): Promise<{ status: number; body: Record<string, unknown> }>
  /** Run `work` inside the app, in `tenant` when given, with the app's media service. */
  as<T>(tenant: string | undefined, work: (service: MediaService) => Promise<T>): Promise<T>
  raw(statement: ReturnType<typeof sql>): Promise<Record<string, unknown>[]>
}

/** A form with a file (and optional fields) for the upload route. */
export function form(
  bytes: Uint8Array,
  name = 'photo.jpg',
  fields: Readonly<Record<string, string>> = {},
  field = 'file',
): FormData {
  const data = new FormData()
  data.append(field, new Blob([Uint8Array.from(bytes)], { type: 'image/jpeg' }), name)
  for (const [key, value] of Object.entries(fields)) data.append(key, value)
  return data
}

/** A real Application with the media provider, booted (APP_ENV=testing). */
export async function mediaApp(options: MediaAppOptions = {}): Promise<MediaApp> {
  const tenancy = options.tenancy ?? false
  const engine = options.engine ?? 'sqlite'
  const basePath = tempDir('media-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const replay = await replayFor(tenancy, options.mediaTenancy ?? tenancy)
  const connection =
    engine === 'sqlite'
      ? new Connection(sqliteDriver(':memory:'))
      : new Connection(pgliteDriver(await PGlite.create()))
  cleanups.push(() => connection.close())
  if (options.tables !== false) await runMigrations(connection, replay)
  if (options.queue !== undefined)
    await runWithoutTenant('test setup', () => createQueueTables(connection))
  if (options.runtimeRole === true && engine === 'pglite') {
    await runWithoutTenant('test setup', async () => {
      await connection.run(sql`CREATE ROLE app_runtime NOLOGIN`)
      await connection.run(sql`GRANT USAGE ON SCHEMA public TO app_runtime`)
      await connection.run(
        sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(
        sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_runtime`,
      )
      await connection.run(sql`SET ROLE app_runtime`)
    })
  }
  registerSchema({
    version: 1,
    tables:
      options.tables === false
        ? {}
        : Object.fromEntries(replay.state.tables.map((table) => [table.name, table])),
  })
  const policies = options.policies ?? {
    Product: productPolicy,
    Document: openPolicy,
    Country: openPolicy,
    Media: mediaPolicy,
  }
  class TestProvider extends ServiceProvider {
    override register(app: Application): void {
      // Framework 0.6+ binds a model catalog, which the package reads instead of register() and
      // plainRows (src/owners.ts): the app registers its classes there, as a real app does for a
      // table no route serves.
      // (test/followups.test.ts hides the token to exercise the 0.5.8 path: `undefined` there.)
      const catalogToken = ModelCatalogToken as typeof ModelCatalogToken | undefined
      if (catalogToken !== undefined && app.container.has(catalogToken)) {
        const catalog = app.make(catalogToken)
        if (options.register !== false)
          catalog.register((options.register ?? ProductClass) as never)
        for (const model of [DocumentClass, CountryClass]) catalog.register(model as never)
        return
      }
      // The app's job: name the class products are loaded with (framework 0.5.8, no catalog).
      const models = settings?.['models']
      if (options.register !== false && typeof models === 'object' && models !== null)
        if (Object.hasOwn(models, 'products'))
          app.make(MediaServiceToken).register(options.register ?? ProductClass)
    }
    override boot(app: Application): void {
      // The auth package's job in a real app: the actor's tenant becomes the request's tenant.
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          const tenantId = (p.actor as { tenantId?: string } | null)?.tenantId
          if (tenantId === undefined) return undefined
          return { ...p, tenant: { id: tenantId } } as HttpRequestHookPayload
        },
        { name: 'test.tenant' },
      )
      const registry = app.make(PolicyRegistryToken)
      for (const [name, policy] of Object.entries(policies)) registry.register({ name }, policy)
    }
  }
  const settings = options.settings === undefined ? DEFAULT_SETTINGS : options.settings
  const app = Application.configure({
    basePath,
    env: { APP_ENV: 'testing', APP_KEY, APP_URL: 'http://localhost' },
  })
    .withConfig({
      app: defineConfig(() => ({
        name: 'media',
        env: 'testing',
        debug: false,
        url: 'http://localhost',
        key: APP_KEY,
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(options.filesystems === undefined
        ? {}
        : { filesystems: defineConfig(() => options.filesystems) }),
      ...(settings === null ? {} : { media: defineConfig(() => settings) }),
      ...(options.queue === undefined ? {} : { queue: defineConfig(() => options.queue) }),
    })
    .withProviders([MediaServiceProvider, TestProvider])
    .create()
  const logger = new MemoryLogger()
  const clock = new StepClock()
  app.container.value(LoggerToken, logger)
  app.container.value(ClockToken, clock)
  app.container.value(DatabaseConnectionToken, connection)
  if (options.driver !== undefined) app.container.value(MediaImageDriverToken, options.driver)
  options.bind?.(app)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  const call: MediaApp['call'] = (method, path, init = {}) => {
    const { actor: who = null, body, raw, form: data, csrf = false } = init
    const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
    const cookie: Record<string, string> = csrf ? { cookie: `${DEFAULT_SESSION_COOKIE}=s1` } : {}
    const request =
      data !== undefined
        ? new Request(`http://localhost${path}`, { method, body: data, headers: cookie })
        : new Request(`http://localhost${path}`, {
            method,
            headers: {
              ...cookie,
              ...(text === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(text === undefined ? {} : { body: text }),
          })
    return app.handle(request, {
      testing: { withoutCsrf: !csrf, ...(who === null ? {} : { actor: who }) },
    })
  }
  return {
    app,
    logger,
    clock,
    connection,
    basePath,
    call,
    async json(method, path, init) {
      const response = await call(method, path, init)
      const text = await response.text()
      return {
        status: response.status,
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>),
      }
    },
    as(tenant, work) {
      return app.run(() =>
        tenant === undefined ? work(media()) : runWithTenant(tenant, () => work(media())),
      )
    },
    async raw(statement) {
      const result = await runWithoutTenant('test inspection', () =>
        connection.run(unsafeRaw('test inspection', statement)),
      )
      return result.rows.map((row) => ({ ...row }))
    },
  }
}

/** What a command run returns in the tests. */
export interface CommandRun {
  readonly lines: string[]
  readonly result: Promise<{ readonly data: Record<string, unknown> }>
}

/** Run a registered console command with flags, collecting its output lines. */
export function runCommand(
  fx: MediaApp,
  name: string,
  flags: Readonly<Record<string, unknown>> = {},
): CommandRun {
  type Command = {
    readonly name: string
    run(ctx: unknown): Promise<{ data: Record<string, unknown> }>
  }
  const command = (fx.app.commands as readonly Command[]).find((c) => c.name === name)
  if (command === undefined) throw new Error(`${name} is not registered`)
  const lines: string[] = []
  const out = {
    success: (line: string) => lines.push(line),
    info: (line: string) => lines.push(line),
  }
  // --dry-run is the CLI's global flag: it reaches the command as globals.dryRun.
  const { 'dry-run': dryRun, ...rest } = flags
  return {
    lines,
    result: command.run({ args: {}, flags: rest, globals: { dryRun: dryRun === true }, out }),
  }
}
