import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpdates, standIn } from '../../subscription/updates.ts'
import { archive } from '../../subscription/update-contract.ts'
import { releaseFacts, selectRelease } from '../../scripts/release-content.mjs'

const bytes = 'an archive', sha256 = createHash('sha256').update(bytes).digest('hex')
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'sf-updates-'))
  let end, busy = false, version = '0.9.0', checks = 0, now = 1000000000
  const installs = []
  const manager = {
    listBundles: async () => [{ name: 'dsh-smart-flash', source: manager.source, version }],
    source: archive('0.9.0'),
    /** What a call does: the result it gives, after `during` has run. */
    answer: { application: 'failed', stage: 'install' },
    installBundle: async (spec, options) => {
      installs.push(spec)
      assert.deepEqual(Object.keys(options), ['expected'])
      assert.equal(options.expected.name, 'dsh-smart-flash')
      assert(spec.includes(options.expected.version) || spec === manager.source, spec)
      await manager.during?.(spec)
      return manager.answer
    },
  }
  const github = {
    next: { version: '0.9.1' }, bytes, downloads: 0,
    async fetch(url, options) {
      if (url.endsWith('.tgz')) { github.downloads++; await github.during?.(); return new Response(github.bytes, { status: github.bytes ? 200 : 404 }) }
      checks++
      assert.equal(url, 'https://github.com/Frogjiangs/dsh-smart-flash/releases/latest/download/release.json')
      assert.deepEqual(Object.keys(options), ['signal'])
      return github.next ? Response.json(typeof github.next === 'string' ? github.next : { sha256, ...github.next }) : new Response('Not Found', { status: 404 })
    },
  }
  function load(more = {}) {
    end?.abort()
    end = new AbortController()
    return createUpdates({ root, version, manager: () => manager, signal: end.signal, fetch: (...args) => github.fetch(...args),
      busy: () => typeof busy === 'function' ? busy() : busy, now: () => now, changed() {}, ...more })
  }
  t.after(() => { end.abort(); rmSync(root, { recursive: true, force: true }) })
  return { root, load, manager, github, installs, day: () => now += 86400000, later: ms => now += ms, now: () => now, checks: () => checks, busy(v) { busy = v },
    // A completed upgrade changes both the version on disk and the source listed by DSH.
    swap(v) { if (manager.source === archive(version)) manager.source = archive(v); version = v; end.abort() }, saved: () => JSON.parse(readFileSync(join(root, 'updates.json'), 'utf8')),
    save(value) { writeFileSync(join(root, 'updates.json'), JSON.stringify(value)) } }
}

test('package, mount and RPC share the new name without changing the state directory', () => {
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
  assert.equal(JSON.parse(read('package.json')).name, 'dsh-smart-flash')
  assert.match(read('cordis.patch.yml'), /smart-flash-subscriptions\s+name: 'dsh-smart-flash'/)
  assert.match(read('src/client/remote.ts'), /simulationPackage = 'dsh-smart-flash'/)
  assert.match(read('subscription/index.ts'), /dshPath\('state', 'smart-flash-subscriptions'\)/)
})

test('prompt by default, one question a day to GitHub even across restarts, a click installs exactly that release', async t => {
  const f = fixture(t)
  let u = f.load()
  await u.tick()
  assert.equal(u.view().available, '0.9.1')
  assert.equal(f.installs.length, 0)
  u = f.load()
  await u.tick()
  assert.equal(f.checks(), 1)
  f.day()
  await u.tick()
  assert.throws(() => u.command({ kind: 'installUpdate', version: '9.9.9' }))
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.deepEqual(f.installs, ['https://github.com/Frogjiangs/dsh-smart-flash/releases/download/v0.9.1/dsh-smart-flash-0.9.1.tgz'])
  assert.equal(u.view().notice, 'failed')
})

test('busy waits, disabling cancels, and the replacement keeps the chosen mode', async t => {
  const f = fixture(t)
  const u = f.load()
  f.busy(true)
  await u.tick()
  u.command({ kind: 'updateMode', mode: 'auto' })
  await u.tick()
  assert.equal(f.installs.length, 0)
  u.command({ kind: 'updateMode', mode: 'off' })
  f.busy(false)
  f.day()
  await u.tick()
  assert.equal(f.checks(), 1)
  assert.equal(f.installs.length, 0)
  f.manager.during = () => f.swap('0.9.1')
  f.manager.answer = { application: 'applied', stage: 'enable' }
  u.command({ kind: 'updateMode', mode: 'auto' })
  await u.tick()
  const v = f.load()
  await v.tick()
  assert.equal(v.view().mode, 'auto')
  assert.equal(v.view().available, undefined)
})

