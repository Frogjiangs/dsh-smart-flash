/** One user whose update ended after DSH had saved the new source and before it had replaced a file.
 * The plugin manager and GitHub are stand-ins, the packages are made up, every folder is a private temporary one. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { packageFixture } from '../0619/release-pack-tooling.cases.mjs'
import { readPackage } from '../../../scripts/tar-mode-fix.mjs'
import { createUpdates } from '../../../subscription/updates.ts'
import { archive } from '../../../subscription/update-contract.ts'

export const name = 'dsh-smart-flash', current = '0.9.6', offered = '0.9.7'
export const here = new URL('../../../subscription/updates.ts', import.meta.url).href
export const sum = bytes => createHash('sha256').update(bytes).digest('hex')
export const packed = (version, more = {}) => packageFixture({ 'package.json': JSON.stringify({ name, version }), 'lib/index.js': '// host ' + version,
  'lib/client.js': '// panel ' + version, 'cordis.patch.yml': '# test patch', 'locale/zh.json': '{"v":"' + version + '"}', ...more })
export const old = packed(current), next = packed(offered)
/** What DSH lists for a local file: an absolute path in the way of the system it runs on. */
export const listed = spec => spec.startsWith('file:') ? 'file:' + resolve(spec.slice(5)) : spec

export function desk(t, state = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sf repair ')), root = join(home, 'state'), packageDir = join(home, 'profile', 'node_modules', name)
  mkdirSync(root)
  const unpack = bytes => {
    rmSync(packageDir, { recursive: true, force: true })
    for (const [path, { body }] of readPackage(bytes).files) {
      const file = join(packageDir, path.slice('package/'.length))
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, body)
    }
  }
  unpack(old)
  const file = join(root, 'updates.json'), asked = [], installs = [], did = [], ends = []
  const bundle = { name, version: current, source: archive(current) }
  const f = { home, root, packageDir, file, asked, installs, did, bundle, unpack, online: true, busy: false, now: 1_800_000_000_000, latest: offered,
    read: () => JSON.parse(readFileSync(file, 'utf8')), save: value => writeFileSync(file, JSON.stringify(value)),
    space: () => join(root, 'recovery', readdirSync(join(root, 'recovery'))[0]),
    kept: version => join(f.space(), name + '-' + version + '.tgz') }
  const manager = {
    listBundles: async () => f.list ? f.list() : [{ ...bundle }],
    async installBundle(spec, { expected }) {
      installs.push({ spec, expected })
      did.push('install')
      return f.install ? f.install(spec, expected) : f.puts(spec, expected)
    },
  }
  /** DSH without hot reload: the files and the saved source change, the running copy stays. */
  f.puts = (spec, expected) => {
    unpack(readFileSync(resolve(spec.slice(5))))
    Object.assign(bundle, { source: listed(spec), version: expected.version })
    return { application: 'restart-required', stage: 'enable' }
  }
  const fetch = async url => {
    asked.push(url)
    if (!f.online) throw Error('offline')
    if (url.endsWith('/latest/download/release.json')) return Response.json({ version: f.latest, sha256: sum(next) })
    if (url.endsWith('/download/v' + current + '/release.json')) return Response.json({ version: current, sha256: sum(old) })
    if (url === archive(offered)) return new Response(next)
    if (url === archive(current)) return new Response(old)
    throw Error('unexpected request ' + url)
  }
  f.end = () => ends.at(-1)?.abort()
  f.load = (more = {}, alongside = false) => {
    if (!alongside) f.end()
    const stop = new AbortController()
    ends.push(stop)
    return createUpdates({ root, version: current, packageDir, manager: () => manager, fetch, signal: stop.signal, now: () => f.now, changed() {},
      busy: () => typeof f.busy === 'function' ? f.busy() : f.busy, leaving: () => { did.push('leaving'); return f.leaving?.() }, stayed: () => did.push('stayed'),
      ended: () => did.push('ended'), ...more })
  }
  /** The first half of an update, then DSH is gone. */
  f.interrupt = async ({ mode = 'notify' } = {}) => {
    const u = f.load()
    await u.tick()
    await new Promise((done, failed) => {
      f.install = spec => { bundle.source = listed(spec); done(); return new Promise(() => {}) }
      u.command({ kind: 'installUpdate', version: offered })
      u.tick().then(() => failed(Error('the update never reached DSH: ' + JSON.stringify(u.view()))))
    })
    f.end()
    assert.equal(f.read().pending.to, offered)
    if (mode !== 'notify') f.save({ ...f.read(), mode })
    f.install = undefined
    f.online = false
    for (const list of [asked, installs, did]) list.length = 0
  }
  /** DSH opened again. */
  f.reopen = async more => { const u = f.load(more); await u.tick(); return u }
  t.after(() => { for (const end of ends) end.abort(); rmSync(home, { recursive: true, force: true, maxRetries: 3 }) })
  if (Object.keys(state).length) f.save(state)
  return f
}
export const click = { kind: 'repairUpdate', version: current }
/** The user presses the button, and whatever that starts has ended. */
export const press = async u => { const answer = u.command({ ...click }); await u.tick(); return answer }
