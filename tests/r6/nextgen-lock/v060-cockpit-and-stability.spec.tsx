// @vitest-environment jsdom
/**
 * Smart Flash 0.6.0 · 新驾驶舱、零跳变、后端遥测与全会话保温前端联动专项回归测试（Track 6）。
 *
 * 严格约束：全假时钟、零真 sleep、零外网请求、零写盘、不碰 ~/.dsh。
 * 覆盖 5 大 0.6.0 铁锁：
 *   1. 后端遥测契约：单调 revision、组级近 20 笔缓存命中率（排除 aux / 短请求与 bleed 阈值）、
 *      totalUsableLimit 剔除死号、atTotalCap & queuedByTotalCap、idleReason 结构化码、channels[].peakMultiplier。
 *   2. 零跳变零空白画布不变量：usePopoverBehavior 永不写 minHeight 高水位锁、账号 5→2 缩减与横幅消失后
 *      --canvas 干净收缩不留空底、580px 半屏窗口标记 data-sfl-compact="true"。
 *   3. 无清屏刷新与智能去重：useLive 刷新中与普通失败保留旧画面、同 revision 且外加字段不变跳过冗余更新、
 *      setKeepWarm / keepAwake / differences 变动哪怕同 revision 也立刻更新绝不吞状态。
 *   4. 直觉按钮排布与主驾驶舱透明指标：顶栏 endpoints/refresh/close、主面板顶置全局并发条 + 全会话保温 + 官方余额、
 *      账号实时 inFlight/limit + TTFT/TPS + cache.hitPct（bleed 预警）+ 2× 峰时 + idleReason 大白话、
 *      多条 differences 逐条处理不盲清且排查草稿不含内部研发行话。
 *   5. 三合一管理页交互与并发防翻倍：TotalLimitControl 顶部可见（含自动态）、keep-warm 排后台第一项并计入
 *      background-summary、refreshing===true 不锁表单、多 Key 账号连点固定保持硬帽 3 绝不翻倍成 6。
 */
import { act, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { mapUsage } from '@deepseek-ai/dsh-llm-pi-ai/src/stream.ts'
import { validateEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import {
  DEFAULT_REGISTRY, GO_CHAT_URL, GO_FLASH_MODEL, GO_PROVIDER,
  OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER, isOfficialBalanceRoute,
} from '../../../subscription/channels.ts'
import {
  OtherVersion, UPDATED, asLiveView, useLive,
  type LiveState, type LiveViewExt,
} from '../../../subscription/client-live.tsx'
import { Dock, type DraftHost } from '../../../subscription/client.tsx'
import type {
  DifferenceItem, LiveAccountMeter, LiveChannelInfo, LiveCommand,
  LiveGroupStatus, LiveKeepAwake, LiveKeepWarm, LiveMeter,
} from '../../../subscription/contracts.ts'
import { doubleNow } from '../../../subscription/double-hours.ts'
import { Lines, offIn, type Seat, type Target } from '../../../subscription/lines.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import {
  changedIn, defaultPlan, deferred, fakeDirectory, iso,
  planWithOfficial, setOfficialIn, setViewport, statusesOf,
} from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const HOUR = 3_600_000
const DAY = 86_400_000
// 周二 02:30 UTC：Go 处于 2× 峰时窗口（01:00–08:00 UTC），Ollama 1× 平价
const PEAK_T0 = Date.UTC(2026, 11, 22, 2, 30, 0)
// 周二 20:00 UTC：Go / Ollama 全线非峰时
const CALM_T0 = Date.UTC(2026, 11, 22, 20, 0, 0)
// 周三 02:30 UTC（CALM_T0 之后 6.5 小时，保持单调前进）：Go 处于 2× 峰时窗口，Ollama 1× 平价
const NEXT_PEAK_T0 = Date.UTC(2026, 11, 23, 2, 30, 0)

const PROVIDERS = [
  { id: 'opencode-go', name: 'OpenCode Go', route: 'go' },
  { id: 'opencode-go-2', name: 'OpenCode Go 2', route: 'go' },
  { id: 'opencode-go-3', name: 'OpenCode Go 3', route: 'go' },
  { id: 'opencode-go-4', name: 'OpenCode Go 4', route: 'go' },
  { id: 'ollama-cloud', name: 'Ollama Cloud', route: 'ollama' },
  { id: 'ollama-cloud-2', name: 'Ollama Cloud 2', route: 'ollama' },
  { id: 'deepseek', name: 'DeepSeek', route: 'deepseek-api' },
] as const

const localCleanups: Array<() => void> = []
let container: HTMLDivElement

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(CALM_T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  for (const fn of localCleanups.splice(0).reverse()) fn()
  document.body.replaceChildren()
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined })
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── Fake-timer UI & Host helpers (zero real setTimeout / zero disk) ─────────────────────────────

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

async function settleUi(): Promise<void> {
  await flush(0)
  await flush(32)
  await flush(0)
}

async function clickFake(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click()
    await vi.advanceTimersByTimeAsync(0)
  })
  await flush(32)
}

