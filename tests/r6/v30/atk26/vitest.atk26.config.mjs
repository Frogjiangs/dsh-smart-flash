// a-v30 copy of b27/v27-final/atk26-run/vitest.atk26.config.mjs: the Vite cache goes to the system temp directory and
// the suite file is atk26.atk.ts (not *.spec.ts, so the package's own runs never pick it up). Run from dsh-smart-flash/:
//   ATK26_TARGET=. ATK26_SURFACES=A,B,E npx vitest run --config tests/r6/v30/atk26/vitest.atk26.config.mjs --maxWorkers=1
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const atk26Dir = dirname(fileURLToPath(import.meta.url))
const rawTarget = process.env.ATK26_TARGET
if (!rawTarget) {
  throw new Error('ATK26_TARGET env variable is required (use run-atk26.mjs --target <dsh-smart-flash-dir>)')
}
const targetDir = resolve(rawTarget)
if (!existsSync(join(targetDir, 'package.json'))) {
  throw new Error(`ATK26_TARGET does not look like a dsh-smart-flash directory: ${targetDir}`)
}

const targetAnchor = join(targetDir, 'vitest.config.ts')
const targetPosix = targetDir.replace(/\\/g, '/')

export default {
  root: atk26Dir,
  // Never under a node_modules junction or another tree.
  cacheDir: join(tmpdir(), 'a-v30-atk26-vite-cache'),
  resolve: {
    alias: [
      { find: /^@atk26-target\/(.*)$/, replacement: `${targetPosix}/$1` },
    ],
  },
  server: {
    fs: {
      allow: [atk26Dir, targetDir],
    },
  },
  plugins: [
    {
      name: 'atk26-resolve-from-target',
      enforce: 'pre',
      async resolveId(source, importer, options) {
        if (!importer) return null
        if (
          source.startsWith('.')
          || source.startsWith('/')
          || source.startsWith('node:')
          || source.startsWith('file:')
          || source.startsWith('@atk26-target/')
          || /^[A-Za-z]:[\\/]/.test(source)
        ) {
          return null
        }
        return this.resolve(source, targetAnchor, { ...options, skipSelf: true })
      },
    },
  ],
  test: {
    include: ['atk26.atk.ts'],
    environment: 'node',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 20_000,
  },
}
