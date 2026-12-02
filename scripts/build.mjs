#!/usr/bin/env node
/**
 * Dual-face build script for dsh-plugin-claude-agent:
 * 1. Emits TypeScript declarations (`lib/types/`) via `tsc -b`.
 * 2. Builds Host Node ESM entry (`lib/index.js`) with production/peer deps kept external.
 * 3. Builds Browser Client CJS bundle (`lib/client.js`) wrapped in DSH's official
 *    `window.__ModuleLoader__.load({ id, factory })` envelope, keeping only
 *    DSH PLATFORM_MODULES external so it loads cleanly in DSH Web.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const ROOT = resolve(import.meta.dirname, '..')
const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'))
const PKG_NAME = manifest.name

/**
 * Exact shared browser platform modules exposed by DSH Web shell
 * (`packages/client/web/src/platform.ts`).
 */
const DSH_PLATFORM_MODULES = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-dockkit',
  '@deepseek-ai/dsh-client-ui-dockkit/client',
]

const hostExternals = [
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
  ...Object.keys(manifest.optionalDependencies ?? {}),
]

async function main() {
  rmSync(resolve(ROOT, 'lib'), { recursive: true, force: true })
  mkdirSync(resolve(ROOT, 'lib'), { recursive: true })

  // 1. Emit .d.ts via tsc -b
  const tscBin = resolve(ROOT, 'node_modules', '.bin', 'tsc')
  execFileSync(tscBin, ['-b'], { cwd: ROOT, stdio: 'inherit' })

  // 2. Build Host Node ESM bundle (`lib/index.js`)
  await build({
    entryPoints: [resolve(ROOT, 'src/index.ts')],
    outfile: resolve(ROOT, 'lib/index.js'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    sourcemap: true,
    external: [...hostExternals, 'node:*'],
    logLevel: 'info',
  })

  // 3. Build Browser Client bundle (`lib/client.js`) using DSH __ModuleLoader__ CJS envelope
  const banner =
    `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG_NAME)}, factory: (require) => {\n` +
    `var module = { exports: {} }; var exports = module.exports;\n`
  const footer = `\nreturn module.exports; } });\n`

  await build({
    entryPoints: [resolve(ROOT, 'src/client/index.tsx')],
    outfile: resolve(ROOT, 'lib/client.js'),
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: 'es2024',
    jsx: 'automatic',
    sourcemap: true,
    external: DSH_PLATFORM_MODULES,
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
    },
    banner: { js: banner },
    footer: { js: footer },
    logLevel: 'info',
  })

  console.warn(`[build] Built ${PKG_NAME} host (lib/index.js) and client (lib/client.js).`)
}

main().catch((error) => {
  console.error('[build] Failed:', error)
  process.exit(1)
})
