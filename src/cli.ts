/**
 * The `media:clean` command for `node strut` (package.json `strutvane.commands`).
 *
 * **Why this module exists.** `node strut` finds a package's commands through
 * `strutvane.commands` and parses them before the app boots. On framework 0.5 it never sees the
 * commands a provider adds with `app.addCommand()` (providers only run when the app boots), so
 * without this entry `node strut media:clean`, which the README and RFC-0033 §9 tell people to
 * schedule, answered "Unknown command" (the same defect as acceptance A-14).
 *
 * The command here has the provider's name, help and flags, so the CLI can list and parse it.
 * When it runs, it boots the app and runs the command the provider registered: one
 * implementation, with the same services, settings and tenancy as the running app. The app is
 * always shut down afterwards, also when the command fails.
 *
 * @module
 */
import { type Application, loadApplication } from '@strutvane/framework'
import type { AnyCommand, CommandContext, CommandOutcome } from '@strutvane/framework/console'
import { cleanCommand } from './commands.ts'
import { MediaError } from './errors.ts'

/** How the commands get the app (tests pass a loader that returns an app they built). */
export interface MediaCliDeps {
  readonly load: (root: string) => Promise<Application>
}

const DEFAULT_DEPS: MediaCliDeps = { load: loadApplication }

/**
 * Stand-in for the definition's service and runner. Never called: `run` is replaced by one that
 * delegates to the booted app's own command.
 */
function notBooted(): never {
  throw new MediaError('media_not_installed', {
    message: 'The media commands run inside a booted app: use node strut.',
  })
}

/** Read through a function so TypeScript does not narrow the state across `await app.boot()`. */
const isBooted = (app: Application): boolean => app.state === 'booted'

/**
 * Run the command named `name` that the app's providers registered, in the booted app.
 *
 * Boots the app unless it is already booted, and shuts down only an app it booted itself.
 *
 * @throws MediaError (`media_not_installed`) when the provider is not registered
 */
async function runRegistered(
  app: Application,
  name: string,
  ctx: CommandContext,
): Promise<CommandOutcome | undefined> {
  const owned = !isBooted(app)
  try {
    if (owned) await app.boot()
    const command = app.commands.find((candidate) => candidate.name === name)
    if (command === undefined)
      throw new MediaError('media_not_installed', {
        message: `${name} needs the media library provider, which is not registered.`,
      })
    return await command.run(ctx)
  } finally {
    if (owned && isBooted(app)) await app.shutdown()
  }
}

/**
 * The commands the CLI loads: the provider's `media:clean`, booting the app to run.
 *
 * @example
 * // package.json: "strutvane": { "commands": "./dist/cli.mjs" }
 * export default mediaCliCommands()
 */
export function mediaCliCommands(deps: MediaCliDeps = DEFAULT_DEPS): readonly AnyCommand[] {
  return [cleanCommand({ service: notBooted, tenancy: false, run: notBooted })].map(
    (definition): AnyCommand => ({
      ...definition,
      run: async (ctx: CommandContext) =>
        runRegistered(await deps.load(ctx.requireProject().root), definition.name, ctx),
    }),
  )
}

/** The commands `node strut` loads (its default export). */
const commands: readonly AnyCommand[] = mediaCliCommands()

export default commands
