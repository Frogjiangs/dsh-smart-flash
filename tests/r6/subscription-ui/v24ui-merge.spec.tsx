// @vitest-environment jsdom
/**
 * 0.2.24 UI merge regression tests:
 * - Waiting-rule copy: quota_reset -> 「约 HH:MM 恢复后自动接着发」; repeated upstream refusal -> 「线路故障，排队的请求会自动继续」;
 *   no wait says when the request itself would give up.
 * - Cross-panel consistency: H8 direct open-discovered focus without accountsPlugin, unified 「在跑」/「限流中」 in manage page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {clock} from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, defaultPlan, iso, makeView, mountDock, setViewport, statusesOf } from './fixture.tsx'
import {formatWaitingText,isWaitingFault} from './served.ts'

const HOUR = 3_600_000

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('v24ui merge · 等待规则文案与跨面板口径统一', () => {
  it('quota_reset writes 「约 HH:MM 恢复后自动接着发」 in both panel and trigger, never fabricates 8s ETA', async () => {
    const resetAt = T0 + 2 * HOUR + 15 * 60_000
    const v = makeView({
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 100, resetsAt: iso(resetAt), status: 'ok' }] },
        ollama: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0, allowanceUsd: 50 },
      },
      projection: {
        waiting: { reason: 'quota_reset', route: 'go', since: T0 - 26_000, until: resetAt },
        waitDetail: { position: 1, ahead: 0, etaMs: 8_000 },
      },
    })
    const expectedClock = clock(resetAt)!
    const wt = formatWaitingText(v.projection!.waiting!, v.projection!.waitDetail, v, T0)
    expect(wt).toContain(`正在排队，不用重发。OpenCode Go 额度用完，约 ${expectedClock} 恢复`)
    expect(wt).not.toContain('8 秒')

    const d = await mountDock(container, v)
    expect(d.trigger().getAttribute('aria-label')).toContain(`正在排队，不用重发。OpenCode Go 额度用完，约 ${expectedClock} 恢复`)
    await click(d.trigger())
    const panelWait = d.panel()!.querySelector('[data-sfl="waiting"]')?.textContent ?? ''
    expect(panelWait).toContain(`正在排队，不用重发。OpenCode Go 额度用完，约 ${expectedClock} 恢复`)
    expect(panelWait).not.toContain('8 秒')
  })

  it('repeated upstream refusal shows 线路故障 queue guidance instead of 「限流中」, with 120s vs 6h wait wording', async () => {
    const plan = defaultPlan()
    const vShort = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { state: 'cooldown', checkState: 'cooldown', retryAtMs: T0 + 30_000, reason: 'UPSTREAM_FAULT' },
      }),
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'UPSTREAM_FAULT' },
        ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 20, allowanceUsd: 50 },
      },
      projection: {
        waiting: { reason: 'rate_limited', route: 'go', since: T0 - 10_000, until: T0 + 110_000 },
      },
    })
    expect(isWaitingFault(vShort.projection!.waiting!, vShort)).toBe(true)
    const shortText = formatWaitingText(vShort.projection!.waiting!, undefined, vShort, T0)
    expect(shortText).toContain('正在排队，不用重发。OpenCode Go 线路故障')
    expect(shortText).not.toMatch(/最多再等|还没空位/)
    expect(shortText).not.toContain('限流中')

    const d = await mountDock(container, vShort)
    expect(d.trigger().textContent).toContain('线路故障')
    expect(d.trigger().textContent).not.toContain('冷却中')
    d.unmount()

    const vLong = makeView({
      ...vShort,
      projection: {
        waiting: { reason: 'rate_limited', route: 'go', since: T0 - 10_000, until: T0 + 6 * HOUR },
      },
    })
    const longText = formatWaitingText(vLong.projection!.waiting!, undefined, vLong, T0)
    expect(longText).toContain('正在排队，不用重发。OpenCode Go 线路故障')
    expect(longText).not.toMatch(/最多再等|还没空位/)
  })
})
