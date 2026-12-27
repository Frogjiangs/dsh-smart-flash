// @vitest-environment jsdom
/** Quota walkthrough UI regression tests (red -> green):
 * 1. Two Go accounts show weekly/monthly windows, reset countdown, runway hint, and per-account fault visibility.
 * 2. Expired/rolled-over accounts NEVER show green 「N 个账号都可用」 in Auto card or SettingsInfo, and statusLine surfaces stale/failed sibling accounts.
 * 3. Safety floor clarity when a Go window is full (100% used, shown 已用完) or Ollama stops below $1.00.
 */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveAccountMeter, LiveMeter, LiveRoute } from '../../../subscription/contracts.ts'
import {type LiveViewExt} from '../../../subscription/client-live.tsx'
import { SettingsInfo } from '../../../subscription/client.tsx'
import { T0, cleanups, click, iso, makeView, mountDock, setViewport, tick, visibleText } from './fixture.tsx'
import {accountsStatus,diagnoseRouteMeter,remainMeters,statusLine,served} from './served.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

const goFull = (rolling: number, weekly: number, monthly: number, over: Partial<LiveMeter> = {}): LiveMeter => ({
  eligible: rolling < 100 && weekly < 100 && monthly < 100,
  checkedAt: T0 - 5_000,
  windows: [
    { key: 'rolling', percent: rolling, resetsAt: iso(T0 + 2 * HOUR), status: 'ok' },
    { key: 'weekly', percent: weekly, resetsAt: iso(T0 + 4 * DAY), status: 'ok' },
    { key: 'monthly', percent: monthly, resetsAt: iso(T0 + 18 * DAY), status: 'ok' },
  ],
  ...over,
})

const ollamaOk: LiveMeter = { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 }
const acct = (group: string, label: string, meter: LiveMeter, usable = true, route: LiveRoute = 'go'): LiveAccountMeter =>
  ({ route, group, label, meter, limit: 2, limitSource: 'default', inFlight: 0, usable })

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1024, 720)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('Fix 3 · 双 Go 账号展示完整窗口/重置/续航、防过期假绿、100% 已用完与 $1 保护线说清', () => {
  it('shows secondary windows (weekly/monthly) as three remaining numbers for each of two Go accounts', async () => {
    const go1 = goFull(40, 25, 30, { runway: { ms: 45 * 60_000, window: 'rolling', basis: 'recent' } })
    const go2 = goFull(10, 15, 20)
    const v = makeView({
      meters: { go: go1, ollama: ollamaOk },
      accounts: [
        acct('go-main', 'Go 主号', go1),
        acct('go-sub', 'Go 备用号', go2),
        acct('ol-main', 'Ollama Cloud', ollamaOk, true, 'ollama'),
      ],
    })
    const d = await mountDock(container, v)
    await click(d.trigger())

    const row1 = d.panel()!.querySelector<HTMLElement>('[data-sfl-account="go-main"]')!
    expect([...row1.querySelectorAll('.sfl-qcell b')].map(b => b.textContent)).toEqual(['60%', '75%', '70%'])

    const row2 = d.panel()!.querySelector<HTMLElement>('[data-sfl-account="go-sub"]')!
    expect([...row2.querySelectorAll('.sfl-qcell b')].map(b => b.textContent)).toEqual(['90%', '85%', '80%'])
  })

  it('never displays green 「3 个账号都可用」 when readings expired or crossed resetsAt, and surfaces sibling account faults in statusLine', async () => {
    // 1. All 3 accounts have stale checkedAt (3 minutes old), even though snapshot carried usable: true!
    const oldGo = goFull(20, 10, 10, { checkedAt: T0 - 180_000 })
    const oldOl: LiveMeter = { eligible: true, checkedAt: T0 - 180_000, includedUsd: 16, allowanceUsd: 20 }
    const expiredView = makeView({
      meters: { go: oldGo, ollama: oldOl },
      accounts: [
        acct('go-main', 'Go 主号', oldGo, true),
        acct('go-sub', 'Go 备用号', oldGo, true),
        acct('ol-main', 'Ollama Cloud', oldOl, true, 'ollama'),
      ],
    })
    expect(accountsStatus(expiredView, T0)).toBeUndefined()

    const d = await mountDock(container, expiredView)
    await click(d.trigger())
    const autoCard = d.panel()!.querySelector('[data-sfl-route="auto"]')!
    expect(autoCard.getAttribute('aria-label')).toBe('自动：待更新')
    expect(visibleText(autoCard)).not.toContain('3 个账号都可用')
    d.unmount()

    // SettingsInfo must also NOT show green 「3 个账号都可用」 on expired snapshot.
    const host = document.createElement('div')
    container.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })
    await act(async () => {
      root.render(<SettingsInfo hub={{
        currentDock: () => ({ sessionId: 's1', open: () => {} }),
        subscribe: () => () => {},
        registerDock: () => () => {},
        call: async () => served(expiredView),
      }} />)
      await tick()
    })
    expect(visibleText(host)).toContain('待更新')
    expect(visibleText(host)).not.toContain('3 个账号都可用')

    // 2. Go 1 is fresh & ready, Go 2 has 401 key failure: statusLine MUST surface Go 2's failure instead of quiet 自动更新!
    const badGo2: LiveMeter = { eligible: false, checkedAt: T0 - 5_000, reason: 'INVALID_CREDENTIAL' }
    const mixedView: LiveViewExt = makeView({
      auto: { on: true, everyMs: 60_000, lastOkAt: T0 - 5_000, state: 'ok' },
      meters: { go: goFull(20, 10, 10), ollama: ollamaOk },
      accounts: [
        acct('go-main', 'Go 主号', goFull(20, 10, 10), true),
        acct('go-sub', 'Go 备用号', badGo2, false),
        acct('ol-main', 'Ollama Cloud', ollamaOk, true, 'ollama'),
      ],
    })
    const diags = { go: diagnoseRouteMeter(mixedView, 'go', T0), ollama: diagnoseRouteMeter(mixedView, 'ollama', T0) }
    const line = statusLine({ view: mixedView, diags, error: '', viewAt: T0, refreshing: false, failure: null, switching: false, now: T0 })
    expect(line.tone).toBe('warn')
    expect(line.text).toContain('Go 备用号 密钥无效')
    expect(line.text).not.toContain('读取失败')
  })

  it('marks a full Go window 已用完 (out) and still notes the $1.00 Ollama floor on the Ollama row', async () => {
    const v = makeView({
      meters: {
        go: goFull(100, 20, 15),
        ollama: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0.8, allowanceUsd: 20, reason: '套餐余量低于 $1.00 保护线' },
      },
    })
    const [g5h] = remainMeters('go', diagnoseRouteMeter(v, 'go', T0), v)
    expect(g5h?.value).toBe('剩余 0%')
    expect(g5h?.note).toBe('额度用完')
    expect(g5h?.tone).toBe('warn')

    const [ol] = remainMeters('ollama', diagnoseRouteMeter(v, 'ollama', T0), v)
    expect(ol?.value).toBe('剩余 $0.80 / $20.00 · 4%')
    expect(ol?.note).toContain('剩不到 $1')

    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    const goLine = p.querySelector('[data-sfl-line="go"]')!
    expect(goLine.querySelector('[data-sfl-account="go-main"]')?.getAttribute('data-kind')).toBe('out')
    expect(visibleText(goLine)).not.toContain('保护线')
    const olWord = p.querySelector('[data-sfl-line="ollama"] [data-sfl-account="ollama-main"] [data-sfl="account-word"]')?.textContent ?? ''
    expect(olWord).toContain('剩不到 $1')
  })
})
