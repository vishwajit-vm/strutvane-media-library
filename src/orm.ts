/**
 * The narrow ORM surface the media package uses, typed once here.
 *
 * **Why a bridge?** The framework's `Model(table)` is typed by the app's generated schema
 * registry, which a package can't see: `media` and the owner tables are the app's tables. This
 * module describes exactly the members the package calls and casts once, so the rest of the
 * package is fully typed and no `any` leaks anywhere.
 *
 * @module
 */
import { Model } from '@strutvane/framework/database'
import { MEDIA_TABLE } from './names.ts'

/** A row the package reads and writes. */
export interface MutableRow {
  readonly [column: string]: unknown
  save(): Promise<unknown>
  delete(): Promise<void>
}

/** The query members the package calls. */
export interface RowQuery<TRow = MutableRow> {
  where(column: string, value: unknown): RowQuery<TRow>
  where(column: string, operator: '<' | '>' | '=', value: unknown): RowQuery<TRow>
  whereIn(column: string, values: readonly unknown[]): RowQuery<TRow>
  orderBy(column: string, direction: 'asc' | 'desc'): RowQuery<TRow>
  limit(count: number): RowQuery<TRow>
  withTrashed(): RowQuery<TRow>
  get(): Promise<TRow[]>
  first(): Promise<TRow | undefined>
  find(key: unknown): Promise<TRow | undefined>
  count(): Promise<number>
}

/** A column's facts from the app's schema snapshot. */
export interface ColumnFacts {
  readonly name: string
  readonly kind: string
  /** The table's tenant column (`t.tenant()`). */
  readonly tenant?: boolean
}

/** The connection members the package calls (the model's own connection). */
export interface RowConnection {
  /** Is the current async call chain inside a transaction on this connection? */
  inTransaction(): boolean
  /** Run `callback` after the current transaction commits; `onRollback` instead when it rolls back. */
  afterCommit(
    callback: () => void | Promise<void>,
    options?: { readonly onRollback?: () => void | Promise<void> },
  ): Promise<void>
}

/** The model-class members the package calls. */
export interface RowModel<TRow = MutableRow> {
  readonly table: string
  query(): RowQuery<TRow>
  forceCreate(input: Readonly<Record<string, unknown>>): Promise<TRow>
  transaction<T>(work: () => Promise<T>): Promise<T>
  connection(): RowConnection
  info(): { readonly columns: ReadonlyMap<string, ColumnFacts>; readonly primaryKey: ColumnFacts }
}

/** A model class as an app registers it (`media().register(Product)`). */
export interface ModelClassLike {
  /** The class name (`Product`): the policy it is authorized with. */
  readonly name: string
  readonly table: string
  readonly prototype: object
}

/**
 * The primary key column of a model's table (`id` when the snapshot doesn't say).
 *
 * @example
 * primaryKeyOf(rowModel('products')).name // 'id'
 */
export function primaryKeyOf(model: RowModel): { readonly name: string; readonly kind: string } {
  try {
    const key = model.info().primaryKey
    return { name: key.name, kind: key.kind }
  } catch {
    return { name: 'id', kind: 'id' }
  }
}

type UntypedModel = (table: string) => RowModel

const untyped = Model as unknown as UntypedModel

/**
 * A model class for any table, through the framework's `Model(table)`.
 *
 * @example
 * await rowModel('products').query().find(42)
 */
export function rowModel(table: string): RowModel {
  return untyped(table)
}

/**
 * The `media` table's model.
 *
 * @example
 * await mediaModel().query().where('uuid', id).first()
 */
export function mediaModel(): RowModel {
  return untyped(MEDIA_TABLE)
}

/**
 * Does the schema snapshot know `table`?
 *
 * @example
 * hasTable('media') // false before node strut migrate
 */
export function hasTable(table: string): boolean {
  try {
    rowModel(table).info()
    return true
  } catch {
    return false
  }
}

/**
 * Is the `media` table tenant-scoped (it has a `t.tenant()` column)? `false` when it is missing
 * from the schema too.
 *
 * @example
 * mediaIsTenantScoped() // true after a tenancy install
 */
export function mediaIsTenantScoped(): boolean {
  try {
    return [...mediaModel().info().columns.values()].some((column) => column.tenant === true)
  } catch {
    return false
  }
}
