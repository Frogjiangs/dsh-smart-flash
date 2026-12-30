/** Putting back the source of the copy that runs, after an update that ended halfway. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import fs, { existsSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { archive } from '../../../subscription/update-contract.ts'
import { click, current, desk, here, listed, name, next, offered, old, packed, press, sum } from './repair-desk.mjs'

const mismatch = f => ({ folder: basename(f.space()), version: current })
/** Nothing was done, nothing was asked, and the way to repair it by hand is still there. */
const untouched = f => { assert.deepEqual(f.installs, []); assert.deepEqual(f.asked, []) }
async function patched(t, method, replacement, run) {
  const real = fs[method], patch = t.mock.method(fs, method, (...args) => replacement(real, ...args))
  syncBuiltinESMExports()
  try { return await run() } finally { patch.mock.restore(); syncBuiltinESMExports() }
}

for (const mode of ['notify', 'auto', 'off']) test('after a restart the panel offers the repair and nothing happens until it is pressed: ' + mode, async t => {
  const f = desk(t)
  await f.interrupt({ mode })
  const u = await f.reopen()
  assert.deepEqual(u.view(), { mode, notice: 'repair', recovery: mismatch(f), canRepair: true })
  for (let i = 0; i < 3; i++) { f.now += 86_400_000; await u.tick() }
  untouched(f)
  assert.equal(u.installing(), false)
  assert.equal(u.view().canRepair, true)
})

for (const mode of ['notify', 'auto', 'off']) test('one press installs the verified earlier package offline and keeps every choice: ' + mode, async t => {
  const f = desk(t)
  await f.interrupt({ mode })
  const u = await f.reopen()
  assert.deepEqual(await press(u), { ok: true })
  assert.deepEqual(f.installs.map(i => i.expected), [{ name, version: current }])
  assert.equal(resolve(f.installs[0].spec.slice('file:'.length)), f.kept(current))
  assert.deepEqual(readFileSync(f.kept(current)), old)
  assert.equal(f.bundle.source, listed('file:' + f.kept(current)))
  assert.deepEqual(f.asked, [])
  assert.deepEqual([f.read().mode, f.read().pending, f.read().failed], [mode, undefined, offered])
  assert.equal(u.view().repairedVersion, current)
  if (mode === 'off') assert.deepEqual(u.view(), { mode, notice: 'restored', repairedVersion: current })
  else assert.deepEqual([u.view().notice, u.view().available, u.view().canRepair, u.view().recovery], ['restored', offered, undefined, undefined])
  assert.throws(() => u.command({ ...click }), /INVALID_UPDATE_COMMAND/)
  assert.deepEqual(f.did.slice(-3), ['leaving', 'install', 'stayed'])
  // Later starts: no success that never happened, no failure that has been dealt with, no second try by itself.
  for (let i = 0; i < 2; i++) {
    const v = await f.reopen()
    await v.tick()
    assert.deepEqual([v.view().notice, v.view().updated, v.view().mode], [undefined, undefined, mode])
    assert.equal(v.view().available, mode === 'off' ? undefined : offered)
  }
  assert.equal(f.installs.length, 1)
  assert.deepEqual(f.asked, [])
})

for (const mode of ['notify', 'off']) test('with hot reload the copy that DSH loads in the middle finishes the story: ' + mode, async t => {
  const f = desk(t)
  await f.interrupt({ mode })
  const u = await f.reopen()
  let during, v
  f.install = async (spec, expected) => {
    during = { view: u.view(), held: u.installing(), pending: f.read().pending }
    f.puts(spec, expected)
    v = await f.reopen()
    return { application: 'applied', stage: 'enable' }
  }
  await press(u)
  // The default model is moved back while the view does not say `installing`, also with updates switched off.
  assert.equal(during.view.notice, 'installing')
  assert.equal(during.view.mode, mode)
  assert.deepEqual(during.view.recovery, mismatch(f))
  assert.equal(during.view.canRepair, undefined)
  assert.equal(during.held, true)
  assert.deepEqual([during.pending.from, during.pending.pid, during.pending.here], [current, process.pid, here])
  assert.equal(f.did.at(-1), 'ended')
  assert.equal(v.view().updated, undefined)
  assert.equal(v.view().notice, 'restored')
  assert.equal(v.view().repairedVersion, current)
  assert.equal(f.read().pending, undefined)
  const w = await f.reopen()
  assert.equal(w.view().notice, undefined)
  assert.equal(f.installs.length, 1)
  assert.deepEqual(f.asked, [])
})

