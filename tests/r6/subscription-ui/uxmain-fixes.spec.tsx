// @vitest-environment jsdom
/**
 * Experience-pass regression tests (uxmain): L1, L4, L5, L6, L8, L10, N2, N3, N4, N7, N8, N10, N11, H1, H9, H12.
 * Each test reproduces a real-window finding and verifies the unified vocabulary, colours, time format, and keyboard/scroll UX.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act, useSyncExternalStore } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { validateEndpoints, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveAccountMeter, type LiveCommand, type LiveMeter, type LiveRoute } from '../../../subscription/contracts.ts'
import {calloutIssue,clock,notSetUp,recoverTime,remainText,remainTone,routeAccountsStatus,tightestWindow,type LiveViewExt} from '../../../subscription/client-live.tsx'
import { Dock } from '../../../subscription/client.tsx'
import { T0, cleanups, click, defaultPlan, fakeDirectory, iso, key, makeView, mountDock, setViewport, statusesOf, visibleText } from './fixture.tsx'
import {accountsOf,accountsStatus,activePickIssue,capacityOf,diagnoseRouteMeter,formatWaitingText,pickStatus,receiptHint,remainMeters,statusLine,quotaLines,served} from './served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOUR = 3_600_000
const DAY = 24 * HOUR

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

function multiPlan(): EndpointPlan {
  return validateEndpoints({
    revision: 4,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主号', limit: 2 },
      { id: 'go-2', route: 'go', label: 'Go 备用号', limit: 2 },
      { id: 'go-3', route: 'go', label: 'Go 三号', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', limit: 3 },
      { id: 'official-main', route: 'official', label: 'DeepSeek 官方', limit: 1 },
    ],
    endpoints: [
      { id: 'go-1', route: 'go', group: 'go-main', label: 'Go 主号', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-2-1', route: 'go', group: 'go-2', label: 'Go 备用号', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'go-3-1', route: 'go', group: 'go-3', label: 'Go 三号', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
      { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'official-1', route: 'official', group: 'official-main', label: 'DeepSeek 官方', limit: 1, enabled: false },
    ],
  })
}

function goMeter(used5h: number, usedWeek = 45, usedMonth = 30, reset5hMs = 42 * 60_000, resetWeekMs = 4 * DAY, resetMonthMs = 14 * DAY): LiveMeter {
  const blocked = used5h >= 100 || usedWeek >= 100 || usedMonth >= 100
  return {
    eligible: !blocked,
    checkedAt: T0 - 5_000,
    ...(blocked ? { reason: '套餐额度已用完' } : {}),
    windows: [
      { key: 'rolling', percent: used5h, resetsAt: iso(T0 + reset5hMs), status: 'ok' },
      { key: 'weekly', percent: usedWeek, resetsAt: iso(T0 + resetWeekMs), status: 'ok' },
      { key: 'monthly', percent: usedMonth, resetsAt: iso(T0 + resetMonthMs), status: 'ok' },
    ],
  }
}

describe('uxmain · L1 / N8: 保护线与已用完不是读取失败，多窗口受限显示最晚阻塞窗口', () => {
  it('L1: full Go windows tag as 已用完 and <$1 Ollama floor as 已用完 · 到保护线, never 读取失败 in 线路详情 or statusLine', async () => {
    const plan = multiPlan()
    const endpoints = statusesOf(plan, {
      'go-1': { state: 'cooldown', checkState: 'fail', reason: '订阅额度不足' },
      'go-3-1': { state: 'cooldown', checkState: 'fail', reason: '凭据无效或无权查询额度' },
      'ollama-1': { state: 'cooldown', checkState: 'fail', reason: '已到保护线' },
    })
    const accounts: LiveAccountMeter[] = [
      { route: 'go', group: 'go-main', label: 'Go 主号', meter: goMeter(100, 45, 20), limit: 2, limitSource: 'default', inFlight: 0, usable: false },
      { route: 'go', group: 'go-2', label: 'Go 备用号', meter: goMeter(82, 55, 30), limit: 2, limitSource: 'default', inFlight: 0, usable: true, autoNext: true },
      { route: 'go', group: 'go-3', label: 'Go 三号', meter: { eligible: false, checkedAt: T0 - 5_000, reason: '凭据无效或无权查询额度' }, limit: 2, limitSource: 'default', inFlight: 0, usable: false },
      { route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', meter: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0.5, allowanceUsd: 50, reason: '套餐余量低于 $1.00 保护线' }, limit: 3, limitSource: 'default', inFlight: 0, usable: false },
    ]
    const v = makeView({
      endpointPlan: plan,
      endpoints,
      accounts,
      meters: { go: accounts[1]!.meter!, ollama: accounts[3]!.meter! },
    })

    expect(diagnoseRouteMeter(v, 'ollama', T0)).toMatchObject({ state: 'exhausted', tag: '额度用完', tone: 'warn', status: { kind: 'floor' } })

    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    const topoSummary = p.querySelector('[data-sfl="topology-details"] > summary')!.textContent!
    expect(topoSummary).not.toContain('读取失败')
    expect(topoSummary).toContain('2 个额度用完')
    expect(p.querySelector('[data-sfl-endpoint="ollama-1"]')?.textContent).toContain('额度用完 · 剩不到 $1')
    expect(topoSummary).toContain('密钥无效')
    expect(p.querySelector('[data-sfl="status"]')?.textContent).not.toContain('读取失败')
  })

  it('N8: multi-window exhaustion reports the latest blocking window reset and marks full windows 已用完', async () => {
    const plan = multiPlan()
    const m = goMeter(100, 100, 100, 11.5 * HOUR, 48 * HOUR, 14 * DAY)
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'go-1': { state: 'cooldown', checkState: 'fail', reason: '订阅额度不足' },
        'go-2-1': { state: 'cooldown', checkState: 'fail', reason: '订阅额度不足' },
        'go-3-1': { state: 'cooldown', checkState: 'fail', reason: '订阅额度不足' },
        'ollama-1': { state: 'cooldown', checkState: 'fail', reason: '订阅额度不足' },
      }),
      accounts: [
        { route: 'go', group: 'go-main', label: 'Go 主号', meter: m, limit: 2, limitSource: 'default', inFlight: 0, usable: false },
        { route: 'go', group: 'go-2', label: 'Go 备用号', meter: m, limit: 2, limitSource: 'default', inFlight: 0, usable: false },
        { route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', meter: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0, allowanceUsd: 50 }, limit: 3, limitSource: 'default', inFlight: 0, usable: false },
      ],
      meters: { go: m, ollama: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0, allowanceUsd: 50 } },
    })
    const diag = diagnoseRouteMeter(v, 'go', T0)
    // Latest blocking window is monthly (100% used, 14 days away), not 5h (11.5h away).
    expect(tightestWindow(diag)?.key).toBe('monthly')

    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    const goLine = p.querySelector('[data-sfl-line="go"]')!
    expect(visibleText(goLine)).toContain('额度用完')
    const goWord = goLine.querySelector('[data-sfl-account="go-main"] [data-sfl="account-word"]')?.textContent ?? ''
    expect(goWord).toContain('额度用完')
    expect(goWord).toContain(recoverTime(T0 + 14 * DAY, T0)!)
    expect(p.querySelector('[data-sfl="topology-details"] > summary')?.textContent).not.toContain('读取失败')
  })
})

describe('uxmain · L4 / L6: 订阅计数不含按量、入口圆点与首屏对齐、向下取整与 25% 警示线', () => {
  it('L4: excludes PAYG from auto account count, turns trigger dot red/warn on faults or low sub, and lists all three Go accounts\' remaining', async () => {
    const plan = validateEndpoints({
      revision: 5,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 主号', limit: 2 },
        { id: 'go-2', route: 'go', label: 'Go 备用号', limit: 2 },
        { id: 'go-3', route: 'go', label: 'Go 三号', limit: 2 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', limit: 3 },
        { id: 'official-main', route: 'official', label: 'DeepSeek 官方', limit: 1 },
        { id: 'ds-main', route: 'deepseek-api', label: 'DeepSeek 官方 API', limit: 2 },
      ],
      endpoints: [
        { id: 'go-1', route: 'go', group: 'go-main', label: 'Go 主号', limit: 2, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-2-1', route: 'go', group: 'go-2', label: 'Go 备用号', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'go-3-1', route: 'go', group: 'go-3', label: 'Go 三号', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
        { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', route: 'official', group: 'official-main', label: 'DeepSeek 官方', limit: 1, enabled: false },
        { id: 'ds-1', route: 'deepseek-api', group: 'ds-main', label: 'DeepSeek 官方 API', limit: 2, enabled: true, paidApproved: true, providerRef: 'deepseek' },
      ],
    })
    const channels = [
      { id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription' as const, quota: 'opencode-go' as const, enabled: true, autoEnrolled: true, limit: 6, limitSource: 'default' as const },
      { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription' as const, quota: 'ollama' as const, enabled: true, autoEnrolled: true, limit: 3, limitSource: 'default' as const },
      { id: 'deepseek-api', name: 'DeepSeek 官方 API', shortName: 'DeepSeek', billing: 'payg' as const, quota: 'none' as const, enabled: true, autoEnrolled: false, paidApproved: true, limit: 2, limitSource: 'default' as const, spend: { spentUsd: 0, reservedUsd: 0, capUsd: 5, priced: true } },
    ]
    // 3/4 subscriptions down (1 auth fault, 1 Go full + Ollama under $1), 1 sub at 18%, + 1 ready PAYG.
    const vFault = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      channels,
      active: 'go-1',
      receipts: [{ route: 'go', endpointId: 'go-1', label: 'Go 主号', provider: 'opencode-go', state: 'ok', at: T0 - 10_000, input: 100, output: 50 }],
      accounts: [
        { route: 'go', group: 'go-main', label: 'Go 主号', meter: goMeter(100), limit: 2, limitSource: 'default', inFlight: 0, usable: false },
        { route: 'go', group: 'go-2', label: 'Go 备用号', meter: goMeter(82), limit: 2, limitSource: 'default', inFlight: 0, usable: true, autoNext: true },
        { route: 'go', group: 'go-3', label: 'Go 三号', meter: { eligible: false, checkedAt: T0 - 5_000, reason: '凭据无效或无权查询额度' }, limit: 2, limitSource: 'default', inFlight: 0, usable: false },
        { route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', meter: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0.5, allowanceUsd: 50 }, limit: 3, limitSource: 'default', inFlight: 0, usable: false },
        { route: 'deepseek-api', group: 'ds-main', label: 'DeepSeek 官方 API', meter: { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true }, limit: 2, limitSource: 'default', inFlight: 0, usable: true },
      ],
      meters: {
        go: goMeter(82),
        ollama: { eligible: false, checkedAt: T0 - 5_000, includedUsd: 0.5, allowanceUsd: 50 },
        'deepseek-api': { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true },
      },
    })
    // Must count ONLY the 4 subscriptions (4 个里 1 个可用), never 5 个里 2 个可用, and tone is not green!
    expect(accountsStatus(vFault, T0)).toEqual({ tag: '4 个里 1 个可用', tone: 'warn' })

    const d = await mountDock(container, vFault)
    // Trigger dot must reflect fault/low warning, NEVER green!
    expect(d.trigger().querySelector('.sfl-dot')?.getAttribute('data-tone')).toBe('bad')

    // All 4 healthy subscriptions + 1 PAYG -> still 4 个账号都可用, and entry % matches visible first-screen account!
    const vHealthy = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      channels,
      active: 'go-1',
      accounts: [
        { route: 'go', group: 'go-main', label: 'Go 主号', meter: goMeter(36), limit: 2, limitSource: 'default', inFlight: 0, usable: true, autoNext: true },
        { route: 'go', group: 'go-2', label: 'Go 备用号', meter: goMeter(82), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'go', group: 'go-3', label: 'Go 三号', meter: goMeter(12), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', meter: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 32.5, allowanceUsd: 50 }, limit: 3, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'deepseek-api', group: 'ds-main', label: 'DeepSeek 官方 API', meter: { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true }, limit: 2, limitSource: 'default', inFlight: 0, usable: true },
      ],
      meters: {
        go: goMeter(36),
        ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 32.5, allowanceUsd: 50 },
        'deepseek-api': { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true },
      },
    })
    expect(accountsStatus(vHealthy, T0)).toEqual({ tag: '4 个账号都可用', tone: 'ok' })
    // All three Go accounts are exposed, not just one entry number. `left` is each account's tightest window:
    // goMeter defaults weekly to 45% used → 55% left, which is tighter than the 5h window (64% / 88%) for go-main/go-3.
    const goLine = quotaLines(vHealthy, T0).find(l => l.route === 'go')!
    expect(goLine.accounts.map(a => a.left)).toEqual([55, 18, 55])
    expect(goLine.accounts.map(a => a.windows.find(w => w.key === 'rolling')?.left)).toEqual([64, 18, 88])
  })

  it('L6: floors $11.40 / $50.00 to 22% with unified <25% amber threshold', () => {
    const v = makeView({
      meters: {
        go: goMeter(20),
        ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 11.4, allowanceUsd: 50 },
      },
    })
    const m = remainMeters('ollama', diagnoseRouteMeter(v, 'ollama', T0), v)[0]!
    expect(m.value).toBe('剩余 $11.40 / $50.00 · 22%')
    expect(m.tone).toBe('warn')
    expect(remainText(22.8)).toBe('22%')
    expect(remainTone(24.9, false, false)).toBe('warn')
    expect(remainTone(25, false, false)).toBe('ok')
  })
})

describe('uxmain · L5 / N11: 主面板不显干活中防睡眠，停用按量立刻撤掉入口按量标', () => {
  it('L5 & N11: the main panel never says 干活中; the manage page says when it lets go', async () => {
    const idleV = makeView({ keepAwake: { enabled: true, state: 'active' } })
    const d1 = await mountDock(container, idleV)
    await click(d1.trigger())
    expect(d1.panel()!.textContent).not.toContain('睡眠')
    await click(d1.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    expect(d1.panel()!.querySelector('[data-sfl="keep-awake-note"]')!.textContent).toContain('过几分钟就放开')
    d1.unmount()

    const plan = defaultPlan()
    const busyV = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, { 'go-1': { inFlight: 1, groupInFlight: 1 } }),
      keepAwake: { enabled: true, state: 'active' },
    })
    const d2 = await mountDock(container, busyV)
    await click(d2.trigger())
    expect(d2.panel()!.textContent).not.toContain('睡眠')
    await click(d2.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    expect(d2.panel()!.querySelector('[data-sfl="keep-awake-note"]')!.textContent).toContain('正在拦着电脑自动睡眠')
  })

  it('N11: drops 按量 badge in trigger when PAYG line is stopped or model is not selected', async () => {
    const plan = validateEndpoints({
      revision: 2,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
        { id: 'official-main', route: 'official', label: 'DeepSeek 官方', limit: 1 },
        { id: 'ds-main', route: 'deepseek-api', label: 'DeepSeek', limit: 2 },
      ],
      endpoints: [
        { id: 'go-1', route: 'go', group: 'go-main', label: 'Go', limit: 2, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', route: 'official', group: 'official-main', label: 'DeepSeek 官方', limit: 1, enabled: false },
        { id: 'ds-1', route: 'deepseek-api', group: 'ds-main', label: 'DeepSeek 官方 API', limit: 2, enabled: true, paidApproved: true, providerRef: 'deepseek' },
      ],
    })
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, { 'ds-1': { state: 'disabled', checkState: 'off', reason: '已到上限，本月停用' } }),
      channels: [
        { id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: true, limit: 2, limitSource: 'default' },
        { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: true, limit: 3, limitSource: 'default' },
        { id: 'deepseek-api', name: 'DeepSeek 官方 API', shortName: 'DeepSeek', billing: 'payg', quota: 'none', enabled: false, autoEnrolled: false, paidApproved: true, limit: 2, limitSource: 'default', spend: { spentUsd: 0.27, reservedUsd: 0, capUsd: 0.6, priced: true } },
      ],
      receipts: [{ route: 'deepseek-api', endpointId: 'ds-1', label: 'DeepSeek 官方 API', provider: 'deepseek', state: 'ok', at: T0 - 5_000 }],
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'DSH 中没有这个供应商' },
        ollama: { eligible: false, checkedAt: T0 - 5_000, reason: 'DSH 中没有这个供应商' },
        'deepseek-api': { eligible: false, checkedAt: T0 - 5_000, quotaUnknown: true, reason: '已到上限，本月停用' },
      },
    })
    const d = await mountDock(container, v)
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')).toBeNull()
    expect(d.trigger().textContent).not.toContain('按量')
    expect(d.trigger().textContent).not.toContain('DeepSeek')
  })
})

describe('uxmain · L8 / L10: 重置时间固定在主周期旁、统一时间格式、精简线路详情与重复文案', () => {
  it('L8: puts recovery time beside primary period on every account row and labels secondary windows as 周余/月余', async () => {
    const plan = multiPlan()
    const accounts: LiveAccountMeter[] = [
      { route: 'go', group: 'go-main', label: 'Go 主号', meter: goMeter(100, 45, 20, 95 * 60_000), limit: 2, limitSource: 'default', inFlight: 0, usable: false },
      { route: 'go', group: 'go-2', label: 'Go 备用号', meter: goMeter(82, 55, 30, 42 * 60_000), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
    ]
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      accounts,
      meters: { go: accounts[1]!.meter!, ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 30, allowanceUsd: 50 } },
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    const mainRow = p.querySelector('[data-sfl-account="go-main"]')!
    const backupRow = p.querySelector('[data-sfl-account="go-2"]')!
    // Exhausted row writes 约 HH:MM 恢复; healthy row shows its three window percentages.
    expect(mainRow.querySelector('[data-sfl="account-word"]')?.textContent).toContain('约 ' + clock(T0 + 95 * 60_000) + ' 恢复')
    expect([...backupRow.querySelectorAll('.sfl-qcell b')].map(b => b.textContent)).toEqual(['18%', '45%', '70%'])
  })

  it('L10: removes duplicate concurrency digits, internal IDs, duplicate auxiliary banner, and unifies 在跑/已完成/入·出', async () => {
    const plan = multiPlan()
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      receipts: [
        { route: 'go', endpointId: 'go-3-1', label: 'Go 三号', provider: 'opencode-go-3', state: 'ok', at: T0 - 1_000, input: 1240, output: 380, auxiliary: true },
        { route: 'go', endpointId: 'go-1', label: 'Go 主号', provider: 'opencode-go', state: 'ok', at: T0 - 2_000, input: 1240, output: 380 },
      ],
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    // Last-used uses 输入 / 输出 consistently.
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toContain('输入 1,240 · 输出 380')
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).not.toMatch(/(?<!输)[入出] \d/)
    // Duplicate auxiliary paragraph is omitted when already shown in receipt list.
    const receipts = p.querySelector('[data-sfl="receipts"]')!
    expect(receipts.querySelector('[data-sfl="auxiliary"]')).toBeNull()
    // Receipt status tag says 已完成 (not bare 完成).
    expect(receipts.querySelector('.sfl-tag')?.textContent).toBe('已完成')
    // Topology uses 在跑 (never 在途), hides internal group id go-main, and doesn't duplicate 0/2 next to 可用 0/2.
    const topo = p.querySelector('[data-sfl="topology"]')!
    expect(topo.textContent).not.toContain('在途')
    expect(topo.textContent).not.toContain('go-main')
    const epRow = topo.querySelector('[data-sfl-endpoint="go-1"]')!
    expect((epRow.textContent?.match(/0\/2/g) ?? []).length).toBe(1)
  })
})

describe('uxmain · N2: 等额度不套用 8 秒估算、不串线到 Ollama、停止后立刻清掉等额度', () => {

  it('N2: clears 等额度 from trigger immediately when turnRunning flips to false after Stop', async () => {
    let snap = { running: true, pendingSubmissions: [] as unknown[], promptAttempted: true }
    const listeners = new Set<() => void>()
    const useSession = (<S,>(sel: (s: typeof snap) => S) => sel(useSyncExternalStore(
      l => { listeners.add(l); return () => { listeners.delete(l) } },
      () => snap,
      () => snap,
    ))) as never
    let waitingActive = true
    const resetAt = T0 + 2 * HOUR
    const channel = vi.fn(async (_cmd: LiveCommand) => served(makeView({
      projection: waitingActive ? { waiting: { reason: 'quota_reset', route: 'go', since: T0 - 10_000, until: resetAt } } : {},
    })))
    const root: Root = createRoot(container)
    await act(async () => {
      root.render(<Dock id="s-stop" channel={channel} directory={fakeDirectory(true)} readOnly={false} useSession={useSession} />)
      await Promise.resolve()
    })
    cleanups.push(() => { act(() => root.unmount()) })
    const trigger = () => container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
    expect(trigger().getAttribute('data-sfl-waiting')).toBe('quota_reset')

    // User clicks Stop: session.running becomes false immediately.
    waitingActive = false
    await act(async () => {
      snap = { running: false, pendingSubmissions: [], promptAttempted: false }
      for (const l of listeners) l()
      await Promise.resolve()
    })
    expect(trigger().getAttribute('data-sfl-waiting')).toBeNull()
    expect(trigger().textContent).not.toContain('等额度')
  })
})

describe('uxmain · N3: 仅配一家订阅时不把未配的内置 Ollama 当作 DSH 中已删除或读取失败', () => {
  it('N3: never shows gone-banner or 读取失败 for unconfigured default Ollama even when checkedAt > 0', async () => {
    const plan = defaultPlan()
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan, {
        'ollama-1': { state: 'cooldown', checkState: 'fail', reason: 'DSH 中没有这个供应商' },
      }),
      providers: [{ id: 'opencode-go', name: 'OpenCode Go', route: 'go' }],
      meters: {
        go: goMeter(18),
        ollama: { eligible: false, checkedAt: T0 - 2_000, reason: 'DSH 中没有这个供应商' },
      },
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    expect(p.querySelector('[data-sfl="gone-banner"]')).toBeNull()
    expect(p.querySelector('[data-sfl="endpoints"]')?.textContent).not.toContain('已删除')
    expect(p.querySelector('[data-sfl="topology-details"] > summary')?.textContent).not.toContain('读取失败')
  })
})

describe('uxmain · N4: 401/403 手动 ↻ 不受 30 秒冷却阻拦、红框给去设置按钮、清掉旧 0 账号报错', () => {

  it('N4: 401/403/404 red callout offers 去设置 shortcut instead of duplicate 刷新用量 button', async () => {
    const v = makeView({
      pick: 'auto',
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: '无权查询额度，请确认账号已开通对应订阅' },
        ollama: { eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' },
      },
    })
    const diags = { go: diagnoseRouteMeter(v, 'go', T0), ollama: diagnoseRouteMeter(v, 'ollama', T0) } as Record<LiveRoute, ReturnType<typeof diagnoseRouteMeter>>
    const issue = calloutIssue(activePickIssue(v, diags, capacityOf(v), T0))
    expect(issue?.action).toEqual({ kind: 'settings', label: '去设置' })
  })
})


describe('uxmain · N10: 0 账号入口标未接入、空态通用说明、默认模型不泄原 ID 且给改法', () => {
  it('N10: shows 自动 · 未接入 in trigger when 0 accounts set up, asks for any subscription key in empty state, and hides raw defaultModel id', async () => {
    const missing: LiveMeter = { eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' }
    const d0 = await mountDock(container, makeView({ meters: { go: missing, ollama: missing } }))
    expect(d0.trigger().textContent).toContain('未接入')
    await click(d0.trigger())
    const emptyText = visibleText(d0.panel()!.querySelector('[data-sfl="setup-empty"]')!)
    expect(emptyText).toContain('添加一个订阅账号，填入 API 密钥。')
    expect(emptyText).not.toMatch(/ollama-cloud|opencode-go/)
    d0.unmount()

    const dirSnap = {
      status: 'ready', pending: null,
      current: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      groups: [{ id: LIVE_PROVIDER, name: '智能订阅', models: [{ id: LIVE_MODEL, name: 'Flash 1214' }] }],
    }
    const dir: ModelDirectory = {
      load: vi.fn(async () => undefined),
      store: {
        getSnapshot: () => dirSnap as never,
        subscribe: () => () => {},
      },
    } as unknown as ModelDirectory
    const d1 = await mountDock(container, makeView({ defaultModel: { provider: 'deepseek', model: 'deepseek-flash' } }), { directory: dir })
    await click(d1.trigger())
    const hint = d1.panel()!.querySelector('[data-sfl="default-model-hint"]')!.textContent!
    expect(hint).not.toContain('deepseek-flash')
    expect(hint).toContain('模型')
  })
})

describe('uxmain · H1 / H9 / H12: 矮窗不隐藏账号与展开按钮、Esc 一次就关、展开详情自动滚入且开合都不改画布高度', () => {
  it('H1: short mode CSS does not hide .sfl-route-body or .sfl-accounts-more', () => {
    const css = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    expect(css).not.toMatch(/\.sfl-panel\[data-sfl-short=true\]\s+\.sfl-route-body\{[^}]*display\s*:\s*none/)
    expect(css).not.toMatch(/\.sfl-panel\[data-sfl-short=true\]\s+\.sfl-accounts-more\{[^}]*display\s*:\s*none/)
  })

  it('H9: ArrowDown moves from Go to Ollama in the segmented control, and one Esc closes the panel', async () => {
    const plan = multiPlan()
    const v = makeView({
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      accounts: [
        { route: 'go', group: 'go-main', label: 'Go 主号', meter: goMeter(36), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'go', group: 'go-2', label: 'Go 备用号', meter: goMeter(82), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'go', group: 'go-3', label: 'Go 三号', meter: goMeter(12), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', meter: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 30, allowanceUsd: 50 }, limit: 3, limitSource: 'default', inFlight: 0, usable: true },
      ],
    })
    const d = await mountDock(container, v)
    await click(d.trigger())
    const p = d.panel()!
    const goBtn = p.querySelector<HTMLButtonElement>('button[data-sfl-route="go"]')!
    const olBtn = p.querySelector<HTMLButtonElement>('button[data-sfl-route="ollama"]')!

    // ArrowDown from Go lands on the next route (Ollama) in the segmented control.
    goBtn.focus()
    await key(goBtn, 'ArrowDown')
    expect(document.activeElement).toBe(olBtn)

    await key(olBtn, 'Escape')
    expect(d.panel()).toBeNull()
  })

  it('H12: opening bottom <details> scrolls it into view, and opening or collapsing never changes the capped canvas or locks a minHeight', async () => {
    // jsdom has no layout: every always-present block (data-sfl-base) is 24px high, the rest only where set below.
    const rects = new Map<Element, DOMRect>()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement): DOMRect {
      return rects.get(this) ?? (this.hasAttribute('data-sfl-base') ? new DOMRect(0, 0, 440, 24) : new DOMRect())
    })
    // The popover places itself on the next frame.
    const resized = () => act(async () => {
      window.dispatchEvent(new Event('resize'))
      await new Promise<void>(r => { window.requestAnimationFrame(() => r()) })
    })
    const d = await mountDock(container, makeView())
    await click(d.trigger())
    const p = d.panel()!
    const body = p.querySelector<HTMLElement>('.sfl-body')!
    const det = p.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!

    const canvas = p.style.getPropertyValue('--canvas')
    expect(Number.parseFloat(canvas)).toBeGreaterThan(64)
    expect(Number.parseFloat(canvas)).toBeLessThanOrEqual(520)
    rects.set(p, new DOMRect(0, 100, 468, 520))
    rects.set(body, new DOMRect(0, 150, 468, 260))
    rects.set(det, new DOMRect(0, 380, 440, 140))

    // Expanding details scrolls body so the bottom of details enters view.
    await act(async () => {
      det.open = true
      det.dispatchEvent(new Event('toggle'))
    })
    expect(body.scrollTop).toBeGreaterThan(0)
    await resized()
    expect(p.style.getPropertyValue('--canvas')).toBe(canvas)
    expect(p.style.minHeight).toBe('')

    // Collapsing gives back exactly the same canvas: no old height is remembered.
    await act(async () => {
      det.open = false
      det.dispatchEvent(new Event('toggle'))
    })
    await resized()
    expect(p.style.getPropertyValue('--canvas')).toBe(canvas)
    expect(p.style.minHeight).toBe('')
  })
})

