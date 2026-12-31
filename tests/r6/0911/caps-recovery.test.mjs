/** A rollback must not mistake tomorrow's cap files for a broken v1 document. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { runCaps } from '../../../scripts/cli/caps-cmd.mjs'
import { openClientCapsStore } from '../../../subscription/gateway-client-caps-store.mjs'

const name = 'client-caps.v1.json'
const future = { schemaVersion: 2, rules: [{ client: 'private-future-alias', maxPerDay: 9 }] }
const encoded = value => Buffer.from(JSON.stringify(value, null, 2) + '\r\n')
function sample(t, bytes) {
  const home = mkdtempSync(join(tmpdir(), 'caps-recovery-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const root = join(home, '.dsh', 'state', 'smart-flash-subscriptions')
  const file = join(root, 'gateway', name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, bytes)
  return {
    file, root,
    run: args => runCaps({ home, storePath: root, ...args }),
    entries: () => readdirSync(dirname(file)).sort(),
    untouched: () => {
      assert.deepEqual(readFileSync(file), bytes)
      assert.deepEqual(readdirSync(dirname(file)), [name])
    },
  }
}

for (const lang of ['zh', 'en']) {
  for (const [kind, doc] of [
    ['new rules', future],
    ['new clients table', { ...future, clients: [] }],
    ['version marker not understood', { ...future, schemaVersion: 'next' }],
    ['unrecognized top level', { limits: future.rules }],
    ['too many clients', { schemaVersion: 2, clients: Object.fromEntries(Array.from({ length: 65 }, (_, i) => ['c' + i, { maxConcurrent: 2 }])) }],
  ]) {
    test(lang + ' · preserve ' + kind + ' for every caps command, including explicit reset', t => {
      const s = sample(t, encoded(doc))
      const store = openClientCapsStore(s.root)
      assert.equal(store.unreadable, true)
      for (const input of [
        { action: 'list' }, { action: 'set', client: 'hermes', maxConcurrent: 2 },
        { action: 'clear', client: 'hermes' }, { action: 'clear', all: true },
      ]) {
        const result = s.run({ ...input, lang })
        s.untouched()
        assert.deepEqual([result.ok, result.error, result.action, result.lang], [false, 'STORE_UNSUPPORTED', input.action, lang])
        assert.match(result.text, lang === 'zh' ? /版本.*保留.*升级/ : /version.*unchanged.*upgrad/i)
        assert.doesNotMatch(result.text, /private-future-alias|损坏|malformed|clear --all/i)
        assert.ok(result.text.includes(name))
        assert.equal('recovered' in result, false)
      }
      assert.throws(() => store.clearAll())
      assert.throws(() => store.resetDamaged(), /unsupported/i)
      s.untouched()
    })
  }
}

test('compatible newer documents keep extensions when clearing the v1 bounds', t => {
  const clients = { hermes: { maxConcurrent: 2, burst: 9 }, onlyFuture: { maxPerDay: 4 } }
  const s = sample(t, encoded({ ...future, clients }))
  assert.deepEqual(s.run({ action: 'clear', all: true, json: true }), {
    ok: true, lang: 'en', action: 'clear', all: true, cleared: ['hermes'], changed: true,
  })
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), {
    ...future, clients: { hermes: { burst: 9 }, onlyFuture: clients.onlyFuture },
  })
  assert.deepEqual(s.entries(), [name])
})

for (const version of [1, 4]) {
  test('v' + version + ': edits keep numeric extension values on every row', t => {
    const limits = '"jobId":9223372036854775807,"rates":[1.0000000000000001,6.01e-404,1e400]'
    const other = '"peer":{"jobId":9223372036854775806,"fee":0.12345678901234567890123}'
    const bytes = Buffer.from(`{"schemaVersion":${version},"batch":9223372036854775805,"clients":{"hermes":{"maxConcurrent":2,${limits}},${other}}}\n`)
    const s = sample(t, bytes)
    const store = openClientCapsStore(s.root)
    assert.deepEqual({ ...store.capFor('hermes') }, { maxConcurrent: 2 })
    s.untouched()
    store.setClientCap('hermes', { maxConcurrent: 3 })
    assert.equal(readFileSync(s.file, 'utf8'), bytes.toString().replace('"maxConcurrent":2', '"maxConcurrent":3'))
    assert.equal(s.run({ action: 'clear', client: 'hermes' }).ok, true)
    assert.equal(readFileSync(s.file, 'utf8'), bytes.toString().replace('"maxConcurrent":2,', ''))
    assert.equal(s.run({ action: 'set', client: 'hermes', maxPerWindow: 60 }).ok, true)
    assert.equal(s.run({ action: 'clear', all: true }).ok, true)
    assert.equal(readFileSync(s.file, 'utf8'), bytes.toString().replace('"maxConcurrent":2,', ''))
    assert.deepEqual(s.entries(), [name])
  })
}

test('an extension-only change to a large identifier invalidates the old writer', t => {
  const before = '{"schemaVersion":4,"job":9223372036854775806,"clients":{"hermes":{"maxConcurrent":2}}}'
  const s = sample(t, Buffer.from(before))
  const older = openClientCapsStore(s.root)
  const fresh = before.replace('5806', '5807')
  writeFileSync(s.file, fresh)
  assert.throws(() => older.setClientCap('hermes', { maxConcurrent: 3 }), /changed/)
  assert.throws(() => older.clearAll(), /changed/)
  assert.equal(readFileSync(s.file, 'utf8'), fresh)
  assert.deepEqual(s.entries(), [name])
})

test('decimal and exponent forms of small integers still work as v1 limits', t => {
  const s = sample(t, Buffer.from('{"schemaVersion":1.0,"clients":{"hermes":{"maxConcurrent":2.0,"maxPerWindow":1e2}}}'))
  const store = openClientCapsStore(s.root)
  assert.deepEqual({ ...store.capFor('hermes') }, { maxConcurrent: 2, maxPerWindow: 100 })
  store.setClientCap('hermes', { maxPerWindow: 6 })
  assert.deepEqual({ ...openClientCapsStore(s.root).capFor('hermes') }, { maxConcurrent: 2, maxPerWindow: 6 })
})

test('a number in place of a future clients table is never treated as a dictionary', t => {
  const s = sample(t, Buffer.from('{"schemaVersion":4,"clients":9223372036854775806}'))
  assert.equal(s.run({ action: 'clear', all: true }).error, 'STORE_UNSUPPORTED')
  s.untouched()
})

test('an obsolete writer cannot replace an identical-looking file that has changed on disk', t => {
  const bytes = encoded({ schemaVersion: 1, clients: { hermes: { maxConcurrent: 2 } } })
  const s = sample(t, bytes)
  const store = openClientCapsStore(s.root)
  const fresh = Buffer.concat([bytes, Buffer.from('\n')])
  writeFileSync(s.file, fresh)
  assert.throws(() => store.clearClient('hermes'), /changed/)
  assert.deepEqual(readFileSync(s.file), fresh)
  const writer = openClientCapsStore(s.root)
  writer.clearAll()
  writer.setClientCap('hermes', { maxConcurrent: 3 })
  writer.clearClient('hermes')
  assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')).clients, {})
})

test('distinguish a missing file from one created with the default empty table', t => {
  const empty = encoded({ schemaVersion: 1, clients: {} })
  const s = sample(t, empty)
  rmSync(s.file)
  const first = openClientCapsStore(s.root)
  writeFileSync(s.file, empty)
  assert.throws(() => first.setClientCap('hermes', { maxConcurrent: 2 }), /changed/)
  s.untouched()
  const second = openClientCapsStore(s.root)
  rmSync(s.file)
  assert.throws(() => second.setClientCap('hermes', { maxConcurrent: 2 }), /changed/)
  assert.deepEqual(s.entries(), [])
})

test('a fractional limit rounded by Number remains an unknown future rule', t => {
  const s = sample(t, Buffer.from('{"schemaVersion":4,"clients":{"hermes":{"maxConcurrent":1.0000000000000001}}}'))
  const store = openClientCapsStore(s.root)
  assert.equal(store.capFor('hermes'), undefined)
  assert.deepEqual(store.clearAll(), [])
  s.untouched()
})

test('a reset decided before a concurrent repair cannot erase the new file, even if still unreadable', t => {
  const s = sample(t, Buffer.from('{broken'))
  for (const replacement of [encoded(future), encoded({ schemaVersion: 1, clients: { zed: { maxConcurrent: 2 } } }), Buffer.from('{bad')]) {
    writeFileSync(s.file, '{broken')
    const before = openClientCapsStore(s.root)
    assert.equal(before.unreadable, true)
    writeFileSync(s.file, replacement)
    assert.throws(() => before.resetDamaged(), /busy|changed/i)
    assert.deepEqual(readFileSync(s.file), replacement)
    assert.deepEqual(s.entries(), [name])
  }
})

for (const [kind, data] of [
  ['broken JSON', Buffer.from('{broken\r\n')], ['invalid bytes', Buffer.from([0xff, 0xfe, 0])],
  ['bad v1 row', encoded({ schemaVersion: 1, clients: { zed: { maxConcurrent: 0 } } })],
]) {
  test(kind + ' is backed up byte for byte only after explicit recovery', t => {
    const s = sample(t, data)
    const list = s.run({ action: 'list' })
    assert.equal(list.unreadable, true)
    assert.match(list.text, /clear --all/)
    assert.equal(s.run({ action: 'set', client: 'hermes', maxConcurrent: 1 }).error, 'STORE_CORRUPT')
    s.untouched()
    const reset = s.run({ action: 'clear', all: true })
    assert.deepEqual([reset.ok, reset.recovered, reset.changed], [true, true, true])
    assert.deepEqual(JSON.parse(readFileSync(s.file, 'utf8')), { schemaVersion: 1, clients: {} })
    const backups = s.entries().filter(p => p !== name)
    assert.equal(backups.length, 1)
    assert.match(backups[0], /^client-caps\.v1\.json\..+\.bak$/)
    assert.deepEqual(readFileSync(join(dirname(s.file), backups[0])), data)
    assert.equal(s.run({ action: 'clear', all: true }).changed, false)
    assert.deepEqual(s.entries(), [name, backups[0]])
  })
}
