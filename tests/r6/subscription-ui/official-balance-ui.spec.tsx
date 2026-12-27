// @vitest-environment jsdom
/**
 * 0.2.25 · DeepSeek 官方余额界面守卫用例：
 * 1. 「管理线路和账号」中，「DeepSeek 官方余额」与 OpenCode Go、Ollama Cloud 并排：开关（默认关）、最多同时几路（默认 4 且可调）、在跑几路、状态。
 * 2. 未在 DSH 配官方供应商时写明去 DSH「设置 → 模型」配置；打开开关就是同意（无确认弹窗、无单价、无月上限、无账本）。
 * 3. 第三方非订阅供应商（OpenRouter / 未知中转）不显示。
 * 4. 在跑 / 最近请求 / 输入栏按钮走官方时清楚标出；有余额时显示余额，查不到时不显示；402 停用时显示「官方余额不足」。
 */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { T0, cleanups, click, defaultPlan, iso, makeView, mountDock, setViewport, statusesOf, tick } from './fixture.tsx'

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

const typeVal = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function makeOfficialView(opts: {
  enabled?: boolean
  configured?: boolean
  inFlight?: number
  balanceCny?: number
  insufficient?: boolean
  pick?: string
} = {}): LiveViewExt {
  const enabled = opts.enabled ?? false
  const configured = opts.configured ?? true
  const inFlight = opts.inFlight ?? 0
  const base = defaultPlan()
  const endpointPlan: EndpointPlan = {
    ...base,
    groups: [...base.groups, { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4 }],
    endpoints: [
      ...base.endpoints,
      { id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'deepseek-api-main', limit: 4, enabled, ...(enabled ? { paidApproved: true } : {}), providerRef: 'deepseek' },
    ],
  }
  const dsStatus = opts.insufficient
    ? { state: 'disabled' as const, checkState: 'off' as const, reason: '官方余额不足' }
    : !enabled
    ? { state: 'disabled' as const, checkState: 'off' as const, reason: '接入点已停用' }
    : !configured
    ? { state: 'cooldown' as const, checkState: 'fail' as const, reason: 'PROVIDER_NOT_CONFIGURED' }
    : { state: 'ready' as const, checkState: 'ok' as const, inFlight, groupInFlight: inFlight }
  return makeView({
    endpointPlan,
    endpoints: statusesOf(endpointPlan, { 'deepseek-api-1': dsStatus }),
    pick: opts.pick ?? 'auto',
    providers: [
      { id: 'opencode-go', name: 'OpenCode Go', route: 'go' },
      { id: 'ollama-cloud', name: 'Ollama Cloud', route: 'ollama' },
      ...(configured ? [{ id: 'deepseek', name: 'DeepSeek 官方余额', route: 'deepseek-api' }] : []),
    ],
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4, limitSource: 'default', limitMode: 'fixed', inFlight },
    ],
    channels: [
      { id: 'go', name: 'OpenCode Go', shortName: 'Go', defaultProvider: 'opencode-go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default' },
      { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', defaultProvider: 'ollama-cloud', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
      { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', defaultProvider: 'deepseek', billing: 'payg', quota: 'deepseek', enabled, autoEnrolled: false, limit: 4, limitSource: 'default' },
    ],
    meters: {
      go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 20, resetsAt: iso(T0 + 3_600_000), status: 'ok' }] },
      ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 },
      ...(opts.insufficient
        ? { 'deepseek-api': { eligible: false, checkedAt: T0 - 2_000, reason: '官方余额不足', balanceCny: 0 } }
        : enabled
        ? { 'deepseek-api': { eligible: true, checkedAt: T0 - 5_000, ...(opts.balanceCny !== undefined ? { balanceCny: opts.balanceCny } : { quotaUnknown: true }) } }
        : {}),
    },
    ...(inFlight > 0 ? {
      projection: {
        active: { route: 'deepseek-api', endpointId: 'deepseek-api-1', provider: 'deepseek', model: 'deepseek-flash', admittedAt: T0 - 1_000 },
      },
      receipts: [{ route: 'deepseek-api', endpointId: 'deepseek-api-1', label: 'DeepSeek 官方余额', provider: 'deepseek', state: 'pending', at: T0 - 1_000 }],
    } : {}),
  })
}