test('failed replacement reloading original version reports recovery and does not loop', async t => {
  const f = fixture(t)
  const u = f.load()
  f.manager.during = () => { f.swap('0.9.0'); throw Error('interrupted') }
  await u.tick()
  u.command({ kind: 'updateMode', mode: 'auto' })
  await u.tick()
  const v = f.load()
  await v.tick()
  assert.equal(v.view().notice, 'restored')
  assert.equal(v.view().updated, undefined)
  assert.equal(v.view().available, '0.9.1', 'the user can try again at once')
  assert.equal(f.checks(), 1)
  f.day()
  await v.tick()
  assert.equal(v.view().notice, 'restored')
})

test('the new copy says which version it is until that has been seen once, also when DSH had to restart', async t => {
  for (const restart of [false, true]) {
    const f = fixture(t)
    const u = f.load()
    if (restart) f.manager.answer = { application: 'restart-required', stage: 'enable' }
    else f.manager.during = () => { f.swap('0.9.1'); throw Error('unloaded') }
    await u.tick()
    u.command({ kind: 'installUpdate', version: '0.9.1' })
    await u.tick()
    assert.equal(u.view().updated, undefined, 'the old copy does not claim it')
    f.swap('0.9.1')
    // Nobody opened the panel yet, so another start still says it.
    for (let i = 0; i < 2; i++) { const v = f.load(); await v.tick(); assert.equal(v.view().updated, '0.9.1') }
    const v = f.load()
    await v.tick()
    v.command({ kind: 'updateSeen' })
    v.command({ kind: 'updateSeen' })
    assert.equal(v.view().updated, undefined)
    const w = f.load()
    await w.tick()
    assert.equal(w.view().updated, undefined)
    assert.equal(w.view().notice, undefined)
  }
})

test('never auto-install a major version or one after a consent change, offer nothing older or unreadable', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  u.command({ kind: 'updateMode', mode: 'auto' })
  for (const [next, offer] of [[{ version: '1.0.0' }, '1.0.0'], [{ version: '0.9.2', manual: '0.9.2' }, '0.9.2'], [{ version: '0.9.3', manual: '0.9.2' }, '0.9.3'],
    [{ version: '0.9.0' }], [{ version: '0.8.0' }], [{ version: '0.9.2-rc.1' }], [{ version: '0.9.2/../../x' }], [{}], ['0.9.2'], [undefined]]) {
    f.day()
    f.github.next = next
    await u.tick()
    assert.deepEqual([f.installs.length, u.view().available, u.view().manual], [0, offer, offer && true], JSON.stringify(next))
  }
})

