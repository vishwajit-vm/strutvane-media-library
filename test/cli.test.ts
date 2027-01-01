/**
 * `node strut` finds `media:clean` (package.json `strutvane.commands`; the defect acceptance A-14
 * found in other add-ons): the framework's own CLI lists and parses it from an app's
 * `node_modules`, and it boots the app and runs the command the provider registered.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Application } from '@strutvane/framework'
import { BUILTIN_COMMANDS, type CommandContext, runCli } from '@strutvane/framework/console'
import { describe, expect, it } from 'vitest'
import cliDefault, { mediaCliCommands } from '../src/cli.ts'
import { APP_KEY, mediaApp, tempDir } from './helpers/app.ts'

const REPO = new URL('..', import.meta.url)
const PACKAGE_JSON = readFileSync(new URL('package.json', REPO), 'utf8')
const NAMES = ['media:clean']

/** The `strutvane.commands` path package.json declares. */
function declaredCommands(): string {
  const manifest: unknown = JSON.parse(PACKAGE_JSON)
  const block =
    typeof manifest === 'object' && manifest !== null && 'strutvane' in manifest
      ? manifest.strutvane
      : undefined
  const path =
    typeof block === 'object' && block !== null && 'commands' in block ? block.commands : undefined
  if (typeof path !== 'string') throw new Error('package.json declares no strutvane.commands')
  return path
}

/**
 * An app with this package installed: the real package.json, and at its declared commands path a
 * module that re-exports `src/cli.ts` (the build of that file is what ships there).
 */
function appWithPackage(): string {
  const root = tempDir('media-cli-')
  writeFileSync(join(root, 'strutvane.config.ts'), 'export default {}\n')
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'shop',
      private: true,
      dependencies: { '@strutvane/media-library': '0.1.1' },
    }),
  )
  const installed = join(root, 'node_modules', '@strutvane', 'media-library')
  const entry = join(installed, declaredCommands())
  mkdirSync(dirname(entry), { recursive: true })
  writeFileSync(join(installed, 'package.json'), PACKAGE_JSON)
  writeFileSync(
    entry,
    `export { default } from ${JSON.stringify(new URL('src/cli.ts', REPO).href)}\n`,
  )
  return root
}

async function cli(
  root: string,
  argv: readonly string[],
): Promise<{ code: number; out: string; err: string }> {
  let out = ''
  let err = ''
  const code = await runCli({
    argv,
    cwd: root,
    builtins: BUILTIN_COMMANDS,
    streams: {
      stdout: (text) => {
        out += text
      },
      stderr: (text) => {
        err += text
      },
    },
  })
  return { code, out, err }
}

/** The parts of a command context `media:clean` uses. */
function context(root: string, flags: Readonly<Record<string, unknown>> = {}): CommandContext {
  // --dry-run is the CLI's global flag: it reaches the command as globals.dryRun.
  const { 'dry-run': dryRun, ...rest } = flags
  const ctx = {
    args: {},
    flags: rest,
    globals: { dryRun: dryRun === true },
    requireProject: () => ({ root, packageJson: {} }),
    out: { line: () => undefined, info: () => undefined, success: () => undefined },
  }
  return ctx as unknown as CommandContext
}

describe('node strut media:clean', () => {
  it('ships the CLI module where package.json says, with every provider command', () => {
    expect(declaredCommands()).toBe('./dist/cli.mjs')
    expect(readFileSync(new URL('tsdown.config.ts', REPO), 'utf8')).toContain("cli: 'src/cli.ts'")
    expect(cliDefault.map((command) => command.name)).toEqual(NAMES)
  })

  it('is listed by the framework CLI from the app’s node_modules, with no load problem', async () => {
    const root = appWithPackage()
    const help = await cli(root, ['help'])
    expect(help.code).toBe(0)
    for (const name of NAMES) expect(help.out).toContain(name)
    expect(help.err).not.toContain('@strutvane/media-library')
    const one = await cli(root, ['media:clean', '--help'])
    expect(one.code).toBe(0)
    expect(one.out).toContain('--older-than')
  })

  it('runs the command the provider registered, in the booted app', async () => {
    const fx = await mediaApp()
    const clean = mediaCliCommands({ load: async () => fx.app }).find(
      (command) => command.name === 'media:clean',
    )
    // The CLI passes --dry-run only to commands that declare it (framework 0.6.2+).
    expect(clean?.supportsDryRun).toBe(true)
    const outcome = await clean?.run(context(tempDir('media-cli-run-'), { 'dry-run': true }))
    expect(outcome?.data).toEqual(expect.objectContaining({ pending: 0, orphans: 0, dryRun: true }))
    // An app it did not boot is left running.
    expect(fx.app.state).toBe('booted')
  })

  it('boots an app it loads, shuts it down afterwards, and says when the provider is missing', async () => {
    const basePath = tempDir('media-cli-bare-')
    mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
    const app = Application.configure({ basePath, env: { APP_ENV: 'testing', APP_KEY } }).create()
    const clean = mediaCliCommands({ load: async () => app }).find(
      (command) => command.name === 'media:clean',
    )
    await expect(clean?.run(context(basePath))).rejects.toThrow(/media library provider/)
    expect(app.state).toBe('stopped')
  })
})
