import { createPlatformKeepAwakeDriver, isKeepAwakeSupportedPlatform, type KeepAwakeHoldResult } from './keep-awake-drivers.mjs'
import type { LiveKeepAwake, LiveKeepAwakeState } from './contracts.ts'
import { readState, writeState } from './files.ts'

/** Cap tool-execution gap grace so a stuck approval or idle session never holds the PC awake overnight. */
export const DEFAULT_KEEP_AWAKE_GRACE_MS = 10 * 60_000
const DEFAULT_POWER_POLL_MS = 30_000

export { createKoffiDriver, type KeepAwakeHoldResult } from './keep-awake-drivers.mjs'

export interface KeepAwakeDriver {
  readonly supported?: boolean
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
  /** Explicit Linux without a driver is the legacy host-fixture opt-out. Omit for OS detection. */
  platform?: NodeJS.Platform
  disabled?: boolean
  driver?: KeepAwakeDriver
}

export interface KeepAwakeController {
  begin(): KeepAwakeHold
  setEnabled(enabled: boolean): LiveKeepAwake
  status(): LiveKeepAwake
  dispose(): void
}

export function createKeepAwake(options: KeepAwakeOptions = {}): KeepAwakeController {
  const platform = options.platform ?? process.platform
  const disabled = options.disabled || (options.platform === 'linux' && !options.driver)
  const driver = disabled || !isKeepAwakeSupportedPlatform(platform) ? undefined
    : options.driver ?? createPlatformKeepAwakeDriver({ platform, onStateChange: applyResult })
  let supported = !!driver && driver.supported !== false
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
  let holding = false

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
    if (!holding) return
    holding = false
    try { driver?.release() } catch { /* nothing left to undo */ }
  }

  const isWanted = () => enabled && (activeCount > 0 || (graceUntil !== undefined && graceUntil > Date.now()))

  const releaseNow = () => {
    clearGraceTimer()
    clearPollTimer()
    releaseDriver()
    if (supported && !failedLatched) state = 'idle'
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

  // Asynchronous helper exits and power samples have the same semantics as a poll.
  // The drivers drop stale generations and stop their own inhibitors on battery.
  function applyResult(result: KeepAwakeHoldResult) {
    if (!holding || disposed || !supported || !isWanted() || failedLatched) return
    state = result
    if (result === 'unsupported') {
      supported = false
      graceUntil = undefined
      releaseNow()
    } else if (result === 'failed') {
      failedLatched = true
      clearPollTimer()
      releaseDriver()
    } else {
      ensurePoll()
    }
  }

  const acquireOnce = () => {
    if (!supported || !driver || disposed || !isWanted() || failedLatched) return
    let result: KeepAwakeHoldResult
    try { result = driver.hold() } catch { result = 'failed' }
    // A driver may dispose the controller before it finishes acquiring the hold.
    holding = true
    if (disposed || !supported || failedLatched || !isWanted()) return releaseDriver()
    applyResult(result)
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
      if (disposed || !supported) return { end() {} }
      activeCount++
      clearGraceTimer()
      if (enabled && !failedLatched && state !== 'active') sync()
      let ended = false
      return {
        end(grace = false) {
          if (ended) return
          ended = true
          if (disposed || !supported) return
          activeCount = Math.max(0, activeCount - 1)
          if (grace && enabled && graceMs > 0) graceUntil = Date.now() + graceMs
          if (activeCount === 0) sync()
        },
      }
    },
    setEnabled(next: boolean): LiveKeepAwake {
      if (disposed) return { enabled, state }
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
