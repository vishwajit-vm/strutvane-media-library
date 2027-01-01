/**
 * Where a listed table's records come from, and which policy guards them (RFC-0033 §4, §17
 * item 1).
 *
 * A media row belongs to a record of an app table, so loading that record with the wrong class
 * (one without the app's global scopes) or authorizing it with the wrong policy would show or
 * change media the API itself hides. The answer comes from one place, in this order:
 *
 * 1. **The framework's model catalog** (`ModelCatalogToken`, framework 0.6+): the class and the
 *    policy the API serves the table under, and nothing else. A table the catalog doesn't know
 *    (unknown, two classes, admin-only) is refused: a warning once, `404 media_not_found` on
 *    every route, `media_invalid_collection` in app code.
 * 2. **On framework 0.5.8** (no catalog): a class the app registered with `media().register(Product)`
 *    (deprecated on arrival: it goes once the catalog ships), authorized with the policy of that
 *    name; or, only when the app opted in with `models.<table>.plainRows: true`, a plain class
 *    over the table (its global scopes and accessors don't apply). With neither, the boot fails
 *    naming the table, so no table is ever served with a guessed class.
 *
 * @module
 */
import * as framework from '@strutvane/framework'
import {
  type Application,
  type AuthUser,
  allows,
  type Policy,
  type PolicyRegistry,
} from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import type { Token } from '@strutvane/framework/core'
import { MediaError } from './errors.ts'
import { registrationStep } from './install/registration.ts'
import { type ModelClassLike, type RowModel, rowModel } from './orm.ts'
import type { MediaModelSettings, MediaSettings } from './settings.ts'

/** One entry of the framework's model catalog, as this package reads it. */
export interface CatalogEntryLike {
  readonly model: object
  readonly policy: Policy<unknown>
}

/** The framework's model catalog, as this package reads it (RFC-0029 §6). */
export interface CatalogLike {
  forTable(table: string): Promise<CatalogEntryLike | undefined>
}

/**
 * The app's model catalog, when the installed framework has one and the app binds it.
 * Framework 0.5.8 exports no `ModelCatalogToken`, so this answers `undefined` there.
 *
 * @example
 * const catalog = catalogOf(app) // undefined on framework 0.5.8
 */
export function catalogOf(app: Application): CatalogLike | undefined {
  // Read by name: the token is new in framework 0.6, and the peer range still allows 0.5.
  const token: unknown = Reflect.get(framework, 'ModelCatalogToken')
  if (typeof token !== 'object' || token === null) return undefined
  const typed = token as Token<CatalogLike>
  return app.container.has(typed) ? app.make(typed) : undefined
}

/** Where a table's records come from. */
export type OwnerKind = 'catalog' | 'registered' | 'plain'

/**
 * A table's record source: the class records are loaded with, and the policy check.
 *
 * @example
 * const source = await owners.source('products')
 * const product = await source?.model.query().find(42)
 */
export interface OwnerSource {
  readonly kind: OwnerKind
  readonly model: RowModel
  /** May `user` do `ability` on `record`? Only a literal `true` allows; a throwing policy denies. */
  may(ability: 'view' | 'update', user: AuthUser | null, record: object): Promise<boolean>
}

/** What {@link Owners} needs. */
export interface OwnersDeps {
  readonly settings: MediaSettings
  readonly policies: () => PolicyRegistry
  readonly logger: () => Logger
}

/**
 * The record sources of every listed table. The provider gives it the catalog (when there is
 * one) and freezes it at boot; app code registers classes before that.
 *
 * @example
 * const owners = new Owners({ settings, policies, logger })
 * owners.register(Product)
 * owners.freeze()
 */
export class Owners {
  readonly #deps: OwnersDeps
  readonly #registered = new Map<string, ModelClassLike>()
  readonly #warned = new Set<string>()
  #catalog: CatalogLike | undefined
  #frozen = false

  constructor(deps: OwnersDeps) {
    this.#deps = deps
  }

  /** Use the framework's model catalog (set by the provider before boot). */
  useCatalog(catalog: CatalogLike | undefined): void {
    this.#catalog = catalog
  }

  /** Is a model catalog in use? */
  get usesCatalog(): boolean {
    return this.#catalog !== undefined
  }