test('the panel names a version and nothing else, and only while a repair is on offer', async t => {
  const f = desk(t), u = await f.reopen()
  assert.throws(() => u.command({ ...click }), /INVALID_UPDATE_COMMAND/, 'nothing is wrong')
  f.end()
  await f.interrupt()
  const early = f.load()
  assert.throws(() => early.command({ ...click }), /UPDATE_UNAVAILABLE/, 'not looked yet')
  const v = await f.reopen()
  for (const more of [{ version: offered }, { version: undefined }, { version: '../' + current }, { path: 'C:/elsewhere.tgz' }, { source: archive(current) }, { spec: 'file:/x.tgz' },
    { sha256: sum(next) }, { recovery: { folder: '..', version: current } }]) assert.throws(() => v.command({ ...click, ...more }), /INVALID_UPDATE_COMMAND/, JSON.stringify(more))
  await v.tick()
  untouched(f)
})

test('a chat that is answering refuses the repair, which does not run later by itself', async t => {
  const f = desk(t)
  await f.interrupt({ mode: 'auto' })
  const u = await f.reopen()
  f.busy = true
  assert.deepEqual(await press(u), { ok: false })
  assert.deepEqual(u.view(), { mode: 'auto', notice: 'repair', recovery: mismatch(f), canRepair: true, repairProblem: 'busy' })
  assert.deepEqual(u.command({ ...click }), { ok: false })
  f.busy = false
  for (let i = 0; i < 3; i++) { f.now += 86_400_000; await u.tick() }
  untouched(f)
  assert.equal(f.did.includes('leaving'), false)
  await press(u)
  assert.equal(f.installs.length, 1)
  assert.equal(u.view().repairProblem, undefined)
})

test('another window that is answering or changing the same install refuses it as well', async t => {
  const f = desk(t), other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => other.kill())
  await once(other, 'spawn')
  await f.interrupt()
  const u = await f.reopen(), mark = join(f.root, 'busy-' + other.pid)
  writeFileSync(mark, here)
  await press(u)
  assert.equal(u.view().repairProblem, 'busy')
  rmSync(mark)
  const record = { from: current, to: offered, pid: other.pid, at: f.now, here }
  f.save({ ...f.read(), pending: record })
  await press(u)
  assert.equal(u.view().repairProblem, 'busy')
  assert.deepEqual(f.read().pending, record, 'the record of the other window is not ours to clear')
  f.save({ ...f.read(), pending: undefined })
  await u.tick()
  untouched(f)
  await press(u)
  assert.equal(f.installs.length, 1)
})

for (const when of ['before the record', 'after the record', 'while the default model moves', 'during the last listing']) test('a message that starts ' + when + ' wins', async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  let looks = 0
  if (when === 'while the default model moves') f.leaving = async () => { f.busy = true }
  else if (when !== 'during the last listing') f.busy = () => ++looks > (when === 'before the record' ? 1 : 3)
  // Its next request must not be told that an update is running, not even while DSH is asked for its list again.
  let won = false, held = false
  const looking = f.busy
  if (typeof looking === 'function') f.busy = () => { const busy = looking(); won ||= busy; return busy }
  let lists = 0
  f.list = async () => { if (when === 'during the last listing' && ++lists === 2) { f.busy = true; return [{ ...f.bundle }] } if (won || f.busy === true) held ||= u.installing(); return [{ ...f.bundle }] }
  await press(u)
  assert.equal(held, false)
  assert.equal(f.did.includes('leaving'), !when.endsWith('the record'), 'the default model is left alone')
  untouched(f)
  assert.deepEqual([u.view().notice, u.view().repairProblem, u.view().canRepair, u.view().available], ['repair', 'busy', true, undefined])
  assert.equal(f.read().pending, undefined)
  assert.equal(u.installing(), false)
  f.busy = false
  await u.tick()
  untouched(f)
})

