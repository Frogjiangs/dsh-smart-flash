/** Smart Flash 0.9.17 Track 2 (R5):
 * Atomic temp files append 12-hex CSPRNG suffix with bounded EEXIST retries,
 * and `pruneStaleTemps` (wired into `prepareStateDirectory` on all platforms incl. win32)
 * safely removes dead-PID / cross-reboot / >=24h stale temps without touching live processes,
 * symlinks, hard links, or non-temp state files. */
import { spawn } from 'node:child_process'
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const cryptoControl = vi.hoisted(() => ({
  nextRandomBytes: undefined as undefined | ((size: number) => Buffer),
}))

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  return {
    ...actual,
    randomBytes(size: number) {
      return cryptoControl.nextRandomBytes ? cryptoControl.nextRandomBytes(size) : actual.randomBytes(size)
    },
  }
})

import { pruneStaleTemps, readState, writeState } from '../../../subscription/files.ts'
import { prepareStateDirectory } from '../../../subscription/state-files.ts'

let root: string
const children: ReturnType<typeof spawn>[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-r5-temp-'))
})

afterEach(() => {
  cryptoControl.nextRandomBytes = undefined
  for (const child of children.splice(0)) {
    try { child.kill() } catch { /* already exited */ }
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})

function touchWithMtime(path: string, content: string, mtimeMs: number): void {
  writeFileSync(path, content)
  const at = new Date(mtimeMs)
  utimesSync(path, at, at)
}

async function obtainExitedPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  children.push(child)
  const pid = child.pid
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', () => resolve())
  })
  expect(typeof pid === 'number' && pid > 0).toBe(true)
  return pid!
}

describe('R5: atomic temp random suffix and EEXIST retry', () => {
  it('succeeds on the very first write even when legacy same-PID same-seq temp files already exist', () => {
    const file = join(root, 'picks.json')
    // Pre-create legacy 0.9.15/0.9.16 temp names covering several upcoming seq numbers.
    const sentinels: string[] = []
    for (let s = 1; s <= 16; s++) {
      const stale = `${file}.tmp.${process.pid}.${s}`
      writeFileSync(stale, `stale-sentinel-${s}`)
      sentinels.push(stale)
    }

    expect(writeState(file, { version: 1, picks: [['a', { pick: 'go', picked: { at: 1 } }]] })).toBe(true)
    expect(readState(file).ours).toEqual({ version: 1, picks: [['a', { pick: 'go', picked: { at: 1 } }]] })

    // Pre-existing legacy temp files must never be overwritten or unlinked by writeState itself.
    for (let s = 1; s <= 16; s++) {
      expect(readFileSync(sentinels[s - 1]!, 'utf8')).toBe(`stale-sentinel-${s}`)
    }
    // No new 0.9.17 temp files left behind.
    const leftNew = readdirSync(root).filter(n => /\.tmp\.\d+\.\d+\.[0-9a-f]{12}$/.test(n))
    expect(leftNew).toEqual([])
  })

  it('retries up to 3 times on EEXIST collision and fails cleanly after exhausting retries without touching colliding files', () => {
    const seqDir = mkdtempSync(join(tmpdir(), 'sf-r5-collide-'))
    try {
      const target = join(seqDir, 'state.json')
      const fixedHex = 'aabbccddeeff'
      const freshHex = '112233445566'
      // Pre-populate colliding temp files across upcoming seq numbers with fixedHex (no prior primary so .bak is not written).
      for (let seqGuess = 1; seqGuess <= 200; seqGuess++) {
        writeFileSync(`${target}.tmp.${process.pid}.${seqGuess}.${fixedHex}`, `keep-${seqGuess}`)
      }

      // First 3 attempts collide with fixedHex; 4th attempt (3rd retry) gets freshHex and succeeds.
      let calls = 0
      const sizes: number[] = []
      cryptoControl.nextRandomBytes = (size: number) => {
        calls++
        sizes.push(size)
        return Buffer.from(calls <= 3 ? fixedHex : freshHex, 'hex')
      }

      expect(writeState(target, { version: 1, ok: true })).toBe(true)
      expect(calls).toBe(4)
      expect(sizes).toEqual([6, 6, 6, 6])
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 1, ok: true })
      // Pre-existing colliding files remain completely untouched.
      expect(readFileSync(`${target}.tmp.${process.pid}.1.${fixedHex}`, 'utf8')).toBe('keep-1')

      // Exhaust all 3 retries (4 consecutive collisions): must fail cleanly and preserve existing primary state.
      let failCalls = 0
      cryptoControl.nextRandomBytes = () => {
        failCalls++
        return Buffer.from(fixedHex, 'hex')
      }
      expect(writeState(target, { version: 1, shouldNotLand: true })).toBe(false)
      expect(failCalls).toBe(4)
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 1, ok: true })
    } finally {
      cryptoControl.nextRandomBytes = undefined
      rmSync(seqDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
    }
  })
})