  /**
   * Register the app's class for a listed table (framework 0.5.8; deprecated: the framework's
   * model catalog replaces it). Call it in a provider's `register()` or `boot()`, before the
   * media provider boots.
   *
   * @throws MediaError `media_invalid_collection` (not a model class, or an unlisted table),
   *   `media_invalid_config` (after boot, or a class name that differs from `model`)
   * @example
   * owners.register(Product)
   */
  register(model: ModelClassLike): void {
    const candidate: unknown = model
    if (typeof candidate !== 'function' || typeof model.table !== 'string')
      throw new MediaError('media_invalid_collection', {
        message: 'register() needs a model class.',
      })
    const owner = this.#owner(model.table)
    if (this.#frozen)
      throw new MediaError('media_invalid_config', {
        message: 'media().register() was called after the media provider booted.',
        hint: "Call it in a provider's register() or boot() that runs before MediaServiceProvider boots.",
      })
    if (model.name !== owner.model)
      throw new MediaError('media_invalid_config', {
        message: `config/media.ts names the policy of ${owner.table} ${owner.model}, but register() got another class.`,
        hint: `Set models.${owner.table}.model to the class name, or register the ${owner.model} class.`,
      })
    this.#registered.set(model.table, model)
  }

  /**
   * Check every listed table has a source, and stop further registrations. Without a catalog a
   * table needs a registered class or `plainRows: true`, else the boot fails naming it.
   *
   * @throws MediaError `media_invalid_config`
   * @example
   * owners.freeze()
   */
  freeze(): void {
    this.#frozen = true
    if (this.#catalog !== undefined) {
      if (this.#registered.size > 0)
        this.#deps.logger().warn('media: register() is ignored when the model catalog is bound', {
          hint: "Register models no route serves with app.make(ModelCatalogToken).register(Model) in a provider's register().",
        })
      return
    }
    for (const owner of Object.values(this.#deps.settings.models))
      if (!this.#registered.has(owner.table) && !owner.plainRows)
        throw new MediaError('media_invalid_config', {
          // The dev server prints only the message, so the fix is in it (media-library#15).
          message: `config/media.ts: ${owner.table} has no model class to load its records with. ${registrationStep(owner.model)} Or set models.${owner.table}.plainRows: true if ${owner.model} has no global scopes or accessors its policy relies on.`,
          hint: `Register ${owner.model} with media().register(${owner.model}) before the media provider boots, or set models.${owner.table}.plainRows: true.`,
        })
  }

  /**
   * The source of a listed table's records, or `undefined` when the table is refused (the
   * catalog doesn't know it, or names a different class than `config/media.ts`).
   *
   * @throws MediaError `media_invalid_collection` for an unlisted table
   * @example
   * await owners.source('products')
   */
  async source(table: string): Promise<OwnerSource | undefined> {
    const owner = this.#owner(table)
    const catalog = this.#catalog
    if (catalog !== undefined) return this.#fromCatalog(catalog, owner)
    const registered = this.#registered.get(table)
    if (registered !== undefined)
      return this.#byName('registered', owner, registered as unknown as RowModel)
    if (owner.plainRows) return this.#byName('plain', owner, rowModel(table))
    return undefined
  }

  async #fromCatalog(
    catalog: CatalogLike,
    owner: MediaModelSettings,
  ): Promise<OwnerSource | undefined> {
    const entry = await catalog.forTable(owner.table)
    if (entry === undefined) {
      this.#warnOnce(owner.table, 'media: the model catalog has no single model for a table', {
        table: owner.table,
        hint: "The table is refused (404). Serve it with a resource controller, or register its model with app.make(ModelCatalogToken).register(Model) in a provider's register().",
      })
      return undefined
    }
    const name = (entry.model as { readonly name?: unknown }).name
    if (owner.modelConfigured && name !== owner.model) {
      this.#warnOnce(owner.table, 'media: config/media.ts names another model than the catalog', {
        table: owner.table,
        hint: `The table is refused (404). Set models.${owner.table}.model to the class the app serves it with, or leave it out.`,
      })
      return undefined
    }
    const policy = entry.policy
    return {
      kind: 'catalog',
      model: entry.model as unknown as RowModel,
      may: (ability, user, record) => safely(() => allows(policy, ability, user, record)),
    }
  }

  #byName(kind: OwnerKind, owner: MediaModelSettings, model: RowModel): OwnerSource {
    const target = { name: owner.model }
    return {
      kind,
      model,
      may: (ability, user, record) =>
        safely(() => this.#deps.policies().allows(target, ability, user, record)),
    }
  }

  #owner(table: string): MediaModelSettings {
    const found = Object.hasOwn(this.#deps.settings.models, table)
      ? this.#deps.settings.models[table]
      : undefined
    if (found === undefined)
      throw new MediaError('media_invalid_collection', {
        message: 'This table is not listed under models in config/media.ts.',
      })
    return found
  }

  #warnOnce(table: string, message: string, fields: Readonly<Record<string, unknown>>): void {
    if (this.#warned.has(table)) return
    this.#warned.add(table)
    this.#deps.logger().warn(message, fields)
  }
}

/** Only a literal `true` allows; a policy that throws denies (fail closed). */
async function safely(check: () => Promise<unknown>): Promise<boolean> {
  try {
    return (await check()) === true
  } catch {
    return false
  }
}
