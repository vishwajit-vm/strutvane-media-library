/**
 * Authorization helpers: every answer that isn't a literal `true` denies, and a policy that
 * throws denies too (deny by default, fail closed).
 *
 * - A record's media follow the record's own model policy: `view` to see them, `update` to
 *   change them (whoever may edit the product may edit its photos).
 * - The media manager list (every record's media) needs `viewAny` on the policy target `Media`.
 *
 * @module
 */
import type { AuthUser, PolicyRegistry, PolicyTarget } from '@strutvane/framework'

/**
 * The policy target of the media manager list (`app/policies/media.policy.ts`).
 *
 * @example
 * registry.register(MEDIA_TARGET, { viewAny: (user) => user?.roles.includes('admin') === true })
 */
export const MEDIA_TARGET: PolicyTarget = Object.freeze({ name: 'Media' })

/**
 * May `user` do `ability` on `record` under the record's model policy?
 *
 * @example
 * await mayRecord(registry, 'Product', 'update', user, product)
 */
export async function mayRecord(
  registry: PolicyRegistry,
  modelName: string,
  ability: 'view' | 'update',
  user: AuthUser | null,
  record: object,
): Promise<boolean> {
  try {
    return (await registry.allows({ name: modelName }, ability, user, record)) === true
  } catch {
    return false
  }
}

/**
 * May `user` open the media manager list?
 *
 * @example
 * await mayBrowse(registry, user)
 */
export async function mayBrowse(registry: PolicyRegistry, user: AuthUser | null): Promise<boolean> {
  try {
    return (await registry.allows(MEDIA_TARGET, 'viewAny', user)) === true
  } catch {
    return false
  }
}
