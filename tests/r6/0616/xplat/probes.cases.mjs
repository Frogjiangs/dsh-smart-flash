import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createPlatformKeepAwakeDriver as create } from '../../../../subscription/keep-awake-drivers.mjs'
import { ensurePrivateSqliteFile as prepare, shouldRetryFileError as retry, tightenPosixMode as tighten,
  canonicalizePaidScope as scope } from '../../../../subscription/posix-perms.mjs'
import { isMainEntrypoint as main, resolveDshAppDir as app, resolveDshCliPath as cli,
  resolveSmartFlashPaths as paths } from '../../../../scripts/xplat-cli-paths.mjs'

const error = code => Object.assign(new Error(code), { code })
const id = x => x
const db = '/fixture/state/pool.sqlite'
const posix = ['linux', 'darwin']

// Sending a signal and observing an exit are deliberately separate events.
function rig(platform, overrides = {}) {
  const spawned = [], changes = [], queries = [], live = new Set()
  let now = 0
  function spawn(bin, args, options) {
    const events = []
    const child = Object.assign(new EventEmitter(), {
      bin, args, options, events, exitCode: null, signalCode: null,
      unref() { events.push('unref') },
      kill(signal) { events.push(signal); return true },
      exit(code, signal = null) {
        this.exitCode = code
        this.signalCode = signal
        live.delete(this)
        this.emit('exit', code, signal)
        this.emit('close', code, signal)
      },
    })
    if (options.stdio[0] === 'pipe') {
      child.stdin = Object.assign(new EventEmitter(), { end() { events.push('EOF') } })
    }
    spawned.push(child)
    live.add(child)
    return child
  }
  function execFile(bin, args, options, callback) {
    const q = {
      bin, args, options, done: false,
      finish(source) {
        if (q.done) return
        q.done = true
        callback(source ? null : error('ECANCELED'), source || '')
      },
      cancel() { if (!q.queued) q.finish() },
      kill() { q.cancel(); return true },
    }
    queries.push(q)
    options.signal?.addEventListener('abort', q.cancel, { once: true })
    return q
  }
  const driver = create({ platform, spawn, execFile, pid: 841, env: { PATH: '' }, now: () => now,
    existsSync: () => true, readdirSync: () => [], onStateChange: s => changes.push(s), ...overrides })
  return { driver, spawned, changes, queries, live, tick(ms) { now += ms } }
}