test('confirm the update that tightens subscription URLs even when skipping that release', async t => {
  const text = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8')
  const current = selectRelease(text('CHANGELOG.md'), JSON.parse(text('package.json')).version)
  const migration = '0.9.7', next = '0.9.9', prev = '0.9.15', target = '0.9.18'
  const internal = ['0.9.6', '0.9.8', '0.9.10', '0.9.11', '0.9.12', '0.9.13', '0.9.14', '0.9.16', '0.9.17']
  const boundary = current.history.findIndex(r => r.version === migration)
  assert(boundary >= 0, 'Missing public 0.9.7 subscription URL migration notes')
  const history = current.history.slice(boundary)
  assert.equal(history[1]?.version, '0.9.5', 'The preceding public release is 0.9.5')
  const migrationManifest = releaseFacts({ version: migration, history }, bytes)
  const nextIndex = current.history.findIndex(r => r.version === next)
  for (const version of internal) {
    assert(!current.history.some(r => r.version === version), 'Internal build must not be an update target: ' + version)
  }
  assert.equal(nextIndex, boundary - 1, 'Expected 0.9.9 directly after the public migration')
  assert(nextIndex >= 0, 'Missing public 0.9.9 update notes')
  const nextRelease = current.history[nextIndex]
  for (const suffix of ['zh-CN.md', 'md']) {
    assert(nextRelease.notes.includes('/blob/v' + next + '/docs/INSTALL.' + suffix + '#'), 'Explain the inherited billing confirmation')
    assert(nextRelease.notes.includes('/blob/v' + next + '/docs/TROUBLESHOOTING.' + suffix + '#'), 'Link to local recovery')
  }
  const nextManifest = releaseFacts({ version: next, history: current.history.slice(nextIndex) }, bytes)
  const prevIndex = current.history.findIndex(r => r.version === prev)
  assert(prevIndex >= 0, 'Missing public 0.9.15 update notes')
  assert.equal(prevIndex, nextIndex - 1, 'Expected 0.9.15 directly after 0.9.9')
  const prevManifest = releaseFacts({ version: prev, history: current.history.slice(prevIndex) }, bytes)
  const targetIndex = current.history.findIndex(r => r.version === target)
  assert(targetIndex >= 0, 'Missing public 0.9.18 update notes')
  assert.equal(targetIndex, prevIndex - 1, 'Expected 0.9.18 directly after 0.9.15')
  const targetRelease = current.history[targetIndex]
  const [zh, en] = targetRelease.notes.split('\n### English\n')
  const docs = 'https://github.com/Frogjiangs/dsh-smart-flash/blob/v' + target + '/docs/'
  for (const [notes, upgrade, recovery] of [
    [zh, 'INSTALL.zh-CN.md#更新', 'TROUBLESHOOTING.zh-CN.md#更新后插件不见了'],
    [en, 'INSTALL.md#update', 'TROUBLESHOOTING.md#the-plugin-is-gone-after-an-update'],
  ]) {
    assert(notes.includes('](' + docs + upgrade + ')'), 'Link to the upgrade instructions for older versions: ' + upgrade)
    assert(notes.includes('](' + docs + recovery + ')'), 'Link to the local recovery instructions: ' + recovery)
  }
  const targetManifest = releaseFacts({ version: target, history: current.history.slice(targetIndex) }, bytes)
  assert.deepEqual(migrationManifest, { version: migration, manual: migration, sha256 })
  assert.deepEqual(nextManifest, { version: next, manual: migration, sha256 })
  assert.deepEqual(prevManifest, { version: prev, manual: migration, sha256 })
  assert.deepEqual(targetManifest, { version: target, manual: migration, sha256 })
  for (const manifest of [migrationManifest, nextManifest, prevManifest, targetManifest]) {
    const { version } = manifest
    for (const installed of ['0.9.4', '0.9.5']) {
      const transition = installed + ' → ' + version
      const f = fixture(t)
      f.load()
      f.swap(installed)
      f.manager.answer = { application: 'applied', stage: 'enable' }
      f.github.next = { version: installed }
      const u = f.load()
      await u.tick()
      u.command({ kind: 'updateMode', mode: 'auto' })
      f.github.next = manifest
      f.day()
      await u.tick()
      const restarted = f.load()
      await restarted.tick()
      const state = restarted.view()
      assert.deepEqual([state.mode, state.available, state.manual], ['auto', version, true], transition)
      if (version === target) for (const skipped of internal) {
        assert.throws(() => restarted.command({ kind: 'installUpdate', version: skipped }), { message: 'INVALID_UPDATE_COMMAND' })
      }
      assert.equal(f.github.downloads, 0, transition)
      assert.deepEqual(f.installs, [], transition)
      restarted.command({ kind: 'installUpdate', version })
      await restarted.tick()
      assert.equal(f.github.downloads, 1, transition)
      assert.deepEqual(f.installs, [archive(version)], transition)
      assert.equal(restarted.view().notice, 'restart', transition)
    }
  }
  // Users who already accepted this migration keep automatic updates for ordinary releases.
  for (const [installed, manifest] of [[migration, nextManifest], [migration, prevManifest], [migration, targetManifest], [next, prevManifest], [prev, targetManifest]]) {
    const { version } = manifest
    const transition = installed + ' → ' + version
    const f = fixture(t)
    f.load()
    f.swap(installed)
    f.manager.answer = { application: 'applied', stage: 'enable' }
    f.github.next = manifest
    const u = f.load()
    await u.tick()
    assert.deepEqual([u.view().available, u.view().manual], [version, false], transition)
    u.command({ kind: 'updateMode', mode: 'auto' })
    await u.tick()
    assert.equal(f.github.downloads, 1, transition)
    assert.deepEqual(f.installs, [archive(version)], transition)
    assert.equal(u.view().notice, 'restart', transition)
  }
})

