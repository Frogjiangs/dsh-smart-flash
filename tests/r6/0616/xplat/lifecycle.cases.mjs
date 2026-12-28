import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createPlatformKeepAwakeDriver as create } from '../../../../subscription/keep-awake-drivers.mjs'
import { ensurePrivateDirectory, ensurePrivateSqliteFile, verifyPrivateSqliteFiles } from '../../../../subscription/posix-perms.mjs'
import { resolveDshCliPath, resolveSmartFlashPaths } from '../../../../scripts/xplat-cli-paths.mjs'

function rig(platform) {
  const children = [], changes = [], samples = []
  let now = 0
  const driver = create({
    platform, existsSync: () => true, readdirSync: () => [], now: () => now,
    onStateChange: state => changes.push(state),
    spawn() {
      const proc = Object.assign(new EventEmitter(), {
        exitCode: null, signalCode: null, signals: [],
        kill(signal) { this.signals.push(signal); return true },
        finish(code, signal = null) {
          this.exitCode = code
          this.signalCode = signal
          this.emit('exit', code, signal)
          this.emit('close', code, signal)
        },
      })
      if (platform === 'linux') proc.stdin = Object.assign(new EventEmitter(), { end() {} })
      children.push(proc)
      return proc
    },
    execFile(_bin, _args, { signal }, callback) {
      // Model a callback already queued when abort arrives.
      samples.push({ signal, finish: text => callback(null, text) })
    },
  })
  function assertDrained() {
    assert.equal(driver.isActive(), false)
    for (const proc of children) {
      assert.ok(proc.exitCode !== null || proc.signalCode !== null)
      assert.deepEqual(proc.eventNames(), [])
      assert.deepEqual(proc.stdin?.eventNames() ?? [], [])
    }
  }
  return { driver, children, changes, samples, assertDrained, advance() { now += 2000 } }
}

