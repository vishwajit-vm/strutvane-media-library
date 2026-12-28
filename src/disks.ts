/**
 * Is the media disk private? (RFC-0033 §7, §17 item 6.)
 *
 * Media is served only after a policy check or through a signed link, so a disk whose files a
 * web server or CDN can hand out by URL would publish every file. The answer comes from the
 * framework's `StorageManager.isPrivate()` once it exists (RFC-0029 §5.3, framework 0.6). Until
 * then this module applies RFC-0029 §5.3's rules to `config/filesystems.ts` exactly as the
 * framework will (a time-boxed copy: it goes in the release that adopts `isPrivate()`):
 *
 * - a disk not declared in `config/filesystems.ts` (one added with `extend()`) is **not**
 *   private: it is unproven, never assumed private;
 * - a `url`, `visibility: 'public'`, or the name `public` (Laravel's web disk, linked by
 *   `storage:link` by default) means public;
 * - a local disk whose folder is, contains or sits inside a web-served folder (the app's
 *   `public/` folder or a `storage:link` target) is public;
 * - otherwise private.
 *
 * @module
 */
import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { StorageManager } from '@strutvane/framework'
import { isPlainObject } from './settings.ts'

/** Where the disk check looks: the app's folder and its `filesystems` config tree. */
export interface DiskFacts {
  readonly basePath: string
  /** `config/filesystems.ts` as loaded, or `undefined` when the app has none. */
  readonly filesystems: unknown
}

/** The framework's default link: `public/storage` → `storage/app/public`. */
const DEFAULT_LINKS: Readonly<Record<string, string>> = Object.freeze({
  'public/storage': join('storage', 'app', 'public'),
})

/**
 * May private media go on `name`?
 *
 * @example
 * diskIsPrivate(storage, 'local', { basePath, filesystems: undefined }) // true
 * diskIsPrivate(storage, 'public', { basePath, filesystems: undefined }) // false
 */
export function diskIsPrivate(storage: StorageManager, name: string, facts: DiskFacts): boolean {
  const isPrivate: unknown = (storage as { readonly isPrivate?: unknown }).isPrivate
  if (typeof isPrivate === 'function')
    return (isPrivate as (disk: string) => unknown).call(storage, name) === true
  const tree = isPlainObject(facts.filesystems) ? facts.filesystems : undefined
  // No disks in the config: the framework builds `local` alone.
  const disks =
    tree !== undefined && isPlainObject(tree['disks'])
      ? tree['disks']
      : { local: { driver: 'local' } }
  const disk = Object.hasOwn(disks, name) ? disks[name] : undefined
  if (!isPlainObject(disk)) return false
  if (typeof disk['url'] === 'string' && disk['url'] !== '') return false
  if (disk['visibility'] === 'public' || name === 'public') return false
  if (disk['driver'] !== 'local') return disk['driver'] === 'memory'
  const folder =
    typeof disk['root'] === 'string' && disk['root'] !== '' ? disk['root'] : defaultRoot(name)
  const root = canonical(isAbsolute(folder) ? folder : resolve(facts.basePath, folder))
  for (const served of servedFolders(tree, facts.basePath))
    if (within(root, served) || within(served, root)) return false
  return true
}

/** The framework's default folder of a local disk. */
function defaultRoot(name: string): string {
  if (name === 'local') return join('storage', 'app', 'private')
  return join('storage', name)
}

/** The app's `public/` folder and every `storage:link` target, symbolic links resolved. */
function servedFolders(
  tree: Readonly<Record<string, unknown>> | undefined,
  base: string,
): string[] {
  const folders = [canonical(join(base, 'public'))]
  for (const target of Object.values(linksOf(tree)))
    folders.push(canonical(isAbsolute(target) ? target : resolve(base, target)))
  return folders
}

/** `links` from the config, else `public/storage` → the `public` disk's root, else the default. */
function linksOf(
  tree: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, string>> {
  if (tree === undefined) return DEFAULT_LINKS
  const links = tree['links']
  if (isPlainObject(links)) {
    const out: Record<string, string> = {}
    for (const [link, target] of Object.entries(links))
      if (typeof target === 'string') out[link] = target
    return out
  }
  const disks = isPlainObject(tree['disks']) ? tree['disks'] : {}
  const publicDisk = disks['public']
  const root = isPlainObject(publicDisk) ? publicDisk['root'] : undefined
  return typeof root === 'string' && root !== '' ? { 'public/storage': root } : DEFAULT_LINKS
}

/**
 * A path with every symbolic link and junction resolved, even when its last folders don't exist
 * yet: the nearest existing ancestor is resolved and the missing part added back. (A disk folder
 * created on first write under a linked parent must be judged where it will really be.)
 */
function canonical(path: string): string {
  let existing = resolve(path)
  const missing: string[] = []
  for (;;) {
    try {
      return join(realpathSync.native(existing), ...missing.reverse())
    } catch {
      const parent = dirname(existing)
      if (parent === existing) return resolve(path)
      missing.push(basename(existing))
      existing = parent
    }
  }
}

/**
 * Is `inner` the folder `outer` or inside it? Compared without case on every platform: a Linux
 * container over a case-insensitive bind mount would otherwise judge `Public/uploads` private.
 */
function within(inner: string, outer: string): boolean {
  const rel = relative(outer.toLowerCase(), inner.toLowerCase())
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