describe('R5: pruneStaleTemps safety guards and prepareStateDirectory integration', () => {
  it('removes dead-PID legacy and 0.9.17 temp files aged >= 5s while respecting the 5s grace period', () => {
    const now = 1_700_000_000_000
    const deadPid = 424242
    const selfPid = 11111

    const legacyStale = join(root, `picks.json.tmp.${deadPid}.1`)
    const v0917Stale = join(root, `lines.json.tmp.${deadPid}.7.0123456789ab`)
    const paidCompactStale = join(root, `paid-steps.jsonl.tmp.${deadPid}.1700000000000.fedcba987654`)
    const deadFresh = join(root, `share-policy.json.tmp.${deadPid}.2.abcdef012345`)

    touchWithMtime(legacyStale, 'old1', now - 5_000)
    touchWithMtime(v0917Stale, 'old2', now - 60_000)
    touchWithMtime(paidCompactStale, 'old3', now - 10_000)
    touchWithMtime(deadFresh, 'fresh', now - 4_999)

    const removed = pruneStaleTemps(root, {
      now,
      uptimeSec: 3_600,
      pid: selfPid,
      isAlive: () => false,
    })

    expect(removed).toBe(3)
    expect(existsSync(legacyStale)).toBe(false)
    expect(existsSync(v0917Stale)).toBe(false)
    expect(existsSync(paidCompactStale)).toBe(false)
    expect(existsSync(deadFresh)).toBe(true)
  })

  it('never deletes live-PID temps, own-PID temps, future mtimes, symlinks, hard links, subdirectories, or non-temp files', () => {
    const now = 1_700_000_000_000
    const selfPid = 22222
    const livePid = 33333
    const deadPid = 44444

    const liveRecent = join(root, `picks.json.tmp.${livePid}.1.abcdef012345`)
    const ownOld = join(root, `picks.json.tmp.${selfPid}.1.abcdef012345`)
    const futureClock = join(root, `picks.json.tmp.${deadPid}.2.abcdef012345`)
    const normalJson = join(root, 'picks.json')
    const backupFile = join(root, 'picks.json.bak')
    const lockFile = join(root, 'paid-steps.jsonl.lock')
    const unreadableAside = join(root, 'lines.json.unreadable-2026-12-30T12-00-00-000Z')
    const badPidZero = join(root, 'picks.json.tmp.0.1')
    const badHexSuffix = join(root, `picks.json.tmp.${deadPid}.1.zzzzzzzzzzzz`)
    const noPrefixTmp = join(root, `.tmp.${deadPid}.1`)
    const dirNamedTmp = join(root, `picks.json.tmp.${deadPid}.9.abcdef012345`)
    const logsDir = join(root, 'logs')
    const nestedTmp = join(logsDir, `run.jsonl.tmp.${deadPid}.1.abcdef012345`)

    // Hard link (nlink === 2) works on both Windows NTFS and Linux without elevated privileges.
    const hardTarget = join(root, 'protected-target.json')
    const hardLinkTmp = join(root, `picks.json.tmp.${deadPid}.3.112233445566`)

    touchWithMtime(liveRecent, 'live', now - 30_000)
    touchWithMtime(ownOld, 'own', now - 48 * 3_600_000)
    touchWithMtime(futureClock, 'future', now + 60_000)
    touchWithMtime(normalJson, '{}', now - 48 * 3_600_000)
    touchWithMtime(backupFile, '{}', now - 48 * 3_600_000)
    touchWithMtime(lockFile, '', now - 48 * 3_600_000)
    touchWithMtime(unreadableAside, '{', now - 48 * 3_600_000)
    touchWithMtime(badPidZero, 'x', now - 48 * 3_600_000)
    touchWithMtime(badHexSuffix, 'x', now - 48 * 3_600_000)
    touchWithMtime(noPrefixTmp, 'x', now - 48 * 3_600_000)
    mkdirSync(dirNamedTmp)
    mkdirSync(logsDir)
    touchWithMtime(nestedTmp, 'nested', now - 48 * 3_600_000)
    touchWithMtime(hardTarget, '{"keep":true}', now - 48 * 3_600_000)
    linkSync(hardTarget, hardLinkTmp)

    // Symbolic link (file symlink on POSIX/DevMode, directory junction fallback on unprivileged Windows).
    const symTargetDir = join(root, 'sym-target-dir')
    mkdirSync(symTargetDir)
    const symLinkTmp = join(root, `picks.json.tmp.${deadPid}.4.665544332211`)
    let symCreated = false
    try {
      symlinkSync(hardTarget, symLinkTmp, 'file')
      symCreated = true
    } catch {
      try {
        symlinkSync(symTargetDir, symLinkTmp, 'junction')
        symCreated = true
      } catch { /* skip only if OS completely forbids links */ }
    }
    expect(symCreated).toBe(true)
    expect(lstatSync(symLinkTmp).isSymbolicLink()).toBe(true)
    expect(lstatSync(hardLinkTmp).nlink).toBe(2)

    const removed = pruneStaleTemps(root, {
      now,
      uptimeSec: 7 * 86_400,
      pid: selfPid,
      isAlive: pid => pid === livePid || pid === selfPid,
    })

    expect(removed).toBe(0)
    for (const p of [
      liveRecent, ownOld, futureClock, normalJson, backupFile, lockFile, unreadableAside,
      badPidZero, badHexSuffix, noPrefixTmp, dirNamedTmp, nestedTmp, hardTarget, hardLinkTmp, symLinkTmp,
    ]) {
      expect(existsSync(p), `must not delete ${p}`).toBe(true)
    }
  })

  it('reclaims cross-reboot PID-reused temps (> uptime + 60s) and >= 24h zombie temps, and enforces POSIX uid match', () => {
    const now = 1_700_000_000_000
    const selfPid = 10001
    const reusedPid = 20002

    const crossReboot = join(root, `picks.json.tmp.${reusedPid}.1.aaaa1111bbbb`)
    const withinBootSkew = join(root, `picks.json.tmp.${reusedPid}.2.aaaa2222bbbb`)
    const zombie24h = join(root, `lines.json.tmp.${reusedPid}.3.aaaa3333bbbb`)
    const under24h = join(root, `lines.json.tmp.${reusedPid}.4.aaaa4444bbbb`)

    // Short uptime (300s): 400s old > 300s + 60s -> cross-reboot stale; 350s old <= 360s -> kept.
    touchWithMtime(crossReboot, 'boot', now - 400_000)
    touchWithMtime(withinBootSkew, 'skew', now - 350_000)

    const removedReboot = pruneStaleTemps(root, {
      now,
      uptimeSec: 300,
      pid: selfPid,
      isAlive: () => true,
    })
    expect(removedReboot).toBe(1)
    expect(existsSync(crossReboot)).toBe(false)
    expect(existsSync(withinBootSkew)).toBe(true)

    // Long uptime (7 days): 24h old -> reclaimed; 23h old -> kept.
    touchWithMtime(zombie24h, 'zombie', now - 24 * 3_600_000)
    touchWithMtime(under24h, 'young', now - 23 * 3_600_000)
    const removedZombie = pruneStaleTemps(root, {
      now,
      uptimeSec: 7 * 86_400,
      pid: selfPid,
      isAlive: () => true,
    })
    expect(removedZombie).toBe(1)
    expect(existsSync(zombie24h)).toBe(false)
    expect(existsSync(under24h)).toBe(true)

    // POSIX uid guard: mismatch must skip deletion; matching uid allows deletion.
    const uidDir = join(root, 'uid-guard')
    mkdirSync(uidDir)
    const uidFile = join(uidDir, `modes.json.tmp.99999.1.cccc5555dddd`)
    touchWithMtime(uidFile, 'uid-test', now - 60_000)
    const actualUid = lstatSync(uidFile).uid
    expect(pruneStaleTemps(uidDir, {
      now,
      uptimeSec: 3_600,
      pid: selfPid,
      isAlive: () => false,
      platform: 'linux',
      uid: actualUid + 1,
    })).toBe(0)
    expect(existsSync(uidFile)).toBe(true)

    expect(pruneStaleTemps(uidDir, {
      now,
      uptimeSec: 3_600,
      pid: selfPid,
      isAlive: () => false,
      platform: 'linux',
      uid: actualUid,
    })).toBe(1)
    expect(existsSync(uidFile)).toBe(false)
  })

  it('prepareStateDirectory prunes dead-PID stale temps on all platforms (including win32) while preserving a real live child process temp', async () => {
    const deadPid = await obtainExitedPid()
    const liveChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' })
    children.push(liveChild)
    expect(typeof liveChild.pid === 'number' && liveChild.pid > 0).toBe(true)
    const livePid = liveChild.pid!

    const stateDir = join(root, 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    const deadTmp = join(stateDir, `picks.json.tmp.${deadPid}.1`)
    const deadNewTmp = join(stateDir, `lines.json.tmp.${deadPid}.2.0123456789ab`)
    const liveTmp = join(stateDir, `picks.json.tmp.${livePid}.1.abcdef012345`)
    const ownTmp = join(stateDir, `picks.json.tmp.${process.pid}.1.abcdef012345`)
    const goodFile = join(stateDir, 'picks.json')

    const tenSecAgo = Date.now() - 10_000
    touchWithMtime(deadTmp, 'dead-legacy', tenSecAgo)
    touchWithMtime(deadNewTmp, 'dead-new', tenSecAgo)
    touchWithMtime(liveTmp, 'live-child', Date.now() - 1_000)
    touchWithMtime(ownTmp, 'own', tenSecAgo)
    touchWithMtime(goodFile, '{"version":1,"picks":[]}', tenSecAgo)

    prepareStateDirectory(stateDir)

    expect(existsSync(deadTmp)).toBe(false)
    expect(existsSync(deadNewTmp)).toBe(false)
    expect(existsSync(liveTmp)).toBe(true)
    expect(existsSync(ownTmp)).toBe(true)
    expect(existsSync(goodFile)).toBe(true)
  })
})