describe('官方余额 · 管理页与主面板 UI 守卫', () => {
  it('管理页并排显示 DeepSeek 官方余额：开关默认关、最多同时 4 路可调、无确认弹窗/单价/月上限；未配时提示去哪里配', async () => {
    const d = await mountDock(container, makeOfficialView({ enabled: false, configured: false }))
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    const dsBlock = p.querySelector<HTMLElement>('[data-sfl-parent="deepseek-api"]')
    expect(dsBlock).not.toBeNull()
    expect(dsBlock!.textContent).toContain('DeepSeek 官方余额')
    expect(dsBlock!.textContent).toContain('设置 → 模型')
    // DSH's own DeepSeek sign-in now backs this line; either sign in or add a DeepSeek API Key (ID is deepseek).
    expect(dsBlock!.textContent).toContain('请在 DSH 左下角「更多 → 登录」登录 DeepSeek，或到「设置 → 模型」添加 DeepSeek API 密钥。')
    expect(dsBlock!.textContent!.split('请在 DSH 左下角「更多 → 登录」登录'),'同一句只说一遍').toHaveLength(2)

    // Switch default OFF, editable concurrency limit default 4, zero payg confirm / price / monthly cap!
    const sw = dsBlock!.querySelector<HTMLButtonElement>('button[role="switch"]')!
    expect(sw.getAttribute('aria-checked')).toBe('false')
    const limitInput = dsBlock!.querySelector<HTMLInputElement>('input[data-sfl-field$=":limit"]')!
    expect(limitInput.value).toBe('4')

    expect(p.querySelector('[data-sfl="payg-confirm"]')).toBeNull()
    expect(p.querySelector('[data-sfl="payg-cap"]')).toBeNull()
    expect(p.querySelector('[data-sfl="payg-price"]')).toBeNull()
    expect(p.textContent).not.toContain('本月上限')
    expect(p.textContent).not.toContain('每百万 token')
    d.unmount()

    // Configured: flipping the switch ON saves at once (D34), that switch alone; the limit is stored on its own. No confirmation modal.
    const d2 = await mountDock(container, makeOfficialView({ enabled: false, configured: true }))
    await click(d2.trigger())
    await click(d2.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p2 = d2.panel()!
    const ds2 = p2.querySelector<HTMLElement>('[data-sfl-parent="deepseek-api"]')!
    await click(ds2.querySelector<HTMLButtonElement>('button[role="switch"]')!)
    expect(p2.querySelector('[data-sfl="payg-confirm"]')).toBeNull()
    const toggles = d2.sent.filter(c => c.kind === 'setOfficial')
    expect(toggles).toEqual([{ kind: 'setOfficial', on: true, id: 'deepseek-api-1', provider: 'deepseek' }])
    const limit = ds2.querySelector<HTMLInputElement>('input[data-sfl-field$=":limit"]')!
    act(() => limit.focus())
    await typeVal(limit, '6')
    await act(async () => { limit.blur(); await tick() })
    expect(d2.sent.filter(c => c.kind === 'changePlan')).toEqual([{ kind: 'changePlan', change: { group: 'deepseek-api-main', set: { limit: 6 } } }])
    const { endpoints, groups } = d2.current().endpointPlan
    expect(endpoints.find(e => e.route === 'deepseek-api')).toMatchObject({ enabled: true, limit: 6 })
    expect(groups.find(g => g.route === 'deepseek-api')).toMatchObject({ limit: 6 })
  })

  it('走官方时输入栏按钮、在跑与最近请求清晰可见；有余额时显示余额，查不到时不显示；402 显示官方余额不足', async () => {
    const d = await mountDock(container, makeOfficialView({ enabled: true, inFlight: 1, balanceCny: 86.2 }))
    // Trigger visibly shows official indicator when running on official.
    expect(d.trigger().textContent).toContain('官方')
    await click(d.trigger())
    const p = d.panel()!
    expect(p.querySelector('[data-sfl="official-text"]')?.textContent).toContain('¥86.20')
    expect(p.querySelector('[data-sfl="in-flight"]')?.textContent).toContain('DeepSeek 官方余额')
    expect(p.querySelector('[data-sfl="receipts"]')?.textContent).toContain('DeepSeek 官方余额')
    d.unmount()

    // Balance unavailable -> no fake balance / no ¥ or $ amount shown in the official balance row.
    const dNoBal = await mountDock(container, makeOfficialView({ enabled: true }))
    await click(dNoBal.trigger())
    const officialText = dNoBal.panel()!.querySelector('[data-sfl="official-text"]')!
    expect(officialText.textContent).not.toContain('¥')
    expect(officialText.textContent).not.toContain('$')
    dNoBal.unmount()

    // 402 insufficient balance -> the official row says 余额不足 with bad tone.
    const d402 = await mountDock(container, makeOfficialView({ enabled: false, insufficient: true }))
    await click(d402.trigger())
    const officialText402 = d402.panel()!.querySelector('[data-sfl="official-text"]')!
    expect(officialText402.textContent).toContain('余额不足')
    expect(officialText402.getAttribute('data-tone')).toBe('bad')
  })
})
