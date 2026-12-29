import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { readState, writeDurableFile, writeState } from '../../../../subscription/files.ts'
import { prepareStateDirectory } from '../../../../subscription/state-files.ts'
import { openPoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { acquirePoolLock, isPidAlive } from '../../../../subscription/harness/pool-lock.mjs'
import { ensurePrivateSqliteFile } from '../../../../subscription/posix-perms.mjs'

function fixture(run) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-xplat-'))
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
const mode = path => statSync(path).mode & 0o7777

export function registerStorage(test) {
  test('exclusive temp collision and invalid backup cannot destroy the previous state', () => fixture(dir => {
    const tmp = join(dir, 'owned-by-another-writer')
    writeFileSync(tmp, 'sentinel')
    assert.throws(() => writeDurableFile(tmp, 'new'), { code: 'EEXIST' })
    assert.equal(readFileSync(tmp, 'utf8'), 'sentinel')
    const file = join(dir, 'lines.json')
    writeFileSync(file, '{"version":1,"officialOff":true}')
    mkdirSync(file + '.bak')
    assert.equal(writeState(file, { version: 1 }, 2, { maxWaitMs: 0 }), false)
    assert.equal(readState(file).ours.officialOff, true)
    assert.deepEqual(readdirSync(dir).filter(name => name.includes('.tmp.')), [])
  }))

  test('partial, remote and invalid PID locks cannot authorize takeover', () => fixture(dir => {
    const lock = join(dir, 'pool.sqlite.lock')
    const holder = { pid: process.pid, host: hostname(), ownerId: 'original' }
    assert.equal(isPidAlive(process.pid), true)
    for (const pid of [0, -2, 0.1]) assert.equal(isPidAlive(pid), false)
    for (const body of ['{', '', ...[{ ...holder, host: 'remote-' + hostname() }, { ...holder, pid: -1 },
      { ...holder, pid: 0 }, { ...holder, ownerId: '' }].map(x => JSON.stringify(x))]) {
      writeFileSync(lock, body)
      const result = acquirePoolLock(lock, { ownerId: 'new', isAlive: assert.fail })
      assert.equal(result.code, 'OWNER_LOCKED')
      assert.equal(readFileSync(lock, 'utf8'), body)
    }
    writeFileSync(lock, JSON.stringify(holder))
    assert.equal(acquirePoolLock(lock, { ownerId: 'new', isAlive: () => true }).code, 'OWNER_LOCKED')
    const { lock: replacement } = acquirePoolLock(lock, { ownerId: 'new', isAlive: () => false })
    const { lock: final } = acquirePoolLock(lock, { ownerId: 'forced', force: true })
    assert.equal(replacement.release(), false)
    assert.equal(final.release(), true)
    assert.equal(final.release(), false)
  }))

  test('SQLite URI and native path share one lock, denied owners leave the epoch unchanged', () => fixture(dir => {
    const file = join(dir, 'shared pool.sqlite')
    const first = openPoolStore(pathToFileURL(file).href)
    const second = openPoolStore(file)
    try {
      assert.equal(first.bootOwner(1).epoch, 1)
      assert.equal(existsSync(file + '.lock'), true)
      assert.equal(second.bootOwner(2).code, 'OWNER_LOCKED')
      assert.equal(first.getSnapshot(3).epoch, 1)
    } finally { second.close(); first.close() }
    assert.equal(existsSync(file + '.lock'), false)
    assert.throws(() => openPoolStore(pathToFileURL(file).href + '?mode=ro'), { code: 'EROFS' })
    const memory = openPoolStore('file::memory:?cache=private')
    try { assert.equal(memory.bootOwner(1).epoch, 1) } finally { memory.close() }
  }))

  const posix = process.platform === 'win32' ? test.skip : test
  posix('POSIX repairs existing private state, backups and v1 siblings only during write setup', () => fixture(dir => {
    chmodSync(dir, 0o755)
    const state = join(dir, 'smart-flash-subscriptions')
    mkdirSync(state)
    chmodSync(state, 0o755)
    const logs = join(state, 'logs'), log = join(logs, 'run-2026-12-26.jsonl')
    mkdirSync(logs)
    chmodSync(logs, 0o755)
    writeFileSync(log, '{}')
    chmodSync(log, 0o644)
    const primary = join(state, 'lines.json')
    const files = [primary, primary + '.bak', join(state, 'lines.v1.json'), join(state, 'lines.v1.json.bak')]
    for (const file of files) { writeFileSync(file, file.includes('.v1.json') ? '{"version":1}' : '{"version":2}'); chmodSync(file, 0o644) }
    assert.equal(readState(primary).newer.version, 2)
    assert.equal(mode(primary), 0o644)
    prepareStateDirectory(state)
    assert.equal(mode(dir), 0o755)
    assert.equal(mode(state), 0o700)
    assert.equal(mode(logs), 0o700)
    assert.equal(mode(log), 0o600)
    assert.equal(writeState(primary, { version: 1 }), true)
    for (const file of files) assert.equal(mode(file), 0o600, file)
    assert.equal(readFileSync(primary, 'utf8'), '{"version":2}')
  }))

  posix('POSIX keeps writable SQLite, live sidecars and lock private without chmod on a shared parent', () => fixture(dir => {
    chmodSync(dir, 0o755)
    for (const name of ['endpoints.sqlite', 'pool.sqlite']) {
      const file = join(dir, name)
      writeFileSync(file, '')
      chmodSync(file, 0o644)
      const store = name === 'pool.sqlite' ? openPoolStore(file) : new LocalEndpointStore(file)
      try {
        if (name === 'pool.sqlite') {
          assert.equal(store.bootOwner(1).epoch, 1)
          assert.equal(mode(file + '.lock'), 0o600)
        } else assert.equal(store.unreadable, false)
        for (const suffix of ['', '-wal', '-shm']) assert.equal(mode(file + suffix), 0o600)
        assert.equal(mode(dir), 0o755)
      } finally { store.close() }
    }
    const endpoint = join(dir, 'endpoints.sqlite')
    chmodSync(endpoint, 0o444)
    const reader = new LocalEndpointStore(endpoint)
    try {
      const plan = reader.read()
      assert.equal(reader.unreadable, false)
      assert.throws(() => reader.save(plan))
      assert.equal(mode(endpoint), 0o444)
    } finally { reader.close() }
  }))

  posix('POSIX rejects symlink writes, never modifies the target and keeps endpoint recovery available', () => fixture(dir => {
    const file = join(dir, 'other'), link = join(dir, 'state.json')
    writeFileSync(file, '{}')
    chmodSync(file, 0o644)
    symlinkSync(file, link)
    assert.equal(writeState(link, { version: 1 }), false)
    assert.throws(() => ensurePrivateSqliteFile(link), { code: 'ELOOP' })
    const store = new LocalEndpointStore(link)
    try {
      assert.equal(store.unreadable, true)
      assert.throws(() => store.rebuild())
      rmSync(link)
      store.read()
      assert.equal(store.unreadable, false)
    } finally { store.close() }
    assert.equal(mode(file), 0o644)
    assert.equal(readFileSync(file, 'utf8'), '{}')
  }))
}