const otherwise = {
  'the earlier package was changed': f => writeFileSync(f.kept(current), packed(current, { 'lib/index.js': '// other' })),
  'the earlier package is gone': f => rmSync(f.kept(current)),
  'the package of the update was changed': f => writeFileSync(f.kept(offered), 'half'),
  'the two packages changed places': f => { const a = f.kept(current), b = f.kept(offered); renameSync(a, a + 'x'); renameSync(b, a); renameSync(a + 'x', b) },
  'a main file of the installed copy differs': f => writeFileSync(join(f.packageDir, 'lib/client.js'), '// edited'),
  'another file of the installed copy differs': f => writeFileSync(join(f.packageDir, 'locale/zh.json'), '{}'),
  'a file of the installed copy is missing': f => rmSync(join(f.packageDir, 'locale/zh.json')),
  'the source is the same file name elsewhere': f => { writeFileSync(join(f.home, name + '-' + offered + '.tgz'), next); f.bundle.source = listed('file:' + join(f.home, name + '-' + offered + '.tgz')) },
  'the source is a release address': f => { f.bundle.source = archive(offered) },
  'the source is a third version': f => { f.bundle.source = listed('file:' + f.kept('0.9.5')) },
  'staging left no record': f => rmSync(join(f.space(), 'staged.json')),
  'the record names another checksum': f => edit(f, r => { r.old.sha = sum(next) }),
  'the record is of another version': f => edit(f, r => { r.old.version = '0.9.5' }),
  'the record has a future schema': f => edit(f, r => { r.version = 2 }),
  'the record is not readable': f => writeFileSync(join(f.space(), 'staged.json'), '{'),
  'the recovery folder is a link': f => { const to = join(f.home, 'moved'); const from = f.space(); renameSync(from, to); symlinkSync(to, from, 'junction') },
  'a folder of the installed copy is a link': f => { const to = join(f.home, 'lib'), from = join(f.packageDir, 'lib'); renameSync(from, to); symlinkSync(to, from, 'junction') },
}
const edit = (f, change) => { const file = join(f.space(), 'staged.json'), record = JSON.parse(readFileSync(file, 'utf8')); change(record); writeFileSync(file, JSON.stringify(record)) }
for (const [what, change] of Object.entries(otherwise)) test('no button, only the way by hand, when ' + what, async t => {
  const f = desk(t)
  await f.interrupt()
  change(f)
  const u = await f.reopen()
  assert.equal(u.view().notice, 'repair')
  assert.equal(u.view().canRepair, false)
  assert.throws(() => u.command({ ...click }), /INVALID_UPDATE_COMMAND/)
  await u.tick()
  untouched(f)
})
test('a package that cannot be trusted is not named as the one to install by hand either', async t => {
  for (const [what, named] of [['the earlier package was changed', false], ['the record names another checksum', false], ['the package of the update was changed', true], ['a file of the installed copy is missing', true]]) {
    const f = desk(t)
    await f.interrupt()
    otherwise[what](f)
    assert.deepEqual((await f.reopen()).view().recovery, named ? mismatch(f) : undefined, what)
  }
})
test('a path written into the record is never followed', async t => {
  const f = desk(t), evil = join(f.home, 'evil.tgz')
  await f.interrupt()
  writeFileSync(evil, packed(current, { 'lib/index.js': '// evil' }))
  edit(f, r => { r.old.file = evil; r.next.file = evil; r.file = evil })
  const u = await f.reopen()
  await press(u)
  assert.deepEqual(f.installs.map(i => resolve(i.spec.slice(5))), [f.kept(current)])
})

for (const when of ['between the offer and the press', 'at the last moment']) for (const what of ['the earlier package was changed', 'a main file of the installed copy differs', 'the source is a release address']) test('checked again ' + when + ': ' + what, async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  if (when === 'at the last moment') f.leaving = async () => otherwise[what](f)
  else otherwise[what](f)
  await press(u)
  untouched(f)
  assert.deepEqual([u.view().notice, u.view().repairProblem, u.view().canRepair], ['repair', 'backup', false])
  assert.equal(f.read().pending, undefined)
  assert.equal(u.installing(), false)
})

test('a plugin folder that is in use can be tried again once it is free', async t => {
  if (process.platform !== 'win32') return t.skip('Windows only')
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  await patched(t, 'renameSync', (real, from, to) => { if (from === to) throw Object.assign(Error('in use'), { code: 'EPERM' }); return real(from, to) }, () => press(u))
  untouched(f)
  assert.deepEqual([u.view().notice, u.view().repairProblem, u.view().canRepair, f.read().pending], ['repair', 'occupied', true, undefined])
  await press(u)
  assert.equal(f.installs.length, 1)
  assert.equal(u.view().notice, 'restored')
})

