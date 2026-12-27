import { createRequire } from 'node:module'
import type { LiveKeepAwake, LiveKeepAwakeState } from './contracts.ts'
import { readState, writeState } from './files.ts'

/** Cap tool-execution gap grace so a stuck approval or idle session never holds the PC awake overnight. */
export const DEFAULT_KEEP_AWAKE_GRACE_MS = 10 * 60_000
const DEFAULT_POWER_POLL_MS = 30_000

const ES_CONTINUOUS = 0x80000000
// Only ES_SYSTEM_REQUIRED (never ES_DISPLAY_REQUIRED): blocks idle sleep while allowing screen-off, lid close, and manual sleep.
const ES_SYSTEM_REQUIRED = 0x00000001

export type KeepAwakeHoldResult = 'active' | 'battery' | 'failed'

export interface KeepAwakeDriver {
  hold(): KeepAwakeHoldResult
  release(): void
}

export interface KeepAwakeHold {
  end(grace?: boolean): void
}

export interface KeepAwakeOptions {
  statePath?: string
  graceMs?: number
  powerPollMs?: number
  platform?: NodeJS.Platform
  driver?: KeepAwakeDriver
}

export interface KeepAwakeController {
  begin(): KeepAwakeHold
  setEnabled(enabled: boolean): LiveKeepAwake
  status(): LiveKeepAwake
  dispose(): void
}

interface KoffiLike {
  load(path: string): { func(cc: string, name: string, ret: string, args: unknown[]): (...args: unknown[]) => unknown }
  struct(fields: Record<string, string>): unknown
  pointer(type: unknown): unknown
  out(type: unknown): unknown
}

interface Win32Power {
  setThreadExecutionState: (flags: number) => number
  getSystemPowerStatus: (out: Record<string, number>) => number
}

let win32Power: Win32Power | null | undefined

function isKoffiLike(value: unknown): value is KoffiLike {
  if (!value || typeof value !== 'object') return false
  const k = value as Record<string, unknown>
  return typeof k.load === 'function' && typeof k.struct === 'function'
    && typeof k.pointer === 'function' && typeof k.out === 'function'
}

/** DSH ships koffi beside its own packages; load that copy at run time so the bundle never carries native code. */
function loadKoffi(): KoffiLike | undefined {
  // argv[1] is the DSH host's entry, next to its koffi; this module's own URL covers tests and dev runs.
  for (const anchor of [process.argv[1], import.meta.url]) {
    if (!anchor) continue
    let req: NodeRequire
    try { req = createRequire(anchor) } catch { continue }
    for (const via of [undefined, '@deepseek-ai/dsh-desktop-host/package.json', '@deepseek-ai/dsh-session-persistence-jsonl/package.json']) {
      try {
        const mod = (via === undefined ? req : createRequire(req.resolve(via)))('koffi')
        if (isKoffiLike(mod)) return mod
      } catch { /* try the next place */ }
    }
  }
  return undefined
}

function bindWin32Power(): Win32Power | undefined {
  if (win32Power !== undefined) return win32Power ?? undefined
  win32Power = null
  const koffi = loadKoffi()
  if (!koffi) return undefined
  try {
    const kernel32 = koffi.load('kernel32.dll')
    // Anonymous struct avoids Koffi duplicate-type-name errors across hot reloads.
    const powerStatus = koffi.struct({
      ACLineStatus: 'uint8',
      BatteryFlag: 'uint8',
      BatteryLifePercent: 'uint8',
      SystemStatusFlag: 'uint8',
      BatteryLifeTime: 'uint32',
      BatteryFullLifeTime: 'uint32',
    })
    const setFn = kernel32.func('__stdcall', 'SetThreadExecutionState', 'uint32', ['uint32'])
    const getFn = kernel32.func('__stdcall', 'GetSystemPowerStatus', 'int', [koffi.out(koffi.pointer(powerStatus))])
    win32Power = {
      setThreadExecutionState: flags => Number(setFn(flags >>> 0)) >>> 0,
      getSystemPowerStatus: out => Number(getFn(out)),
    }
  } catch { /* stays null: the panel says sleep could not be held */ }
  return win32Power ?? undefined
}

/** In-process SetThreadExecutionState: no helper process, and Windows drops the hold itself when DSH exits or crashes. */
export function createKoffiDriver(): KeepAwakeDriver | undefined {
  const win32 = bindWin32Power()
  if (!win32) return undefined
  let held = false
  const release = () => {
    if (!held) return
    held = false
    try { win32.setThreadExecutionState(ES_CONTINUOUS) } catch { /* the hold ends with the process anyway */ }
  }
  return {
    hold() {
      try {
        const power: Record<string, number> = {}
        if (win32.getSystemPowerStatus(power) && power.ACLineStatus === 0) {
          release()
          return 'battery'
        }
        if (win32.setThreadExecutionState((ES_CONTINUOUS | ES_SYSTEM_REQUIRED) >>> 0) === 0) return 'failed'
        held = true
        return 'active'
      } catch {
        release()
        return 'failed'
      }
    },
    release,
  }
}

