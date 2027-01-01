// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Dock } from '../../../subscription/client.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { asLiveView, type LiveViewExt } from '../../../subscription/client-live.tsx'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import { Lines } from '../../../subscription/lines.ts'
import { targetOf } from '../lite-router.ts'
import { Checks, MemoryStore, plan, signal, useClock } from '../routing/harness.ts'
import { fakeDirectory, makeView } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const DAY = 86_400_000
const TUE_PEAK = '2027-01-05T06:10:01.000Z'
const NAP_42M = 42 * 60_000 + 41_000
const iso = (ms: number) => new Date(ms).toISOString()
const sf = (k: string) => `[data-sfl="${k}"]`
const undo: Array<() => void> = []

afterEach(() => {
  for (const fn of undo.splice(0).reverse()) fn()
  document.body.replaceChildren()
  resetLocaleForTests()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

type Asked = { id: string; at: number }
type Quota = { go: number; ollama: number; ms: number; failUntil: number }

async function makeRouter(q: Quota) {
  const routes = ['go', 'ollama'] as const
  const groups = routes.map(route => ({ id: route + '-g', route, limit: 3 }))
  const store = new MemoryStore(plan(groups, groups.map(g => ({ id: g.route + '-1', group: g.id, route: g.route, limit: 3 }))))
  const checks = new Checks()
  const asked: Asked[] = []
  for (const route of routes) {
    checks.reply.set(route + '-1', {
      kind: 'raw',
      value: (_e, _at, fair) => {
        const bad = Date.now() < q.failUntil
        asked.push({ id: route + '-1', at: Date.now() })
        const answer = () => {
          const now = Date.now()
          return route === 'ollama'
            ? { ...fair, checkedAt: now, includedUsd: q.ollama / 5, allowanceUsd: 20, resetsAt: iso(now + 20 * DAY) }
            : { ...fair, checkedAt: now, windows: [{ key: 'monthly', percent: 100 - q.go, resetsAt: iso(now + 20 * DAY), status: 'ok' }] }
        }
        if (!bad && !q.ms) return answer()
        return new Promise((resolve, reject) => {
          setTimeout(() => {
            if (bad) reject(new Error('QUOTA_UNAVAILABLE'))
            else resolve(answer())
          }, bad ? 1 : q.ms)
        })
      },
    })
  }
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, check: checks.check, target: targetOf })
  undo.push(() => lines.dispose())
  await lines.refresh(signal())
  return { lines, store, asked }
}

async function sendOne(lines: Lines, session: string) {
  const seat = await lines.acquire(session, signal(), undefined, undefined, {
    primary: true, estimatedInputTokens: 20_000, until: Date.now(), noQuotaWait: true,
  })
  expect(seat.admit()).toBe(true)
  seat.finish({ state: 'ok', usage: { inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 10, totalTokens: 20_010 } })
  return seat.endpointId
}

async function openDock(lines: Lines, session: string) {
  const reads: number[] = []
  const channel = async (cmd: LiveCommand) => {
    expect(cmd.kind).toBe('read')
    reads.push(Date.now())
    lines.seen()
    return asLiveView({ ...lines.view(session), projection: {} })
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  undo.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => {
    root.render(<Dock id={session} channel={channel} directory={fakeDirectory(true)} readOnly={false}/>)
    await vi.advanceTimersByTimeAsync(0)
  })
  const known = new Set(document.querySelectorAll('.sfl-panel'))
  await act(async () => {
    host.querySelector<HTMLButtonElement>(sf('trigger'))!.click()
    await vi.advanceTimersByTimeAsync(0)
  })
  const panel = [...document.querySelectorAll<HTMLElement>('.sfl-panel')].find(p => !known.has(p))!
  return {
    panel,
    reads,
    text: (key: string) => panel.querySelector(sf(key))?.textContent ?? null,
  }
}

