import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createPlatformKeepAwakeDriver, ES_CONTINUOUS, ES_SYSTEM_REQUIRED, parsePmsetPowerSource, readLinuxPowerSource } from '../../../../subscription/keep-awake-drivers.mjs'
import { canonicalizePaidScope, ensurePrivateSqliteFile, POSIX_DIR_MODE, POSIX_FILE_MODE, shouldRetryFileError, tightenPosixMode } from '../../../../subscription/posix-perms.mjs'
import { isMainEntrypoint, resolveDshAppDir, resolveDshCliPath, resolveDshDataDir, resolveSmartFlashPaths } from '../../../../scripts/xplat-cli-paths.mjs'

function makeFakeChild(withStdin = false) {
  const proc = new EventEmitter()
  Object.assign(proc, { exitCode: null, signalCode: null, unreffed: false, signals: [], stdinEnded: false })
  proc.stdin = withStdin ? Object.assign(new EventEmitter(), { end() { proc.stdinEnded = true } }) : null
  proc.unref = () => { proc.unreffed = true }
  proc.kill = sig => { proc.signals.push(sig); proc.signalCode = sig ?? 'SIGTERM'; proc.emit('exit', null, proc.signalCode); return true }
  return proc
}

/** Letting go is a single call that waits for nothing. The quickest of ten counts: a busy machine slows down some of them, a slow release all. */
function releaseMs(options) {
  return Math.min(...Array.from({ length: 10 }, () => {
    const driver = createPlatformKeepAwakeDriver(options)
    assert.equal(driver.hold(), 'active')
    const from = performance.now()
    driver.release()
    return performance.now() - from
  }))
}

