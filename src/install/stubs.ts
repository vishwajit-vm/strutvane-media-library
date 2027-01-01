/**
 * The files `node strut install:media-library` writes into an app.
 *
 * @module
 */

/** `config/media.ts`. */
export const CONFIG_PATH = 'config/media.ts'

/** `app/policies/media.policy.ts`. */
export const POLICY_PATH = 'app/policies/media.policy.ts'

/** The migration's fixed name: installing twice never writes a second copy. */
export const MIGRATION_FILE_NAME = '2026_12_28_000000_create_media_table.ts'

/** Where the migration goes. */
export const MIGRATION_PATH: string = `database/migrations/${MIGRATION_FILE_NAME}`

/** The default `config/media.ts`. */
export const CONFIG_SOURCE: string = `// Media library (@strutvane/media-library): files and images attached to records.
// Every value has a safe default; delete what you don't change.
//
// List the tables whose records take media under models, each with its collections. A file's type
// is detected from its bytes and must match accept ('image/*' never matches SVG: name
// 'image/svg+xml' to allow it; SVG is then always served as a download).
// Who may see and change a record's media: the record's own policy (view, update).
// Records are loaded with the app's own model class. On framework 0.6 and later the model catalog
// finds it. On framework 0.5, register each listed table's class in the boot() of
// app/providers/app.provider.ts, or the app refuses to boot:
//   import { media } from '@strutvane/media-library'
//   import Product from '../models/product.model.ts'
//   override boot(_app: Application): void { media().register(Product) }
// (or set plainRows: true on a table whose model has no global scopes or accessors its policy
// relies on).
// Conversions need sharp: npm install sharp (without it, originals are served and conversions are
// recorded as skipped).
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  disk: env.string('MEDIA_DISK', 'local'),
  queue: { queue: env.string('MEDIA_QUEUE', 'default') },
  maxFileSize: '10MB',
  urlTtlSeconds: 300,
  urlTtlMaxSeconds: 86_400,
  conversions: {
    // thumb: { width: 200, height: 200, fit: 'cover' },
  },
  models: {
    // products: { collections: { gallery: { conversions: ['thumb'], responsive: true }, manual: { accept: ['application/pdf'], single: true } } },
  },
}))
`

/** The deny-all media policy (the manager list only; record media follow record policies). */
export const POLICY_SOURCE: string = `// Who may open the media manager list (@strutvane/media-library). Deny by default.
//
//   viewAny  GET /api/_media: every record's media of the team, newest first. It shows names and
//            types of files on records the reader may not be allowed to open, so keep it to admins.
//
// A record's own media (list, upload, reorder, rename, delete, download, signed links) follow the
// record's model policy instead: view to see them, update to change them.
import type { AuthUser } from '@strutvane/framework'

export default class MediaPolicy {
  viewAny(user: AuthUser | null): boolean {
    // For example: return user !== null && user.roles.includes('admin')
    void user
    return false
  }
}
`

const TENANT_COLUMN = /^[a-z][a-z0-9_]{0,62}$/

function tenantLine(tenancy: boolean, column: string): string {
  if (!TENANT_COLUMN.test(column))
    throw new TypeError('The tenant column must be a lowercase column name, such as tenant_id.')
  return tenancy ? `        t.tenant('${column}')\n` : ''
}

/**
 * The `media` table's migration.
 *
 * @example
 * migrationSource(true) // with the tenant column (and RLS on PostgreSQL)
 */
export function migrationSource(tenancy: boolean, column = 'tenant_id'): string {
  return `import { migration } from '@strutvane/framework/schema'

// The media of @strutvane/media-library: one row per file attached to a record of any table listed
// in config/media.ts (model_type = the table, model_id = the record's key). The row is written
// before its file and deleted after it, so every stored file has a row. custom_properties and
// conversions hold JSON as text. { internal: true }: no generated API or screen; media is written
// only through @strutvane/media-library, which checks every file and every value.
export default migration({
  up(schema) {
    schema.create(
      'media',
      (t) => {
        t.id()
${tenantLine(tenancy, column)}        t.string('uuid', 36)
        t.string('model_type', 64)
        t.string('model_id', 64)
        t.string('collection', 64)
        t.string('name', 255)
        t.string('file_name', 255)
        t.string('mime_type', 127)
        t.string('disk', 64)
        t.string('storage_key', 255)
        t.bigInteger('size')
        t.string('sha256', 64)
        t.integer('width').nullable()
        t.integer('height').nullable()
        t.text('custom_properties')
        t.text('conversions')
        t.integer('order_column').default(0)
        t.string('status', 16)
        t.timestamps()
        t.unique(['uuid'])
        t.index(['model_type', 'model_id', 'collection', 'order_column'])
        t.index(['status', 'updated_at'])
        t.index(['model_type', 'collection', 'created_at', 'id'])
      },
      { internal: true },
    )
  },
  down(schema) {
    schema.dropIfExists('media')
  },
})
`
}