export function createKeepAwake(options: KeepAwakeOptions = {}): KeepAwakeController {
  const supported = (options.platform ?? process.platform) === 'win32'
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_KEEP_AWAKE_GRACE_MS)
  const powerPollMs = Math.max(1_000, options.powerPollMs ?? DEFAULT_POWER_POLL_MS)

  // Our own file only (one without `version` is ours too): on unless the owner turned it off.
  const saved = options.statePath ? readState(options.statePath).ours : undefined
  let enabled = !(saved?.enabled === false && (saved.version === undefined || saved.version === 1))
  let state: LiveKeepAwakeState = supported ? 'idle' : 'unsupported'
  let activeCount = 0
  let graceUntil: number | undefined
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let failedLatched = false
  let disposed = false
  let driver: KeepAwakeDriver | undefined = options.driver

  const clearGraceTimer = () => {
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer)
      graceTimer = undefined
    }
  }

  const clearPollTimer = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer)
      pollTimer = undefined
    }
  }

  const releaseDriver = () => {
    try { driver?.release() } catch { /* nothing left to undo */ }
  }

  const isWanted = () => enabled && (activeCount > 0 || (graceUntil !== undefined && graceUntil > Date.now()))

  const releaseNow = () => {
    clearGraceTimer()
    clearPollTimer()
    releaseDriver()
    if (supported) state = 'idle'
  }

  // Re-checked on a timer while wanted: unplugging releases the hold, plugging back in restores it.
  const ensurePoll = () => {
    if (pollTimer !== undefined || disposed || !supported) return
    pollTimer = setInterval(() => {
      if (disposed || !isWanted() || failedLatched) {
        clearPollTimer()
        return
      }
      acquireOnce()
    }, powerPollMs)
    pollTimer.unref?.()
  }

  const acquireOnce = () => {
    if (!supported || disposed || !isWanted() || failedLatched) return
    let result: KeepAwakeHoldResult
    try {
      result = (driver ??= createKoffiDriver())?.hold() ?? 'failed'
    } catch {
      result = 'failed'
    }
    state = result
    if (result === 'failed') {
      // Latched until the user flips the switch: no retry loop, no repeated prompts.
      failedLatched = true
      clearPollTimer()
      releaseDriver()
      return
    }
    ensurePoll()
  }

  const sync = () => {
    if (!supported || disposed) return
    if (!enabled) {
      graceUntil = undefined
      releaseNow()
      return
    }
    const now = Date.now()
    if (graceUntil !== undefined && graceUntil <= now) graceUntil = undefined
    if (activeCount === 0 && graceUntil === undefined) {
      releaseNow()
      return
    }
    if (activeCount === 0 && graceUntil !== undefined) {
      clearGraceTimer()
      graceTimer = setTimeout(() => {
        graceTimer = undefined
        sync()
      }, Math.max(1, graceUntil - now))
      graceTimer.unref?.()
    } else {
      clearGraceTimer()
    }
    if (failedLatched) {
      state = 'failed'
      clearPollTimer()
      return
    }
    acquireOnce()
  }

  return {
    begin(): KeepAwakeHold {
      if (disposed) return { end() {} }
      activeCount++
      clearGraceTimer()
      if (supported && enabled && state !== 'active' && !failedLatched) sync()
      else if (supported && enabled && !failedLatched) ensurePoll()
      let ended = false
      return {
        end(grace = false) {
          if (ended) return
          ended = true
          if (disposed) return
          activeCount = Math.max(0, activeCount - 1)
          if (grace && enabled && graceMs > 0) graceUntil = Date.now() + graceMs
          if (activeCount === 0) sync()
        },
      }
    },
    setEnabled(next: boolean): LiveKeepAwake {
      enabled = next
      if (options.statePath) writeState(options.statePath, { version: 1, enabled }, 2)
      failedLatched = false
      if (!enabled) graceUntil = undefined
      sync()
      return { enabled, state }
    },
    status(): LiveKeepAwake {
      return { enabled, state }
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      graceUntil = undefined
      activeCount = 0
      clearGraceTimer()
      clearPollTimer()
      releaseDriver()
      state = supported ? 'idle' : 'unsupported'
    },
  }
}
