import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'esbuild'
import { verifyCordisPatchFile } from './verify-cordis-patch.mjs'

const root = resolve(import.meta.dirname, '..')
const read = path => readFileSync(resolve(root, path), 'utf8')
const pkg = JSON.parse(read('package.json'))
const patch = verifyCordisPatchFile(resolve(root, pkg.dsh.bundle.patch))
if (!patch.ok || !patch.auxiliaryGuarded) throw Error(JSON.stringify(patch.errors))

const common = {
  absWorkingDir: root, bundle: true, packages: 'external',
  define: { __HB_VERSION__: JSON.stringify(pkg.version) },
}
await build({
  ...common, platform: 'node', format: 'esm', target: 'node24',
  entryPoints: ['subscription/index.ts'], outfile: pkg.main,
})
// DSH injects its own React runtime through the browser module loader.
const client = await build({
  ...common, platform: 'browser', format: 'cjs', target: 'es2022', jsx: 'automatic', metafile: true,
  entryPoints: ['subscription/client.tsx'], outfile: pkg.exports['./client'],
  define: { ...common.define, __SMART_CSS__: JSON.stringify(read('subscription/client.css')) },
  banner: { js: 'window.__ModuleLoader__.load({id:' + JSON.stringify(pkg.name) +
    ',factory:require=>{var module={exports:{}};var exports=module.exports;' },
  footer: { js: 'return module.exports}});' },
})
for (const output of Object.values(client.metafile.outputs)) {
  if (output.imports.some(mod => mod.path.startsWith('node:'))) throw Error('Node built-in in client bundle')
}