for (const how of ['throws', 'install', 'cancelled']) test('a repair that DSH cannot carry out keeps the offer, also after a restart: ' + how, async t => {
  const f = desk(t)
  await f.interrupt({ mode: 'off' })
  const u = await f.reopen()
  f.install = () => { if (how === 'throws') throw Error('locked'); return how === 'cancelled' ? { application: how } : { application: 'failed', stage: how } }
  await press(u)
  const view = { mode: 'off', notice: 'repair', recovery: mismatch(f), canRepair: true }
  assert.deepEqual(u.view(), { ...view, repairProblem: 'failed' })
  assert.deepEqual([f.read().pending, u.installing(), f.did.at(-1)], [undefined, false, 'stayed'])
  f.install = undefined
  const v = await f.reopen()
  assert.deepEqual(v.view(), view)
  await press(v)
  assert.deepEqual([f.installs.length, v.view(), f.read().mode], [2, { mode: 'off', notice: 'restored', repairedVersion: current }, 'off'])
  assert.deepEqual(f.asked, [])
})

test('an install that leaves the two apart without a restart is offered for repair at once', async t => {
  const f = desk(t), u = f.load()
  await u.tick()
  f.install = spec => { f.bundle.source = listed(spec); return { application: 'failed', stage: 'install' } }
  u.command({ kind: 'installUpdate', version: offered })
  await u.tick()
  assert.deepEqual(u.view(), { mode: 'notify', notice: 'repair', recovery: mismatch(f), canRepair: true })
  f.install = undefined
  f.online = false
  f.asked.length = 0
  await press(u)
  assert.deepEqual([u.view().notice, f.installs.length, f.asked.length, f.read().pending], ['restored', 2, 0, undefined])
})

test('DSH answers with the new version after all: a restart is due, not a repair', async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  f.install = () => { f.bundle.version = offered; return { application: 'failed', stage: 'install' } }
  await press(u)
  assert.deepEqual([u.view().notice, u.view().repairProblem, u.view().canRepair, f.read().pending], ['restart', undefined, undefined, undefined])
})

test('DSH says it worked but still lists the other source: that is not a repair', async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  f.install = () => ({ application: 'applied', stage: 'enable' })
  await press(u)
  assert.deepEqual([u.view().notice, u.view().repairProblem, u.view().canRepair], ['repair', 'failed', true])
})

test('nothing is handed over when other windows cannot be told', async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  await patched(t, 'renameSync', (real, from, to) => { if (String(to) === f.file) throw Object.assign(Error('full'), { code: 'EIO' }); return real(from, to) }, () => press(u))
  untouched(f)
  assert.deepEqual([u.view().notice, u.view().repairProblem, u.installing()], ['repair', 'failed', false])
})

for (const reached of [false, true]) test('DSH ends in the middle of the repair, source already back: ' + reached, async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  await new Promise(done => {
    f.install = (spec, expected) => { if (reached) f.puts(spec, expected); done(); return new Promise(() => {}) }
    void press(u)
  })
  f.end()
  assert.equal(f.read().pending.from, current)
  f.install = undefined
  const v = await f.reopen()
  assert.equal(v.view().updated, undefined)
  assert.equal(f.read().pending, undefined)
  if (reached) assert.equal(v.view().notice, 'restored')
  else {
    assert.deepEqual([v.view().notice, v.view().canRepair, v.view().recovery], ['repair', true, mismatch(f)])
    await press(v)
    assert.equal(v.view().notice, 'restored')
  }
  assert.equal(f.installs.length, reached ? 1 : 2)
  assert.equal((await f.reopen()).view().notice, undefined)
})

for (const mode of ['auto', 'off', 'notify']) test('another window finishing repair clears the stale offer offline: ' + mode, async t => {
  const f = desk(t)
  await f.interrupt({ mode })
  const first = await f.reopen()
  const second = f.load({}, true)
  await second.tick()
  assert.equal(first.view().canRepair, true)
  assert.equal(second.view().canRepair, true)
  assert.deepEqual(await press(second), { ok: true })
  // No click, refresh or restart in the other window; only its ordinary view can change.
  await t.waitFor(() => assert.notEqual(first.view().notice, 'repair'), { timeout: 5000, interval: 25 })
  assert.deepEqual(first.view(), second.view())
  assert.equal(first.view().repairedVersion, current)
  assert.deepEqual(f.asked, [])
  assert.equal(f.installs.length, 1)
  assert.throws(() => first.command(click), /INVALID_UPDATE_COMMAND/)
  f.online = true
  f.now += 86_400_000
  await first.tick()
  assert.equal(f.installs.length, 1)
  assert.equal(f.read().repaired, offered)
  if (mode === 'off') assert.deepEqual(f.asked, [])
})

test('a notice on disk alone cannot resolve a mismatch or change a different installation', async t => {
  const f = desk(t)
  await f.interrupt({ mode: 'auto' })
  const u = await f.reopen()
  f.save({ ...f.read(), repaired: offered, failed: offered, available: offered, installed: current })
  await u.tick()
  assert.deepEqual(u.view(), { mode: 'auto', notice: 'repair', recovery: mismatch(f), canRepair: true })
  untouched(f)
})

