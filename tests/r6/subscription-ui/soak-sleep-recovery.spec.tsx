// @vitest-environment jsdom
/** Client-side all-day soak & sleep/wake recovery tests (codename: soak).
 *
 * Covers:
 * 1. Hung pre-sleep `read` RPC across sleep/wake must not permanently wedge `useLive`'s
 *    in-flight guard and freeze the trigger/panel on stale pre-sleep readings.
 * 2. Desktop wake without tab hide (`window` focus / online) and backward clock jumps
 *    trigger fresh reads.
 * 3. Opening/closing 50 sessions and 100 popovers leaks zero Smart Flash DOM/window listeners or portals.
 */
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, iso, makeView, mountDock, setViewport } from './fixture.tsx'

describe('client UI all-day soak & sleep/wake recovery', () => {
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('recovers from a hung pre-sleep read RPC on wake instead of permanently freezing the UI', async () => {
    setViewport(1280, 800)
    const container = document.createElement('div')
    document.body.append(container)

    let hangRead = false
    let readCalls = 0
    let goPercent = 12
    let ollamaUsd = 13
    let pendingReject: ((e: unknown) => void) | undefined
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(T0)

    const dock = await mountDock(container, makeView(), {
      id: 'sleep-hung-rpc',
      handler: async (cmd: LiveCommand, cur: LiveViewExt) => {
        if (cmd.kind === 'read') {
          readCalls++
          if (hangRead) return new Promise<LiveViewExt>((_res, rej) => { pendingReject = rej })
          const now = Date.now()
          return makeView({
            meters: {
              go: {
                eligible: true, checkedAt: now - 1_000,
                windows: [{ key: 'rolling', percent: goPercent, resetsAt: iso(now + 3_600_000), status: 'ok' }],
              },
              ollama: { eligible: true, checkedAt: now - 1_000, includedUsd: ollamaUsd, allowanceUsd: 14 },
            },
          })
        }
        return cur
      },
    })

    const fillOf = (group: string) => dock.trigger().querySelector<HTMLElement>(`.sfl-cell[data-sfl-cell="${group}"]`)!.style.getPropertyValue('--sfl-fill')

    // Initial mount read settles (92.9% remaining on Ollama: $13 of $14).
    await act(async () => { await vi.advanceTimersByTimeAsync(1_600) })
    expect(fillOf('ollama-main')).toBe('92.9%')
    expect(dock.trigger().querySelector<HTMLElement>('.sfl-cell[data-sfl-cell="ollama-main"]')!.dataset.kind).toBe('ok')

    // Pre-sleep read hangs on a dead socket.
    hangRead = true
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    const callsWhenHung = readCalls
    expect(callsWhenHung).toBeGreaterThanOrEqual(2)

    // Laptop sleeps 2 hours; quota usage changed while asleep (Go 18% left, Ollama 20% left).
    vi.setSystemTime(T0 + 2 * 3_600_000)
    hangRead = false
    goPercent = 82
    ollamaUsd = 2.8

    // Wake up: visibilitychange + polling must supersede the 2h-stuck read immediately.
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(readCalls).toBeGreaterThan(callsWhenHung)
    expect(fillOf('ollama-main')).toBe('20.0%')
    expect(fillOf('go-main')).toBe('18.0%')

    // When the stale pre-sleep zombie RPC finally rejects, it must NOT overwrite newer state or wedge future reads.
    pendingReject?.(new Error('socket closed'))
    await act(async () => { await vi.advanceTimersByTimeAsync(100) })
    expect(fillOf('ollama-main')).toBe('20.0%')
    expect(fillOf('go-main')).toBe('18.0%')

    dock.unmount()
  })

  it('refreshes on window focus / online wake (without visibilitychange) and across backward clock jumps', async () => {
    setViewport(1280, 800)
    const container = document.createElement('div')
    document.body.append(container)

    let readCalls = 0
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(T0)

    const dock = await mountDock(container, makeView(), {
      id: 'sleep-focus-online',
      handler: async (cmd: LiveCommand, cur: LiveViewExt) => {
        if (cmd.kind === 'read') {
          readCalls++
          const now = Date.now()
          return makeView({
            meters: {
              go: {
                eligible: true, checkedAt: now - 1_000,
                windows: [{ key: 'rolling', percent: 15, resetsAt: iso(now + 3_600_000), status: 'ok' }],
              },
              ollama: { eligible: true, checkedAt: now - 1_000, includedUsd: 13, allowanceUsd: 14 },
            },
          })
        }
        return cur
      },
    })

    await act(async () => { await vi.advanceTimersByTimeAsync(1_600) })
    const afterInit = readCalls

    // Laptop sleeps 2h while DSH window stayed visible (no visibilitychange): user clicks window (focus).
    vi.setSystemTime(T0 + 2 * 3_600_000)
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(readCalls).toBe(afterInit + 1)

    // Backward NTP clock jump (-10 min) followed by network online event: must still refresh.
    vi.setSystemTime(Date.now() - 600_000)
    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(readCalls).toBe(afterInit + 2)

    dock.unmount()
  })

  it('50 sessions mounted/unmounted and 100 popover cycles leak zero Smart Flash DOM/window listeners or portals', async () => {
    setViewport(1280, 800)

    const docListeners = new Map<string, number>()
    const winListeners = new Map<string, number>()
    const origDocAdd = Document.prototype.addEventListener
    const origDocRem = Document.prototype.removeEventListener
    const origWinAdd = Window.prototype.addEventListener
    const origWinRem = Window.prototype.removeEventListener

    vi.spyOn(Document.prototype, 'addEventListener').mockImplementation(function (this: Document, type: string, ...rest: unknown[]) {
      docListeners.set(type, (docListeners.get(type) ?? 0) + 1)
      return origDocAdd.apply(this, [type, ...rest] as Parameters<typeof origDocAdd>)
    })
    vi.spyOn(Document.prototype, 'removeEventListener').mockImplementation(function (this: Document, type: string, ...rest: unknown[]) {
      docListeners.set(type, (docListeners.get(type) ?? 0) - 1)
      return origDocRem.apply(this, [type, ...rest] as Parameters<typeof origDocRem>)
    })
    vi.spyOn(Window.prototype, 'addEventListener').mockImplementation(function (this: Window, type: string, ...rest: unknown[]) {
      winListeners.set(type, (winListeners.get(type) ?? 0) + 1)
      return origWinAdd.apply(this, [type, ...rest] as Parameters<typeof origWinAdd>)
    })
    vi.spyOn(Window.prototype, 'removeEventListener').mockImplementation(function (this: Window, type: string, ...rest: unknown[]) {
      winListeners.set(type, (winListeners.get(type) ?? 0) - 1)
      return origWinRem.apply(this, [type, ...rest] as Parameters<typeof origWinRem>)
    })

    const container = document.createElement('div')
    document.body.append(container)

    const origDateNow = Date.now
    let now = T0
    Date.now = () => now

    try {
      for (let i = 0; i < 50; i++) {
        now += 15 * 60_000
        const view = makeView({
          meters: {
            go: {
              eligible: true,
              checkedAt: now - 5_000,
              windows: [{ key: 'rolling', percent: (i * 7) % 85, resetsAt: iso(now + 3_600_000), status: 'ok' }],
            },
            ollama: { eligible: true, checkedAt: now - 5_000, includedUsd: 12, allowanceUsd: 14 },
          },
        })
        const dock = await mountDock(container, view, { id: `soak-sess-${i}` })
        await click(dock.trigger())
        expect(dock.panel()).not.toBeNull()
        const epBtn = dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')
        if (epBtn) await click(epBtn)
        const closeBtn = dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="close"]')
        if (closeBtn) await click(closeBtn)
        expect(dock.panel()).toBeNull()

        await click(dock.trigger())
        await click(dock.trigger())
        dock.unmount()
      }

      // Ignore React 19's one-time document-level selectionchange singleton.
      const leakedDoc = Object.fromEntries([...docListeners.entries()].filter(([t, n]) => n !== 0 && t !== 'selectionchange'))
      const leakedWin = Object.fromEntries([...winListeners.entries()].filter(([, n]) => n !== 0))
      expect(leakedDoc).toEqual({})
      expect(leakedWin).toEqual({})
      expect(document.body.querySelectorAll('[data-sfl="panel"]').length).toBe(0)
    } finally {
      Date.now = origDateNow
    }
  })
})
