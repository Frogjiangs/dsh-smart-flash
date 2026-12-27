// @vitest-environment jsdom
/** 0.6.7 · 第一次用的路与五处容易误会的话回归题：
 * 1. first-use-added：「选用」是唯一主按钮；没开官方余额时的账号兼容说明收起，真报错仍显眼。
 * 2. 账号行并发明确写「在跑 0/2」（已在跑时只写一次「在跑 1/3」），不让人读成可用额度 0。
 * 3. 官方余额提示卡与报错指向最近的左下角开关或直接关闭按钮，在设置页看到也说得通。
 * 4. 线路头「2× 峰时」「共享池」补齐鼠标停留解释，且与读屏一致。
 * 5. DSH 设置页使用说明：按钮名与闪电面板一致（自动 / Go / Ollama），退出说明写清旧会话。 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { bindEndpoint } from '../../../subscription/accounts.ts'
import { SettingsInfo } from '../../../subscription/client.tsx'
import { LOGIN_NOTICE_SUMMARY } from '../../../subscription/client-differences.tsx'
import type { DifferenceItem, LiveCommand, LiveMeter } from '../../../subscription/contracts.ts'
import { setPick } from '../../../subscription/sessions.ts'
import { T0, cleanups, click, fakeDirectory, goUsed, makeView, mountDock, ollamaLeft, planWithOfficial, setViewport, statusesOf, visibleText } from './fixture.tsx'
import { diagnoseRouteMeter, routeIssue } from './served.ts'

const ACCT_DIFF: DifferenceItem = {
  fingerprint: 'host_api_changed:deepseek-account:[opaque]:[opaque]',
  kind: 'host_api_changed',
  line: 'deepseek-account',
  expected: '[opaque]',
  observed: '[opaque]',
  count: 1,
  firstSeenAt: '2026-12-20T22:30:25.000Z',
  lastSeenAt: '2026-12-20T22:30:25.000Z',
  pluginVersion: '0.6.7',
  dshVersion: '0.3.0-rc.3',
  status: 'unread',
}

const REAL_DIFF: DifferenceItem = {
  ...ACCT_DIFF,
  fingerprint: 'schema_changed:go:usage',
  kind: 'schema_changed',
  line: 'go',
  expected: 'usage.rolling.percent',
  observed: 'data.pct',
  count: 2,
}

const MISSING = () => ({ eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商' }) as unknown as LiveMeter

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 800)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('1 · first-use-added 主按钮与收起官方登录兼容说明', () => {
  it('刚加完第一把密钥且没开官方余额：「选用」是唯一主按钮，官方账号兼容说明收起且展开保留完整草稿与知道了', async () => {
    const plan = planWithOfficial(false)
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      meters: { go: goUsed(0, 0, 0), ollama: MISSING() },
      differences: [ACCT_DIFF],
    })
    const d = await mountDock(container, view, {
      directory: fakeDirectory(false),
      handler: (cmd: LiveCommand, cur) => cmd.kind === 'markDifferencesSeen' ? { ...cur, differences: [] } : cur,
    })
    await click(d.trigger())
    const panel = d.panel()!

    const useBtn = panel.querySelector<HTMLButtonElement>('[data-sfl="use-model"]')!
    expect(useBtn).not.toBeNull()
    expect(useBtn.textContent).toBe('选用')
    expect(useBtn.classList.contains('sfl-btn-primary')).toBe(true)
    expect([...panel.querySelectorAll('.sfl-btn-primary')]).toEqual([useBtn])

    const notices = panel.querySelector<HTMLDetailsElement>('[data-sfl="other-notices"]')!
    expect(notices).not.toBeNull()
    expect(notices.open).toBe(false)
    expect(notices.querySelector(':scope > summary')?.textContent).toBe(LOGIN_NOTICE_SUMMARY)
    const card = notices.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expect(card).not.toBeNull()
    expect(card.querySelector('[data-sfl="diff-action"]')?.classList.contains('sfl-btn-primary')).toBe(false)

    // 展开后信息不丢，且可正常点「知道了」
    await click(notices.querySelector(':scope > summary')!)
    expect(card.textContent).toContain('还不确定 DSH 登录账号里的官方余额能不能用')
    await click(card.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!)
    expect(d.sent.some(c => c.kind === 'markDifferencesSeen')).toBe(true)
    expect(d.panel()!.querySelector('[data-sfl="diff-card"]')).toBeNull()
  })

  it('真的出了错（schema_changed）或已开官方余额时仍直接显眼展示，不收起', async () => {
    const dReal = await mountDock(container, makeView({ differences: [REAL_DIFF] }))
    await click(dReal.trigger())
    const realCard = dReal.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expect(realCard).not.toBeNull()
    expect(realCard.closest('[data-sfl="other-notices"]')).toBeNull()
    expect(realCard.querySelector('[data-sfl="diff-action"]')?.classList.contains('sfl-btn-primary')).toBe(true)
    dReal.unmount()

    const plan = planWithOfficial(true)
    const dPaid = await mountDock(container, makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      differences: [ACCT_DIFF],
    }))
    await click(dPaid.trigger())
    const paidCard = dPaid.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expect(paidCard).not.toBeNull()
    expect(paidCard.closest('[data-sfl="other-notices"]')).toBeNull()
    expect(paidCard.querySelector('[data-sfl="diff-action"]')?.classList.contains('sfl-btn-primary')).toBe(true)
  })
})

describe('2 · 账号行并发明确写作「在跑 X/Y」', () => {
  it('空闲账号显示「可用」与「在跑 0/2」，在跑账号不重复出现两次「在跑」', async () => {
    const plan = planWithOfficial(false)
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, { 'ollama-1': { inFlight: 1, groupInFlight: 1 } }),
      accounts: [
        { route: 'go', group: 'go-main', label: '默认账号', meter: goUsed(0, 0, 0), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'ollama', group: 'ollama-main', label: 'Ollama', meter: ollamaLeft(18, 20), limit: 3, limitSource: 'official', inFlight: 1, usable: true },
      ],
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const p = d.panel()!

    const goRow = p.querySelector<HTMLElement>('[data-sfl-account="go-main"]')!
    expect(goRow.querySelector('[data-sfl="account-word"]')?.textContent).toBe('可用')
    expect(goRow.querySelector('[data-sfl="account-cap"]')?.textContent).toBe('在跑 0/2')
    expect(visibleText(goRow)).toContain('在跑 0/2')

    const olRow = p.querySelector<HTMLElement>('[data-sfl-account="ollama-main"]')!
    expect(olRow.querySelector('[data-sfl="account-word"]')?.textContent).toBe('在跑')
    expect(olRow.querySelector('[data-sfl="account-cap"]')?.textContent).toBe('1/3')
    expect(visibleText(olRow).match(/在跑/g)).toHaveLength(1)
  })
})

describe('3 · 官方余额提示卡与报错指向最近路径', () => {
  it('payg-fallback 提示卡提供「关掉官方余额」按钮，点一下直接发 setOfficial(false)', async () => {
    const plan = planWithOfficial(true)
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      meters: {
        go: goUsed(100, 30, 30),
        ollama: ollamaLeft(0),
        'deepseek-api': { eligible: true, quotaUnknown: true, balanceCny: 8, checkedAt: T0 - 5_000 },
      },
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const issue = d.panel()!.querySelector<HTMLElement>('[data-sfl="actionable-issue"]')!
    expect(visibleText(issue)).toContain('左下角开关')
    expect(visibleText(issue)).not.toContain('管理线路和账号')
    const btn = issue.querySelector<HTMLButtonElement>('[data-sfl="issue-official-off"]')!
    expect(btn.textContent).toBe('关掉官方余额')

    await click(btn)
    expect(d.sent.filter(c => c.kind === 'setOfficial')).toEqual([{ kind: 'setOfficial', on: false }])
    expect(d.panel()!.querySelector('[data-sfl="official-row"] [role="switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('官方 402 余额不足提示指向左下角开关，不再把人带去「管理线路和账号」', () => {
    const plan = planWithOfficial(false)
    const view = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, { 'deepseek-api-1': { state: 'disabled', checkState: 'off', reason: '官方余额不足' } }),
      meters: { 'deepseek-api': { eligible: false, balanceCny: 0, checkedAt: T0 - 1_000, reason: '官方余额不足' } },
    })
    const diag = diagnoseRouteMeter(view, 'deepseek-api', T0)
    const solo = routeIssue('deepseek-api', diag, false, false, T0, view)!
    expect(solo.next).toContain('左下角开关')
    expect(solo.next).not.toContain('管理线路和账号')
    expect(solo.action).toBeUndefined()

    const withAuto = routeIssue('deepseek-api', diag, true, true, T0, view)!
    expect(withAuto.next).toContain('切回「自动」就能用订阅')
    expect(withAuto.next).toContain('左下角开关')
    expect(withAuto.action).toEqual({ kind: 'pick-auto', label: '切回自动' })

    const offView = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, { 'deepseek-api-1': { state: 'disabled', checkState: 'off', reason: '接入点已停用' } }),
    })
    const offDiag = diagnoseRouteMeter(offView, 'deepseek-api', T0)
    const offSolo = routeIssue('deepseek-api', offDiag, false, true, T0, offView)!
    expect(offSolo.summary).toBe('官方余额没开')
    expect(offSolo.next).toContain('左下角开关')
    expect(offSolo.action).toBeUndefined()
  })

  it('accounts.ts 与 sessions.ts 的官方开关提示同时点名「闪电面板左下角」与「管理线路和账号」，在设置页也能看懂', () => {
    expect(() => bindEndpoint(defaultEndpoints(), {
      kind: 'bindAccount', route: 'deepseek-api' as never, ref: 'deepseek-2', label: '官方 2', source: 'deepseek', share: false,
    })).toThrow('官方余额只能用闪电面板左下角或「管理线路和账号」里的开关打开')

    const fakeState = {
      billing: () => 'payg',
      isOfficialEnabled: () => false,
    } as never
    expect(() => setPick(fakeState, 's1', 'deepseek-api')).toThrow('闪电面板左下角或「管理线路和账号」')
  })
})

describe('4 · 「2× 峰时」「共享池」悬停解释与读屏一致', () => {
  it('两个徽章均有鼠标停留解释（data-sfl-tip + CSS :hover::after），且与线路组 aria-label 读屏句一致', async () => {
    const peakT0 = Date.UTC(2026, 11, 22, 2, 30, 0) // 周二 02:30 UTC：Go 2× 峰时
    vi.spyOn(Date, 'now').mockReturnValue(peakT0)
    const view = makeView({
      channels: [
        { id: 'go', name: 'OpenCode Go', shortName: 'Go', defaultProvider: 'opencode-go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default', peakMultiplier: 2, peakEndsAt: peakT0 + 90 * 60_000 },
        { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', defaultProvider: 'ollama-cloud', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
      ],
    })
    const d = await mountDock(container, view)
    await click(d.trigger())
    const goLine = d.panel()!.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    const peak = goLine.querySelector<HTMLElement>('[data-sfl="peak-badge"]')!
    const shared = goLine.querySelector<HTMLElement>('[data-sfl="shared-pool"]')!
    const groupLabel = goLine.getAttribute('aria-label')!

    expect(peak.hasAttribute('title')).toBe(false)
    expect(shared.hasAttribute('title')).toBe(false)
    expect(peak.getAttribute('data-sfl-tip')).toMatch(/^2× 峰时：现在用量按 2 倍算，到 \d{2}:\d{2}$/)
    expect(shared.getAttribute('data-sfl-tip')).toBe('共享池：同线账号共用缓存，满了直接换另一个')
    expect(groupLabel).toContain(peak.getAttribute('data-sfl-tip')!)
    expect(groupLabel).toContain(shared.getAttribute('data-sfl-tip')!)

    const css = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8')
    expect(css).toContain('.sfl-peak[data-sfl-tip]:hover::after,.sfl-shared[data-sfl-tip]:hover::after{content:attr(data-sfl-tip)')
  })
})

describe('5 · DSH 设置页使用说明与闪电面板及退出行为对齐', () => {
  it('线路说明写「自动 / Go / Ollama」，退出说明明确指「旧会话」', () => {
    const root = createRoot(container)
    cleanups.push(() => act(() => root.unmount()))
    act(() => { root.render(<SettingsInfo />) })
    const routeText = visibleText(container.querySelector('[data-sfl="guide-route"]')!)
    const exitText = visibleText(container.querySelector('[data-sfl="guide-exit"]')!)
    expect(routeText).toContain('自动 / Go / Ollama')
    expect(routeText).not.toContain('OpenCode Go / Ollama Cloud')
    expect(exitText).toContain('DSH 不会自动换回旧会话的模型')
  })
})