test('no answer from GitHub stays quiet until the next day', async t => {
  const f = fixture(t), online = f.github.fetch
  f.github.fetch = async (...args) => { await online(...args); throw Error('offline') }
  const u = f.load()
  await u.tick()
  await u.tick()
  assert.deepEqual([f.checks(), u.view()], [1, { mode: 'notify' }])
  f.github.fetch = online
  f.day()
  await u.tick()
  assert.equal(u.view().available, '0.9.1')
})

// DSH leaves a copy in place that installs and then cannot start.
for (const [how, source, back] of [
  ['the address of its release', archive('0.9.0'), [archive('0.9.0')]],
  ['a file on disk', 'file:/d/dsh-smart-flash-0.9.0.tgz', ['file:/d/dsh-smart-flash-0.9.0.tgz']],
  ['a file that is gone', 'file:/d/gone.tgz', ['file:/d/gone.tgz', archive('0.9.0')]],
  ['the address of the repository, which now gives the new version', 'github:Frogjiangs/dsh-smart-flash', [archive('0.9.0')]],
  ['a name on npm, which could be anybody\'s', 'dsh-smart-flash@0.9.0', [archive('0.9.0')]],
]) test('a new version that cannot start gives way to the old one, installed from ' + how, async t => {
  const f = fixture(t), u = f.load()
  f.manager.source = source
  await u.tick()
  f.manager.during = spec => {
    if (spec === archive('0.9.1')) { f.swap('0.9.0'); f.save({ ...f.saved(), pending: undefined }); f.manager.answer = { application: 'failed', stage: 'enable' } }
    else if (spec === 'file:/d/gone.tgz') throw Error('no such file')
    else {
      assert.equal(f.saved().pending.to, '0.9.1') // The old copy reads this when it starts.
      f.manager.answer = { application: 'applied', stage: 'enable' }
    }
  }
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.deepEqual(f.installs, [archive('0.9.1'), ...back])
  const v = f.load()
  await v.tick()
  assert.equal(v.view().notice, 'restored')
  v.command({ kind: 'updateMode', mode: 'auto' })
  await v.tick()
  assert.equal(f.installs.length, 1 + back.length, 'not tried again by itself')
})

test('chats go on while the archive downloads, and a damaged or missing one never reaches DSH', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  const during = []
  f.github.during = () => during.push(u.view().notice, u.installing())
  for (const [bytes, notice, installs] of [['half', 'failed', 0], ['', 'failed', 0], [f.github.bytes, 'failed', 1], [f.github.bytes, 'failed', 2]]) {
    f.github.bytes = bytes
    u.command({ kind: 'installUpdate', version: '0.9.1' })
    await u.tick()
    assert.deepEqual([u.view().notice, f.installs.length], [notice, installs])
  }
  assert.deepEqual(during, Array(3).fill(['downloading', false]).flat())
  assert.equal(f.github.downloads, 3, 'one good download is enough')
})

test('a bad line is tried again the next day, and switching updates off during a download stops there', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  f.github.bytes = ''
  u.command({ kind: 'updateMode', mode: 'auto' })
  await u.tick()
  await u.tick()
  assert.deepEqual([u.view().notice, f.installs.length], ['failed', 0])
  f.github.bytes = bytes
  f.github.during = () => u.command({ kind: 'updateMode', mode: 'off' })
  f.day()
  await u.tick()
  assert.deepEqual([u.view(), f.installs.length], [{ mode: 'off' }, 0])
  f.github.during = undefined
  u.command({ kind: 'updateMode', mode: 'auto' })
  f.day()
  await u.tick()
  assert.equal(f.installs.length, 1)
})

test('an install that fails leaves the running copy alone', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.deepEqual([f.installs, u.view().notice, f.saved().pending], [[archive('0.9.1')], 'failed', undefined])
})

test('the default model is moved before DSH is asked to install, and back when this copy stays', async t => {
  const f = fixture(t), did = []
  const u = f.load({ leaving: async () => { await null; did.push('leaving') }, stayed: () => did.push('stayed') })
  f.manager.during = () => { did.push('install') }
  await u.tick()
  assert.deepEqual(did, ['stayed'])
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.deepEqual(did, ['stayed', 'leaving', 'install', 'stayed'])
  f.manager.during = () => { did.push('install'); f.swap('0.9.1') }
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.deepEqual(did.slice(4), ['leaving', 'install'], 'the new copy moves it back')
})

