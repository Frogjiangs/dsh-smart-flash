import { platform as hostPlatform } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { createKeepAwake } from '../../../../subscription/keep-awake.ts'
import * as platform from '../../../../subscription/keep-awake-drivers.mjs'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function fixture() {
  vi.useFakeTimers()
  const hold = vi.fn(() => 'active' as const)
  const release = vi.fn()
  let emit!: (state: platform.KeepAwakeHoldResult) => void
  const factory = vi.spyOn(platform, 'createPlatformKeepAwakeDriver').mockImplementation(options => {
    emit = options!.onStateChange!
    return { platform: options!.platform!, supported: true, hold, release, acquire: hold, dispose: release, isActive: () => true }
  })
  return { hold, release, factory, change: (state: platform.KeepAwakeHoldResult) => emit(state) }
}

it('selects the actual OS only when omitted and never creates a disabled Linux fixture driver', () => {
  const { factory, hold } = fixture()
  for (const options of [{ platform: 'linux' }, { disabled: true }] as const) {
    const c = createKeepAwake(options)
    c.begin().end(true)
    c.dispose()
  }
  expect(factory).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  const host = createKeepAwake()
  try {
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ platform: hostPlatform() }))
    expect(hold).not.toHaveBeenCalled()
    host.begin()
    expect(hold).toHaveBeenCalledOnce()
  } finally { host.dispose() }
})

it('keeps polling after battery, latches async failures, and ignores stale post-release events', () => {
  const { change, release, hold } = fixture()
  const c = createKeepAwake({ platform: 'darwin' })
  const h = c.begin()
  change('battery')
  expect(c.status().state).toBe('battery')
  vi.advanceTimersByTime(30_000)
  expect(hold).toHaveBeenCalledTimes(2)
  expect(c.status().state).toBe('active')
  change('failed')
  expect(release).toHaveBeenCalledOnce()
  change('active')
  vi.advanceTimersByTime(60_000)
  expect(c.status().state).toBe('failed')
  expect(hold).toHaveBeenCalledTimes(2)
  c.setEnabled(false)
  expect(c.setEnabled(true).state).toBe('active')
  h.end()
  change('unsupported')
  expect(c.status().state).toBe('idle')
  c.dispose()
  change('failed')
  expect(c.status().state).toBe('idle')
  expect(vi.getTimerCount()).toBe(0)
})

it('asynchronous denial during grace is terminal, with no future timers or releases', () => {
  const { change, release } = fixture()
  const c = createKeepAwake({ platform: 'darwin' })
  c.begin().end(true)
  expect(vi.getTimerCount()).toBe(2)
  change('unsupported')
  expect(vi.getTimerCount()).toBe(0)
  change('active')
  c.begin().end(true)
  c.setEnabled(true)
  c.dispose()
  expect(release).toHaveBeenCalledOnce()
  expect(c.status().state).toBe('unsupported')
})