describe('silent wake display protection for expired new-chat first-message preview', () => {
  it.each(['zh', 'en'] as const)(
    'hides stale (>2m) new-chat preview on shared clock tick without early read, extra quota check, or touching pinned sessions (%s)',
    async lang => {
      useClock()
      setLocale(lang)
      vi.setSystemTime(Date.parse(TUE_PEAK))
      const q: Quota = { go: 80, ollama: 40, ms: 0, failUntil: 0 }
      const { lines, asked } = await makeRouter(q)

      // Establish one already-pinned old session on Go, alongside one brand-new session.
      lines.pick('old', 'go')
      expect(await sendOne(lines, 'old')).toBe('go-1')
      lines.pick('old', 'auto')

      const oldPane = await openDock(lines, 'old')
      const freshPane = await openDock(lines, 'new')
      expect(freshPane.text('auto-next')).toMatch(/go-g|OpenCode Go/)
      const oldAccountBefore = oldPane.text('session-account')
      const oldStatusBefore = oldPane.text('status')
      const oldCardsBefore = [...oldPane.panel.querySelectorAll(sf('plan-window'))].map(el => el.textContent)
      expect(oldAccountBefore).toMatch(/ollama-g|Ollama Cloud/)

      // Sleep 42m41s within the same Go peak window without focus/visibility events; balances swap during sleep.
      q.ms = 800
      vi.setSystemTime(Date.now() + NAP_42M)
      q.go = 10
      q.ollama = 90
      const readsBefore = freshPane.reads.length
      const oldReadsBefore = oldPane.reads.length
      const askedBefore = asked.length

      // After 1s, the shared visible clock notices the missed wake: pure display guard fires immediately.
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })

      expect(freshPane.text('auto-next')).toBeNull()
      expect(freshPane.panel.querySelector('[data-sfl="account-word"]')?.textContent ?? '').not.toMatch(/下一条用它|Up next/)
      const status = freshPane.text('status')!
      expect(status).toMatch(lang === 'zh' ? /过期|更新/ : /expired|updating/i)
      expect(freshPane.text('status-live')).toBe(status)

      // Strict no-refetch & 0-increment provider check before the regular 5s poll.
      expect(freshPane.reads).toHaveLength(readsBefore)
      expect(oldPane.reads).toHaveLength(oldReadsBefore)
      expect(asked).toHaveLength(askedBefore)

      // Pinned old session display stays untouched frame-for-frame.
      expect(oldPane.text('session-account')).toBe(oldAccountBefore)
      expect(oldPane.text('status')).toBe(oldStatusBefore)
      expect([...oldPane.panel.querySelectorAll(sf('plan-window'))].map(el => el.textContent)).toEqual(oldCardsBefore)

      // Still no premature read right before the 5s poll.
      await act(async () => { await vi.advanceTimersByTimeAsync(3_999) })
      expect(freshPane.text('auto-next')).toBeNull()
      expect(freshPane.reads).toHaveLength(readsBefore)
      expect(asked).toHaveLength(askedBefore)

      // Regular 5s poll triggers Host seen() and returns rereading stale snapshot; old forecast never reappears.
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(freshPane.reads).toHaveLength(readsBefore + 1)
      expect(freshPane.text('auto-next')).toBeNull()
      expect(asked.length).toBe(askedBefore + 2)

      // 1s rereading poll picks up the fresh quota (800ms latency) and displays the updated route.
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(freshPane.text('auto-next')).toMatch(/ollama-g|Ollama Cloud/)

      // Routing logic itself is completely unchanged.
      expect(await sendOne(lines, 'old')).toBe('ollama-1')
      expect(await sendOne(lines, 'new')).toBe('ollama-1')
    },
  )

  it('respects the exact 2-minute staleness boundary (119s stays visible, 121s hides, backward >2m hides)', async () => {
    useClock()
    setLocale('zh')
    vi.setSystemTime(Date.parse(TUE_PEAK))
    const q: Quota = { go: 80, ollama: 40, ms: 0, failUntil: 0 }
    const { lines, asked } = await makeRouter(q)
    const freshPane = await openDock(lines, 'new')
    expect(freshPane.text('auto-next')).toMatch(/go-g|OpenCode Go/)
    const readsBefore = freshPane.reads.length
    const askedBefore = asked.length

    // 119s nap -> at +1s tick age is exactly 120s (not > 2 minutes): keep forecast visible.
    vi.setSystemTime(Date.parse(TUE_PEAK) + 119_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(freshPane.text('auto-next')).toMatch(/go-g|OpenCode Go/)
    expect(freshPane.reads).toHaveLength(readsBefore)
    expect(asked).toHaveLength(askedBefore)

    // Fresh 121s silent wake (> 2 minutes): protected immediately on shared clock tick without extra reads.
    const freshPane2 = await openDock(lines, 'new-121')
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(freshPane2.text('auto-next')).toMatch(/go-g|OpenCode Go/)
    const reads2Before = freshPane2.reads.length
    const asked2Before = asked.length
    vi.setSystemTime(Date.now() + 121_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(freshPane2.text('auto-next')).toBeNull()
    expect(freshPane2.text('status')).toMatch(/过期|更新/)
    expect(freshPane2.reads).toHaveLength(reads2Before)
    expect(asked).toHaveLength(asked2Before)

    // Let regular 5s poll refresh cleanly, then jump clock backward by 3 minutes.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(freshPane2.text('auto-next')).toMatch(/go-g|OpenCode Go/)
    const readsAfterRefresh = freshPane2.reads.length
    vi.setSystemTime(Date.now() - 181_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(freshPane2.text('auto-next')).toBeNull()
    expect(freshPane2.reads).toHaveLength(readsAfterRefresh)
  })

  it('keeps offline recovery timing identical while suppressing stale forecast before reconnect', async () => {
    useClock()
    setLocale('zh')
    vi.setSystemTime(Date.parse(TUE_PEAK))
    const q: Quota = { go: 80, ollama: 40, ms: 0, failUntil: 0 }
    const { lines, asked } = await makeRouter(q)
    const freshPane = await openDock(lines, 'new')
    expect(freshPane.text('auto-next')).toMatch(/go-g|OpenCode Go/)

    q.ms = 800
    vi.setSystemTime(Date.now() + NAP_42M)
    q.go = 10
    q.ollama = 90
    const wakeAt = Date.now()
    q.failUntil = wakeAt + 3_000
    const readsBefore = freshPane.reads.length
    const askedBefore = asked.length

    // At +1s (still offline, no focus event): stale forecast hidden, zero reads/fetches.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(freshPane.text('auto-next')).toBeNull()
    expect(freshPane.reads).toHaveLength(readsBefore)
    expect(asked).toHaveLength(askedBefore)

    // At +3s: network comes back and triggers online event -> immediate read & quota fetch at exact same 3s mark.
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(freshPane.reads).toHaveLength(readsBefore + 1)
    expect(asked.slice(askedBefore).map(a => a.at - wakeAt)).toEqual([3_000, 3_000])

    // 1s later (4s after wake): 800ms quota fetch done and 1s rereading poll shows Ollama Cloud.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(freshPane.text('auto-next')).toMatch(/ollama-g|Ollama Cloud/)
  })

  it('does not falsely hide a fresh nextAuto when another route was already stale/unread, or when all plans are unmetered', async () => {
    useClock()
    setLocale('zh')
    const t0 = Date.parse(TUE_PEAK)
    vi.setSystemTime(t0)

    const makeSnapshot = (mode: 'mixed-stale' | 'unmetered'): LiveViewExt => {
      const now = Date.now()
      const base = makeView({
        meters: mode === 'mixed-stale'
          ? {
              go: { eligible: true, checkedAt: now - 5_000, windows: [{ key: 'monthly', percent: 20, resetsAt: iso(now + 20 * DAY), status: 'ok' }] },
              ollama: { eligible: false, checkedAt: now - 300_000, readFailed: true, stale: true, includedUsd: 8, allowanceUsd: 20 },
            }
          : {
              go: { eligible: true, checkedAt: now - 300_000, quotaUnknown: true },
              ollama: { eligible: true, checkedAt: now - 300_000, quotaUnknown: true },
            },
        nextAuto: { route: 'go', group: 'go-main', label: 'Go 主组', reason: '本月还剩 80%，剩得最多' },
      })
      return served(base, now)
    }

    for (const mode of ['mixed-stale', 'unmetered'] as const) {
      let reads = 0
      const channel = async (_c: LiveCommand) => { reads++; return makeSnapshot(mode) }
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      undo.push(() => { act(() => root.unmount()); host.remove() })
      await act(async () => {
        root.render(<Dock id={`sess-${mode}`} channel={channel} directory={fakeDirectory(true)} readOnly={false}/>)
        await vi.advanceTimersByTimeAsync(0)
      })
      const known = new Set(document.querySelectorAll('.sfl-panel'))
      await act(async () => {
        host.querySelector<HTMLButtonElement>(sf('trigger'))!.click()
        await vi.advanceTimersByTimeAsync(0)
      })
      const panel = [...document.querySelectorAll<HTMLElement>('.sfl-panel')].find(p => !known.has(p))!
      expect(panel.querySelector(sf('auto-next'))?.textContent).toContain('Go 主组')
      const readsBefore = reads

      // Cross a minute boundary without sleeping >2m: Go is still fresh (or unmetered), so forecast must stay visible.
      vi.setSystemTime(Date.now() + 60_000)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
      expect(panel.querySelector(sf('auto-next'))?.textContent).toContain('Go 主组')
      expect(reads).toBe(readsBefore)
    }
  })

  it('keeps stale forecast hidden and shows cannot-read warning if the post-wake poll fails', async () => {
    useClock()
    setLocale('en')
    vi.setSystemTime(Date.parse(TUE_PEAK))
    let fail = false
    let reads = 0
    const channel = async (_c: LiveCommand) => {
      reads++
      if (fail) throw new Error('local connection lost')
      return served(makeView({
        meters: {
          go: { eligible: true, checkedAt: Date.now(), windows: [{ key: 'monthly', percent: 20, resetsAt: iso(Date.now() + 20 * DAY), status: 'ok' }] },
          ollama: { eligible: true, checkedAt: Date.now(), includedUsd: 8, allowanceUsd: 20 },
        },
        nextAuto: { route: 'go', group: 'go-main', label: 'Demo Go', reason: '本月还剩 80%，剩得最多' },
      }), Date.now())
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    undo.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(<Dock id="sess-err" channel={channel} directory={fakeDirectory(true)} readOnly={false}/>)
      await vi.advanceTimersByTimeAsync(0)
    })
    await act(async () => {
      host.querySelector<HTMLButtonElement>(sf('trigger'))!.click()
      await vi.advanceTimersByTimeAsync(0)
    })
    const panel = document.querySelector<HTMLElement>('.sfl-panel')!
    expect(panel.querySelector(sf('auto-next'))?.textContent).toContain('Demo Go')

    const readsBefore = reads
    fail = true
    vi.setSystemTime(Date.now() + NAP_42M)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(panel.querySelector(sf('auto-next'))).toBeNull()
    expect(panel.querySelector(sf('status'))?.textContent).toContain('Usage expired, updating')
    expect(reads).toBe(readsBefore)

    // Regular 5s poll fails -> forecast stays hidden and status switches to cannot-read warning.
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000) })
    expect(reads).toBe(readsBefore + 1)
    expect(panel.querySelector(sf('auto-next'))).toBeNull()
    expect(panel.querySelector(sf('status'))?.textContent).toContain('Cannot read the next route')
    expect(panel.querySelector(sf('status-live'))?.textContent).toContain('Cannot read the next route')
  })
})