test('an automatic install is not taken for a part of the change that enabled the plugin', async t => {
  const f = fixture(t), change = new AsyncLocalStorage(), free = AsyncLocalStorage.snapshot(), inside = []
  f.manager.during = () => { inside.push(change.getStore() ?? 'outside') }
  f.save({ mode: 'auto' })
  change.run('enabling', () => f.load({ outside: run => free(run) }))
  for (let i = 0; i < 2000 && !inside.length; i++) await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(inside, ['outside'])
})

test('a completed install awaiting restart no longer holds back requests in another DSH', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  f.manager.during = () => assert.equal(f.saved().pending.to, '0.9.1')
  f.manager.answer = { application: 'restart-required', stage: 'enable' }
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.equal(u.view().notice, 'restart')
  assert.equal(f.saved().pending, undefined)
})

test('turning updates off in another DSH cancels an automatic install waiting for idle', async t => {
  const f = fixture(t), u = f.load()
  f.busy(true)
  await u.tick()
  u.command({ kind: 'updateMode', mode: 'auto' })
  await u.tick()
  assert.equal(u.view().notice, 'waiting')
  const end = new AbortController()
  const other = createUpdates({ root: f.root, version: '0.9.0', manager: () => f.manager, signal: end.signal,
    busy: () => true, now: f.now, fetch: f.github.fetch, changed() {} })
  try {
    await other.tick()
    assert.equal(f.installs.length, 0)
    other.command({ kind: 'updateMode', mode: 'off' })
    f.busy(false)
    await u.tick()
    assert.equal(f.installs.length, 0)
    assert.equal(f.saved().mode, 'off')
    assert.equal(u.view().mode, 'off')
  } finally { end.abort() }
})

test('an update switched off during the idle check cannot start or leave an installing record', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  u.command({ kind: 'updateMode', mode: 'auto' })
  let calls = 0
  f.busy(() => {
    if (++calls === 2) f.save({ ...f.saved(), mode: 'off' })
    return false
  })
  await u.tick()
  assert.equal(f.installs.length, 0)
  assert.equal(f.saved().pending, undefined)
  assert.equal(f.saved().mode, 'off')
})

test('requests are held back from the moment an update starts until it fails', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  assert.equal(u.installing(), false)
  let during
  f.manager.during = () => { during = u.installing() }
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.equal(during, true)
  assert.equal(u.installing(), false)
})

for (const mode of ['notify', 'auto']) test('a version withdrawn after the daily check is not installed: ' + mode, async t => {
  const f = fixture(t), u = f.load()
  f.busy(mode === 'auto')
  await u.tick()
  u.command({ kind: 'updateMode', mode })
  await u.tick()
  f.github.next = { version: '0.9.0' }
  f.later(20 * 3600_000)
  f.busy(false)
  if (mode === 'notify') u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.equal(f.installs.length, 0)
  assert.equal(f.checks(), 2)
  assert.equal(u.view().notice, 'changed')
  assert.equal(u.view().available, undefined)
  assert.equal(f.saved().available, undefined)
})

test('a newer release replaces the offer and asks again, a fresh check is not repeated, offline installs nothing', async t => {
  const f = fixture(t), u = f.load()
  await u.tick()
  f.later(20 * 3600_000)
  f.github.next = { version: '0.9.2' }
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.deepEqual([f.installs.length, u.view().available, u.view().notice], [0, '0.9.2', 'changed'])
  f.later(60_000)
  u.command({ kind: 'installUpdate', version: '0.9.2' })
  await u.tick()
  assert.equal(f.checks(), 2)
  assert.equal(f.installs[0], archive('0.9.2'))
  f.later(3600_000)
  const online = f.github.fetch
  f.github.fetch = async () => { throw Error('offline') }
  u.command({ kind: 'installUpdate', version: '0.9.2' })
  await u.tick()
  assert.deepEqual([f.installs.length, u.view().available, u.view().notice], [1, '0.9.2', 'failed'])
  f.github.fetch = online
  u.command({ kind: 'installUpdate', version: '0.9.2' })
  await u.tick()
  assert.equal(f.installs.length, 2)
})

async function neighbour(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => child.kill())
  await once(child, 'spawn')
  return child
}

const here = new URL('../../subscription/updates.ts', import.meta.url).href

