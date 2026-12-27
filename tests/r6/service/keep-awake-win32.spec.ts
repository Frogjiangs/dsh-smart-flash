/** Windows-only checks split from keep-awake.spec.ts so controller & host tests run on Linux/cluster. */
import { closeSync, openSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createKeepAwake, createKoffiDriver, type KeepAwakeDriver } from '../../../subscription/keep-awake.ts'

const activeDriver: KeepAwakeDriver = { hold: () => 'active', release: () => {} }

describe.skipIf(process.platform !== 'win32')('keep-awake Windows OS & EPERM verification', () => {
  it('never truncates keep-awake.json on Windows EPERM lock and leaves no orphan .tmp files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-awake-eperm-'))
    const statePath = join(dir, 'keep-awake.json')
    try {
      const beforeRaw = JSON.stringify({ version: 1, enabled: true })
      await writeFile(statePath, beforeRaw, 'utf8')
      const locked = createKeepAwake({ platform: 'win32', driver: activeDriver, statePath })
      const fd = openSync(statePath, 'r')
      try {
        locked.setEnabled(false)
      } finally {
        closeSync(fd)
      }
      locked.dispose()
      expect(readdirSync(dir).filter(n => n.includes('.tmp'))).toEqual([])
      expect(readFileSync(statePath, 'utf8')).toBe(beforeRaw)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('koffi driver sets ES_SYSTEM_REQUIRED without ES_DISPLAY_REQUIRED and clears on release', () => {
    const req = createRequire(import.meta.url)
    const koffi = createRequire(req.resolve('@deepseek-ai/dsh-session-persistence-jsonl/package.json'))('koffi')
    const setState = koffi.load('kernel32.dll').func('__stdcall', 'SetThreadExecutionState', 'uint32', ['uint32'])
    // SetThreadExecutionState(0) changes nothing and returns the thread's current flags.
    const readThreadExecutionState = () => Number(setState(0)) >>> 0
    const driver = createKoffiDriver()
    expect(driver).toBeDefined()
    try {
      const res = driver!.hold()
      expect(res === 'active' || res === 'battery').toBe(true)
      if (res === 'active') {
        const stateWhileHeld = readThreadExecutionState()
        expect(stateWhileHeld & 0x00000001).toBe(0x00000001) // ES_SYSTEM_REQUIRED set
        expect(stateWhileHeld & 0x00000002).toBe(0) // ES_DISPLAY_REQUIRED NOT set
      }
      driver!.release()
      const stateAfterRelease = readThreadExecutionState()
      expect(stateAfterRelease & 0x00000001).toBe(0)
    } finally {
      driver!.release()
    }
  })
})