function setTextInputFake(input: HTMLInputElement, value: string): void {
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
  act(() => {
    input.focus()
    desc.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function freshGoMeter(
  now: number,
  rolling = 15,
  weekly = 30,
  monthly = 20,
  over: Partial<LiveMeter> = {},
): LiveMeter {
  return {
    eligible: rolling < 100 && weekly < 100 && monthly < 100,
    checkedAt: now - 5_000,
    windows: [
      { key: 'rolling', percent: rolling, resetsAt: iso(now + 3 * HOUR), status: rolling >= 100 ? 'rate-limited' : 'ok' },
      { key: 'weekly', percent: weekly, resetsAt: iso(now + 2 * DAY), status: weekly >= 100 ? 'rate-limited' : 'ok' },
      { key: 'monthly', percent: monthly, resetsAt: iso(now + 10 * DAY), status: monthly >= 100 ? 'rate-limited' : 'ok' },
    ],
    ...over,
  }
}

function freshOllamaMeter(now: number, includedUsd = 18.5, allowanceUsd = 20): LiveMeter {
  return { eligible: includedUsd >= 1, checkedAt: now - 5_000, includedUsd, allowanceUsd }
}

function makeWarm(on: boolean, over: Partial<LiveKeepWarm> = {}): LiveKeepWarm {
  return {
    on,
    measured: true,
    sessions: on ? 2 : 0,
    maxSessions: 64,
    minContextTokens: 4_000,
    maxIdleMs: 4 * HOUR,
    warms: on ? 3 : 0,
    ...(on ? { lastWarmAt: Date.now() - 30_000, here: true as const } : {}),
    ...over,
  }
}

function makeAwake(enabled: boolean, state: LiveKeepAwake['state'] = enabled ? 'active' : 'idle'): LiveKeepAwake {
  return { enabled, state }
}

function makeFreshView(now: number, over: Partial<LiveViewExt> = {}): LiveViewExt {
  const endpointPlan = over.endpointPlan ?? planWithOfficial(false)
  const base = {
    revision: 1,
    endpointPlan,
    endpoints: over.endpoints ?? statusesOf(endpointPlan),
    pick: 'auto' as const,
    meters: {
      go: freshGoMeter(now, 15, 30, 20),
      ollama: freshOllamaMeter(now, 18.5, 20),
    },
    receipts: [],
    providers: [...PROVIDERS],
    sharePolicy: { mode: 'balance' as const, weights: {}, order: [] },
    ...over,
  }
  return served(base as LiveViewExt, now)
}

function memStore(plan: EndpointPlan): EndpointStore {
  let cur = structuredClone(plan)
  return {
    read: () => structuredClone(cur),
    save: next => {
      cur = structuredClone({ ...validateEndpoints(next), revision: next.revision + 1 })
      return structuredClone(cur)
    },
  }
}

function targetOf(ep: EndpointConfig): Target {
  if (ep.route === 'ollama') {
    return {
      route: 'ollama',
      provider: ep.providerRef ?? OLLAMA_PROVIDER,
      model: OLLAMA_FLASH_MODEL,
      baseURL: OLLAMA_CHAT_URL,
    }
  }
  if (isOfficialBalanceRoute(ep.route)) {
    return {
      route: ep.route,
      provider: ep.providerRef ?? 'deepseek',
      model: 'deepseek-chat',
      baseURL: 'https://example.invalid',
    }
  }
  return {
    route: ep.route,
    provider: ep.providerRef ?? GO_PROVIDER,
    model: GO_FLASH_MODEL,
    baseURL: GO_CHAT_URL,
  }
}

function makeLinesHost(
  plan: EndpointPlan,
  meters: Readonly<Record<string, LiveMeter>> | ((ep: EndpointConfig, now: number) => LiveMeter | undefined) = {},
) {
  const store = memStore(plan)
  const lines = new Lines({
    store,
    registry: DEFAULT_REGISTRY,
    target: targetOf,
    check: async ep => {
      const now = Date.now()
      const m = typeof meters === 'function' ? meters(ep, now) : (meters[ep.group] ?? meters[ep.id])
      return {
        ...targetOf(ep),
        account: ep.id,
        ...(m ?? (isOfficialBalanceRoute(ep.route)
          ? { eligible: false, checkedAt: now, reason: 'OFFICIAL_BALANCE_INSUFFICIENT', balanceCny: 0 }
          : freshGoMeter(now))),
      } as never
    },
  })
  localCleanups.push(() => lines.dispose())

  const viewOf = (sid: string): LiveViewExt => ({
    ...lines.view(sid),
    providers: [...PROVIDERS],
    projection: {
      active: undefined,
      lastDispatch: undefined,
      lastReceipt: undefined,
      auxiliary: undefined,
      waiting: undefined,
    },
  })

  const handle = async (sid: string, cmd: LiveCommand): Promise<LiveViewExt> => {
    switch (cmd.kind) {
      case 'read':
        break
      case 'refresh':
        await lines.refresh(new AbortController().signal)
        break
      case 'pick':
        lines.pick(sid, cmd.value, 'user')
        break
      case 'changePlan': {
        const fixedGroups = 'group' in cmd.change && 'limit' in cmd.change.set ? [cmd.change.group] : undefined
        lines.save(validateEndpoints(changePlan(lines.endpointPlan(), cmd.change)), false, fixedGroups)
        break
      }
      case 'setMonthlyResetDay':
        lines.setMonthlyResetDay(cmd.groupId, cmd.monthlyResetDay)
        break
      case 'setLimitMode':
        lines.setLimitMode(cmd.groupId, cmd.mode, cmd.limit)
        break
      case 'setTotalLimit':
        lines.setTotalLimit(cmd.limit)
        break
      case 'setSharePolicy':
        lines.setSharePolicy(cmd.policy)
        break
      case 'setOfficial': {
        if (!cmd.on) {
          if (lines.isOfficialEnabled() || lines.officialOffPending()) lines.save(offIn(lines.endpointPlan()), true)
          break
        }
        const inForce = lines.endpointPlan()
        const rows = inForce.endpoints.filter(e => isOfficialBalanceRoute(e.route))
        const row = cmd.id === undefined ? rows[0] : rows.find(e => e.id === cmd.id)
        if (!row) throw Error('official row missing')
        lines.save({ ...inForce, endpoints: inForce.endpoints.map(e => e.id === row.id ? { ...e, enabled: true } : e) }, true)
        break
      }
      default:
        break
    }
    return viewOf(sid)
  }

  return { lines, store, viewOf, handle }
}

type DockHandler = (cmd: LiveCommand, current: LiveViewExt) => Promise<LiveViewExt> | LiveViewExt

async function mountDockFake(
  initial: LiveViewExt,
  opts: { handler?: DockHandler; id?: string; draftHost?: DraftHost; preServed?: boolean } = {},
) {
  let current = initial
  const sent: LiveCommand[] = []
  const channel = vi.fn(async (cmd: LiveCommand) => {
    sent.push(cmd)
    if (opts.handler) {
      const res = await opts.handler(cmd, current)
      current = res
      return opts.preServed ? asLiveView(res) : asLiveView(served(res, Date.now()))
    }
    if (cmd.kind === 'pick') current = { ...current, pick: cmd.value, revision: (current.revision ?? 0) + 1 }
    if (cmd.kind === 'setKeepWarm' && current.keepWarm) {
      current = { ...current, keepWarm: { ...current.keepWarm, on: cmd.on } }
    }
    if (cmd.kind === 'setKeepAwake' && current.keepAwake) {
      current = { ...current, keepAwake: { ...current.keepAwake, enabled: cmd.enabled, state: cmd.enabled ? 'active' : 'idle' } }
    }
    if (cmd.kind === 'setTotalLimit') {
      const cap = current.capacity
      const totalLimit = cap?.totalLimit ?? 5
      current = {
        ...current,
        revision: (current.revision ?? 0) + 1,
        capacity: {
          ...cap,
          totalLimit,
          totalInFlight: cap?.totalInFlight ?? 0,
          totalEffectiveLimit: cmd.limit === null ? totalLimit : Math.min(totalLimit, cmd.limit),
          ...(cmd.limit === null ? { userTotalLimit: undefined } : { userTotalLimit: cmd.limit }),
        },
      }
    }
    if (cmd.kind === 'markDifferencesSeen') {
      const fps = cmd.fingerprints
      current = {
        ...current,
        differences: fps ? (current.differences ?? []).filter(d => !fps.includes(d.fingerprint)) : [],
      }
    }
    const plan = cmd.kind === 'changePlan' || cmd.kind === 'setMonthlyResetDay'
      ? changedIn(current.endpointPlan, cmd)
      : cmd.kind === 'setOfficial'
        ? setOfficialIn(current.endpointPlan, cmd.on, cmd.id)
        : undefined
    if (plan) {
      current = { ...current, endpointPlan: plan, endpoints: statusesOf(plan), revision: (current.revision ?? 0) + 1 }
    }
    return asLiveView(served(current, Date.now()))
  })

  const host = document.createElement('div')
  container.append(host)
  const root: Root = createRoot(host)
  await act(async () => {
    root.render(
      <Dock
        id={opts.id ?? 'sess-v060'}
        channel={channel}
        directory={fakeDirectory(true)}
        readOnly={false}
        draftHost={opts.draftHost}
      />,
    )
    await vi.advanceTimersByTimeAsync(0)
  })
  await flush(32)

  let unmounted = false
  const unmount = () => {
    if (unmounted) return
    unmounted = true
    act(() => root.unmount())
    host.remove()
  }
  localCleanups.push(unmount)

  return {
    channel,
    sent,
    unmount,
    trigger: () => host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
    panel: () => document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]'),
    setView: (next: LiveViewExt) => { current = next },
    current: () => current,
  }
}

/** 仅保留主面板用户真正可见的 DOM（剥离 .sfl-sr / .sr-only / hidden / 折叠 details 正文）。 */
function visibleMainClone(el: Element): Element {
  const copy = el.cloneNode(true) as Element
  copy.querySelectorAll('.sfl-sr, .sr-only, [data-sfl-sr], [hidden]').forEach(n => n.remove())
  copy.querySelectorAll('details:not([open])').forEach(det => {
    for (const child of [...det.children]) {
      if (child.tagName.toLowerCase() !== 'summary') child.remove()
    }
  })
  return copy
}

function visibleMainText(el: Element): string {
  return (visibleMainClone(el).textContent ?? '').replace(/\s+/g, ' ').trim()
}

function isBefore(a: Node, b: Node): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

function makeUsage(inputTokens: number, cacheReadTokens: number, outputTokens = 100, cacheWriteTokens = 0): TokenUsage {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
  }
}

const DIFF_GO: DifferenceItem = {
  fingerprint: 'schema_changed:go:usage',
  kind: 'schema_changed',
  line: 'go',
  expected: 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}',
  observed: '{data:{pct:number}}',
  count: 3,
  firstSeenAt: '2026-12-22T18:00:00.000Z',
  lastSeenAt: '2026-12-22T19:30:00.000Z',
  pluginVersion: '0.6.0',
  dshVersion: '0.3.0-rc.2',
  status: 'unread',
}

const DIFF_OLLAMA: DifferenceItem = {
  fingerprint: 'unknown_error:ollama:http520',
  kind: 'unknown_error',
  line: 'ollama',
  expected: 'known_error_code',
  observed: 'HTTP_520',
  count: 2,
  firstSeenAt: '2026-12-22T18:10:00.000Z',
  lastSeenAt: '2026-12-22T19:40:00.000Z',
  pluginVersion: '0.6.0',
  dshVersion: '0.3.0-rc.2',
  status: 'unread',
}

// ============================================================================
// 1. 后端遥测契约（panel-view.ts / line-health.ts / Lines）
// ============================================================================