test('another running DSH: its update is not our failure, survives our saves and holds our requests back', async t => {
  const f = fixture(t), other = await neighbour(t)
  const record = { version: 1, mode: 'notify', checked: f.now(), installed: '0.9.0', available: '0.9.1', manual: false,
    pending: { from: '0.9.0', to: '0.9.1', pid: other.pid, at: f.now(), here } }
  f.save({ ...record, pending: { ...record.pending, here: 'another profile' } })
  assert.equal(f.load().installing(), false)
  f.save(record)
  const u = f.load()
  await u.tick()
  assert.equal(u.view().notice, undefined)
  assert.equal(u.view().available, '0.9.1')
  assert.equal(u.installing(), true)
  u.command({ kind: 'updateMode', mode: 'auto' })
  await u.tick()
  assert.equal(f.saved().pending.pid, other.pid)
  assert.equal(f.saved().failed, undefined)
  assert.equal(f.installs.length, 0)
  assert.equal(u.view().notice, 'waiting')
  other.kill()
  await once(other, 'exit')
  assert.equal(u.installing(), false)
  f.save(record)
  const v = f.load()
  await v.tick()
  assert.equal(v.view().notice, 'restored')
  assert.equal(f.saved().pending, undefined)
})

test('an update waits while another DSH on the same install is answering, and ignores other marks', async t => {
  const f = fixture(t), u = f.load(), mark = join(f.root, 'busy-1')
  writeFileSync(mark, here)
  await u.tick()
  u.command({ kind: 'installUpdate', version: '0.9.1' })
  await u.tick()
  assert.equal(f.installs.length, 0)
  assert.equal(u.view().notice, 'waiting')
  assert.equal(f.saved().pending, undefined)
  // One that starts answering just as the update is recorded wins too.
  rmSync(mark)
  let looks = 0
  f.busy(() => { if (++looks === 3) writeFileSync(mark, here); return false })
  await u.tick()
  assert.deepEqual([f.installs.length, u.view().notice, f.saved().pending], [0, 'waiting', undefined])
  // Left by a crash, or by a DSH that runs its own copy of the plugin.
  utimesSync(mark, new Date(0), new Date(0))
  writeFileSync(join(f.root, 'busy-2'), 'another profile')
  await u.tick()
  assert.equal(f.installs.length, 1)
  assert.equal(existsSync(mark), false)
})

test('a request marks this process as answering, idle or unloading clears the mark', async t => {
  const f = fixture(t), u = f.load(), mark = join(f.root, 'busy-' + process.pid)
  f.busy(true)
  assert.equal(u.installing(), false)
  assert.equal(readFileSync(mark, 'utf8'), here)
  f.busy(false)
  await u.tick()
  assert.equal(existsSync(mark), false)
  u.installing()
  f.swap('0.9.0')
  u.installing()
  assert.equal(existsSync(mark), false)
})

test('while the new copy is on its way the model stays listed and says so in one plain sentence', async () => {
  const routes = new Map()
  const register = stream => {
    if (routes.has('live')) throw Error('DUPLICATE_ADAPTER')
    routes.set('live', stream)
    return Object.assign(() => {}, { replace: () => routes.delete('live') })
  }
  const say = async () => { for await (const chunk of routes.get('live')()) return chunk.reason }
  for (const [lang, words] of [['zh', /^Smart Flash 正在更新，/], ['en', /^Smart Flash is updating\./]]) {
    routes.set('live', 'old copy')
    const stand = standIn(lang, register, '0.9.4')
    await new Promise(resolve => setTimeout(resolve, 80))
    routes.delete('live')
    for (let i = 0; i < 2000 && !routes.has('live'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    const { kind, failure } = await say()
    assert.equal(kind, 'error')
    assert.match(failure.message, words)
    stand.ended()
    const recovery = (await say()).failure.message
    assert.match(recovery, /https:\/\/github\.com\/Frogjiangs\/dsh-smart-flash\/releases\/tag\/v0\.9\.4\b/)
    assert.doesNotMatch(recovery, /\/latest\b/)
    // The replacement takes the place back before it registers the model.
    standIn.clear()
    assert.equal(routes.has('live'), false)
    routes.set('live', 'new copy')
    await new Promise(resolve => setTimeout(resolve, 80))
    assert.equal(routes.get('live'), 'new copy')
    routes.clear()
  }
})