test('an old view pressed after someone else repaired it, or installed the new version, installs nothing', async t => {
  for (const [change, notice] of [[{ source: undefined }, undefined], [{ version: offered }, 'restart']]) {
    const f = desk(t)
    await f.interrupt()
    const u = await f.reopen()
    Object.assign(f.bundle, 'version' in change ? change : { source: listed('file:' + f.kept(current)) })
    await press(u)
    assert.deepEqual(f.installs, [])
    assert.deepEqual([u.view().notice, u.view().canRepair, u.view().repairProblem], [notice, undefined, undefined])
  }
})

test('two presses are one repair, and none is taken while it runs', async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  f.install = (spec, expected) => {
    assert.throws(() => u.command({ ...click }), /UPDATE_UNAVAILABLE/)
    assert.throws(() => u.command({ kind: 'updateMode', mode: 'auto' }), /UPDATE_UNAVAILABLE/)
    return f.puts(spec, expected)
  }
  u.command({ ...click })
  u.command({ ...click })
  await u.tick()
  await u.tick()
  assert.equal(f.installs.length, 1)
})

test('the timer alone carries a press out, outside the change that loaded the plugin', async t => {
  const f = desk(t), outside = []
  await f.interrupt()
  const u = await f.reopen({ outside: run => { outside.push(1); return run() } }), before = outside.length
  u.command({ ...click })
  for (let i = 0; i < 1000 && u.view().notice !== 'restored'; i++) await new Promise(r => setTimeout(r, 5))
  assert.deepEqual([u.view().notice, f.installs.length, outside.length > before], ['restored', 1, true])
})

test('after the repair the same update works when asked for, and a new failure is told again', async t => {
  const f = desk(t)
  await f.interrupt()
  const u = await f.reopen()
  await press(u)
  f.online = true
  f.install = () => ({ application: 'failed', stage: 'install' })
  u.command({ kind: 'installUpdate', version: offered })
  await u.tick()
  assert.equal(u.view().notice, 'failed')
  const v = await f.reopen()
  assert.equal(v.view().notice, 'failed')
  f.install = undefined
  v.command({ kind: 'installUpdate', version: offered })
  await v.tick()
  assert.equal(v.view().notice, 'restart')
  assert.equal(f.bundle.version, offered)
})

test('leaves the original file name and local recovery steps available if there is no panel', async t => {
  const f = desk(t)
  await f.interrupt()
  const filename = join(f.space(), 'RESTORE-' + current + '.txt')
  const guide = readFileSync(filename, 'utf8')
  assert.ok(guide.includes(name + '-' + current + '.tgz'))
  assert.ok(!guide.includes(name + '-' + offered + '.tgz'))
  assert.ok(!guide.includes(f.home))
  assert.match(guide, /保留数据/)
  assert.match(guide, /keep (the|its) data/i)
  assert.match(guide, /no adapter registered/i)
  assert.ok(!guide.includes('http'))
  untouched(f)
})

test('does not replace an unrelated file or a later record in the recovery directory', async t => {
  const f = desk(t)
  await f.interrupt()
  const dir = f.space(), guide = join(dir, 'RESTORE-' + current + '.txt'), file = join(dir, 'staged.json')
  const user = 'personal notes', future = JSON.stringify({ version: 3, retained: true })
  writeFileSync(guide,user)
  writeFileSync(file,future)
  f.online = true
  f.bundle.source = archive(current)
  const u = f.load()
  await u.tick()
  u.command({ kind: 'installUpdate', version: offered })
  await u.tick()
  assert.equal(readFileSync(file,'utf8'),future)
  assert.equal(readFileSync(guide,'utf8'),user)
  assert.equal(f.installs.length,1)
})

test('a record that cannot be written costs only the button, not the update', async t => {
  const f = desk(t), u = f.load()
  await u.tick()
  u.command({ kind: 'installUpdate', version: offered })
  await patched(t, 'renameSync', (real, from, to) => { if (String(to).endsWith('staged.json')) throw Object.assign(Error('no'), { code: 'EIO' }); return real(from, to) }, () => u.tick())
  assert.equal(u.view().notice, 'restart')
  assert.equal(existsSync(join(f.space(), 'staged.json')), false)
  assert.deepEqual(fs.readdirSync(f.space()).sort(), ['RESTORE-' + current + '.txt',basename(f.kept(current)),basename(f.kept(offered))].sort(), 'no temporary file is left')
})
