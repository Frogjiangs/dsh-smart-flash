// @vitest-environment jsdom
/**
 * 0.2.25 batch (panel) TDD regression tests:
 * 1. A healthy Go row writes no reset time; an exhausted account says 「已用完 · 约 HH:MM 恢复」 and keeps its own deadline.
 * 2. Top-bar 「另有 N 路可用」 excludes unapproved/unusable PAYG routes.
 * 3. Single-key accounts in 线路详情 print their name once (LOOK #9) and never write 「可用 0/2」 (LOOK #5).
 * 4. Composer trigger never folds to icon-only while waiting, and stays legible at 360px without crowding Send.
 * 5. PAYG worst-case estimated spend is tracked read-only (estimatedUsd) without altering billing/cap rules and shown on panel + manage page.
 * 6. Default model hint (already in 0.2.24) verified for resolved/unresolved/Smart-Flash defaults.
 * LOOK #1 (上次回答), #4 (no 「本会话还没有发过消息」 while waiting), #6 (scroll hint when overflowing),
 * #7 (no 3x concurrency repetition on manage page), #8 (no duplicate 403/401 sentence across card & callout),
 * #12 (「下一次请求起生效」 instead of 「下一句」).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import type { LiveAccountMeter, LiveMeter, LiveRoute } from '../../../subscription/contracts.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import {clock,recoverTime,untilReset} from '../../../subscription/client-live.tsx'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { T0, cleanups, click, defaultPlan, iso, makeView, mountDock, setViewport, statusesOf, tick, visibleText } from './fixture.tsx'
import {diagnoseRouteMeter,statusLine} from './served.ts'

const HOUR = 3_600_000
const MIN = 60_000

const goMeter = (rolling: number, weekly: number, monthly: number, resetMs = 2 * HOUR, status = 'ok', eligible = true): LiveMeter => ({
  eligible,
  checkedAt: T0 - 5_000,
  windows: [
    { key: 'rolling', percent: rolling, resetsAt: iso(T0 + resetMs), status },
    { key: 'weekly', percent: weekly, resetsAt: iso(T0 + 3 * 86_400_000), status: 'ok' },
    { key: 'monthly', percent: monthly, resetsAt: iso(T0 + 18 * 86_400_000), status: 'ok' },
  ],
})

const multiGoPlan = (): EndpointPlan => ({
  revision: 4,
  groups: [
    { id: 'go-main', route: 'go', label: 'Go 主号', limit: 2 },
    { id: 'go-2', route: 'go', label: 'Go 备用号', limit: 2 },
    { id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', limit: 3 },
    { id: 'official-main', route: 'official', label: '官方占位', limit: 1 },
  ],
  endpoints: [
    { id: 'go-1', label: 'Go 主号', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
    { id: 'go-2-1', label: 'Go 备用号', route: 'go', group: 'go-2', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
    { id: 'ollama-1', label: 'Ollama Cloud', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
    { id: 'official-1', label: '官方占位', route: 'official', group: 'official-main', limit: 1, enabled: false },
  ],
})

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

describe('b25-panel · 1) 用完的号写「约 HH:MM 恢复」，健康号不再写重置时间', () => {
  it('untilReset writes HH:MM 重置 when healthy; the healthy row writes no reset time and the exhausted account says 约 HH:MM 恢复', async () => {
    const resetAt = T0 + 42 * MIN
    const hm = clock(resetAt)!
    expect(untilReset(iso(resetAt), T0)).toBe(`${hm} 重置`)

    // Single-account healthy Go: the row shows its three numbers and no reset time.
    const singleView = makeView({
      meters: {
        go: goMeter(37, 15, 5, 42 * MIN),
        ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 30, allowanceUsd: 50 },
      },
    })
    const d1 = await mountDock(container, singleView)
    await click(d1.trigger())
    const goLine1 = visibleText(d1.panel()!.querySelector('[data-sfl-line="go"]')!)
    expect(goLine1).toContain('63%')
    expect(goLine1).not.toContain(`${hm} 重置`)
    expect(goLine1).not.toContain(`约 ${hm} 恢复`)
    d1.unmount()

    // Multi-account Go: go-main at 100% (full -> 约 HH:MM 恢复), go-2 at 82% used (18% left -> 快用完 · HH:MM 重置, not 恢复)
    const plan = multiGoPlan()
    const fullAt = T0 + 95 * MIN
    const accounts: LiveAccountMeter[] = [
      { route: 'go', group: 'go-main', label: 'Go 主号', meter: goMeter(100, 45, 20, 95 * MIN, 'ok', false), limit: 2, limitSource: 'default', inFlight: 0, usable: false },
      { route: 'go', group: 'go-2', label: 'Go 备用号', meter: goMeter(82, 55, 30, 42 * MIN, 'ok', true), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
    ]
    const multiView = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      accounts,
      meters: { go: accounts[1]!.meter!, ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 30, allowanceUsd: 50 } },
    })
    const d2 = await mountDock(container, multiView)
    await click(d2.trigger())
    const mainRow = d2.panel()!.querySelector('[data-sfl-account="go-main"]')!
    const backupRow = d2.panel()!.querySelector('[data-sfl-account="go-2"]')!
    expect(mainRow.querySelector('[data-sfl="account-word"]')?.textContent).toContain('额度用完')
    expect(mainRow.querySelector('[data-sfl="account-word"]')?.textContent).toContain(recoverTime(fullAt, T0)!)
    expect(backupRow.querySelector('[data-sfl="account-word"]')?.textContent).toContain(`${hm} 重置`)
    expect(backupRow.querySelector('[data-sfl="account-word"]')?.textContent).not.toContain('恢复')
  })
})

describe('b25-panel · 2) 顶栏「另有 N 路可用」不把未同意按量线路算进去', () => {
  it('excludes unapproved PAYG routes from 另有 N 路可用 while still counting genuinely usable routes', () => {
    const base = defaultPlan()
    const planWithUnapprovedPayg: EndpointPlan = {
      ...base,
      groups: [...base.groups, { id: 'ds-main', route: 'deepseek-api', label: 'DeepSeek 官方 API', limit: 4 }],
      endpoints: [
        ...base.endpoints,
        { id: 'ds-1', label: 'DeepSeek 官方 API', route: 'deepseek-api', group: 'ds-main', limit: 4, enabled: true, providerRef: 'deepseek', paidApproved: false },
      ],
    }
    const vUnapproved = makeView({
      endpointPlan: planWithUnapprovedPayg,
      endpoints: statusesOf(planWithUnapprovedPayg),
      channels: [
        { id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default' },
        { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
        { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', billing: 'payg', quota: 'deepseek', enabled: false, autoEnrolled: false, paidApproved: false, limit: 4, limitSource: 'default' },
      ],
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: '额度查询超时' },
        ollama: { eligible: false, checkedAt: 0, reason: 'PROVIDER_NOT_CONFIGURED' },
        'deepseek-api': { eligible: true, checkedAt: 0, quotaUnknown: true },
      },
    })
    // The Host says the unapproved deepseek-api is off, so statusLine must NOT say 「另有 1 路可用」.
    const diagsForced: Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>> = {
      go: diagnoseRouteMeter(vUnapproved, 'go', T0),
      ollama: diagnoseRouteMeter(vUnapproved, 'ollama', T0),
      'deepseek-api': diagnoseRouteMeter(vUnapproved, 'deepseek-api', T0),
    }
    const lineForced = statusLine({ view: vUnapproved, diags: diagsForced, error: '', viewAt: T0, refreshing: false, failure: null, switching: false, now: T0 })
    expect(lineForced.text).not.toContain('另有')
    expect(lineForced.text).toContain('待更新 · 没读到用量，会自动再查')

    // diagnoseRouteMeter itself also refuses to mark unapproved PAYG as ready.
    expect(diagnoseRouteMeter(vUnapproved, 'deepseek-api', T0).state).toBe('disabled')

    // 401 fault on Go + unapproved PAYG must NOT append 「· 另有 1 路可用」.
    const vAuthFault = { ...vUnapproved, meters: { ...vUnapproved.meters, go: { eligible: false, checkedAt: T0 - 5_000, reason: 'INVALID_CREDENTIAL' } } }
    const diagsFault: Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>> = {
      ...diagsForced,
      go: diagnoseRouteMeter(vAuthFault, 'go', T0),
    }
    const lineFault = statusLine({ view: vAuthFault, diags: diagsFault, error: '', viewAt: T0, refreshing: false, failure: null, switching: false, now: T0 })
    expect(lineFault.text).toContain('Go 密钥无效')
    expect(lineFault.text).not.toContain('另有')

    // Approved + enabled + budgeted PAYG route IS genuinely usable and counts as 另有 1 路可用.
    const planApproved: EndpointPlan = {
      ...base,
      groups: [...base.groups, { id: 'ds-main', route: 'deepseek-api', label: 'DeepSeek 官方 API', limit: 4 }],
      endpoints: [
        ...base.endpoints,
        { id: 'ds-1', label: 'DeepSeek 官方 API', route: 'deepseek-api', group: 'ds-main', limit: 4, enabled: true, providerRef: 'deepseek', paidApproved: true },
      ],
    }
    const vApproved = makeView({
      endpointPlan: planApproved,
      endpoints: statusesOf(planApproved),
      channels: [
        { id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default' },
        { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
        { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', billing: 'payg', quota: 'deepseek', enabled: true, autoEnrolled: false, paidApproved: true, limit: 4, limitSource: 'default' },
      ],
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'INVALID_CREDENTIAL' },
        ollama: { eligible: false, checkedAt: 0, reason: 'PROVIDER_NOT_CONFIGURED' },
        'deepseek-api': { eligible: true, checkedAt: 0, quotaUnknown: true },
      },
    })
    const diagsOk: Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>> = {
      go: diagnoseRouteMeter(vApproved, 'go', T0),
      ollama: diagnoseRouteMeter(vApproved, 'ollama', T0),
      'deepseek-api': diagnoseRouteMeter(vApproved, 'deepseek-api', T0),
    }
    const lineOk = statusLine({ view: vApproved, diags: diagsOk, error: '', viewAt: T0, refreshing: false, failure: null, switching: false, now: T0 })
    expect(lineOk.text).toContain('另有 1 条线路可用')
  })
})

describe('b25-panel · 3 & LOOK #5/#9) 线路详情单钥匙账号名只印一遍，不写「可用 0/2」', () => {
  it('renders single-key account name once and separates 在跑 0/2 from green 可用 tag', async () => {
    const plan = multiGoPlan()
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      meters: {
        go: goMeter(30, 20, 10),
        ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 30, allowanceUsd: 50 },
      },
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const topo = d.panel()!.querySelector('[data-sfl="topology"]')!
    const goMainGroup = topo.querySelector('[data-sfl-group="go-main"]')!
    expect((goMainGroup.textContent?.match(/Go 主号/g) ?? []).length).toBe(1)
    expect(goMainGroup.textContent).toContain('在跑 0/2')
    expect(goMainGroup.textContent).not.toContain('可用 0/2')
    const tag = goMainGroup.querySelector('.sfl-tag')!
    expect(tag.textContent).toBe('可用')
    expect(tag.getAttribute('data-tone')).toBe('ok')
  })
})

describe('b25-panel · 4) 等额度时输入栏闪电按钮不折叠，窄窗 360 仍看得到等额度', () => {
  it('never sets data-sfl-fold=true while waiting (uses compact waiting mode) and CSS keeps waiting text visible at <=640px', async () => {
    const row = container
    const left = document.createElement('div')
    const native = document.createElement('div')
    row.append(left, native)
    let rowWidth = 420
    const trigger = () => row.querySelector<HTMLElement>('[data-sfl="trigger"]')
    const entryWidth = () => trigger()?.dataset.sflFold === 'true' ? 37 : trigger()?.dataset.sflWaitCompact === 'true' ? 104 : 165
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this === row ? rowWidth : this === left ? 180 : this === native ? (row.hasAttribute('data-model-compact') ? 32 : 210)
        : this === trigger() || this.contains(trigger()) ? entryWidth() : 0
      return { width, height: 28, top: 0, left: 0, right: width, bottom: 28, x: 0, y: 0, toJSON() {} } as DOMRect
    })
    const original = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation(((el: Element) => el === row
      ? { containerType: 'inline-size', paddingLeft: '8px', paddingRight: '8px', columnGap: '10px' } : original(el)) as typeof window.getComputedStyle)
    const sizes: (() => void)[] = []
    ;(window as { ResizeObserver?: unknown }).ResizeObserver = class {
      constructor(cb: () => void) { sizes.push(cb) }
      observe() {} disconnect() {}
    }
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => { queueMicrotask(() => cb(0)); return 1 })
    const resize = async (width: number) => { rowWidth = width; await act(async () => { for (const cb of sizes) cb(); await tick() }) }

    const until = T0 + 20 * MIN
    const vWait = makeView({
      meters: {
        go: goMeter(100, 40, 20, 20 * MIN, 'ok', false),
        ollama: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0, allowanceUsd: 50 },
      },
      projection: {
        waiting: { reason: 'quota_reset', route: 'go', since: T0 - 15_000, until },
      },
    })
    const d = await mountDock(container, vWait)
    await resize(480)
    // Must NOT collapse to icon-only while waiting!
    expect(d.trigger().dataset.sflFold).toBeUndefined()
    expect(d.trigger().dataset.sflWaitCompact).toBe('true')
    expect(d.trigger().querySelector('.sfl-trigger-text')?.textContent).toBe(`等 ${clock(until)}`)

    // Even when flex shrinks the dock inside a wide row (needed <= available) and clips .sfl-trigger-text, compact wait mode activates.
    const txtEl = d.trigger().querySelector<HTMLElement>('.sfl-trigger-text')!
    Object.defineProperty(txtEl, 'scrollWidth', { configurable: true, value: 140 })
    Object.defineProperty(txtEl, 'clientWidth', { configurable: true, value: 80 })
    await resize(900)
    expect(d.trigger().dataset.sflFold).toBeUndefined()
    expect(d.trigger().dataset.sflWaitCompact).toBe('true')
    delete (window as { ResizeObserver?: unknown }).ResizeObserver

    const css = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8')
    expect(css).toContain('.sfl-trigger[data-sfl-waiting][data-sfl-wait-compact=true]')
    expect(css).toContain('.sfl-trigger[data-sfl-waiting] .sfl-trigger-text{display:inline}')
  })
})

describe('b25-panel · LOOK #1 / #4 / #6 / #7 / #8 / #11', () => {
  it('LOOK #1: labels last main reply as 「上次回答」 so newer auxiliary title receipts do not look contradictory', async () => {
    const v = makeView({
      receipts: [
        { route: 'go', endpointId: 'go-1', label: 'Go 主号', provider: 'opencode-go', state: 'ok', at: T0 - 1_000, input: 1240, output: 380, auxiliary: true, purpose: 'title' } as never,
        { route: 'go', endpointId: 'go-1', label: 'Go 主号', provider: 'opencode-go', state: 'ok', at: T0 - 6_000, input: 18420, output: 1120 },
      ],
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const lastUsed = d.panel()!.querySelector('[data-sfl="last-used"]')?.textContent ?? ''
    expect(lastUsed).toContain('上次回答')
    expect(lastUsed).toContain('输入 18,420 · 输出 1,120')
  })

  it('LOOK #4: hides 「本会话还没有发过消息」 while waiting on a first message', async () => {
    const v = makeView({
      receipts: [],
      projection: {
        waiting: { reason: 'quota_reset', route: 'go', since: T0 - 20_000, until: T0 + 2 * HOUR },
      },
    })
    const d = await mountDock(container, v)
    expect(d.trigger().getAttribute('aria-label')).not.toContain('本会话还没发消息')
    await click(d.trigger())
    // 0.4.30: the wait is said once, beside the line buttons; 本会话 says only that there is no record yet.
    expect(d.panel()!.querySelector('[data-sfl="pick-section"]')!.textContent).toContain('OpenCode Go 额度用完，约 ')
    const facts = d.panel()!.querySelector('[data-sfl="session-facts"]')!
    expect(facts.textContent).not.toContain('额度用完')
    expect(facts.querySelector('[data-sfl="last-used"]')!.textContent).toBe('还没有请求记录')
    expect(facts.textContent).not.toContain('还没有发过消息')
  })

  it('LOOK #6: shows a clickable ↓ scroll hint in the header when panel body overflows, and hides it at bottom', async () => {
    const d = await mountDock(container, makeView())
    await click(d.trigger())
    const body = d.panel()!.querySelector<HTMLElement>('[data-sfl="body"]')!
    let top = 0
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 640 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 320 })
    Object.defineProperty(body, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v } })
    await act(async () => {
      body.dispatchEvent(new Event('scroll'))
      await tick()
    })
    const hint = d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="scroll-hint"]')
    expect(hint).not.toBeNull()
    expect(hint!.textContent).toBe('↓')
    expect(hint!.getAttribute('aria-label')).toBe('向下滚动查看更多')
    top = 320
    await act(async () => {
      body.dispatchEvent(new Event('scroll'))
      await tick()
    })
    expect(d.panel()!.querySelector('[data-sfl="scroll-hint"]')).toBeNull()
  })

  it('LOOK #7: manage page single-key card avoids 3x concurrency repetition and unified wording', async () => {
    const plan = defaultPlan()
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, { 'go-1': { inFlight: 1, groupInFlight: 1, state: 'ready' } }),
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 主号', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 1 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      ],
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const goGroup = d.panel()!.querySelector('[data-sfl-group-edit="go-main"]')!
    expect(goGroup.textContent).not.toContain('正在跑')
    expect(goGroup.textContent).toContain('在跑 1/2')
    const limitSource = d.panel()!.querySelector('[data-sfl-group-limit="go-main"] [data-sfl="limit-source"]')!
    expect(limitSource.textContent).toBe('来源：默认值')
  })

  it('LOOK #8: single configured Go 403/401 in auto mode does not repeat the error sentence in both Go card and callout', async () => {
    const v = makeView({
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: '无权查询额度，请确认账号已开通对应订阅' },
        ollama: { eligible: false, checkedAt: 0, reason: 'PROVIDER_NOT_CONFIGURED' },
      },
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    const text = visibleText(p)
    expect(text.split('请确认这个账号开通了订阅')).toHaveLength(2)
    expect(p.querySelector('[data-sfl="actionable-issue"]')?.textContent).toContain('OpenCode Go 没权限')
    expect(p.querySelector('[data-sfl="actionable-issue"]')?.textContent).toContain('请确认这个账号开通了订阅')
    expect(p.querySelector('[data-sfl="actionable-issue"] [data-sfl="issue-settings"]')?.textContent).toBe('去设置')
  })
})

describe('b25-panel · 6) 默认模型提示核对（0.2.24 已有）', () => {
  it('shows hint when defaultModel is not smart-flash-live and hides when it is', async () => {
    const d1 = await mountDock(container, makeView({ defaultModel: { provider: 'deepseek', model: 'deepseek-chat' } }))
    await click(d1.trigger())
    expect(d1.panel()!.querySelector('[data-sfl="default-model-hint"]')?.textContent).toContain('新会话和自动化任务')
    d1.unmount()

    const d2 = await mountDock(container, makeView({ defaultModel: { provider: LIVE_PROVIDER, model: LIVE_MODEL } }))
    await click(d2.trigger())
    expect(d2.panel()!.querySelector('[data-sfl="default-model-hint"]')).toBeNull()
  })
})