export function registerLifecycle(test) {
  for (const platform of ['linux', 'darwin']) {
    test(platform + ' loses an unsolicited hold once and can reset after release', () => {
      const r = rig(platform)
      for (const [code, signal] of [[0, null], [null, 'SIGTERM']]) {
        assert.equal(r.driver.acquire(), 'active')
        assert.equal(r.driver.isActive(), true)
        r.advance()
        r.children.at(-1).finish(code, signal)
        assert.equal(r.driver.isActive(), false)
        assert.equal(r.driver.hold(), 'failed')
        r.driver.release()
      }
      assert.deepEqual(r.changes, ['failed', 'failed'])
      assert.equal(r.children.length, 2)
      assert.ok(r.samples.every(q => q.signal.aborted))
      r.assertDrained()
    })
  }

  test('macOS stale callbacks cannot consume another query or change power after disposal', () => {
    const { driver, children, samples, changes, assertDrained } = rig('darwin')
    driver.hold()
    driver.release()
    driver.hold()
    assert.equal(samples[0].signal.aborted, true)
    samples[0].finish('Battery Power')
    children[0].finish(0)
    assert.equal(driver.hold(), 'active')
    assert.equal(samples.length, 2)
    assert.equal(samples[1].signal.aborted, false)
    samples[1].finish('AC Power')
    driver.hold()
    samples[1].finish('Battery Power')
    assert.deepEqual(children[1].signals, [])
    driver.dispose()
    driver.dispose()
    assert.equal(samples[2].signal.aborted, true)
    samples[2].finish('AC Power')
    children[1].finish(null, 'SIGTERM')
    assert.deepEqual(children.map(c => c.signals), [['SIGTERM'], ['SIGTERM']])
    assert.deepEqual(changes, [])
    assertDrained()
  })

  test('Windows defers native loading until the first hold and reports missing bindings', () => {
    let loads = 0
    const driver = create({ platform: 'win32', loadKoffi() { loads++; throw Error('missing') } })
    driver.release()
    assert.equal(loads, 0)
    assert.equal(driver.hold(), 'failed')
    assert.equal(driver.isActive(), false)
    assert.equal(loads, 1)
  })

  function diskFixture() {
    const db = '/shared/db', modes = new Map([[db, 0o644], [db + '-wal', 0o666], [db + '-shm', 0o640],
      [db + '-journal', 0o644], ['/shared', 0o755], ['/owned', 0o755]])
    const open = new Map(), changed = []
    let next = 0
    const opts = {
      platform: 'linux', uid: 123, mkdirSync() {}, existsSync: path => modes.has(path),
      statSync: path => ({ mode: modes.get(path), uid: 123, isFile: () => path.startsWith(db), isDirectory: () => path === '/owned' }),
      openSync(path, flags) {
        assert.equal(typeof flags, 'number')
        open.set(++next, path)
        return next
      },
      fstatSync: fd => opts.statSync(open.get(fd)),
      fchmodSync(fd, mode) {
        const path = open.get(fd)
        changed.push(path)
        modes.set(path, mode)
      },
      closeSync(fd) { assert.ok(open.delete(fd)) },
    }
    return { db, modes, open, changed, opts, opens: () => next }
  }

  test('private state setup fixes just owned entries and leaves active SQLite descriptors alone', () => {
    const { db, modes, open, opts, changed, opens } = diskFixture()
    assert.throws(() => verifyPrivateSqliteFiles(db, opts), { code: 'EACCES' })
    assert.equal(opens(), 0)
    ensurePrivateDirectory('/owned', opts)
    ensurePrivateSqliteFile(db, opts)
    assert.deepEqual(changed, ['/owned', db, db + '-wal', db + '-shm', db + '-journal'])
    assert.equal(modes.get('/owned'), 0o700)
    assert.equal(modes.get('/shared'), 0o755)
    for (const path of changed.slice(1)) assert.equal(modes.get(path), 0o600)
    verifyPrivateSqliteFiles(db, opts)
    modes.set(db + '-wal', 0o644)
    assert.throws(() => verifyPrivateSqliteFiles(db, opts), { code: 'EACCES' })
    modes.set(db, 0o444)
    ensurePrivateSqliteFile(db, opts)
    assert.equal(modes.get(db), 0o444)
    assert.equal(ensurePrivateSqliteFile(db, { ...opts, readOnly: true, mkdirSync: assert.fail }).skipped, true)
    assert.deepEqual([opens(), open.size], [5, 0])
  })

  test('required mode errors preserve data and close descriptors including on verification failure', () => {
    const { db, opts, changed, open } = diskFixture()
    for (const bad of [{ uid: 321 }, { isFile: () => false }, { isSymbolicLink: () => true }]) {
      const fstatSync = fd => ({ ...opts.fstatSync(fd), ...bad })
      assert.throws(() => ensurePrivateSqliteFile(db, { ...opts, fstatSync }), { code: bad.isSymbolicLink ? 'ELOOP' : 'EACCES' })
    }
    assert.throws(() => ensurePrivateSqliteFile(db, { ...opts, fchmodSync() {} }), { code: 'EACCES' })
    assert.deepEqual([open.size, changed.length], [0, 0])
  })

  test('platform config directories, DSH overrides and Windows executable order are independent', () => {
    const paths = (platform, env = {}) => resolveSmartFlashPaths({ platform, env, homedir: platform === 'win32' ? 'C:\\U' : '/u' })
    assert.equal(paths('win32').configDir, 'C:\\U\\AppData\\Roaming\\Smart Flash')
    assert.equal(paths('win32', { APPDATA: 'D:\\A B' }).configDir, 'D:\\A B\\Smart Flash')
    assert.equal(paths('darwin').configDir, '/u/Library/Application Support/Smart Flash')
    assert.equal(paths('linux', { XDG_CONFIG_HOME: 'relative' }).configDir, '/u/.config/smart-flash')
    const linux = paths('linux', { XDG_CONFIG_HOME: '/cfg', DSH_HOME: '  ~/Host Files  ' })
    assert.deepEqual([linux.configDir, linux.dshHome], ['/cfg/smart-flash', '/u/Host Files'])
    assert.throws(() => resolveSmartFlashPaths({ configured: '   ' }), TypeError)
    const bin = 'C:\\DSH\\resources\\runtime\\cli\\bin\\dsh.exe'
    const opts = { platform: 'win32', installDir: 'C:\\DSH', env: { PATH: 'D:\\bin' } }
    assert.equal(resolveDshCliPath({ ...opts, existsSync: p => p === bin || p === 'D:\\bin\\dsh.cmd' }), bin)
  })
}
