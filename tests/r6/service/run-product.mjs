import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startVitest } from 'vitest/node'

const flashRoot = fileURLToPath(new URL('../../../', import.meta.url))
const bridgeRoot = fileURLToPath(new URL('../../../../harness-bridge/', import.meta.url))
const [, , path, ...extra] = process.argv
if (!path || extra.length) throw Error('Usage: node run-product.mjs <desktop release directory>')

const release = await realpath(path)
const flash = join(release, 'smart-flash')
const bridge = join(release, 'bridge')
const readPackage = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
const { name, version } = await readPackage(flash)
const bridgePackage = await readPackage(bridge)
if (name !== '@personal/dsh-smart-flash' || bridgePackage.name !== '@personal/harness-bridge' ||
    !version || version !== bridgePackage.version) {
  throw Error('Expected Smart Flash and Bridge release packages of the same version')
}

const temp = await mkdtemp(join(await realpath(tmpdir()), 'r6-flash-product-'))
try {
  // Load the unmodified release module, with peers from the rc.2 test installation.
  const entry = join(temp, 'lib', 'index.js').replaceAll('\\', '/')
  await mkdir(join(temp, 'lib'))
  await copyFile(join(flash, 'lib', 'index.js'), entry)
  await copyFile(join(flash, 'package.json'), join(temp, 'package.json'))
  await symlink(join(flashRoot, 'node_modules'), join(temp, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')

  const common = { config: false, run: true, cache: false, environment: 'node', reporters: ['verbose'] }
  const serviceSpecs = ['context-integrity', 'endpoint-config', 'subscriptions'].map(name => `${name}.spec.ts`)
  const resolvedSpecs = new Set()
  console.log(`Smart Flash ${version} | ${join(flash, 'lib', 'index.js')} -> ${entry} | Node ${process.version}`)
  await startVitest('test', [], {
    ...common, root: flashRoot, maxWorkers: 1, testTimeout: 15_000, hookTimeout: 15_000,
    include: serviceSpecs.map(name => `tests/r6/service/${name}`),
    provide: { r6FlashProductVersion: version },
  }, {
    cacheDir: join(temp, 'flash-cache'),
    plugins: [{
      name: 'r6-flash-product-entry', enforce: 'pre',
      async resolveId(id, importer, options) {
        if (id !== '../../../subscription/index.ts') return
        const resolved = await this.resolve(entry, importer, { ...options, skipSelf: true })
        if (resolved?.id !== entry) throw Error(`Expected Flash entry ${entry}, got ${resolved?.id}`)
        if (importer) resolvedSpecs.add(basename(importer))
        return resolved
      },
    }],
  })
  const missing = serviceSpecs.filter(name => !resolvedSpecs.has(name))
  if (missing.length) {
    process.exitCode = 1
    console.error(`Flash release entry not resolved for: ${missing.join(', ')}`)
  } else {
    console.log(`Confirmed release entry in all three specs: ${serviceSpecs.join(', ')}`)
  }

  console.log(`Dual plugin ${version} | ${join(bridge, 'lib', 'index.js')} + ${join(flash, 'lib', 'index.js')}`)
  await startVitest('test', [], {
    ...common, root: bridgeRoot, maxWorkers: 1, testTimeout: 20_000, hookTimeout: 20_000,
    include: ['tests/r6/ownership/dispatch.spec.ts'],
    env: { R6_OWNERSHIP_RELEASE: release },
  }, { cacheDir: join(temp, 'bridge-cache') })
} finally {
  await rm(temp, { recursive: true, force: true })
}