export function registerProbes(test) {
  test('explicit disable skips every probe, native binding and helper', () => {
    let touches = 0
    const touch = () => { touches++ }
    for (const platform of [...posix, 'win32']) {
      const d = create({ platform, disabled: true, spawn: touch, execFile: touch, existsSync: touch, loadKoffi: touch })
      assert.deepEqual([d.supported, d.hold()], [false, 'unsupported'])
      d.release()
    }
    assert.equal(touches, 0)
  })

  test('Windows uses system only, drops on battery, re-acquires and releases once', () => {
    const flags = []
    let ac = 1
    const d = create({ platform: 'win32', win32Power: {
      setThreadExecutionState(f) { flags.push(f); return 1 },
      getSystemPowerStatus(p) { p.ACLineStatus = ac; return 1 },
    } })
    assert.equal(d.hold(), 'active')
    ac = 0
    assert.equal(d.hold(), 'battery')
    ac = 1
    assert.equal(d.hold(), 'active')
    d.release()
    d.release()
    assert.deepEqual(flags, [0x80000001, 0x80000000, 0x80000001, 0x80000000])
  })

  for (const [os, missing] of [['darwin', '/usr/bin/caffeinate'], ['linux', '/run/systemd/system'], ['linux', 'systemd-inhibit']]) {
    test(os + ' missing ' + missing + ' stays unsupported without launching', () => {
      const seen = []
      const r = rig(os, { existsSync: p => { seen.push(p); return !p.endsWith(missing) } })
      assert.ok(seen.some(p => p.endsWith(missing)))
      assert.deepEqual([r.driver.supported, r.driver.hold(), r.driver.hold()], [false, 'unsupported', 'unsupported'])
      r.driver.release()
      assert.equal(r.spawned.length + r.queries.length, 0)
    })
  }

  for (const os of posix) {
    test(os + ' reuses the helper, ignores old exit, drains both generations', () => {
      const { driver, spawned, queries, changes, live } = rig(os)
      for (let i = 0; i < 2; i++) {
        assert.equal(driver.hold(), 'active')
        assert.equal(driver.hold(), 'active')
        assert.equal(spawned.length, i + 1)
        const child = spawned[i]
        assert.equal(child.options.detached, false)
        if (os === 'darwin') {
          assert.deepEqual([child.bin, child.args, child.options.stdio], ['/usr/bin/caffeinate', ['-i', '-w', '841'], 'ignore'])
          queries[i].finish('AC Power')
        } else {
          assert.equal(child.bin, '/usr/bin/systemd-inhibit')
          assert.deepEqual(child.args.filter(a => a.startsWith('--what=')), ['--what=idle'])
          assert.ok(child.args.includes('--mode=block'))
          assert.equal(child.args.at(-1), 'cat')
          assert.deepEqual(child.options.stdio, ['pipe', 'ignore', 'ignore'])
        }
        if (i) spawned[0].exit(null, 'SIGTERM')
        driver.release()
        driver.release()
        child.stdin?.emit('error', error('EPIPE'))
        assert.deepEqual(child.events, os === 'linux' ? ['unref', 'EOF', 'SIGTERM'] : ['unref', 'SIGTERM'])
      }
      spawned[1].exit(null, 'SIGTERM')
      assert.deepEqual([live.size, changes, queries.some(q => !q.done)], [0, [], false])
    })

    test(os + ' asynchronous ENOENT is terminal and does not respawn', () => {
      const { driver, spawned, queries, changes, live } = rig(os)
      driver.hold()
      spawned[0].emit('error', error('ENOENT'))
      live.delete(spawned[0])
      spawned[0].emit('close', -2, null)
      queries[0]?.finish('AC Power')
      assert.deepEqual([changes, driver.hold(), spawned.length, live.size], [['unsupported'], 'unsupported', 1, 0])
      driver.release()
    })

    test(os + ' unexpected clean exit after stable hold must invalidate active status immediately', () => {
      const r = rig(os)
      assert.equal(r.driver.hold(), 'active')
      r.queries[0]?.finish('AC Power')
      r.tick(3000)
      r.spawned[0].exit(0)
      assert.deepEqual(r.changes, ['failed'])
    })
  }

  test('Linux distinguishes first early denial from loss of an established hold', () => {
    for (const [elapsed, state] of [[1499, 'unsupported'], [1500, 'failed']]) {
      const r = rig('linux')
      r.driver.hold()
      r.tick(elapsed)
      r.spawned[0].exit(1)
      assert.deepEqual([r.changes, r.driver.hold(), r.live.size], [[state], state, 0])
      r.driver.release()
    }
  })

  test('macOS release cancels an unfinished power query alongside the hold', () => {
    const r = rig('darwin')
    r.driver.hold()
    const q = r.queries[0]
    assert.deepEqual([q.bin, q.args, q.options.timeout], ['/usr/bin/pmset', ['-g', 'ps'], 2000])
    r.driver.release()
    r.spawned[0].exit(null, 'SIGTERM')
    const pending = !q.done
    q.finish('Battery Power')
    assert.deepEqual([pending, r.live.size, r.changes], [false, 0, []])
  })

  test('macOS previous power sample must not stop a new hold', () => {
    const { driver, spawned, changes, queries } = rig('darwin')
    driver.hold()
    queries[0].queued = true // completion is already queued when release requests cancellation
    driver.release()
    spawned[0].exit(null, 'SIGTERM')
    driver.hold()
    queries[0].finish('Battery Power')
    const actual = [changes.slice(), spawned[1].events.slice()]
    driver.release()
    spawned[1].exit(null, 'SIGTERM')
    queries[1]?.finish('AC Power')
    assert.deepEqual(actual, [[], ['unref']])
  })

  test('retry limits distinguish POSIX denials and Windows sharing errors', () => {
    for (const os of ['win32', ...posix]) {
      assert.deepEqual(['ENOSPC', 'EBUSY', 'EACCES', 'EPERM'].map(c => retry(c, os)), [false, true, os === 'win32', os === 'win32'])
    }
  })
  const disk = { platform: 'linux', existsSync: () => false, mkdirSync() {}, statSync: p => ({ mode: p === db ? 0o600 : 0o700 }) }
  test('SQLite private creation closes its descriptor and never truncates an existing file', () => {
    const calls = []
    const opts = { ...disk, mkdirSync: (p, o) => calls.push([p, o.mode]), closeSync: fd => calls.push(fd),
      openSync: (...args) => { calls.push(args); return 13 } }
    assert.equal(prepare(db, opts).created, true)
    assert.deepEqual(calls, [['/fixture/state', 0o700], [db, 'ax', 0o600], 13])
    const existing = { ...opts, existsSync: () => true, statSync: p => ({ mode: p === db ? 0o444 : 0o700 }),
      chmodSync: (...args) => calls.push(args) }
    assert.equal(prepare(db, existing).created, false)
    assert.equal(calls.length, 4)
    assert.equal(prepare(db, { ...disk, openSync() { throw error('EEXIST') } }).created, false)
  })
  for (const code of ['ENOSPC', 'EACCES']) {
    test('SQLite ' + code + ' at mkdir, create or close reaches the caller', () => {
      const fail = () => { throw error(code) }
      for (const op of ['mkdirSync', 'openSync', 'closeSync']) {
        assert.throws(() => prepare(db, { ...disk, openSync: () => 7, closeSync() {}, [op]: fail }), { code })
      }
      assert.equal(tighten(db, 0o600, { ...disk, statSync: () => ({ mode: 0o644 }), chmodSync: fail }), false)
    })
  }

  test('private directory and file modes are requested for existing writable POSIX entries', () => {
    const calls = []
    for (const platform of posix) {
      const opts = { platform, statSync: p => ({ mode: p === db ? 0o644 : 0o755 }), chmodSync: (_, m) => calls.push(m) }
      assert.equal(tighten('/fixture/state', 0o700, opts), true)
      assert.equal(tighten(db, 0o600, opts), true)
    }
    assert.deepEqual(calls, [0o700, 0o600, 0o700, 0o600])
  })
  test('injected symlink refusal (ELOOP) prevents chmod and aborts exclusive creation', () => {
    let chmods = 0
    const refuse = () => { throw error('ELOOP') }
    assert.equal(tighten(db, 0o600, { ...disk, statSync: refuse, chmodSync: () => chmods++ }), false)
    assert.equal(chmods, 0)
    assert.throws(() => prepare(db, { ...disk, openSync: refuse }), { code: 'ELOOP' })
  })

  test('DSH overrides and OS config variables stay separate, including UNC and spaces', () => {
    const win = { platform: 'win32', homedir: 'C:\\U', env: { APPDATA: 'C:\\Roaming', DSH_HOME: '  D:/Work A/../B  ' } }
    assert.equal(paths(win).logsDir, 'D:\\B\\state\\smart-flash-subscriptions\\logs')
    assert.equal(paths({ ...win, configured: '//fs/share/Apps A' }).dshHome, '\\\\fs\\share\\Apps A')
    assert.equal(paths({ platform: 'linux', homedir: '/u', env: { XDG_CONFIG_HOME: '/cfg' } }).dshHome, '/u/.dsh')
    assert.equal(paths({ platform: 'darwin', homedir: '/U', env: { DSH_HOME: '~/A B' } }).dshHome, '/U/A B')
  })

  test('app packages, Windows PATH and Linux APPDIR resolve in their own path dialect', () => {
    const pkg = '/Apps/DSH.app/Contents/Resources/app/dsh'
    assert.equal(app('/Apps/DSH.app', { platform: 'darwin', existsSync: p => p === pkg + '/package.json' }), pkg)
    const win = { platform: 'win32', homedir: 'C:\\U', env: { Path: 'D:\\A;C:\\B X' } }
    assert.equal(cli({ ...win, existsSync: p => p === 'C:\\B X\\dsh.exe' }), 'C:\\B X\\dsh.exe')
    const bin = '/mnt/D X/resources/runtime/cli/bin/dsh'
    assert.equal(cli({ platform: 'linux', homedir: '/U', env: { APPDIR: '/mnt/D X' }, existsSync: p => p === bin }), bin)
  })

  test('entry aliases and disk scope keys fold Windows case only', () => {
    const opts = { realpathSync: id, realpathNative: id }
    assert.equal(main('file:///D:/A%20B/log.mjs', 'd:\\a b\\LOG.mjs', { ...opts, platform: 'win32' }), true)
    assert.equal(main('file:///private/tmp/a', '/tmp/a', { platform: 'darwin', realpathSync: p => p.replace(/^\/tmp/, '/private/tmp') }), true)
    assert.equal(main('file:///tmp/A', '/tmp/a', { ...opts, platform: 'linux' }), false)
    assert.equal(scope('D:/X/../B/', 'win32', opts).key, scope('d:\\b', 'win32', opts).key)
    assert.notEqual(scope('/X', 'linux', opts).key, scope('/x', 'linux', opts).key)
    assert.notEqual(scope('abc', 'linux', disk).key, scope('abc/', 'linux', disk).key)
  })
}
