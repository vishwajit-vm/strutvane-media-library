import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    provider: 'src/provider.ts',
    installer: 'src/installer.ts',
    cli: 'src/cli.ts',
  },
  format: 'esm',
  platform: 'node',
  target: 'node24',
  dts: true,
  sourcemap: true,
  clean: true,
  // The framework is a peer: an app has exactly one copy (container tokens rely on it). sharp is
  // an optional peer, loaded at run time only when installed.
  deps: { neverBundle: [/^@strutvane\//, 'sharp'] },
})
