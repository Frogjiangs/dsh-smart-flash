import { closeSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { acquirePoolLock, isLockHeld, isPidAlive } from '../../../../subscription/harness/pool-lock.mjs'

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, closeSync: vi.fn(fs.closeSync), unlinkSync: vi.fn(fs.unlinkSync), writeFileSync: vi.fn(fs.writeFileSync) }
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

const fail = (code: string) => () => { throw Object.assign(Error(code), { code }) }

it.each(['EPERM', 'EACCES', 'EIO', 'ESRCH'])('only ESRCH means the owner is gone (%s)', code => {
  const kill = vi.spyOn(process, 'kill').mockImplementation(fail(code))
  expect(isPidAlive(process.pid + 1)).toBe(code !== 'ESRCH')
  expect(kill).toHaveBeenCalledWith(process.pid + 1, 0)
})

it.each(['write', 'close', 'cleanup'])('preserves the initiating failure after a lock %s error', async stage => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'sf-lock-failure-'))
  const file = join(dir, 'pool.sqlite.lock')
  try {
    if (stage === 'close') {
      vi.mocked(closeSync).mockImplementationOnce(fd => { fs.closeSync(fd); fail('ENOSPC')() })
    } else vi.mocked(writeFileSync).mockImplementationOnce(fail('ENOSPC'))
    if (stage === 'cleanup') vi.mocked(unlinkSync).mockImplementationOnce(fail('EACCES'))
    expect(() => acquirePoolLock(file, { ownerId: 'fixture' })).toThrow('ENOSPC')
    expect(closeSync).toHaveBeenCalledOnce()
    expect(unlinkSync).toHaveBeenCalledOnce()
    expect(existsSync(file)).toBe(stage === 'cleanup')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('takes over a lock from an earlier start of the computer, although another program has its PID', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-lock-boot-')), file = join(dir, 'pool.sqlite.lock')
  try {
    expect(acquirePoolLock(file, { ownerId: 'before', uptime: 9 * 3600 })).toMatchObject({ ok: true })
    expect(acquirePoolLock(file, { ownerId: 'same start', uptime: 9 * 3600 + 5 })).toMatchObject({ ok: false, code: 'OWNER_LOCKED' })
    expect(acquirePoolLock(file, { ownerId: 'after', uptime: 0 })).toMatchObject({ ok: true })
    expect(isLockHeld(file)).toBe(true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it.each([
  ['the clock was set forward by a year', { acquiredAt: Date.now() - 365 * 86_400_000, uptime: 0 }],
  ['the clock was set back by a year', { acquiredAt: Date.now() + 365 * 86_400_000, uptime: 0 }],
  ['the computer slept for a month', { acquiredAt: Date.now() - 30 * 86_400_000, uptime: 1 }],
  ['an earlier release wrote it', { acquiredAt: Date.now() - 30 * 86_400_000 }],
])('leaves a live owner alone when %s', (_, row) => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-lock-live-')), file = join(dir, 'pool.sqlite.lock')
  try {
    writeFileSync(file, JSON.stringify({ pid: process.pid, ownerId: 'live', ...row }))
    expect(isLockHeld(file)).toBe(true)
    expect(acquirePoolLock(file, { ownerId: 'other' })).toMatchObject({ ok: false, code: 'OWNER_LOCKED' })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
