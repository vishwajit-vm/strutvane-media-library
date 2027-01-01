/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app: what it writes, tenancy detection, idempotence, and a clean uninstall.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { replayInSandbox } from '@strutvane/framework/database'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import { describe, expect, it } from 'vitest'
import {
  CONFIG_PATH,
  CONFIG_SOURCE,
  MIGRATION_PATH,
  migrationSource,
  POLICY_PATH,
  POLICY_SOURCE,
} from '../src/install/stubs.ts'
import installerDefault, { installer } from '../src/installer.ts'
import { tempDir } from './helpers/app.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'

export default { app } satisfies ConfigFiles
`

const TENANCY = (
  enabled: boolean,
  column = 'tenant_id',
): string => `// Teams are off. The installer writes \`enabled: true\` when you answer yes to teams.
/* enabled: true in a block comment too */
export default {
  enabled: ${enabled},
  column: '${column}',
}
`

function skeleton(tenancy?: boolean, column?: string): string {
  const root = tempDir('media-install-')
  for (const dir of [
    'bootstrap',
    'config',
    join('database', 'migrations'),
    join('app', 'policies'),
  ])
    mkdirSync(join(root, dir), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (tenancy !== undefined)
    writeFileSync(join(root, 'config', 'tenancy.ts'), TENANCY(tenancy, column))
  writeFileSync(join(root, '.env'), 'APP_NAME=Shop\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "shop", "private": true }\n')
  return root
}

const read = (root: string, path: string): string => readFileSync(join(root, path), 'utf8')

describe('installer', () => {
  it('writes config, policy, migration and env keys, and lists the provider and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, CONFIG_PATH)).toBe(CONFIG_SOURCE)
    expect(read(root, POLICY_PATH)).toBe(POLICY_SOURCE)
    expect(read(root, MIGRATION_PATH)).toContain("'media'")
    expect(read(root, MIGRATION_PATH)).not.toContain('t.tenant(')
    expect(read(root, '.env')).toMatch(/MEDIA_DISK=local\n[\s\S]*MEDIA_QUEUE=default/)
    expect(read(root, '.env.example')).toContain('MEDIA_DISK=')
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import { MediaServiceProvider } from '@strutvane/media-library/provider'",
    )
    expect(read(root, 'config/index.ts')).toContain("import media from './media.ts'")
    expect(installerDefault).toBe(installer)
  })

  it('says how a listed table gets its model class, in the output and in config/media.ts (#15)', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    const said = result.messages.map((message) => message.message).join('\n')
    for (const text of [said, read(root, CONFIG_PATH)]) {
      expect(text).toContain('app/providers/app.provider.ts')
      expect(text).toContain("import { media } from '@strutvane/media-library'")
      expect(text).toMatch(/media\(\)\.register\(\w+\)/)
      expect(text).toContain('framework 0.6')
    }
  })

  it('detects tenancy from config/tenancy.ts, ignoring comments; an answer wins', async () => {
    const on = skeleton(true)
    await runInstaller(installer, { projectRoot: on })
    expect(read(on, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
    const off = skeleton(false)
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('t.tenant(')
    const forced = skeleton(false)
    await runInstaller(installer, { projectRoot: forced, answers: { tenancy: true } })
    expect(read(forced, MIGRATION_PATH)).toContain("t.tenant('tenant_id')")
  })

  it('detects tenancy in the JSON-shaped config/tenancy.ts create-strutvane writes (A-16)', async () => {
    const root = skeleton()
    // create-strutvane 0.5.7 `tenancyConfig()` for a teams app, byte for byte (quoted keys).
    writeFileSync(
      join(root, 'config', 'tenancy.ts'),
      '// Teams: each customer company sees only its own data. Isolation: the ORM tenant scope.\n' +
        '// `node strut migrate` and `db:seed` read this file directly, so keep it plain data.\n' +
        '// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).\n' +
        'export default {\n  "enabled": true,\n  "column": "team_id",\n  "resolver": "switcher"\n}\n',
    )
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, MIGRATION_PATH)).toContain("t.tenant('team_id')")
    const off = skeleton()
    writeFileSync(
      join(off, 'config', 'tenancy.ts'),
      '// Teams are off. That takes "enabled" here.\nexport default {\n  "enabled": false,\n  "column": "tenant_id"\n}\n',
    )
    await runInstaller(installer, { projectRoot: off })
    expect(read(off, MIGRATION_PATH)).not.toContain('t.tenant(')
  })

  it('uses the app’s tenant column and refuses unsafe column names', async () => {
    const root = skeleton(true, 'team_id')
    await runInstaller(installer, { projectRoot: root })
    const replay = await replayInSandbox(join(root, 'database', 'migrations'), {
      timeoutMs: 60_000,
    })
    const table = replay.state.tables.find((t) => t.name === 'media')
    expect(table?.columns.find((c) => c.tenant === true)?.name).toBe('team_id')
    expect(table?.internal).toBe(true)
    expect(table?.indexes.find((i) => i.unique)?.columns).toContain('uuid')
    expect(() => migrationSource(true, "x'); drop")).toThrow(/lowercase column name/)
  })

  it('is idempotent and keeps the app’s own files', async () => {
    const root = skeleton()
    writeFileSync(join(root, CONFIG_PATH), '// mine\nexport default {}\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, CONFIG_PATH)).toBe('// mine\nexport default {}\n')
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
  })

  it('uninstalls the provider, config entry and env keys, and keeps files and data', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, '.env')).not.toContain('MEDIA_DISK')
    expect(read(root, MIGRATION_PATH)).toContain("'media'")
  })
})