export function registerDrivers(describe, it) {
  describe('keep-awake-drivers', () => {
    it('disabled: true and unsupported OS never spawn or load native drivers', () => {
      let touched = 0
      const boom = () => { touched++; throw new Error('must not be called') }
      for (const platform of ['win32', 'darwin', 'linux']) {
        const d = createPlatformKeepAwakeDriver({ platform, disabled: true, spawn: boom, execFile: boom, existsSync: boom, loadKoffi: boom })
        assert.equal(d.supported, false)
        assert.equal(d.hold(), 'unsupported')
        d.release()
      }
      const freebsd = createPlatformKeepAwakeDriver({ platform: 'freebsd', spawn: boom })
      assert.deepEqual([freebsd.supported, freebsd.hold(), touched], [false, 'unsupported', 0])
    })

    it('win32 Koffi driver uses ES_CONTINUOUS|ES_SYSTEM_REQUIRED only and handles battery/failure', () => {
      const calls = []
      let acLine = 1, setRet = 1
      const driver = createPlatformKeepAwakeDriver({
        platform: 'win32',
        win32Power: {
          setThreadExecutionState: flags => { calls.push(flags); return setRet },
          getSystemPowerStatus: out => { out.ACLineStatus = acLine; return 1 },
        },
      })
      assert.deepEqual([driver.supported, driver.hold()], [true, 'active'])
      assert.equal(calls.at(-1), (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0)
      assert.equal(calls.at(-1) & 0x00000002, 0) // never ES_DISPLAY_REQUIRED
      acLine = 0
      assert.equal(driver.hold(), 'battery')
      assert.equal(calls.at(-1), ES_CONTINUOUS)
      driver.release() // idempotent once released
      assert.equal(calls.length, 2)
      acLine = 1; setRet = 0
      assert.equal(driver.hold(), 'failed')
      assert.equal(createPlatformKeepAwakeDriver({ platform: 'win32', loadKoffi: () => undefined }).hold(), 'failed')
    })

    it('darwin spawns caffeinate -i -w <pid> (never -di), tracks async pmset, tears down <50ms', () => {
      const spawns = [], pmsetCbs = [], changes = []
      const driver = createPlatformKeepAwakeDriver({
        platform: 'darwin', pid: 4242,
        spawn: (bin, args, opts) => { const child = makeFakeChild(false); spawns.push({ bin, args, opts, child }); return child },
        execFile: (bin, args, _o, cb) => { pmsetCbs.push({ bin, args, cb }) },
        onStateChange: s => changes.push(s),
      })
      assert.deepEqual([driver.hold(), driver.hold(), spawns.length], ['active', 'active', 1])
      assert.equal(spawns[0].bin, '/usr/bin/caffeinate')
      assert.deepEqual(spawns[0].args, ['-i', '-w', '4242'])
      assert.equal(spawns[0].args.includes('-d') || spawns[0].args.includes('-di'), false)
      assert.equal(spawns[0].child.unreffed, true)
      assert.deepEqual([pmsetCbs[0].bin, pmsetCbs[0].args], ['/usr/bin/pmset', ['-g', 'ps']])
      pmsetCbs[0].cb(null, "Now drawing from 'Battery Power'\n")
      assert.deepEqual([spawns[0].child.signals, changes, driver.hold(), spawns.length], [['SIGTERM'], ['battery'], 'battery', 1])
      pmsetCbs[1].cb(null, "Now drawing from 'AC Power'\n")
      assert.deepEqual([spawns.length, changes], [2, ['battery', 'active']])
      driver.release()
      assert.ok(releaseMs({ platform: 'darwin', spawn: () => makeFakeChild(false), execFile: () => {} }) < 50)
      assert.deepEqual(spawns[1].child.signals, ['SIGTERM'])
      assert.equal(parsePmsetPowerSource("Now drawing from 'UPS Power'"), 'ac')
      const enoent = createPlatformKeepAwakeDriver({
        platform: 'darwin', execFile: () => {},
        spawn: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
      })
      assert.equal(enoent.hold(), 'unsupported')
    })

    it('linux spawns systemd-inhibit with piped stdin, closes stdin+SIGTERM <5ms, degrades gracefully', () => {
      const spawns = []
      const files = new Set(['/run/systemd/system', '/usr/bin/systemd-inhibit'])
      const linux = {
        platform: 'linux', existsSync: p => files.has(p),
        readdirSync: () => ['AC'], readFileSync: p => p.endsWith('/online') ? '1\n' : 'Mains\n',
        spawn: (bin, args, opts) => { const child = makeFakeChild(true); spawns.push({ bin, args, opts, child }); return child },
      }, driver = createPlatformKeepAwakeDriver(linux)
      assert.deepEqual([driver.supported, driver.hold()], [true, 'active'])
      assert.equal(spawns[0].bin, '/usr/bin/systemd-inhibit')
      assert.deepEqual(spawns[0].args, ['--what=idle', '--who=DSH Smart Flash', '--why=Active AI coding stream', '--mode=block', 'cat'])
      assert.deepEqual(spawns[0].opts.stdio, ['pipe', 'ignore', 'ignore'])
      driver.release()
      assert.deepEqual([spawns[0].child.stdinEnded, spawns[0].child.signals], [true, ['SIGTERM']])
      assert.ok(releaseMs(linux) < 5)

      // Missing /run/systemd/system or systemd-inhibit -> graceful unsupported with 0 spawns
      const noSysd = createPlatformKeepAwakeDriver({ platform: 'linux', existsSync: () => false, spawn: () => { throw Error('no') } })
      assert.deepEqual([noSysd.supported, noSysd.hold()], [false, 'unsupported'])
      assert.equal(createPlatformKeepAwakeDriver({ platform: 'linux', existsSync: p => p === '/run/systemd/system' }).hold(), 'unsupported')

      // Headless polkit early non-zero exit -> degrades to unsupported
      const changes = []
      let proc
      const headless = createPlatformKeepAwakeDriver({
        platform: 'linux', existsSync: p => files.has(p), readdirSync: () => [],
        spawn: () => (proc = makeFakeChild(true)), now: () => 1000, onStateChange: s => changes.push(s),
      })
      assert.equal(headless.hold(), 'active')
      proc.exitCode = 1; proc.emit('exit', 1, null)
      assert.deepEqual([changes, headless.hold()], [['unsupported'], 'unsupported'])
    })

    it('readLinuxPowerSource parses /sys/class/power_supply AC, battery, dual mains, and desktop', () => {
      const readFrom = map => readLinuxPowerSource({
        readdirSync: () => Object.keys(map),
        readFileSync: p => {
          const [, name, file] = /power_supply\/([^/]+)\/(.+)$/.exec(p) ?? []
          if (!(name in map) || !(file in map[name])) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          return map[name][file]
        },
      })
      assert.equal(readFrom({ AC: { type: 'Mains\n', online: '1\n' }, BAT0: { type: 'Battery\n', status: 'Charging\n' } }), 'ac')
      assert.equal(readFrom({ AC: { online: '0\n' } }), 'battery')
      assert.equal(readFrom({ BAT0: { type: 'Battery', status: 'Discharging' } }), 'battery')
      assert.equal(readFrom({ AC: { type: 'Mains', online: '0' }, USB0: { type: 'USB_PD', online: '1' } }), 'ac')
      assert.equal(readLinuxPowerSource({ readdirSync: () => { throw new Error('ENOENT') } }), 'ac')
    })
  })

  describe('posix-perms', () => {
    it('tightenPosixMode is no-op on win32 and tightens open POSIX bits only', () => {
      let called = 0
      assert.equal(tightenPosixMode('/tmp/a', 0o600, { platform: 'win32', statSync: () => { called++; return { mode: 0o644 } } }), false)
      assert.equal(called, 0)
      const chmods = []
      const onPosix = (p, m, mode, os) => tightenPosixMode(p, m, { platform: os, statSync: () => ({ mode }), chmodSync: (f, v) => chmods.push([f, v]) })
      assert.deepEqual([onPosix('/tmp/a', POSIX_FILE_MODE, 0o100644, 'linux'), onPosix('/tmp/dir', POSIX_DIR_MODE, 0o040755, 'darwin'), onPosix('/tmp/priv', 0o600, 0o100600, 'linux')], [true, true, false])
      assert.deepEqual(chmods, [['/tmp/a', 0o600], ['/tmp/dir', 0o700]])
      assert.deepEqual([shouldRetryFileError('EPERM', 'win32'), shouldRetryFileError('EPERM', 'linux'), shouldRetryFileError('EBUSY', 'darwin')], [true, false, true])
    })

    it('ensurePrivateSqliteFile pre-creates missing DB with 0o600 and preserves existing 0444 DB', () => {
      assert.deepEqual(ensurePrivateSqliteFile(':memory:'), { created: false, skipped: true })
      assert.deepEqual(ensurePrivateSqliteFile('file:/tmp/a.sqlite?mode=ro'), { created: false, skipped: true })
      const ops = []
      assert.deepEqual(ensurePrivateSqliteFile('/home/u/.dsh/state/endpoints.sqlite', {
        platform: 'linux', existsSync: () => false, statSync: () => ({ mode: 0o100600 }),
        mkdirSync: (d, o) => ops.push(['mkdir', d, o.mode]),
        openSync: (f, fl, m) => { ops.push(['open', f, fl, m]); return 9 },
        closeSync: fd => ops.push(['close', fd]), chmodSync: (p, m) => ops.push(['chmod', p, m]),
      }), { created: true, skipped: false })
      assert.deepEqual(ops, [['mkdir', '/home/u/.dsh/state', 0o700], ['open', '/home/u/.dsh/state/endpoints.sqlite', 'ax', 0o600], ['close', 9]])

      const roOps = []
      assert.deepEqual(ensurePrivateSqliteFile('/home/u/.dsh/state/ro.sqlite', {
        platform: 'linux', existsSync: () => true, mkdirSync: () => {},
        openSync: () => { roOps.push('open'); return 1 }, statSync: () => ({ mode: 0o040700 }), chmodSync: p => roOps.push(p),
      }), { created: false, skipped: false })
      assert.deepEqual(roOps, [])

      const dir = mkdtempSync(join(tmpdir(), 'sf-m2-ro-'))
      try {
        const roPath = join(dir, 'readonly.sqlite')
        writeFileSync(roPath, 'sentinel-ro')
        chmodSync(roPath, 0o444)
        assert.deepEqual(ensurePrivateSqliteFile(roPath), { created: false, skipped: false })
        assert.equal(readFileSync(roPath, 'utf8'), 'sentinel-ro')
      } finally {
        try { chmodSync(join(dir, 'readonly.sqlite'), 0o666) } catch {}
        rmSync(dir, { recursive: true, force: true })
      }
    })

    it('canonicalizePaidScope preserves logical s vs s/ while unifying disk aliases across OSes', () => {
      const s = 'atk033-r4-0.123456'
      assert.deepEqual(canonicalizePaidScope(s, 'linux', { existsSync: () => false }), { key: `mem:${s}`, disk: false })
      assert.deepEqual(canonicalizePaidScope(`${s}/`, 'linux', { existsSync: () => false }), { key: `mem:${s}/`, disk: false })
      assert.notEqual(canonicalizePaidScope(s, 'win32', { existsSync: () => false }).key, canonicalizePaidScope(`${s}/`, 'win32', { existsSync: () => false }).key)
      const id = p => p
      assert.equal(canonicalizePaidScope('C:\\Users\\Me\\.dsh\\state', 'win32', { realpathNative: id }).key, canonicalizePaidScope('c:/users/me/.dsh/state/', 'win32', { realpathNative: id }).key)
      const macReal = p => {
        if (p === '/var/folders/x' || p === '/private/var/folders/x') return '/private/var/folders/x'
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      }
      assert.equal(canonicalizePaidScope('/var/folders/x/sf/', 'darwin', { realpathNative: macReal }).key, 'disk:/private/var/folders/x/sf')
      assert.equal(canonicalizePaidScope('/var/folders/x/sf/', 'darwin', { realpathNative: macReal }).key, canonicalizePaidScope('/private/var/folders/x/sf', 'darwin', { realpathNative: macReal }).key)
      assert.equal(canonicalizePaidScope('/home/u/.dsh/state/../state/sf/', 'linux', { realpathNative: id }).key, canonicalizePaidScope('/home/u/.dsh/state/sf', 'linux', { realpathNative: id }).key)
      assert.notEqual(canonicalizePaidScope('/tmp/A', 'linux', { realpathNative: id }).key, canonicalizePaidScope('/tmp/a', 'linux', { realpathNative: id }).key)
    })
  })

  describe('xplat-cli-paths', () => {
    it('resolves ~/.dsh, $DSH_HOME, CLI binaries, and symlink-safe entrypoints on all 3 OSes', () => {
      assert.equal(resolveDshDataDir({ platform: 'darwin', homedir: '/Users/a', env: {} }), '/Users/a/.dsh')
      assert.equal(resolveDshDataDir({ platform: 'linux', homedir: '/home/a', env: { DSH_HOME: '   ' } }), '/home/a/.dsh')
      assert.equal(resolveDshDataDir({ platform: 'linux', homedir: '/home/a', env: { DSH_HOME: '~/custom-dsh' } }), '/home/a/custom-dsh')
      assert.equal(resolveSmartFlashPaths({ platform: 'win32', homedir: 'C:\\Users\\a', env: {} }).logsDir, 'C:\\Users\\a\\.dsh\\state\\smart-flash-subscriptions\\logs')
      assert.equal(resolveDshCliPath({ platform: 'win32', installDir: 'C:\\DSH', env: {}, existsSync: p => p === 'C:\\DSH\\resources\\runtime\\cli\\bin\\dsh.cmd' }), 'C:\\DSH\\resources\\runtime\\cli\\bin\\dsh.cmd')
      assert.equal(resolveDshCliPath({ platform: 'darwin', homedir: '/Users/a', env: {}, existsSync: p => p === '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh' }), '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
      assert.equal(resolveDshCliPath({ platform: 'linux', homedir: '/home/a', env: { PATH: '/usr/local/bin:/bin' }, existsSync: p => p === '/usr/local/bin/dsh' }), '/usr/local/bin/dsh')
      assert.equal(resolveDshCliPath({ platform: 'linux', homedir: '/home/a', env: { PATH: '', APPDIR: '/tmp/.mount_dsh' }, existsSync: p => p === '/tmp/.mount_dsh/resources/runtime/cli/bin/dsh' }), '/tmp/.mount_dsh/resources/runtime/cli/bin/dsh')
      assert.equal(resolveDshCliPath({ platform: 'linux', homedir: '/home/a', env: { PATH: '' }, existsSync: p => p === '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh' }), '/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh')
      assert.equal(resolveDshAppDir('/Applications/DeepSeek Harness.app', { platform: 'darwin', existsSync: p => p === '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/package.json' }), '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh')
      assert.equal(isMainEntrypoint('file:///private/tmp/log-summary.mjs', '/tmp/log-summary.mjs', { platform: 'darwin', realpathSync: p => p.replace(/^\/tmp\//, '/private/tmp/') }), true)
      assert.equal(isMainEntrypoint('file:///C:/DSH/log-summary.mjs', 'c:\\DSH\\log-summary.mjs', { platform: 'win32', realpathSync: p => p }), true)
      assert.equal(isMainEntrypoint('file:///home/u/a.mjs', '/home/u/b.mjs', { platform: 'linux', realpathSync: p => p }), false)
    })
  })
}