describe('0.6.0-T1 · 后端遥测契约', () => {
  it('1.1 panel-view.ts 下发单调递增的 revision：只读保持不变，所有状态变更严格递增', async () => {
    const plan: EndpointPlan = validateEndpoints({
      revision: 1,
      groups: [
        { id: 'go-1', route: 'go', label: 'Go 1', limit: 1 },
        { id: 'ollama-1', route: 'ollama', label: 'Ollama 1', limit: 2 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1-ep', label: 'Go 1', route: 'go', group: 'go-1', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1-ep', label: 'Ollama 1', route: 'ollama', group: 'ollama-1', limit: 2, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    })
    const { lines } = makeLinesHost(plan, {
      'go-1': freshGoMeter(CALM_T0),
      'ollama-1': freshOllamaMeter(CALM_T0),
    })
    await lines.refresh(new AbortController().signal)

    const v0 = lines.view('s1')
    const v0Again = lines.view('s1')
    expect(typeof v0.revision).toBe('number')
    expect(Number.isSafeInteger(v0.revision)).toBe(true)
    expect(v0Again.revision).toBe(v0.revision)

    // 切选路
    lines.pick('s1', 'go', 'user')
    const rPick = lines.view('s1').revision!
    expect(rPick).toBeGreaterThan(v0.revision!)

    // 取位与准入
    const seat1 = await lines.acquire('s1', new AbortController().signal)
    expect(seat1.admit()).toBe(true)
    const rAdmit = lines.view('s1').revision!
    expect(rAdmit).toBeGreaterThan(rPick)

    // 满载排队入队与取消出队均严格递增 revision
    const acWait = new AbortController()
    lines.pick('s2', 'go', 'user')
    const rBeforeQueue = lines.view('s2').revision!
    expect(rBeforeQueue).toBeGreaterThan(rAdmit)
    const queuedP = lines.acquire('s2', acWait.signal)
    queuedP.catch(() => {})
    const rQueued = lines.view('s2').revision!
    expect(rQueued).toBeGreaterThan(rBeforeQueue)

    acWait.abort(new Error('cancel waiter'))
    await expect(queuedP).rejects.toThrow()
    const rDequeued = lines.view('s2').revision!
    expect(rDequeued).toBeGreaterThan(rQueued)

    // 完成释放（含速度与缓存采样）
    seat1.finish({
      state: 'ok',
      usage: makeUsage(2_000, 18_000),
      metrics: { ttftMs: 700, genMs: 1_200, totalMs: 1_900, outputTokens: 120 },
    })
    const rFinish = lines.view('s1').revision!
    expect(rFinish).toBeGreaterThan(rDequeued)

    // 修改总上限
    lines.setTotalLimit(2)
    const rTotal = lines.view('s1').revision!
    expect(rTotal).toBeGreaterThan(rFinish)
    // 与持久化 endpointPlan.revision 相互独立
    expect(lines.view('s1').endpointPlan.revision).toBe(1)
  })

  async function cacheGroup() {
    const plan: EndpointPlan = validateEndpoints({
      revision: 1,
      groups: [
        { id: 'go-multi', route: 'go', label: 'Go Multi', limit: 3 },
        { id: 'ollama-pad', route: 'ollama', label: 'Ollama Pad', limit: 2 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-k1', label: 'Key 1', route: 'go', group: 'go-multi', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-k2', label: 'Key 2', route: 'go', group: 'go-multi', limit: 3, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'ollama-ep', label: 'Ollama', route: 'ollama', group: 'ollama-pad', limit: 2, enabled: false, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    })
    const { lines } = makeLinesHost(plan, { 'go-multi': freshGoMeter(CALM_T0) })
    await lines.refresh(new AbortController().signal)

    const cacheOf = () => lines.view('s-cache').groups.find(g => g.id === 'go-multi')?.cache
    const runOn = async (
      key: 'go-k1' | 'go-k2',
      usage: TokenUsage,
      opts: { purpose?: string; state?: 'ok' | 'cancelled' } = {},
    ) => {
      const other = key === 'go-k1' ? 'go-k2' : 'go-k1'
      const seat = await lines.acquire('s-cache', new AbortController().signal, undefined, opts.purpose, {
        excludeEndpoints: [other],
      })
      expect(seat.admit()).toBe(true)
      seat.finish({ state: opts.state ?? 'ok', usage })
    }
    return { cacheOf, runOn }
  }

  it('1.2 line-health.ts 按账号组滚动近 20 笔主请求计算 groups[].cache（排除短请求/aux/取消，验证 bleed 阈值与恢复）', async () => {
    const { cacheOf, runOn } = await cacheGroup()
    // 初始无样本：省略 cache
    expect(cacheOf()).toBeUndefined()

    // 过短请求（< 1000）不采样
    await runOn('go-k1', makeUsage(300, 400))
    expect(cacheOf()).toBeUndefined()

    // aux 请求（哪怕很大且 0% 缓存）绝不污染缓存统计
    await runOn('go-k1', makeUsage(15_000, 0), { purpose: 'title' })
    expect(cacheOf()).toBeUndefined()

    // 取消请求不污染缓存统计
    await runOn('go-k2', makeUsage(10_000, 0), { state: 'cancelled' })
    expect(cacheOf()).toBeUndefined()

    // 前 4 笔主请求均为 50% 命中：samples < 5，不触发 bleed
    for (let i = 0; i < 4; i++) {
      await runOn(i % 2 === 0 ? 'go-k1' : 'go-k2', makeUsage(2_000, 2_000))
    }
    expect(cacheOf()).toMatchObject({ hitPct: 50, samples: 4 })
    expect(cacheOf()?.bleed).toBeFalsy()

    // 第 5 笔主请求落入同组另一把密钥：samples === 5 && hitPct < 95 → 触发 bleed: true
    await runOn('go-k2', makeUsage(2_000, 2_000))
    expect(cacheOf()).toEqual({ hitPct: 50, samples: 5, bleed: true })

    // 已有统计后再打 3 笔 0% 缓存的 aux 请求，统计与样本数毫发无损
    for (let i = 0; i < 3; i++) {
      await runOn('go-k1', makeUsage(50_000, 0), { purpose: 'title' })
    }
    expect(cacheOf()).toEqual({ hitPct: 50, samples: 5, bleed: true })

    // 滚动写入 20 笔 95% 命中主请求（1000 uncached + 19000 cached = 20000 input，95.0%）
    // 旧的 5 笔低命中被 20 笔环形窗口完整挤出，bleed 解除
    for (let i = 0; i < 20; i++) {
      await runOn(i % 2 === 0 ? 'go-k1' : 'go-k2', makeUsage(1_000, 19_000))
    }
    const recovered = cacheOf()
    expect(recovered?.samples).toBe(20)
    expect(recovered?.hitPct).toBe(95)
    expect(recovered?.bleed).toBeFalsy()

    // 再写入 1 笔 0% 命中主请求（20000 input, 0 cacheRead）：
    // 近 20 笔加权 = (19 * 19000) / (20 * 20000) = 90.25% -> 90.3%，重新触发 bleed: true
    await runOn('go-k1', makeUsage(20_000, 0))
    expect(cacheOf()).toEqual({ hitPct: 90.3, samples: 20, bleed: true })
  })

  it('1.2b DSH 省略零读数时仍按同组最近 20 笔计输入，只有下限时不报偏低', async () => {
    const { cacheOf, runOn } = await cacheGroup()
    const usage = (input: number, cacheRead = 0, cacheWrite = 0) => mapUsage({
      input, cacheRead, cacheWrite, output: 1, totalTokens: input + cacheRead + cacheWrite + 1,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })
    const missing = usage(20_000)
    expect(missing).not.toHaveProperty('cacheReadTokens')
    for (let i = 0; i < 20; i++) await runOn('go-k1', usage(1_000, 19_000))
    await runOn('go-k2', usage(999))
    await runOn('go-k2', missing, { purpose: 'title' })
    await runOn('go-k2', missing, { state: 'cancelled' })
    expect(cacheOf()).toEqual({ hitPct: 95, samples: 20 })

    await runOn('go-k2', missing)
    // 90.25% 的下限不能四舍五入到 90.3%。
    expect.soft(cacheOf()).toEqual({ hitPct: 90.2, samples: 20, unreported: 1 })
    for (let i = 1; i < 20; i++) await runOn('go-k2', missing)
    expect.soft(cacheOf()).toBeUndefined()

    // 缺读数仍参与后续加权，写入也计入 1,000 的门槛。读数再次齐全才恢复预警。
    await runOn('go-k1', usage(1_000, 9_000))
    expect.soft(cacheOf()).toEqual({ hitPct: 2.3, samples: 20, unreported: 19 })
    await runOn('go-k2', usage(900, 0, 100))
    expect.soft(cacheOf()).toEqual({ hitPct: 2.4, samples: 20, unreported: 19 })
    for (let i = 0; i < 20; i++) await runOn('go-k1', usage(1_000, 9_000))
    expect(cacheOf()).toEqual({ hitPct: 90, samples: 20, bleed: true })
  })

  it('1.3 capacity.totalUsableLimit 剔除耗尽与冷却死号；达 userTotalLimit 时准确上报 atTotalCap 与 queuedByTotalCap（不含 aux）', async () => {
    const plan: EndpointPlan = validateEndpoints({
      revision: 1,
      groups: [
        { id: 'go-ok', route: 'go', label: 'Go OK', limit: 3 },
        { id: 'go-dead-quota', route: 'go', label: 'Go Quota', limit: 3 },
        { id: 'go-dead-rate', route: 'go', label: 'Go Rate', limit: 2 },
        { id: 'ollama-ok', route: 'ollama', label: 'Ollama OK', limit: 4 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-ok-ep', label: 'Go OK', route: 'go', group: 'go-ok', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-dead-quota-ep', label: 'Go Quota', route: 'go', group: 'go-dead-quota', limit: 3, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'go-dead-rate-ep', label: 'Go Rate', route: 'go', group: 'go-dead-rate', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
        { id: 'ollama-ok-ep', label: 'Ollama OK', route: 'ollama', group: 'ollama-ok', limit: 4, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    })
    const { lines } = makeLinesHost(plan, {
      'go-ok': freshGoMeter(CALM_T0, 15, 20, 20),
      'go-dead-quota': freshGoMeter(CALM_T0, 100, 40, 40, { eligible: false }),
      'go-dead-rate': freshGoMeter(CALM_T0, 10, 10, 10),
      'ollama-ok': freshOllamaMeter(CALM_T0, 18, 20),
    })
    await lines.refresh(new AbortController().signal)

    // 让 go-dead-rate 触发真实 429 冷却
    const rateSeat = await lines.acquire('s-rate', new AbortController().signal, undefined, undefined, {
      excludeEndpoints: ['go-ok-ep', 'go-dead-quota-ep', 'ollama-ok-ep'],
    })
    expect(rateSeat.admit()).toBe(true)
    rateSeat.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })

    // 仅 go-ok(3) + ollama-ok(4) = 7 可用；go-dead-quota(3) 与 go-dead-rate(2) 必须剔除
    const beforeCap = lines.view('s-cap')
    expect(beforeCap.capacity.totalUsableLimit).toBe(7)
    expect(beforeCap.capacity.atTotalCap).toBe(false)
    expect(beforeCap.capacity.queuedByTotalCap).toBe(0)

    // 设总上限为 2：totalUsableLimit 仍保持总闸前的组级可用上限 7，totalEffectiveLimit 为 2
    lines.setTotalLimit(2)
    const afterSet = lines.view('s-cap')
    expect(afterSet.capacity.totalUsableLimit).toBe(7)
    expect(afterSet.capacity.userTotalLimit).toBe(2)
    expect(afterSet.capacity.totalEffectiveLimit).toBe(2)
    expect(afterSet.capacity.atTotalCap).toBe(false)

    // 占满 2 个并发位
    const s1 = await lines.acquire('s-1', new AbortController().signal)
    const s2 = await lines.acquire('s-2', new AbortController().signal)
    expect(s1.admit()).toBe(true)
    expect(s2.admit()).toBe(true)
    expect(lines.view('s-cap').capacity).toMatchObject({
      totalInFlight: 2,
      atTotalCap: true,
      queuedByTotalCap: 0,
    })

    // 排队 1 个主请求 + 1 个阻塞型辅助请求（compaction）：queuedByTotalCap 仅计主请求 = 1
    const acMain1 = new AbortController()
    const acAux = new AbortController()
    const pMain1 = lines.acquire('s-main-1', acMain1.signal)
    const pAux = lines.acquire('s-aux-1', acAux.signal, undefined, 'compaction')
    pMain1.catch(() => {})
    pAux.catch(() => {})
    expect(lines.view('s-cap').capacity).toMatchObject({
      atTotalCap: true,
      queuedByTotalCap: 1,
    })

    // 再排 1 个主请求 -> queuedByTotalCap === 2
    const acMain2 = new AbortController()
    const pMain2 = lines.acquire('s-main-2', acMain2.signal)
    pMain2.catch(() => {})
    expect(lines.view('s-cap').capacity.queuedByTotalCap).toBe(2)

    // 取消排队并释放占位 -> atTotalCap 归 false，queuedByTotalCap 归 0
    acMain1.abort(new Error('done'))
    acMain2.abort(new Error('done'))
    acAux.abort(new Error('done'))
    await Promise.allSettled([pMain1, pMain2, pAux])
    s1.finish({ state: 'cancelled' })
    s2.finish({ state: 'cancelled' })
    expect(lines.view('s-cap').capacity).toMatchObject({
      totalInFlight: 0,
      atTotalCap: false,
      queuedByTotalCap: 0,
    })
  })

  it('1.4 accounts[].idleReason 覆盖 weight-0 / slow / peak-2x / quota / rate，且在跑账号不报 idleReason', async () => {
    const plan: EndpointPlan = validateEndpoints({
      revision: 1,
      groups: [
        { id: 'go-normal', route: 'go', label: 'Go Normal', limit: 3 },
        { id: 'go-zero', route: 'go', label: 'Go Zero', limit: 2 },
        { id: 'go-slow', route: 'go', label: 'Go Slow', limit: 2 },
        { id: 'go-quota', route: 'go', label: 'Go Quota', limit: 2 },
        { id: 'go-rate', route: 'go', label: 'Go Rate', limit: 2 },
        { id: 'ollama-ok', route: 'ollama', label: 'Ollama OK', limit: 3 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-normal-ep', label: 'Go Normal', route: 'go', group: 'go-normal', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-zero-ep', label: 'Go Zero', route: 'go', group: 'go-zero', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'go-slow-ep', label: 'Go Slow', route: 'go', group: 'go-slow', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
        { id: 'go-quota-ep', label: 'Go Quota', route: 'go', group: 'go-quota', limit: 2, enabled: true, providerRef: 'opencode-go-4' },
        { id: 'go-rate-ep', label: 'Go Rate', route: 'go', group: 'go-rate', limit: 2, enabled: true, providerRef: 'opencode-go-5' },
        { id: 'ollama-ok-ep', label: 'Ollama OK', route: 'ollama', group: 'ollama-ok', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    })
    const { lines } = makeLinesHost(plan, (ep, now) => {
      if (ep.group === 'go-quota') return freshGoMeter(now, 100, 30, 30, { eligible: false })
      if (ep.group === 'ollama-ok') return freshOllamaMeter(now, 18, 20)
      return freshGoMeter(now, 10, 20, 20)
    })
    await lines.refresh(new AbortController().signal)

    const allExcept = (keep: string) =>
      plan.endpoints.filter(e => e.enabled && e.id !== keep).map(e => e.id)

    // 1) go-rate 触发 429 冷却 -> idleReason: 'rate'
    const sRate = await lines.acquire('s-r', new AbortController().signal, undefined, undefined, {
      excludeEndpoints: allExcept('go-rate-ep'),
    })
    expect(sRate.admit()).toBe(true)
    sRate.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })

    // 2) go-slow 先建立快基线（solo），再连续 3 笔双并发严重降速 -> speed.quality === 'degraded' -> idleReason: 'slow'
    const baseSeat = await lines.acquire('s-base', new AbortController().signal, undefined, undefined, {
      excludeEndpoints: allExcept('go-slow-ep'),
    })
    expect(baseSeat.admit()).toBe(true)
    baseSeat.finish({
      state: 'ok',
      usage: makeUsage(2_000, 10_000),
      metrics: { ttftMs: 500, genMs: 1_000, totalMs: 1_500, outputTokens: 100 },
    })

    const slowMetrics = { ttftMs: 14_000, genMs: 5_000, totalMs: 19_000, outputTokens: 100 }
    let held: Seat = await lines.acquire('s-slow-0', new AbortController().signal, undefined, undefined, {
      excludeEndpoints: allExcept('go-slow-ep'),
    })
    expect(held.admit()).toBe(true)
    for (let i = 1; i <= 3; i++) {
      const next = await lines.acquire(`s-slow-${i}`, new AbortController().signal, undefined, undefined, {
        excludeEndpoints: allExcept('go-slow-ep'),
      })
      expect(next.admit()).toBe(true)
      held.finish({ state: 'ok', usage: makeUsage(2_000, 10_000), metrics: slowMetrics })
      held = next
    }
    held.finish({ state: 'cancelled' })

    // 3) ratio 模式下将 go-zero 权重设为 0 -> idleReason: 'weight-0'
    lines.setSharePolicy({
      mode: 'ratio',
      weights: { 'go-normal': 60, 'go-zero': 0, 'go-slow': 40, 'ollama-ok': 50 },
      order: ['go-normal', 'go-zero', 'go-slow', 'ollama-ok'],
    })

    // 校验非峰时：quota / rate / weight-0 / slow 同时精准到位，正常空闲不瞎猜
    const calmView = lines.view('s-idle')
    const reasonOf = (v: ReturnType<Lines['view']>, gid: string) =>
      v.accounts.find(a => a.group === gid)?.idleReason
    expect(reasonOf(calmView, 'go-quota')).toBe('quota')
    expect(reasonOf(calmView, 'go-rate')).toBe('rate')
    expect(reasonOf(calmView, 'go-zero')).toBe('weight-0')
    expect(calmView.groups.find(g => g.id === 'go-slow')?.speed?.quality).toBe('degraded')
    expect(reasonOf(calmView, 'go-slow')).toBe('slow')
    expect(reasonOf(calmView, 'go-normal')).toBeUndefined()

    // 4) 切回 balance 并将假时钟单调推进到周三 2× 峰时窗口（NEXT_PEAK_T0）：
    //    健康 Go 空闲账号报 peak-2x，平价 Ollama 不报 peak-2x
    lines.setSharePolicy({ mode: 'balance', weights: {}, order: [] })
    vi.setSystemTime(NEXT_PEAK_T0)
    await lines.refresh(new AbortController().signal)
    const peakView = lines.view('s-idle')
    expect(doubleNow('go', NEXT_PEAK_T0)).toBe(true)
    expect(reasonOf(peakView, 'go-normal')).toBe('peak-2x')
    expect(reasonOf(peakView, 'ollama-ok')).toBeUndefined()

    // 5) 在跑账号绝不报 idleReason
    const busySeat = await lines.acquire('s-busy', new AbortController().signal, undefined, undefined, {
      excludeEndpoints: allExcept('go-normal-ep'),
    })
    expect(busySeat.admit()).toBe(true)
    expect(reasonOf(lines.view('s-idle'), 'go-normal')).toBeUndefined()
    busySeat.finish({ state: 'cancelled' })
  })

  it('1.5 channels[].peakMultiplier === 2 仅在峰时出现，非峰时省略', async () => {
    expect(doubleNow('go', PEAK_T0)).toBe(true)
    expect(doubleNow('ollama', PEAK_T0)).toBe(false)
    expect(doubleNow('go', CALM_T0)).toBe(false)

    const plan = defaultPlan()
    const { lines } = makeLinesHost(plan)

    // 峰时窗口：仅 Go 带 peakMultiplier === 2 与未来 peakEndsAt；Ollama 省略
    vi.setSystemTime(PEAK_T0)
    const peakView = lines.view('s-peak')
    const goPeak = peakView.channels.find(c => c.id === 'go')!
    const olPeak = peakView.channels.find(c => c.id === 'ollama')!
    expect(goPeak.peakMultiplier).toBe(2)
    expect(typeof goPeak.peakEndsAt).toBe('number')
    expect(goPeak.peakEndsAt!).toBeGreaterThan(PEAK_T0)
    expect(olPeak.peakMultiplier).toBeUndefined()
    expect(olPeak.peakEndsAt).toBeUndefined()

    // 非峰时窗口：Go 与 Ollama 均省略 peakMultiplier / peakEndsAt
    vi.setSystemTime(CALM_T0)
    const calmView = lines.view('s-peak')
    const goCalm = calmView.channels.find(c => c.id === 'go')!
    const olCalm = calmView.channels.find(c => c.id === 'ollama')!
    expect(goCalm.peakMultiplier).toBeUndefined()
    expect(goCalm.peakEndsAt).toBeUndefined()
    expect(olCalm.peakMultiplier).toBeUndefined()
    expect(olCalm.peakEndsAt).toBeUndefined()
  })
})

// ============================================================================
// 2. 零跳变零空白画布不变量（jsdom）
// ============================================================================

describe('0.6.0-T2 · 零跳变零空白画布不变量（jsdom）', () => {
  function planAccounts(count: 5 | 2): EndpointPlan {
    const groups = count === 5
      ? [
          { id: 'go-a', route: 'go', label: 'Go A', limit: 2 },
          { id: 'go-b', route: 'go', label: 'Go B', limit: 2 },
          { id: 'go-c', route: 'go', label: 'Go C', limit: 2 },
          { id: 'ol-1', route: 'ollama', label: 'Ollama 1', limit: 3 },
          { id: 'ol-2', route: 'ollama', label: 'Ollama 2', limit: 3 },
          { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
        ]
      : [
          { id: 'go-a', route: 'go', label: 'Go A', limit: 2 },
          { id: 'ol-1', route: 'ollama', label: 'Ollama 1', limit: 3 },
          { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
        ]
    const endpoints = count === 5
      ? [
          { id: 'go-a1', label: 'Go A', route: 'go', group: 'go-a', limit: 2, enabled: true, providerRef: 'opencode-go' },
          { id: 'go-b1', label: 'Go B', route: 'go', group: 'go-b', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
          { id: 'go-c1', label: 'Go C', route: 'go', group: 'go-c', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
          { id: 'ol-11', label: 'Ollama 1', route: 'ollama', group: 'ol-1', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
          { id: 'ol-21', label: 'Ollama 2', route: 'ollama', group: 'ol-2', limit: 3, enabled: true, providerRef: 'ollama-cloud-2' },
          { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
        ]
      : [
          { id: 'go-a1', label: 'Go A', route: 'go', group: 'go-a', limit: 2, enabled: true, providerRef: 'opencode-go' },
          { id: 'ol-11', label: 'Ollama 1', route: 'ollama', group: 'ol-1', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
          { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
        ]
    return { revision: count, groups, endpoints }
  }

  function viewAccounts(count: 5 | 2, revision: number, withBanner: boolean): LiveViewExt {
    const plan = planAccounts(count)
    const accounts: LiveAccountMeter[] = count === 5
      ? [
          { route: 'go', group: 'go-a', label: 'Go A', meter: freshGoMeter(CALM_T0, 10, 20, 20), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
          { route: 'go', group: 'go-b', label: 'Go B', meter: freshGoMeter(CALM_T0, 20, 30, 30), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
          { route: 'go', group: 'go-c', label: 'Go C', meter: freshGoMeter(CALM_T0, 25, 35, 35), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
          { route: 'ollama', group: 'ol-1', label: 'Ollama 1', meter: freshOllamaMeter(CALM_T0, 18, 20), limit: 3, limitSource: 'default', inFlight: 0, usable: true },
          { route: 'ollama', group: 'ol-2', label: 'Ollama 2', meter: freshOllamaMeter(CALM_T0, 16, 20), limit: 3, limitSource: 'default', inFlight: 0, usable: true },
        ]
      : [
          { route: 'go', group: 'go-a', label: 'Go A', meter: freshGoMeter(CALM_T0, 10, 20, 20), limit: 2, limitSource: 'default', inFlight: 0, usable: true },
          { route: 'ollama', group: 'ol-1', label: 'Ollama 1', meter: freshOllamaMeter(CALM_T0, 18, 20), limit: 3, limitSource: 'default', inFlight: 0, usable: true },
        ]
    return makeFreshView(CALM_T0, {
      revision,
      endpointPlan: plan,
      endpoints: statusesOf(plan),
      accounts,
      keepWarm: makeWarm(true),
      ...(withBanner ? { differences: [DIFF_GO], keepAwake: makeAwake(true, 'failed') } : { differences: [], keepAwake: makeAwake(true, 'idle') }),
    })
  }

  /** 为 jsdom 提供可复现的非零盒模型高度：每个 data-sfl-base 块返回真实比例高度，总高由这些块加起来，没有别的上限。 */
  function installLayoutMock(triggerRect: () => DOMRect): void {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement): DOMRect {
      if (this.matches('[data-sfl="trigger"]')) return triggerRect()
      if (this.matches('[data-sfl="header"], .sfl-head')) return new DOMRect(0, 0, 468, 64)
      if (this.matches('[data-sfl-account]')) return new DOMRect(0, 0, 444, 32)
      if (this.hasAttribute('data-sfl-base')) return new DOMRect(0, 0, 444, 20)
      if (this.matches('[data-sfl="diff-card"], [data-sfl="actionable-issue"], [data-sfl="keep-awake-failed"]')) {
        return new DOMRect(0, 0, 444, 110)
      }
      if (this.matches('details[open]')) return new DOMRect(0, 0, 444, 260)
      if (this.matches('[data-sfl="panel"]')) {
        const w = Number.parseFloat(this.style.width) || 468
        const h = Number.parseFloat(this.style.getPropertyValue('--canvas')) || 420
        return new DOMRect(0, 0, w, h)
      }
      return new DOMRect(0, 0, 0, 0)
    })
  }

  it('2.1 usePopoverBehavior 彻底不再往 panel.style.minHeight 写高水位棘轮值；5→2 账号缩减与横幅消失后 --canvas 干净收缩', async () => {
    setViewport(1280, 820)
    let triggerRect = new DOMRect(1100, 780, 120, 28)
    installLayoutMock(() => triggerRect)

    const d = await mountDockFake(viewAccounts(5, 10, true))
    await clickFake(d.trigger())
    const p = d.panel()!

    // 初始 5 账号 + 临时横幅：严禁写入 inline minHeight 高水位锁，--canvas 写入有限正像素
    expect(p.style.minHeight).toBe('')
    const canvas5Banner = Number.parseFloat(p.style.getPropertyValue('--canvas'))
    expect(Number.isFinite(canvas5Banner)).toBe(true)
    expect(canvas5Banner).toBeGreaterThan(200)
    expect(canvas5Banner).toBeLessThan(820)

    // 展开线路详情并触发窗口 resize：仍绝不写 minHeight，且 --canvas 不向上棘轮膨胀
    const topo = p.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')
    if (topo) topo.open = true
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settleUi()
    expect(p.style.minHeight).toBe('')
    expect(Number.parseFloat(p.style.getPropertyValue('--canvas'))).toBe(canvas5Banner)

    // 临时横幅消失：无旧高水位空白残留，minHeight 仍为空，--canvas 不高于横幅存在时
    d.setView(viewAccounts(5, 11, false))
    await clickFake(p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!)
    await settleUi()
    expect(p.querySelector('[data-sfl="diff-card"]')).toBeNull()
    expect(p.style.minHeight).toBe('')
    const canvas5Clean = Number.parseFloat(p.style.getPropertyValue('--canvas'))
    expect(canvas5Clean).toBeLessThanOrEqual(canvas5Banner)

    // 账号数从 5 缩减到 2：--canvas 必须干净收缩，绝不残留 5 账号的旧高水位空白
    d.setView(viewAccounts(2, 12, false))
    await clickFake(p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!)
    await settleUi()
    expect(p.querySelectorAll('[data-sfl-account]')).toHaveLength(2)
    expect(p.style.minHeight).toBe('')
    const canvas2 = Number.parseFloat(p.style.getPropertyValue('--canvas'))
    expect(canvas2).toBeGreaterThan(100)
    expect(canvas2).toBeLessThan(canvas5Clean)

    // 先缩矮视口再放大：按当前 2 账号复算，绝不回流到旧 5 账号高水位
    setViewport(1280, 320)
    triggerRect = new DOMRect(1100, 280, 120, 28)
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settleUi()
    expect(p.style.minHeight).toBe('')
    expect(Number.parseFloat(p.style.getPropertyValue('--canvas'))).toBeLessThanOrEqual(260)

    setViewport(1280, 820)
    triggerRect = new DOMRect(1100, 780, 120, 28)
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settleUi()
    expect(p.style.minHeight).toBe('')
    expect(Number.parseFloat(p.style.getPropertyValue('--canvas'))).toBe(canvas2)
    expect(Number.parseFloat(p.style.getPropertyValue('--canvas'))).toBeLessThan(canvas5Clean)
  })

  it('2.2 580px 半屏窗口标记 data-sfl-compact="true"，消除 560–619px 夹缝挤爆，宽屏管理页恢复 false', async () => {
    setViewport(580, 760)
    let triggerRect = new DOMRect(480, 720, 80, 28)
    installLayoutMock(() => triggerRect)

    const d = await mountDockFake(viewAccounts(2, 20, false))
    await clickFake(d.trigger())
    const p = d.panel()!

    // 580px 处于 560–619px 夹缝：非 narrow（>= 560），必须标记 data-sfl-compact="true"
    expect(p.getAttribute('data-sfl-narrow')).toBe('false')
    expect(p.getAttribute('data-sfl-compact')).toBe('true')
    expect(p.style.minHeight).toBe('')

    // 进入管理页（目标宽 596，实得 556 < 596）：同样必须保持 data-sfl-compact="true"
    await clickFake(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(p.getAttribute('data-sfl-narrow')).toBe('false')
    expect(p.getAttribute('data-sfl-compact')).toBe('true')
    expect(Number.parseFloat(p.style.width)).toBe(556)
    expect(p.style.minHeight).toBe('')

    // 放大到桌面宽屏 1280px：管理页宽度恢复 596px，data-sfl-compact 取消
    setViewport(1280, 820)
    triggerRect = new DOMRect(1100, 780, 120, 28)
    act(() => { window.dispatchEvent(new Event('resize')) })
    await settleUi()
    expect(p.style.width).toBe('596px')
    expect(p.getAttribute('data-sfl-compact')).toBe('false')
  })
})

// ============================================================================
// 3. 无清屏刷新与智能去重（useLive）
// ============================================================================

describe('0.6.0-T3 · 无清屏刷新与智能去重', () => {
  function LiveProbe({
    channel,
    onCommit,
  }: {
    channel: (cmd: LiveCommand) => Promise<LiveViewExt>
    onCommit: (live: LiveState) => void
  }) {
    const live = useLive(channel, { open: true, selected: true })
    // accept 仍会 setError('')。React 可以调用组件后丢弃同值更新，只记录实际提交的画面。
    useLayoutEffect(() => { onCommit(live) })
    return (
      <div
        data-sfl="live-probe"
        data-rev={live.view?.revision ?? ''}
        data-warm={String(live.view?.keepWarm?.on ?? '')}
        data-awake={String(live.view?.keepAwake?.enabled ?? '')}
        data-diffs={String(live.view?.differences?.length ?? 0)}
      />
    )
  }

  async function mountLiveProbe(channel: (cmd: LiveCommand) => Promise<LiveViewExt>) {
    const host = document.createElement('div')
    container.append(host)
    const root = createRoot(host)
    let latest: LiveState | undefined
    let commits = 0
    await act(async () => {
      root.render(
        <LiveProbe
          channel={channel}
          onCommit={live => {
            commits++
            latest = live
          }}
        />,
      )
      await vi.advanceTimersByTimeAsync(0)
    })
    await flush(0)
    let unmounted = false
    const unmount = () => {
      if (unmounted) return
      unmounted = true
      act(() => root.unmount())
      host.remove()
    }
    localCleanups.push(unmount)
    return {
      current: () => latest!,
      commits: () => commits,
      unmount,
    }
  }

  it('3.1 useLive 在刷新进行中、刷新失败与普通网络读失败时始终保留上次成功 view（仅 OtherVersion 清屏）', async () => {
    const v1 = makeFreshView(CALM_T0, {
      revision: 10,
      pick: 'go',
      keepWarm: makeWarm(true),
      keepAwake: makeAwake(true),
    })
    const refreshGate = deferred<LiveViewExt>()
    let failMode: 'none' | 'network' | 'other-version' = 'none'

    const channel = vi.fn(async (cmd: LiveCommand) => {
      if (cmd.kind === 'refresh') return refreshGate.promise
      if (failMode === 'network') throw new Error('network timeout')
      if (failMode === 'other-version') throw new OtherVersion(UPDATED)
      return structuredClone(v1)
    })

    const probe = await mountLiveProbe(channel)
    expect(probe.current().view?.revision).toBe(10)
    expect(probe.current().view?.pick).toBe('go')
    const snapRef = probe.current().view

    // 刷新进行中：refreshing === true，旧 view 原封保留
    let refreshDone: Promise<unknown> | undefined
    act(() => { refreshDone = probe.current().run({ kind: 'refresh' }) })
    await flush(0)
    expect(probe.current().refreshing).toBe(true)
    expect(probe.current().view).toBe(snapRef)

    // 刷新失败且随后补读也遇到普通网络失败：仍保留上次成功 view，不闪白屏
    failMode = 'network'
    await act(async () => {
      refreshGate.reject(new Error('network timeout'))
      await refreshDone
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(probe.current().refreshing).toBe(false)
    expect(probe.current().failure?.kind).toBe('refresh')
    expect(probe.current().view).toBe(snapRef)
    expect(probe.current().error).not.toBe('')

    // 再次普通 read 失败：仍保留上次成功 view
    await act(async () => {
      await probe.current().read()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(probe.current().view).toBe(snapRef)

    // 对照：遇到插件更新 OtherVersion 时才清空 view 并展示重开提示
    failMode = 'other-version'
    await act(async () => {
      await probe.current().read()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(probe.current().view).toBeUndefined()
    expect(probe.current().error).toBe(UPDATED)
  })

  it('3.2 revision 与外加字段（keepWarm/keepAwake/differences）均不变时跳过冗余更新；同 revision 下翻转任一外加字段立刻更新绝不吞状态', async () => {
    let backend = makeFreshView(CALM_T0, {
      revision: 42,
      keepWarm: makeWarm(true),
      keepAwake: makeAwake(true),
      differences: [],
    })
    const channel = vi.fn(async (cmd: LiveCommand) => {
      if (cmd.kind === 'setKeepWarm') {
        // 刻意保持 revision === 42 不变，模拟 SessionWarmer 切换未递增 Lines.version
        backend = { ...backend, keepWarm: { ...backend.keepWarm!, on: cmd.on } }
      } else if (cmd.kind === 'setKeepAwake') {
        backend = { ...backend, keepAwake: { ...backend.keepAwake!, enabled: cmd.enabled, state: cmd.enabled ? 'active' : 'idle' } }
      }
      return structuredClone(backend)
    })

    const probe = await mountLiveProbe(channel)
    expect(probe.current().view?.revision).toBe(42)
    expect(probe.current().view?.keepWarm?.on).toBe(true)

    const viewRef = probe.current().view
    const commitsStable = probe.commits()
    const callsBefore = channel.mock.calls.length

    // 在同一分钟内轮询 3 次（每次返回全新深拷贝对象，revision=42 与外加字段全部不变）
    for (let i = 0; i < 3; i++) {
      await flush(5_000)
    }
    expect(channel.mock.calls.length).toBeGreaterThanOrEqual(callsBefore + 3)
    expect(probe.current().view).toBe(viewRef)
    expect(probe.commits()).toBe(commitsStable)

    // 关键防吞锁 1：setKeepWarm 翻转 keepWarm.on，即便 revision 仍是 42，必须立刻更新
    await act(async () => {
      await probe.current().run({ kind: 'setKeepWarm', on: false })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(probe.commits()).toBeGreaterThan(commitsStable)
    expect(probe.current().view).not.toBe(viewRef)
    expect(probe.current().view?.revision).toBe(42)
    expect(probe.current().view?.keepWarm?.on).toBe(false)

    // 关键防吞锁 2：setKeepAwake 翻转 keepAwake.enabled，同 revision 必须立刻更新
    await act(async () => {
      await probe.current().run({ kind: 'setKeepAwake', enabled: false })
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(probe.current().view?.revision).toBe(42)
    expect(probe.current().view?.keepAwake?.enabled).toBe(false)

    // 关键防吞锁 3：同 revision 下 differences 出现新项，必须立刻更新
    backend = { ...backend, differences: [DIFF_GO] }
    await flush(5_000)
    expect(probe.current().view?.revision).toBe(42)
    expect(probe.current().view?.differences).toHaveLength(1)

    // 兼容旧宿主：两次 revision === undefined 绝不误判相等
    probe.unmount()
    const legacy1 = { ...backend, revision: undefined }
    const legacy2 = { ...backend, revision: undefined, pick: 'ollama' as const }
    let legacyStep = 0
    const legacyProbe = await mountLiveProbe(async () => structuredClone(++legacyStep === 1 ? legacy1 : legacy2))
    expect(legacyProbe.current().view?.revision).toBeUndefined()
    expect(legacyProbe.current().view?.pick).toBe('auto')
    await flush(5_000)
    expect(legacyProbe.current().view?.pick).toBe('ollama')
  })

  it('3.3 全链路 Dock UI：点击全会话保温快捷开关，后端返回相同 revision 仅翻转 keepWarm.on 时开关 aria-checked 立刻翻转', async () => {
    let view = makeFreshView(CALM_T0, {
      revision: 88,
      keepWarm: makeWarm(true),
    })
    const d = await mountDockFake(view, {
      preServed: true,
      handler: (cmd, cur) => {
        if (cmd.kind === 'setKeepWarm') {
          // 刻意保持 revision 恒为 88
          view = { ...cur, revision: 88, keepWarm: { ...cur.keepWarm!, on: cmd.on } }
          return structuredClone(view)
        }
        return structuredClone(view)
      },
    })
    await clickFake(d.trigger())
    const p = d.panel()!
    const quick = p.querySelector<HTMLElement>('[data-sfl="keep-warm-quick"]')!
    expect(quick).not.toBeNull()
    const sw = quick.querySelector<HTMLElement>('[role="switch"]')!
    expect(sw.getAttribute('aria-checked')).toBe('true')

    await clickFake(sw)
    expect(d.sent.some(c => c.kind === 'setKeepWarm' && c.on === false)).toBe(true)
    expect(quick.querySelector<HTMLElement>('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
  })
})

// ============================================================================
// 4. 直觉按钮排布与主驾驶舱透明指标
// ============================================================================

describe('0.6.0-T4 · 直觉按钮排布与主驾驶舱透明指标', () => {
  function buildCockpitView(now: number, over: Partial<LiveViewExt> = {}): LiveViewExt {
    const plan: EndpointPlan = {
      revision: 5,
      groups: [
        { id: 'go-busy', route: 'go', label: 'Go Busy', limit: 3 },
        { id: 'go-bleed', route: 'go', label: 'Go Bleed', limit: 3 },
        { id: 'go-slow', route: 'go', label: 'Go Slow', limit: 2 },
        { id: 'go-peak', route: 'go', label: 'Go Peak', limit: 2 },
        { id: 'ollama-1', route: 'ollama', label: 'Ollama 1', limit: 3 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
        { id: 'deepseek-api-main', route: 'deepseek-api', label: '官方余额', limit: 4 },
      ],
      endpoints: [
        { id: 'go-busy-ep', label: 'Go Busy', route: 'go', group: 'go-busy', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-bleed-ep', label: 'Go Bleed', route: 'go', group: 'go-bleed', limit: 3, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'go-slow-ep', label: 'Go Slow', route: 'go', group: 'go-slow', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
        { id: 'go-peak-ep', label: 'Go Peak', route: 'go', group: 'go-peak', limit: 2, enabled: true, providerRef: 'opencode-go-4' },
        { id: 'ollama-1-ep', label: 'Ollama 1', route: 'ollama', group: 'ollama-1', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
        { id: 'deepseek-api-1', label: '官方余额', route: 'deepseek-api', group: 'deepseek-api-main', limit: 4, enabled: false, providerRef: 'deepseek' },
      ],
    }
    const endpoints = statusesOf(plan, {
      'go-busy-ep': { inFlight: 2, groupInFlight: 2, groupLimit: 3, state: 'ready' },
    })
    const groups: LiveGroupStatus[] = [
      {
        id: 'go-busy', route: 'go', label: 'Go Busy', limit: 3, limitSource: 'default', limitMode: 'auto', inFlight: 2,
        speed: { ttftMs: 800, estMs: 2_000, samples: 6, updatedAt: now - 5_000, ready: true, tokPerSec: 68, quality: 'ok' },
        cache: { hitPct: 98.4, samples: 12 },
      },
      {
        id: 'go-bleed', route: 'go', label: 'Go Bleed', limit: 3, limitSource: 'default', limitMode: 'auto', inFlight: 0,
        speed: { ttftMs: 1_200, estMs: 3_000, samples: 5, updatedAt: now - 5_000, ready: true, tokPerSec: 45, quality: 'ok' },
        cache: { hitPct: 82.5, samples: 8, bleed: true },
      },
      {
        id: 'go-slow', route: 'go', label: 'Go Slow', limit: 2, limitSource: 'learned', limitMode: 'auto', inFlight: 0,
        speed: { ttftMs: 6_500, estMs: 14_000, samples: 8, updatedAt: now - 5_000, ready: true, tokPerSec: 18, quality: 'degraded', qualityReason: 'ttft' },
      },
      {
        id: 'go-peak', route: 'go', label: 'Go Peak', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 0,
      },
      {
        id: 'ollama-1', route: 'ollama', label: 'Ollama 1', limit: 3, limitSource: 'default', limitMode: 'auto', inFlight: 0,
      },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1, limitSource: 'default', limitMode: 'fixed', inFlight: 0 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '官方余额', limit: 4, limitSource: 'official', limitMode: 'fixed', inFlight: 0 },
    ]
    const accounts: LiveAccountMeter[] = [
      { route: 'go', group: 'go-busy', label: 'Go Busy', meter: freshGoMeter(now, 20, 30, 30), limit: 3, limitSource: 'default', inFlight: 2, usable: true },
      { route: 'go', group: 'go-bleed', label: 'Go Bleed', meter: freshGoMeter(now, 15, 25, 25), limit: 3, limitSource: 'default', inFlight: 0, usable: true, idleReason: 'weight-0' },
      { route: 'go', group: 'go-slow', label: 'Go Slow', meter: freshGoMeter(now, 20, 30, 30), limit: 2, limitSource: 'learned', inFlight: 0, usable: true, idleReason: 'slow' },
      { route: 'go', group: 'go-peak', label: 'Go Peak', meter: freshGoMeter(now, 10, 20, 20), limit: 2, limitSource: 'default', inFlight: 0, usable: true, idleReason: 'peak-2x' },
      { route: 'ollama', group: 'ollama-1', label: 'Ollama 1', meter: freshOllamaMeter(now, 18, 20), limit: 3, limitSource: 'default', inFlight: 0, usable: true },
    ]
    const channels: LiveChannelInfo[] = [
      {
        id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription', quota: 'go',
        peakMultiplier: 2, peakEndsAt: Date.UTC(2026, 11, 22, 8, 0, 0),
        enabled: true, limit: 10, usable: 10, limitSource: 'default', defaultProvider: 'opencode-go',
      },
      {
        id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription', quota: 'ollama',
        enabled: true, limit: 3, usable: 3, limitSource: 'default', defaultProvider: 'ollama-cloud',
      },
      {
        id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', billing: 'payg', quota: 'official',
        enabled: false, limit: 4, usable: 0, limitSource: 'official', defaultProvider: 'deepseek',
      },
    ]
    return makeFreshView(now, {
      revision: 30,
      endpointPlan: plan,
      endpoints,
      groups,
      accounts,
      channels,
      capacity: {
        totalInFlight: 2,
        totalLimit: 13,
        totalUsableLimit: 13,
        totalEffectiveLimit: 4,
        userTotalLimit: 4,
        atTotalCap: false,
        queuedByTotalCap: 0,
      },
      keepWarm: makeWarm(true),
      keepAwake: makeAwake(true),
      sharePolicy: { mode: 'ratio', weights: { 'go-busy': 60, 'go-bleed': 0, 'go-slow': 20, 'go-peak': 20, 'ollama-1': 50 }, order: [] },
      ...over,
    })
  }

  it('4.1 顶栏只有 refresh/close，全局并发条与缓存保温在账号表之前；官方余额与唯一的管理入口在固定底栏', async () => {
    vi.setSystemTime(PEAK_T0)
    const view = buildCockpitView(PEAK_T0, {
      capacity: {
        totalInFlight: 4,
        totalLimit: 13,
        totalUsableLimit: 13,
        totalEffectiveLimit: 4,
        userTotalLimit: 4,
        atTotalCap: true,
        queuedByTotalCap: 2,
      },
    })
    const d = await mountDockFake(view)
    await clickFake(d.trigger())
    const p = d.panel()!

    // 顶栏只有 refresh / close；唯一的 endpoints 在固定底栏
    const header = p.querySelector<HTMLElement>('[data-sfl="header"]')!
    const foot = p.querySelector<HTMLElement>('footer[data-sfl="panel-foot"]')!
    const endpointsBtn = foot.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')
    expect(p.querySelectorAll('[data-sfl="endpoints"]')).toHaveLength(1)
    const refreshBtn = header.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')
    const closeBtn = header.querySelector<HTMLButtonElement>('[data-sfl="close"]')
    expect(endpointsBtn).not.toBeNull()
    expect(refreshBtn).not.toBeNull()
    expect(closeBtn).not.toBeNull()
    expect(isBefore(refreshBtn!, closeBtn!)).toBe(true)

    // 全局并发条、缓存保温快捷开关排在首个账号表之前；官方余额在底栏、管理入口左边
    const firstAccount = p.querySelector<HTMLElement>('[data-sfl-account]')!
    const globalCap = p.querySelector<HTMLElement>('[data-sfl="global-cap"], [data-sfl="global-controls"]')!
    const keepWarmQuick = p.querySelector<HTMLElement>('[data-sfl="keep-warm-quick"]')!
    const officialRow = p.querySelector<HTMLElement>('[data-sfl="official-row"]')!
    expect(firstAccount).not.toBeNull()
    expect(globalCap).not.toBeNull()
    expect(keepWarmQuick).not.toBeNull()
    expect(officialRow).not.toBeNull()

    expect(isBefore(globalCap, firstAccount)).toBe(true)
    expect(isBefore(keepWarmQuick, firstAccount)).toBe(true)
    expect(officialRow.closest('[data-sfl="panel-foot"]')).toBe(foot)
    expect(isBefore(officialRow, endpointsBtn!)).toBe(true)

    // 全局并发条准确呈现 4/4、总上限 4、已达总上限与 2 条排队
    const capText = (globalCap.textContent ?? '').replace(/\s+/g, ' ')
    expect(capText).toMatch(/4\s*\/\s*4/)
    expect(capText).toContain('已达总上限')
    expect(capText).toMatch(/2\s*条排队/)

    // 两个快捷开关互不联动
    const warmSwitch = keepWarmQuick.querySelector<HTMLElement>('[role="switch"]')!
    const offSwitch = officialRow.querySelector<HTMLElement>('[role="switch"]')!
    expect(warmSwitch.getAttribute('aria-checked')).toBe('true')
    expect(offSwitch.getAttribute('aria-checked')).toBe('false')

    await clickFake(warmSwitch)
    expect(d.sent.some(c => c.kind === 'setKeepWarm' && c.on === false)).toBe(true)
    expect(d.sent.some(c => c.kind === 'setOfficial')).toBe(false)
    expect(officialRow.querySelector<HTMLElement>('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
  })

  it('4.2 主面板渲染账号实时 inFlight/limit、TTFT/TPS、cache.hitPct（bleed 高亮预警）、2× 峰时徽章与 idleReason 大白话', async () => {
    vi.setSystemTime(PEAK_T0)
    const d = await mountDockFake(buildCockpitView(PEAK_T0))
    await clickFake(d.trigger())
    const vis = visibleMainClone(d.panel()!)

    // 2× 峰时徽章仅出现在峰时的 Go 线，绝不误挂到非峰时的 Ollama 线
    const goLine = vis.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    const olLine = vis.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
    const peakBadge = goLine.querySelector<HTMLElement>('[data-sfl="peak-badge"]')
    expect(peakBadge).not.toBeNull()
    expect(peakBadge!.textContent).toMatch(/2\s*[×xX].*峰时/)
    expect(olLine.querySelector('[data-sfl="peak-badge"]')).toBeNull()

    // go-busy：实时 2/3、首字 0.8s、68 tok/s、健康缓存 98.4%（不误乘 100、不触发 bleed 警告）
    const busyRow = vis.querySelector<HTMLElement>('[data-sfl-account="go-busy"]')!
    const busyText = visibleMainText(busyRow)
    expect(busyText).toMatch(/\b2\s*\/\s*3\b/)
    expect(busyText).toMatch(/0\.8\s*(?:s|秒)/)
    expect(busyText).toMatch(/68\s*tok\/s/)
    expect(busyText).toContain('98.4%')
    expect(busyText).not.toContain('9840%')
    const busyCacheEl = busyRow.querySelector<HTMLElement>('[data-sfl="account-cache"]')
    expect(busyCacheEl).not.toBeNull()
    expect(busyCacheEl!.getAttribute('data-tone')).not.toBe('warn')
    expect(busyCacheEl!.textContent).not.toContain('偏低')

    // go-bleed：缓存 82.5% 且 bleed: true 高亮预警 + idleReason 大白话「比例 0」（和设置里「按我定的比例」同一个说法）
    const bleedRow = vis.querySelector<HTMLElement>('[data-sfl-account="go-bleed"]')!
    const bleedCacheEl = bleedRow.querySelector<HTMLElement>('[data-sfl="account-cache"]')!
    expect(bleedCacheEl).not.toBeNull()
    expect(bleedCacheEl.textContent).toContain('82.5%')
    const hasBleedCue = bleedCacheEl.getAttribute('data-bleed') === 'true'
      || bleedCacheEl.getAttribute('data-tone') === 'warn'
      || bleedCacheEl.getAttribute('data-tone') === 'low'
      || bleedCacheEl.classList.contains('sfl-warn-text')
      || /偏低/.test(bleedCacheEl.textContent ?? '')
    expect(hasBleedCue).toBe(true)

    const bleedReason = bleedRow.querySelector<HTMLElement>('[data-sfl="idle-reason"]')!
    expect(bleedReason).not.toBeNull()
    expect(bleedReason.textContent).toMatch(/比例\s*0/)
    expect(bleedReason.textContent).not.toContain('weight-0')

    // go-slow：TTFT 6.5s / 18 tok/s + idleReason 大白话（降速），绝不裸露英文枚举码
    const slowRow = vis.querySelector<HTMLElement>('[data-sfl-account="go-slow"]')!
    const slowText = visibleMainText(slowRow)
    expect(slowText).toMatch(/6\.5\s*(?:s|秒)/)
    expect(slowText).toMatch(/18\s*tok\/s/)
    const slowReason = slowRow.querySelector<HTMLElement>('[data-sfl="idle-reason"]')!
    expect(slowReason).not.toBeNull()
    expect(slowReason.textContent).toMatch(/降速|较慢/)
    expect(slowReason.textContent).not.toBe('slow')

    // go-peak：idleReason 大白话（2× 峰时避让），绝不裸露英文枚举码
    const peakRow = vis.querySelector<HTMLElement>('[data-sfl-account="go-peak"]')!
    const peakReason = peakRow.querySelector<HTMLElement>('[data-sfl="idle-reason"]')!
    expect(peakReason).not.toBeNull()
    expect(peakReason.textContent).toMatch(/2\s*[×xX].*峰时|峰时/)
    expect(peakReason.textContent).not.toBe('peak-2x')
  })

  it('4.3 多条 differences 不再只看第 1 条却全清，且排查草稿不含内部研发行话', async () => {
    const openedPrompts: string[] = []
    const draftHost: DraftHost = {
      ready: () => true,
      open: async prompt => {
        openedPrompts.push(prompt)
        return true
      },
    }
    const view = makeFreshView(CALM_T0, {
      revision: 35,
      differences: [DIFF_GO, DIFF_OLLAMA],
    })
    const d = await mountDockFake(view, { draftHost })
    await clickFake(d.trigger())
    const p = d.panel()!

    const card = p.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expect(card).not.toBeNull()

    // 点击第 1 条的「知道了」：只能标清第 1 条指纹，绝不能把用户没点开看的第 2 条一起清空！
    const firstDismiss = card.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!
    await clickFake(firstDismiss)

    const ackCmd = d.sent.find(
      (c): c is Extract<LiveCommand, { kind: 'markDifferencesSeen' }> => c.kind === 'markDifferencesSeen',
    )
    expect(ackCmd).toBeDefined()
    expect(ackCmd!.fingerprints).toEqual([DIFF_GO.fingerprint])
    expect(ackCmd!.fingerprints).not.toContain(DIFF_OLLAMA.fingerprint)

    // 第 2 条 Ollama 异常仍在未读列表中呈现
    const remainingCard = d.panel()!.querySelector<HTMLElement>('[data-sfl="diff-card"]')!
    expect(remainingCard).not.toBeNull()
    expect(remainingCard.textContent).toContain('Ollama')

    // 点击「新建排查草稿」：只包含当前条、不自动发送、且不含任何内部研发行话
    await clickFake(remainingCard.querySelector<HTMLButtonElement>('[data-sfl="diff-action"]')!)
    expect(openedPrompts).toHaveLength(1)
    const prompt = openedPrompts[0]!
    expect(prompt).toContain('unknown_error')
    expect(prompt).toContain('ollama')
    expect(prompt).toContain('0.6.0')
    for (const jargon of ['桥接器', 'harness-bridge', '源码副本', '主控', '子智能体', 'SOP', 'Wave', 'Track', '派工']) {
      expect(prompt).not.toContain(jargon)
    }
  })
})

// ============================================================================
// 5. 三合一管理页交互与并发防翻倍
// ============================================================================

describe('0.6.0-T5 · 三合一管理页交互与并发防翻倍', () => {
  it('5.1 TotalLimitControl 直接位于管理页顶部可见区（自动态亦直接露出，不在折叠 details 内）', async () => {
    const view = makeFreshView(CALM_T0, {
      revision: 50,
      keepWarm: makeWarm(true),
      keepAwake: makeAwake(true),
      capacity: {
        totalInFlight: 1,
        totalLimit: 5,
        totalUsableLimit: 5,
        totalEffectiveLimit: 5,
        // 明确处于自动态（无 userTotalLimit）
      },
    })
    const d = await mountDockFake(view)
    await clickFake(d.trigger())
    await clickFake(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    const totalCtrl = p.querySelector<HTMLElement>('[data-sfl="total-limit-control"]')!
    const editor = p.querySelector<HTMLElement>('[data-sfl="endpoint-editor"]')!
    expect(totalCtrl).not.toBeNull()
    expect(editor).not.toBeNull()
    // 绝不藏在任何未展开的 <details> 中
    expect(totalCtrl.closest('details:not([open])')).toBeNull()
    // 位于账号编辑区之前（顶部可见区）
    expect(isBefore(totalCtrl, editor)).toBe(true)
    // 自动按钮直接可见且处于选中态
    const autoBtn = totalCtrl.querySelector<HTMLButtonElement>('[data-sfl="total-limit-auto"]')!
    expect(autoBtn).not.toBeNull()
    expect(autoBtn.getAttribute('aria-pressed')).toBe('true')

    // 直接点击预设「4 条」立即生效
    await clickFake(totalCtrl.querySelector<HTMLButtonElement>('[data-sfl-total-preset="4"]')!)
    expect(d.sent.some(c => c.kind === 'setTotalLimit' && c.limit === 4)).toBe(true)
  })

  it('5.2 keep-warm 排在后台选项第一项，正确计入 background-summary 开关数（compaction 不计入）', async () => {
    const view = makeFreshView(CALM_T0, {
      revision: 51,
      keepWarm: makeWarm(true),
      keepAwake: makeAwake(true, 'active'),
      compaction: {
        preset: 'balanced',
        declaredWindow: 512_000,
        lineWindow: 1_000_000,
        triggerTokens: 409_600,
      },
    })
    const d = await mountDockFake(view)
    await clickFake(d.trigger())
    await clickFake(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    const bgHead = p.querySelector<HTMLElement>('[data-sfl="background-settings"]')!
    const keepWarmSec = p.querySelector<HTMLElement>('[data-sfl="keep-warm"]')!
    const keepAwakeSec = p.querySelector<HTMLElement>('[data-sfl="keep-awake-section"]')!
    const bgSummary = p.querySelector<HTMLButtonElement>('[data-sfl="background-summary"]')!
    expect(bgHead).not.toBeNull()
    expect(keepWarmSec).not.toBeNull()
    expect(keepAwakeSec).not.toBeNull()
    expect(bgSummary).not.toBeNull()

    // keep-warm 紧跟后台标题之后、排在 keep-awake-section 之前（第一项）
    expect(isBefore(bgHead, keepWarmSec)).toBe(true)
    expect(isBefore(keepWarmSec, keepAwakeSec)).toBe(true)
    // 开启计数 = 2（keep-warm + keep-awake，不含 compaction-preset）
    expect((bgSummary.textContent ?? '').replace(/\s+/g, ' ')).toMatch(/已开\s*2\s*项/)

    // 关闭 keep-warm -> 计数降为 1
    await clickFake(keepWarmSec.querySelector<HTMLElement>('[role="switch"]')!)
    expect(d.sent.some(c => c.kind === 'setKeepWarm' && c.on === false)).toBe(true)
    expect(keepWarmSec.querySelector<HTMLElement>('[role="switch"]')?.getAttribute('aria-checked')).toBe('false')
    expect((p.querySelector('[data-sfl="background-summary"]')?.textContent ?? '').replace(/\s+/g, ' ')).toMatch(/已开\s*1\s*项/)

    // 再关闭 keep-awake -> 计数降为 0
    await clickFake(keepAwakeSec.querySelector<HTMLElement>('[role="switch"]')!)
    expect((p.querySelector('[data-sfl="background-summary"]')?.textContent ?? '').replace(/\s+/g, ' ')).toMatch(/已开\s*0\s*项/)
  })

  it('5.3 refreshing === true 不锁死管理页表单，刷新期间仍可直接修改总上限与后台开关', async () => {
    const refreshGate = deferred<LiveViewExt>()
    let state = makeFreshView(CALM_T0, {
      revision: 60,
      keepWarm: makeWarm(true),
      keepAwake: makeAwake(true),
      capacity: { totalInFlight: 0, totalLimit: 5, totalUsableLimit: 5, totalEffectiveLimit: 5 },
    })

    const d = await mountDockFake(state, {
      preServed: true,
      handler: async cmd => {
        if (cmd.kind === 'refresh') return refreshGate.promise
        if (cmd.kind === 'setTotalLimit') {
          state = {
            ...state,
            revision: (state.revision ?? 60) + 1,
            capacity: {
              ...state.capacity,
              totalEffectiveLimit: cmd.limit === null ? 5 : Math.min(5, cmd.limit),
              ...(cmd.limit === null ? { userTotalLimit: undefined } : { userTotalLimit: cmd.limit }),
            },
          }
        }
        if (cmd.kind === 'setKeepWarm' && state.keepWarm) {
          state = { ...state, keepWarm: { ...state.keepWarm, on: cmd.on } }
        }
        return structuredClone(state)
      },
    })

    await clickFake(d.trigger())
    await clickFake(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    // 在管理页发起只读 refresh，并保持挂起（refreshing === true）
    const refreshBtn = p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!
    await clickFake(refreshBtn)
    expect(refreshBtn.getAttribute('aria-busy')).toBe('true')

    // 表单控件绝不被 refreshing 锁死
    const totalInput = p.querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')!
    const preset4 = p.querySelector<HTMLButtonElement>('[data-sfl-total-preset="4"]')!
    const ratioRadio = p.querySelector<HTMLButtonElement>('[data-sfl-share-mode="ratio"]')!
    const warmSwitch = p.querySelector<HTMLElement>('[data-sfl="keep-warm"] [role="switch"]')!

    expect(totalInput.readOnly).toBe(false)
    expect(totalInput.disabled).toBe(false)
    expect(preset4.getAttribute('aria-disabled')).toBeNull()
    expect(ratioRadio.getAttribute('aria-disabled')).toBeNull()
    expect(warmSwitch.getAttribute('aria-disabled')).toBeNull()

    // 刷新仍未返回时直接点击「4 条」：必须立即提交并生效
    await clickFake(preset4)
    expect(d.sent.some(c => c.kind === 'setTotalLimit' && c.limit === 4)).toBe(true)
    expect(p.querySelector<HTMLButtonElement>('[data-sfl-total-preset="4"]')?.getAttribute('aria-pressed')).toBe('true')

    // 晚到的旧 refresh 返回后不能把刚设好的 4 冲回旧态
    await act(async () => {
      refreshGate.resolve(makeFreshView(CALM_T0, { revision: 60 }))
      await vi.advanceTimersByTimeAsync(0)
    })
    await settleUi()
    expect(p.querySelector<HTMLButtonElement>('[data-sfl-total-preset="4"]')?.getAttribute('aria-pressed')).toBe('true')
  })

  it('5.4 多 Key 账号连点固定 3 次，上限保持账号级硬帽 3 绝不翻倍成 6', async () => {
    const plan: EndpointPlan = validateEndpoints({
      revision: 1,
      groups: [
        { id: 'go-multi', route: 'go', label: 'Go Multi', limit: 3 },
        { id: 'ollama-off', route: 'ollama', label: 'Ollama Off', limit: 3 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-k1', label: 'Key 1', route: 'go', group: 'go-multi', limit: 3, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-k2', label: 'Key 2', route: 'go', group: 'go-multi', limit: 3, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'ollama-1', label: 'Ollama Off', route: 'ollama', group: 'ollama-off', limit: 3, enabled: false, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    })
    const host = makeLinesHost(plan, { 'go-multi': freshGoMeter(CALM_T0) })
    await host.lines.refresh(new AbortController().signal)

    const d = await mountDockFake(host.viewOf('sess-mk'), {
      id: 'sess-mk',
      preServed: true,
      handler: cmd => host.handle('sess-mk', cmd),
    })
    await clickFake(d.trigger())
    await clickFake(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    const grpDet = p.querySelector<HTMLDetailsElement>('[data-sfl="limit-control"][data-sfl-group-limit="go-multi"]')!
    expect(grpDet).not.toBeNull()
    // 0.6.0 单一入口：不应出现两套相互打架的 g:go-multi:limit 输入框
    expect(p.querySelectorAll('[data-sfl-field="g:go-multi:limit"]').length).toBeLessThanOrEqual(1)
    grpDet.open = true

    const fixedIn = grpDet.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    const fixedBtn = grpDet.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!
    // 初始自动态：输入框为空（placeholder 标当前 3）或直接显示 3，绝不可误算成 6
    expect(fixedIn.value === '' || fixedIn.value === '3').toBe(true)
    expect(`${fixedIn.value} ${fixedIn.placeholder}`).toContain('3')
    expect(`${fixedIn.value} ${fixedIn.placeholder}`).not.toContain('6')

    // 连续点击「固定」3 次（第 1 次直接按当前上限固定，后续连点与重填 3）：
    // 每轮后后端与 UI 均严格保持账号级硬帽 3，绝不翻倍为 6 或 12
    for (let i = 0; i < 3; i++) {
      if (i > 0) setTextInputFake(fixedIn, '3')
      await clickFake(fixedBtn)
      await settleUi()

      const v = host.lines.view('sess-mk')
      expect(v.groups.find(g => g.id === 'go-multi')).toMatchObject({ limit: 3, limitMode: 'fixed' })
      expect(v.accounts.find(a => a.group === 'go-multi')?.limit).toBe(3)
      expect(v.capacity.totalEffectiveLimit).toBe(3)
      expect(v.capacity.totalUsableLimit).toBe(3)
      expect(grpDet.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')?.value).toBe('3')
    }
  })
})
