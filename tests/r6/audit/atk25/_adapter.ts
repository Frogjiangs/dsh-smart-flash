/**
 * atk25 · Smart Flash 0.2.25 对抗测试统一适配器与全离线假上游框架
 *
 * 合并 `nopaid`（官方余额开关 + 最多并行路数）与 `share`（「平时怎么分」三选一）后，
 * 如最终命令名、配置字段名或持久化文件名与默认约定有差异，仅需修改顶部 `ATK25_CONTRACT`
 * 块（约 1 分钟），其余全部用例与 400 种子不变量 fuzz 无需改动即可直接运行。
 *
 * 严格约束：
 * - 100% 离线，任何未拦截 URL 立刻抛错，绝不发真实网络请求；
 * - 默认严格按 0.2.25 最终合约断言，绝不静默跳过；
 * - 仅用于合并前验证测试脚手架的兼容模式需显式传 `ATK25_COMPAT_V25I=1`（默认关闭）。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { vi } from 'vitest'
import type { GenerateOptions, LlmRequestPurpose, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { defaultEndpoints, validateEndpoints, type EndpointConfig, type EndpointPlan, type PoolGroup } from '../../../../src/endpoints.ts'
import * as Flash from '../../../../subscription/index.ts'
import { DEFAULT_REGISTRY, GO_CHAT_URL, GO_FLASH_MODEL, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL } from '../../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding, type LiveRoute } from '../../../../subscription/contracts.ts'
// 0.3.0: routing.ts is gone; the router helpers below probe method names on whatever object they are given (Lines).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SubscriptionRouter = any
import { chatReply, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply, type WireCall } from '../../service/host-fixture.ts'
import * as Bridge from '../../../../../harness-bridge/src/live-index.ts'
import { enrollDevice } from '../../../../../harness-bridge/src/remembered-device.ts'
import { RememberedClient } from '../../../../../harness-bridge/src/remembered-client.ts'
import { JobStore } from '../../../../../harness-bridge/src/store.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'session-title': true
    'compaction': true
    'auto-review': true
    'timeline-report': true
    'atk25-summary': true
  }
}

// ============================================================================
// 1. 0.2.25 合并对接区（合并 nopaid + share 后如命名有差异，仅改此处）
// ============================================================================

export type ShareMode = 'balance' | 'ratio' | 'order'

export interface SharePolicyInput {
  mode: ShareMode
  /** 按比例模式：账号键（groupId / accountKey）→ 0..100（步长 10） */
  weights?: Record<string, number>
  /** 按顺序模式：账号键（groupId / accountKey）从高到低排列 */
  order?: string[]
}

export interface OfficialToggleInput {
  enabled: boolean
  maxParallel?: number
}

export interface OfficialStatusSnapshot {
  routeId: string
  configured: boolean
  enabled: boolean
  maxParallel?: number
  inFlight: number
  statusText: string
  insufficientBalance: boolean
  balanceText?: string
  raw: Record<string, unknown>
}

export interface ShareStateSnapshot {
  mode?: ShareMode
  weights?: Record<string, number>
  order?: string[]
  steps?: Record<string, number>
  autoNextGroup?: string
  autoNextRoute?: string
  autoNextReason?: string
  raw: Record<string, unknown>
}

/**
 * 唯一需要与 `nopaid` / `share` 实际实现核对的映射表。
 * 优先级：排在前面的候选命令/方法/字段会先尝试；命中首个支持的接口即生效。
 */
export const ATK25_CONTRACT = {
  /** 官方余额线路在 channels/endpointPlan/pick 中可能使用的 routeId（按优先顺序匹配） */
  officialRouteIds: ['deepseek-api', 'official', 'deepseek-official', 'deepseek'] as readonly string[],
  /** 官方余额供应商在 DSH llm-pi-ai 中的 providerId */
  officialProviderId: 'deepseek',
  /** 官方余额模型名 */
  officialModelId: 'deepseek-flash',
  /** 官方余额默认并发路数（NEW.md 第 1 条） */
  officialDefaultParallel: 4,
  /** 官方余额 402 后必须展示的状态文案（NEW.md 第 5 条） */
  officialInsufficientText: '官方余额不足',
  /** 停了超过 30 分钟的对话重新参加分配（SPEC.md 公共规则） */
  sessionIdleReallocMs: 30 * 60_000,
  /** 慢超过 3 倍往后排（SPEC.md 第 1 条） */
  slowDemoteRatio: 3,
  /** Ollama 缺重置日按 30 天算（SPEC.md 第 1 条） */
  ollamaDefaultDays: 30,
  /** 合并后如命令名不同，可直接把最终命令名放到数组第一位 */
  officialPanelCommands: [
    (i: OfficialToggleInput) => ({ kind: 'setOfficialBalance', enabled: i.enabled, ...(i.maxParallel === undefined ? {} : { maxParallel: i.maxParallel, limit: i.maxParallel }) }),
    (i: OfficialToggleInput) => ({ kind: 'setOfficial', enabled: i.enabled, ...(i.maxParallel === undefined ? {} : { limit: i.maxParallel, maxParallel: i.maxParallel }) }),
    (i: OfficialToggleInput) => ({ kind: 'toggleOfficial', enabled: i.enabled, ...(i.maxParallel === undefined ? {} : { limit: i.maxParallel }) }),
    (i: OfficialToggleInput) => ({ kind: 'setOfficialSwitch', enabled: i.enabled, ...(i.maxParallel === undefined ? {} : { limit: i.maxParallel }) }),
  ] as readonly ((input: OfficialToggleInput) => Record<string, unknown>)[],
  /** 仅设置官方并行路数时可能使用的独立命令（若与开关同命令则上面已覆盖） */
  officialLimitPanelCommands: [
    (limit: number) => ({ kind: 'setOfficialLimit', limit, maxParallel: limit }),
    (limit: number) => ({ kind: 'setOfficialParallel', limit, maxParallel: limit }),
  ] as readonly ((limit: number) => Record<string, unknown>)[],
  /** 「平时怎么分」面板命令候选（按优先顺序探测）。合并后的 0.2.25 实际命令（contracts.ts LiveCommand）：
   * `{ kind: 'setSharePolicy', policy: { mode, weights?, order? } }`，排第一。 */
  sharePanelCommands: [
    (p: SharePolicyInput) => ({ kind: 'setSharePolicy', policy: { mode: p.mode, ...(p.weights ? { weights: p.weights } : {}), ...(p.order ? { order: p.order } : {}) } }),
    (p: SharePolicyInput) => ({ kind: 'setSharePolicy', mode: p.mode, ...(p.weights ? { weights: p.weights, ratios: p.weights } : {}), ...(p.order ? { order: p.order } : {}) }),
    (p: SharePolicyInput) => ({ kind: 'setDistribution', mode: p.mode, ...(p.weights ? { weights: p.weights, ratios: p.weights } : {}), ...(p.order ? { order: p.order } : {}) }),
    (p: SharePolicyInput) => ({ kind: 'setAllocation', mode: p.mode, ...(p.weights ? { weights: p.weights, ratios: p.weights } : {}), ...(p.order ? { order: p.order } : {}) }),
    (p: SharePolicyInput) => ({ kind: 'setRoutingMode', mode: p.mode, ...(p.weights ? { weights: p.weights, ratios: p.weights } : {}), ...(p.order ? { order: p.order } : {}) }),
    (p: SharePolicyInput) => ({ kind: 'setBalancePolicy', mode: p.mode, ...(p.weights ? { weights: p.weights, ratios: p.weights } : {}), ...(p.order ? { order: p.order } : {}) }),
  ] as readonly ((policy: SharePolicyInput) => Record<string, unknown>)[],
  /** SubscriptionRouter 上直接设置「平时怎么分」的候选方法名 */
  shareRouterMethods: ['setSharePolicy', 'setDistribution', 'setAllocation', 'setRoutingPolicy', 'setBalancePolicy', 'setShare'] as readonly string[],
  /** SubscriptionRouter 上直接切换官方余额开关的候选方法名 */
  officialRouterMethods: ['setOfficialBalance', 'setOfficial', 'toggleOfficial', 'setOfficialSwitch'] as readonly string[],
  /** 旧版 payg-consent.json 迁移文件名 */
  legacyConsentFilename: 'payg-consent.json',
  /** share 持久化文件名候选（用于落盘/损坏/重启校验） */
  shareStateFilenames: ['share-policy.json', 'distribution.json', 'allocation.json', 'routing-share.json', 'share.json', 'share-state.json'] as readonly string[],
} as const

/** 显式提示合并后需在 _adapter.ts 对接具体命令/方法名，而非静默跳过 */
export class Atk25AdapterPendingError extends Error {
  readonly code = 'ATK25_ADAPTER_PENDING'
  constructor(feature: string, detail: string) {
    super(`[ATK25_ADAPTER_PENDING:${feature}] ${detail}（合并 nopaid/share 后请在 tests/r6/audit/atk25/_adapter.ts 顶部 ATK25_CONTRACT 对齐命令/方法名）`)
    this.name = 'Atk25AdapterPendingError'
  }
}

const COMPAT_V25I = process.env.ATK25_COMPAT_V25I === '1'

const isUnsupportedCmdError = (err: unknown): boolean => {
  const msg = err instanceof Error ? err.message : String(err)
  return /不支持的订阅操作|unknown command|unsupported/i.test(msg)
}

export type PanelRpc = (command: Record<string, unknown>, sessionId?: string) => Promise<Record<string, any>>

/**
 * 探测当前 Host 使用的官方余额 routeId（如 `deepseek-api` / `official`）。
 */
export function detectOfficialRouteId(view: Record<string, any>): string {
  const channels = Array.isArray(view.channels) ? view.channels as Array<{ id?: string }> : []
  for (const id of ATK25_CONTRACT.officialRouteIds) {
    if (channels.some(c => c.id === id)) return id
  }
  const eps = Array.isArray(view.endpointPlan?.endpoints) ? view.endpointPlan.endpoints as Array<{ route?: string; providerRef?: string }> : []
  for (const id of ATK25_CONTRACT.officialRouteIds) {
    if (eps.some(e => e.route === id && (e.providerRef === undefined || e.providerRef === 'deepseek' || e.providerRef === 'deepseek-official'))) {
      return id
    }
  }
  if (view.official && typeof view.official === 'object' && typeof view.official.route === 'string') {
    return view.official.route
  }
  return 'deepseek-api'
}

/**
 * 切换官方余额开关与并行路数（NEW.md 第 1/2/4 条）。
 * - `strictNewContract = true` 时（默认）严禁使用旧版 `confirmPaid`/`capUsd`/`price` 兜底；
 * - 仅当 `ATK25_COMPAT_V25I=1` 且 `strictNewContract = false` 时允许用 v25i `optInChannel` 跑脚手架冒烟。
 */
/**
 * 合并后的 0.2.25 实际合约（nopaid）：官方余额没有单独命令，它是「管理线路和账号」里的一行。
 * 开关 = 这一行的 `enabled`（开即同意，Host 按 enabled 写 paidApproved），「最多同时」= 这一行与它的账号组的 `limit`；
 * 面板把整张表用 `saveEndpoints` 存回。没有官方行时返回 undefined。
 */
export function officialPlanEdit(
  plan: Record<string, any>,
  routeId: string,
  input: { enabled?: boolean; maxParallel?: number },
): Record<string, any> | undefined {
  const next = structuredClone(plan) as { groups: Array<Record<string, any>>; endpoints: Array<Record<string, any>> }
  const rows = (next.endpoints ?? []).filter(e => e.route === routeId)
  if (!rows.length) return undefined
  for (const row of rows) {
    if (input.enabled !== undefined) { row.enabled = input.enabled; row.paidApproved = input.enabled }
    if (input.maxParallel !== undefined) row.limit = input.maxParallel
  }
  if (input.maxParallel !== undefined) {
    for (const g of next.groups ?? []) if (g.route === routeId) g.limit = input.maxParallel
  }
  return next
}

export async function setOfficialBalance(
  panel: PanelRpc,
  input: OfficialToggleInput,
  options: { strictNewContract?: boolean } = {},
): Promise<Record<string, any>> {
  const strict = options.strictNewContract ?? !COMPAT_V25I
  if (strict) {
    const current = await panel({ kind: 'read' })
    const plan = current.endpointPlan ? officialPlanEdit(current.endpointPlan, detectOfficialRouteId(current), input) : undefined
    if (plan) return await panel({ kind: 'saveEndpoints', plan })
  }
  let lastUnsupported: unknown
  for (const build of ATK25_CONTRACT.officialPanelCommands) {
    try {
      const view = await panel(build(input))
      // 若设置并行路数未随开关一起生效，再尝试独立限流命令或 setLimitMode
      if (input.maxParallel !== undefined && input.enabled) {
        const snap = readOfficialStatus(view)
        if (snap.maxParallel !== input.maxParallel) {
          return await setOfficialMaxParallel(panel, input.maxParallel, view)
        }
      }
      return view
    } catch (err) {
      if (isUnsupportedCmdError(err)) {
        lastUnsupported = err
        continue
      }
      throw err
    }
  }
  if (!strict) {
    // 仅 ATK25_COMPAT_V25I=1 用于合并前冒烟：旧版 v25i 走 optInChannel + setLimitMode
    const view = await panel({
      kind: 'optInChannel',
      providerId: ATK25_CONTRACT.officialProviderId,
      enabled: input.enabled,
      ...(input.enabled ? { confirmPaid: true } : {}),
    })
    if (input.enabled && input.maxParallel !== undefined) {
      return await setOfficialMaxParallel(panel, input.maxParallel, view)
    }
    return view
  }
  throw new Atk25AdapterPendingError(
    'official-toggle',
    `面板尚未支持 0.2.25 官方余额开关命令（最后错误：${lastUnsupported instanceof Error ? lastUnsupported.message : String(lastUnsupported)}）`,
  )
}

export async function setOfficialMaxParallel(
  panel: PanelRpc,
  limit: number,
  currentView?: Record<string, any>,
): Promise<Record<string, any>> {
  if (!COMPAT_V25I) {
    // 0.2.25 合约：「最多同时」是官方行的上限，和开关一起经 saveEndpoints 保存（不改开关状态）。
    const current = await panel({ kind: 'read' })
    const plan = current.endpointPlan ? officialPlanEdit(current.endpointPlan, detectOfficialRouteId(current), { maxParallel: limit }) : undefined
    if (plan) return await panel({ kind: 'saveEndpoints', plan })
  }
  for (const build of ATK25_CONTRACT.officialLimitPanelCommands) {
    try {
      return await panel(build(limit))
    } catch (err) {
      if (!isUnsupportedCmdError(err)) throw err
    }
  }
  const view = currentView ?? await panel({ kind: 'read' })
  const routeId = detectOfficialRouteId(view)
  const group = (view.groups as Array<{ id: string; route: string }> | undefined)?.find(g => g.route === routeId)
    ?? (view.endpointPlan?.groups as Array<{ id: string; route: string }> | undefined)?.find(g => g.route === routeId)
  if (group) {
    return await panel({ kind: 'setLimitMode', groupId: group.id, mode: 'fixed', limit })
  }
  throw new Atk25AdapterPendingError('official-limit', `未找到官方余额对应的组或并发设置命令（route=${routeId}）`)
}

/**
 * 从面板 view 中统一读取官方余额行状态。
 */
export function readOfficialStatus(view: Record<string, any>): OfficialStatusSnapshot {
  const routeId = detectOfficialRouteId(view)
  const offObj = view.official && typeof view.official === 'object' ? view.official as Record<string, any> : undefined
  const channels = Array.isArray(view.channels) ? view.channels as Array<Record<string, any>> : []
  const ch = channels.find(c => c.id === routeId)
  const endpoints = Array.isArray(view.endpoints) ? view.endpoints as Array<Record<string, any>> : []
  const ep = endpoints.find(e => e.route === routeId)
  const groups = Array.isArray(view.groups) ? view.groups as Array<Record<string, any>> : []
  const grp = groups.find(g => g.route === routeId)
  const meter = (view.meters as Record<string, any> | undefined)?.[routeId]
  const providers = Array.isArray(view.providers) ? view.providers as Array<{ id?: string }> : []
  const configured = offObj?.configured !== undefined
    ? Boolean(offObj.configured)
    : providers.some(p => p.id === 'deepseek' || p.id === 'deepseek-official')
  const enabled = offObj?.enabled !== undefined
    ? Boolean(offObj.enabled)
    : ch?.enabled !== undefined
    ? Boolean(ch.enabled)
    : Boolean(ep?.enabled && (ep?.paidApproved !== false))
  const maxParallel = typeof offObj?.maxParallel === 'number' ? offObj.maxParallel
    : typeof offObj?.limit === 'number' ? offObj.limit
    : typeof grp?.limit === 'number' ? grp.limit
    : typeof ch?.limit === 'number' ? ch.limit
    : typeof ep?.limit === 'number' ? ep.limit
    : undefined
  const inFlight = typeof offObj?.inFlight === 'number' ? offObj.inFlight
    : typeof grp?.inFlight === 'number' ? grp.inFlight
    : typeof ep?.inFlight === 'number' ? ep.inFlight
    : 0
  const pieces = [
    offObj?.status, offObj?.statusText, offObj?.reason, offObj?.message,
    ep?.reason, meter?.reason, view.message,
  ].filter((x): x is string => typeof x === 'string' && x.length > 0)
  const statusText = pieces.join(' | ')
  const insufficientBalance = statusText.includes(ATK25_CONTRACT.officialInsufficientText)
    || offObj?.insufficientBalance === true
    || offObj?.state === 'insufficient'
  const balanceText = typeof offObj?.balanceText === 'string' ? offObj.balanceText
    : typeof offObj?.balance === 'string' ? offObj.balance
    : typeof offObj?.balance === 'number' ? String(offObj.balance)
    : typeof meter?.balanceText === 'string' ? meter.balanceText
    : undefined
  return {
    routeId,
    configured,
    enabled,
    ...(maxParallel === undefined ? {} : { maxParallel }),
    inFlight,
    statusText,
    insufficientBalance,
    ...(balanceText === undefined ? {} : { balanceText }),
    raw: { offObj, ch, ep, grp, meter },
  }
}

/**
 * 检查第三方非订阅中转商是否仍暴露在渠道、发现列表或已启用计划中（NEW.md 第 7 条：不列出来，不可选，不发请求）。
 */
export function isThirdPartyExposed(view: Record<string, any>, providerId: string, routeId?: string): boolean {
  const pid = providerId.toLowerCase()
  const rid = routeId?.toLowerCase()
  const channels = Array.isArray(view.channels) ? view.channels as Array<Record<string, any>> : []
  if (channels.some(c =>
    String(c.id ?? '').toLowerCase() === rid
    || String(c.defaultProvider ?? '').toLowerCase() === pid
  )) return true
  const discovered = Array.isArray(view.discovered) ? view.discovered as Array<Record<string, any>> : []
  if (discovered.some(d =>
    String(d.providerId ?? '').toLowerCase() === pid
    && d.status !== 'excluded'
  )) return true
  const eps = Array.isArray(view.endpointPlan?.endpoints) ? view.endpointPlan.endpoints as Array<Record<string, any>> : []
  if (eps.some(e =>
    e.enabled === true
    && (String(e.providerRef ?? '').toLowerCase() === pid || (rid !== undefined && String(e.route ?? '').toLowerCase() === rid))
  )) return true
  return false
}

/**
 * 在面板 RPC 层设置「平时怎么分」策略（SPEC.md）。
 */
export async function setSharePolicyViaPanel(panel: PanelRpc, policy: SharePolicyInput): Promise<Record<string, any>> {
  let lastUnsupported: unknown
  for (const build of ATK25_CONTRACT.sharePanelCommands) {
    try {
      return await panel(build(policy))
    } catch (err) {
      if (isUnsupportedCmdError(err)) {
        lastUnsupported = err
        continue
      }
      throw err
    }
  }
  throw new Atk25AdapterPendingError(
    'share-panel',
    `面板尚未支持 0.2.25「平时怎么分」策略命令（mode=${policy.mode}，最后错误：${lastUnsupported instanceof Error ? lastUnsupported.message : String(lastUnsupported)}）`,
  )
}

/**
 * 在 SubscriptionRouter 实例上直接设置「平时怎么分」策略。
 */
export function setSharePolicyOnRouter(router: SubscriptionRouter, policy: SharePolicyInput): void {
  const anyRouter = router as unknown as Record<string, unknown>
  for (const fnName of ATK25_CONTRACT.shareRouterMethods) {
    const fn = anyRouter[fnName]
    if (typeof fn === 'function') {
      ;(fn as (p: Record<string, unknown>) => void).call(router, {
        mode: policy.mode,
        ...(policy.weights ? { weights: policy.weights, ratios: policy.weights } : {}),
        ...(policy.order ? { order: policy.order } : {}),
      })
      return
    }
  }
  throw new Atk25AdapterPendingError(
    'share-router',
    `SubscriptionRouter 尚未暴露「平时怎么分」设置方法（已探测：${ATK25_CONTRACT.shareRouterMethods.join(', ')}）`,
  )
}

/**
 * 在 SubscriptionRouter 实例上直接切换官方余额开关（支持运行中关开关）。
 */
export function setOfficialOnRouter(router: SubscriptionRouter, input: OfficialToggleInput): void {
  if (!COMPAT_V25I) {
    // 0.2.25 合约：路由器上没有单独的开关方法，面板保存的就是整张表（router.save），运行中也必须能存。
    const view = router.view('atk25-official-switch') as unknown as Record<string, any>
    const plan = view.endpointPlan ? officialPlanEdit(view.endpointPlan, detectOfficialRouteId(view), input) : undefined
    if (plan) {
      router.save(plan as unknown as EndpointPlan)
      return
    }
  }
  const anyRouter = router as unknown as Record<string, unknown>
  for (const fnName of ATK25_CONTRACT.officialRouterMethods) {
    const fn = anyRouter[fnName]
    if (typeof fn === 'function') {
      ;(fn as (i: Record<string, unknown>) => void).call(router, {
        enabled: input.enabled,
        ...(input.maxParallel === undefined ? {} : { maxParallel: input.maxParallel, limit: input.maxParallel }),
      })
      return
    }
  }
  throw new Atk25AdapterPendingError(
    'official-router',
    `SubscriptionRouter 尚未暴露运行中官方余额开关方法（已探测：${ATK25_CONTRACT.officialRouterMethods.join(', ')}）`,
  )
}

/**
 * 从 view 中读取「平时怎么分」当前状态与「下一个新对话走谁」预测。
 */
export function readShareState(view: Record<string, any>): ShareStateSnapshot {
  // 合并后的 0.2.25 实际字段：view.sharePolicy（mode/weights/order/counts）与 view.nextAuto（route/group/label/reason）。
  const rawShare = (view.sharePolicy ?? view.share ?? view.distribution ?? view.allocation ?? view.routingPolicy ?? {}) as Record<string, any>
  const accounts = Array.isArray(view.accounts) ? view.accounts as Array<Record<string, any>> : []
  const nextAcc = accounts.find(a => a.autoNext === true)
  const autoNextObj = (view.autoNext ?? view.nextAuto ?? rawShare.next) as Record<string, any> | undefined
  const mode = (rawShare.mode ?? view.shareMode ?? view.distributionMode) as ShareMode | undefined
  const weights = (rawShare.weights ?? rawShare.ratios) as Record<string, number> | undefined
  const order = Array.isArray(rawShare.order) ? rawShare.order as string[] : undefined
  const steps = (rawShare.steps ?? rawShare.counts) as Record<string, number> | undefined
  return {
    ...(mode ? { mode } : {}),
    ...(weights ? { weights } : {}),
    ...(order ? { order } : {}),
    ...(steps ? { steps } : {}),
    autoNextGroup: (typeof autoNextObj?.group === 'string' ? autoNextObj.group : undefined) ?? (typeof nextAcc?.group === 'string' ? nextAcc.group : undefined),
    autoNextRoute: (typeof autoNextObj?.route === 'string' ? autoNextObj.route : undefined) ?? (typeof nextAcc?.route === 'string' ? nextAcc.route : undefined),
    autoNextReason: typeof autoNextObj?.reason === 'string' ? autoNextObj.reason : typeof view.autoNextNote === 'string' ? view.autoNextNote : undefined,
    raw: rawShare,
  }
}

/**
 * 查找 stateDir 下 share/distribution 持久化文件。
 */
export function findShareStateFiles(stateDir: string): string[] {
  if (!existsSync(stateDir)) return []
  const files = readdirSync(stateDir)
  return files
    .filter(f => ATK25_CONTRACT.shareStateFilenames.includes(f) || /(?:share|dist|alloc|ratio|order).*\.json$/i.test(f))
    .map(f => join(stateDir, f))
}

/**
 * 在插件启动前向 `<DSH_HOME>/state/smart-flash-subscriptions/` 写入旧版按量同意状态，
 * 同时覆盖两种可能的旧版落盘载体：
 * 1. 旧版 `payg-consent.json`；
 * 2. 旧版 0.2.24 `endpoints.sqlite` (`endpoint_config_v2` 中 `paidApproved: true`)；
 * 3. 可选旧版 `payg-spend.json`（用于验证升级后不再被旧上限/缺单价拦截）。
 */
export function seedLegacyPaygState(
  homeDir: string,
  spec: {
    /** 在旧版中是否曾同意官方（deepseek-api / deepseek） */
    officialApproved?: boolean
    /** 在旧版中曾同意过的第三方非订阅供应商（如 openrouter / deepinfra / custom-proxy） */
    thirdPartyApproved?: readonly ('openrouter' | 'deepinfra' | 'custom-proxy')[]
    /** 写入损坏的 payg-consent.json 文本（测试 fail-closed） */
    corruptConsentRaw?: string
    /** 写入已超限的旧版 payg-spend.json（验证 0.2.25 不再被账本拦截） */
    exhaustedSpendBook?: boolean
    /** 是否同时写入旧版 endpoints.sqlite 的 endpoint_config_v2 */
    writeLegacySqlite?: boolean
  },
): string {
  const stateDir = join(homeDir, 'state', 'smart-flash-subscriptions')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })

  // 1. 写旧版 payg-consent.json
  const consentPath = join(stateDir, ATK25_CONTRACT.legacyConsentFilename)
  if (spec.corruptConsentRaw !== undefined) {
    writeFileSync(consentPath, spec.corruptConsentRaw, 'utf8')
  } else if (spec.officialApproved !== undefined || (spec.thirdPartyApproved?.length ?? 0) > 0) {
    const routes: Record<string, boolean> = {}
    const providers: Record<string, boolean> = {}
    const approved: string[] = []
    if (spec.officialApproved) {
      routes['deepseek-api'] = true
      providers['deepseek'] = true
      approved.push('deepseek-api', 'deepseek')
    }
    for (const tp of spec.thirdPartyApproved ?? []) {
      routes[tp] = true
      providers[tp] = true
      approved.push(tp)
    }
    writeFileSync(consentPath, JSON.stringify({
      version: 1,
      routes,
      providers,
      approved,
      updatedAt: Date.now() - 60_000,
    }, null, 2), 'utf8')
  }

  // 2. 写旧版 endpoints.sqlite（模拟 0.2.24 真实升级）
  if (spec.writeLegacySqlite !== false && spec.corruptConsentRaw === undefined) {
    const base = defaultEndpoints()
    const groups: PoolGroup[] = [...base.groups]
    const endpoints: EndpointConfig[] = base.endpoints.map(e => {
      if (e.route === 'official') return { ...e, enabled: false }
      if (e.route === 'go') return { ...e, providerRef: 'opencode-go', label: 'OpenCode Go' }
      if (e.route === 'ollama') return { ...e, providerRef: 'ollama-cloud', label: 'Ollama Cloud' }
      return e
    })
    if (spec.officialApproved) {
      groups.push({ id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4, limitSource: 'default' })
      endpoints.push({
        id: 'deepseek-api-1', label: 'DeepSeek 官方 API', route: 'deepseek-api', group: 'deepseek-api-main',
        limit: 4, limitSource: 'default', enabled: true, providerRef: 'deepseek', paidApproved: true,
      })
    }
    for (const tp of spec.thirdPartyApproved ?? []) {
      groups.push({ id: `${tp}-main`, route: tp, label: '默认账号', limit: 4, limitSource: 'default' })
      endpoints.push({
        id: `${tp}-1`, label: tp, route: tp, group: `${tp}-main`,
        limit: 4, limitSource: 'default', enabled: true, providerRef: tp, paidApproved: true,
      })
    }
    const store = new LocalEndpointStore(join(stateDir, 'endpoints.sqlite'), base)
    try {
      const cur = store.read()
      store.save(validateEndpoints({ revision: cur.revision, groups, endpoints }))
    } finally {
      store.close()
    }
  }

  // 3. 可选写入已超限的旧版 payg-spend.json
  if (spec.exhaustedSpendBook) {
    const d = new Date()
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    writeFileSync(join(stateDir, 'payg-spend.json'), JSON.stringify({
      version: 1,
      routes: {
        'deepseek-api': { month, spentUsd: 999.99, capUsd: 5 },
        openrouter: { month, spentUsd: 999.99, capUsd: 5 },
      },
    }, null, 2), 'utf8')
  }

  return stateDir
}

// ============================================================================
// 2. 离线假上游 URL、响应工厂与错误工厂
// ============================================================================

export const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
export const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'
export const QWEN_BASE = 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'
export const QWEN_WIRE = QWEN_BASE + '/chat/completions'
export const QWEN_MODEL = 'deepseek-v4.1-flash-1214'

export const OFFICIAL_BASE = 'https://api.deepseek.com'
export const OFFICIAL_WIRE = OFFICIAL_BASE + '/chat/completions'
export const OFFICIAL_WIRE_V1 = OFFICIAL_BASE + '/v1/chat/completions'
export const OFFICIAL_BALANCE_URL = OFFICIAL_BASE + '/user/balance'
export const OFFICIAL_BALANCE_URL_V1 = OFFICIAL_BASE + '/v1/user/balance'

export const OR_BASE = 'https://openrouter.ai/api/v1'
export const OR_WIRE = OR_BASE + '/chat/completions'
export const OR_MODEL = 'deepseek/deepseek-v4.1-flash-1214'

export const DI_BASE = 'https://api.deepinfra.com/v1/openai'
export const DI_WIRE = DI_BASE + '/chat/completions'
export const DI_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash-1214'

export const PROXY_BASE = 'https://relay-thirdparty.example.com/v1'
export const PROXY_WIRE = PROXY_BASE + '/chat/completions'
export const PROXY_MODEL = 'deepseek-v4.1-flash-1214'

export const isOfficialChatUrl = (url: string): boolean => url === OFFICIAL_WIRE || url === OFFICIAL_WIRE_V1
export const isOfficialBalanceUrl = (url: string): boolean => url === OFFICIAL_BALANCE_URL || url === OFFICIAL_BALANCE_URL_V1
export const isThirdPartyChatUrl = (url: string): boolean => url === OR_WIRE || url === DI_WIRE || url === PROXY_WIRE
export const isSubChatUrl = (url: string): boolean => url === GO_WIRE || url === OLLAMA_WIRE || url === QWEN_WIRE

export type WireCategory = 'subscription' | 'official' | 'third-party'

export interface RecordedPost {
  index: number
  url: string
  category: WireCategory
  route: string
  model: string
  auth: string | null
  tag?: string
  body: WireCall['body']
  startedAt: number
  finishedAt?: number
  inFlightAtStart: number
}

export function httpErrorResponse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: { message, type: 'error', code: `HTTP_${status}` } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

export function socketDropError(message: 'read ETIMEDOUT' | 'connect ETIMEDOUT' | 'ECONNRESET' | 'socket hang up'): Error {
  const code = message.includes('ETIMEDOUT') ? 'ETIMEDOUT' : message === 'ECONNRESET' ? 'ECONNRESET' : 'ECONNRESET'
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(message), { code }),
  })
}

export function toolStepReply(model: string, callId = 'call-1', toolName = 'read_notes'): Response {
  return chatReply(model, [
    { delta: { role: 'assistant', reasoning_content: 'checking file' } },
    { delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: toolName, arguments: '{"path":"a.txt"}' } }] } },
    { delta: {}, finish: 'tool_calls' },
  ])
}

/** 先吐出半句正文，再模拟对端断流（`terminated`），用于检验官方绝不重发同一步。 */
export function brokenMidStream(model: string, partial = 'halfway '): Response {
  const encoder = new TextEncoder()
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          id: 'drop', object: 'chat.completion.chunk', created: 1, model,
          choices: [{ index: 0, delta: { role: 'assistant', content: partial }, finish_reason: null }],
        })}\n\n`))
        return
      }
      await new Promise(r => setTimeout(r, 15))
      controller.error(new TypeError('terminated'))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

/** 连接成功后一直静默无首字，直到信号取消，用于验证首字超时后官方不重发同一步。 */
export function silentHangingStream(signal?: AbortSignal): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const stop = () => {
        try { controller.error(signal?.reason ?? new Error('aborted')) } catch { /* already closed */ }
      }
      if (signal?.aborted) stop()
      else signal?.addEventListener('abort', stop, { once: true })
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
}

/** 可精确控制吐字与结束时机的流，用于「运行中关开关，在途那一步说完」零抖动测试。 */
export function controllableStream(model: string, firstText = 'in-flight-part-1 ') {
  const encoder = new TextEncoder()
  let resolveFirst!: () => void
  const firstChunkSent = new Promise<void>(r => { resolveFirst = r })
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  let closed = false

  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: 'ctrl-1', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: { role: 'assistant', content: firstText }, finish_reason: null }],
      })}\n\n`))
    },
    // v25-final: start() runs when this stream is built, before any request reaches it, so resolving there made
    // `await firstChunkSent` a no-op that raced the request. The first chunk is out once the requester has read it and
    // asks for more: the queue holds one chunk, so pull() runs only then.
    pull() {
      resolveFirst()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })

  return {
    response,
    firstChunkSent,
    finish(tailText = 'in-flight-part-2') {
      if (closed) return
      closed = true
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: 'ctrl-2', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: { content: tailText }, finish_reason: null }],
      })}\n\n`))
      ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: 'ctrl-3', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      })}\n\n`))
      ctrl.enqueue(encoder.encode('data: [DONE]\n\n'))
      ctrl.close()
    },
    drop(err: Error = new TypeError('terminated')) {
      if (closed) return
      closed = true
      ctrl.error(err)
    },
  }
}

// ============================================================================
// 3. 完整 Host + 插件（Flash + 可选 Bridge + 可选 LlmRetry）全离线夹具
// ============================================================================

export interface Atk25HostOptions {
  /** 主会话 ID，默认 'atk25-main' */
  sessionId?: string
  /** 是否配置 DeepSeek 官方供应商（默认 true） */
  includeOfficial?: boolean
  /** 官方供应商额外配置覆盖（如支持图片、1M 上下文） */
  officialProfile?: Record<string, unknown>
  /** 是否配置第三方非订阅中转商（openrouter / deepinfra / custom-proxy，默认 true） */
  includeThirdParty?: boolean
  /** 是否配置第二个 Go 账号 */
  includeGo2?: boolean
  /** Go2 与 Go1 使用同一把 API Key（测试多 Key 同账号） */
  go2SharesKey?: boolean
  /** 是否配置 Qwen Token Plan（无月额度 API 的订阅线） */
  includeQwenSub?: boolean
  /** 额外注入到 DSH llm-pi-ai 的自定义供应商配置与凭据 */
  extraProviders?: Record<string, Record<string, unknown>>
  extraCredentials?: Record<string, string>
  /** 是否挂载 DSH LlmRetry 插件 */
  withRetry?: boolean
  /** 是否挂载 harness-bridge（用于真实 T3 并行派活） */
  withBridge?: boolean
  /** 插件启动前钩子（用于写入旧版 payg-consent.json / endpoints.sqlite / payg-spend.json） */
  beforeFlashPlugin?: (homeDir: string) => void | Promise<void>
  /** 自定义 Flash 插件选项（如 firstTokenTimeoutMs） */
  flashOptions?: { firstTokenTimeoutMs?: number; streamStallTimeoutMs?: number }
  /** 订阅额度状态（可运行时动态修改） */
  quota?: {
    goPercent?: number
    goMonthlyPercent?: number
    goMonthlyResetDays?: number
    go2Percent?: number
    go2MonthlyPercent?: number
    go2MonthlyResetDays?: number
    goExhausted?: boolean
    ollamaUsd?: number
    ollamaAllowanceUsd?: number
    ollamaExhausted?: boolean
    goUsageDelayMs?: number
    ollamaBalanceDelayMs?: number
  }
  /** 假官方 GET /user/balance 响应 */
  officialBalance?: () => Response | Promise<Response>
  /** 假上游 POST /chat/completions 处理器 */
  onChat?: (post: RecordedPost, signal?: AbortSignal) => Response | Promise<Response>
}

export async function bootAtk25Host(opts: Atk25HostOptions = {}) {
  const sid = opts.sessionId ?? 'atk25-main'
  const quota = {
    goPercent: opts.quota?.goPercent ?? 5,
    goMonthlyPercent: opts.quota?.goMonthlyPercent ?? 4,
    goMonthlyResetDays: opts.quota?.goMonthlyResetDays ?? 20,
    go2Percent: opts.quota?.go2Percent ?? 5,
    go2MonthlyPercent: opts.quota?.go2MonthlyPercent ?? 4,
    go2MonthlyResetDays: opts.quota?.go2MonthlyResetDays ?? 20,
    goExhausted: opts.quota?.goExhausted ?? false,
    ollamaUsd: opts.quota?.ollamaUsd ?? 52.5,
    ollamaAllowanceUsd: opts.quota?.ollamaAllowanceUsd ?? 60,
    ollamaExhausted: opts.quota?.ollamaExhausted ?? false,
    goUsageDelayMs: opts.quota?.goUsageDelayMs ?? 0,
    ollamaBalanceDelayMs: opts.quota?.ollamaBalanceDelayMs ?? 0,
  }

  const providers: Record<string, any> = {}
  const credentials: Record<string, string> = {}

  if (opts.includeOfficial !== false) {
    providers.deepseek = opts.officialProfile ?? { apiKeyEnv: 'ATK25_OFFICIAL_KEY' }
    credentials.ATK25_OFFICIAL_KEY = 'atk25-offline-official-key'
  }
  if (opts.includeThirdParty !== false) {
    providers.openrouter = {
      apiKeyEnv: 'ATK25_OR_KEY', api: 'openai-completions', baseURL: OR_BASE,
      models: [{ id: OR_MODEL, contextWindow: 1_048_576, maxTokens: 65_536 }],
    }
    providers.deepinfra = {
      apiKeyEnv: 'ATK25_DI_KEY', api: 'openai-completions', baseURL: DI_BASE,
      models: [{ id: DI_MODEL, contextWindow: 1_048_576, maxTokens: 65_536 }],
    }
    providers['custom-proxy'] = {
      apiKeyEnv: 'ATK25_PROXY_KEY', api: 'openai-completions', baseURL: PROXY_BASE,
      models: [{ id: PROXY_MODEL, contextWindow: 1_048_576, maxTokens: 65_536 }],
    }
    credentials.ATK25_OR_KEY = 'atk25-offline-or-key'
    credentials.ATK25_DI_KEY = 'atk25-offline-di-key'
    credentials.ATK25_PROXY_KEY = 'atk25-offline-proxy-key'
  }
  if (opts.includeGo2) {
    providers['opencode-go-2'] = {
      apiKeyEnv: 'ATK25_GO2_KEY', api: 'openai-completions', baseURL: GO_CHAT_URL,
      models: [{ id: GO_FLASH_MODEL, contextWindow: 384_000, maxTokens: 65_536 }],
    }
    credentials.ATK25_GO2_KEY = opts.go2SharesKey ? 'a10-offline-test-go' : 'atk25-offline-go-2-key'
  }
  if (opts.includeQwenSub) {
    providers['qwen-token-plan'] = {
      apiKeyEnv: 'ATK25_QWEN_KEY', api: 'openai-completions', baseURL: QWEN_BASE,
      models: [{ id: QWEN_MODEL, contextWindow: 256_000, maxTokens: 65_536 }],
    }
    credentials.ATK25_QWEN_KEY = 'atk25-offline-qwen-key'
  }
  if (opts.extraProviders) Object.assign(providers, opts.extraProviders)
  if (opts.extraCredentials) Object.assign(credentials, opts.extraCredentials)

  const posts: RecordedPost[] = []
  const balanceFetches: Array<{ url: string; at: number }> = []
  const inFlightByCat: Record<WireCategory, number> = { subscription: 0, official: 0, 'third-party': 0 }
  const peakByCat: Record<WireCategory, number> = { subscription: 0, official: 0, 'third-party': 0 }
  let onChat = opts.onChat ?? ((p: RecordedPost) => textReply(p.model, `ok:${p.route}:${p.tag ?? p.index}`))
  let onOfficialBalance = opts.officialBalance ?? (() => Response.json({
    is_available: true,
    balance_infos: [{ currency: 'CNY', total_balance: '88.50', granted_balance: '0.00', topped_up_balance: '88.50' }],
  }))

  const host = await hostFixture(() => { throw new Error('atk25 fetch wrapper should handle all requests') }, {
    providers,
    credentials,
    goUsage: async (auth) => {
      if (quota.goUsageDelayMs > 0) await new Promise(r => setTimeout(r, quota.goUsageDelayMs))
      const isGo2 = auth === 'Bearer atk25-offline-go-2-key'
      const pct = quota.goExhausted ? 100 : (isGo2 ? quota.go2Percent : quota.goPercent)
      const monthPct = quota.goExhausted ? 100 : (isGo2 ? quota.go2MonthlyPercent : quota.goMonthlyPercent)
      const monthDays = isGo2 ? quota.go2MonthlyResetDays : quota.goMonthlyResetDays
      const status = quota.goExhausted ? 'rate-limited' : 'ok'
      const now = Date.now()
      return Response.json({
        usage: {
          rolling: { percent: pct, status, resetsAt: new Date(now + 4 * 3_600_000).toISOString() },
          weekly: { percent: pct, status, resetsAt: new Date(now + 5 * 86_400_000).toISOString() },
          monthly: { percent: monthPct, status, resetsAt: new Date(now + monthDays * 86_400_000).toISOString() },
        },
      })
    },
  })

  const innerFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === 'https://ollama.com/api/balance') {
      if (quota.ollamaBalanceDelayMs > 0) await new Promise(r => setTimeout(r, quota.ollamaBalanceDelayMs))
      return Response.json({
        included: {
          balance_usd: quota.ollamaExhausted ? 0 : quota.ollamaUsd,
          allowance_usd: quota.ollamaAllowanceUsd,
        },
      })
    }
    if (req.method === 'GET' && isOfficialBalanceUrl(req.url)) {
      balanceFetches.push({ url: req.url, at: Date.now() })
      return onOfficialBalance()
    }
    if (req.method === 'POST' && (isSubChatUrl(req.url) || isOfficialChatUrl(req.url) || isThirdPartyChatUrl(req.url))) {
      const body = await req.json() as WireCall['body']
      const category: WireCategory = isOfficialChatUrl(req.url)
        ? 'official'
        : isThirdPartyChatUrl(req.url)
        ? 'third-party'
        : 'subscription'
      const route = req.url === GO_WIRE ? 'go'
        : req.url === OLLAMA_WIRE ? 'ollama'
        : req.url === QWEN_WIRE ? 'qwen-token-plan'
        : isOfficialChatUrl(req.url) ? 'deepseek-api'
        : req.url === OR_WIRE ? 'openrouter'
        : req.url === DI_WIRE ? 'deepinfra'
        : 'custom-proxy'
      const tagMatch = JSON.stringify(body.messages).match(/(?:ATK|OWN|T3M|T3W|SUB|AUX|CMP|TTL):[\w-]+/g)
      inFlightByCat[category]++
      if (inFlightByCat[category] > peakByCat[category]) peakByCat[category] = inFlightByCat[category]
      const rec: RecordedPost = {
        index: posts.length,
        url: req.url,
        category,
        route,
        model: body.model,
        auth: req.headers.get('authorization'),
        ...(tagMatch ? { tag: tagMatch.at(-1)! } : {}),
        body,
        startedAt: Date.now(),
        inFlightAtStart: inFlightByCat[category],
      }
      posts.push(rec)
      try {
        return await onChat(rec, init?.signal ?? req.signal)
      } finally {
        rec.finishedAt = Date.now()
        inFlightByCat[category] = Math.max(0, inFlightByCat[category] - 1)
      }
    }
    return innerFetch(input, init)
  })

  if (opts.beforeFlashPlugin) {
    await opts.beforeFlashPlugin(host.home)
  }

  let bridgeClient: RememberedClient | undefined
  let bridgeDb: JobStore | undefined
  if (opts.withRetry) {
    await (host.ctx.plugin as unknown as (...args: unknown[]) => PromiseLike<unknown>).call(host.ctx, LlmRetry, {}, { random: () => 0.5 })
  }
  if (opts.withBridge) {
    vi.stubEnv('HOME', host.home)
    vi.stubEnv('USERPROFILE', host.home)
    const dir = join(host.home, 'state', 'harness-bridge')
    enrollDevice(dir, sid, true)
    bridgeDb = new JobStore(join(dir, Bridge.LIVE_JOBS_FILE), { maxEventsPerJob: 50 })
    bridgeClient = new RememberedClient(dir)
    const sandbox = new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js', import.meta.url).href
    const { SandboxPolicyService } = await import(/* @vite-ignore */ sandbox)
    await host.ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: host.home })
  }

  await host.ctx.plugin(Flash, opts.flashOptions ?? {})
  if (opts.withBridge) {
    await host.ctx.plugin(Bridge)
  }
  const agent = await host.create(sid)

  const panel: PanelRpc = (command, sessionId = sid) => host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation',
    method: 'request',
    args: { sessionId, command },
  }) as Promise<Record<string, any>>

  const send = async (
    textOrMsgs: string | RequestMessage[],
    sendOpts: {
      sessionId?: string
      purpose?: LlmRequestPurpose
      signal?: AbortSignal
      maxTokens?: number
      system?: string
    } = {},
  ) => {
    const call = await host.ctx.llm.prepareCall({
      provider: LIVE_PROVIDER,
      model: LIVE_MODEL,
      maxTokens: sendOpts.maxTokens ?? 64,
    })
    const messages: RequestMessage[] = typeof textOrMsgs === 'string'
      ? [{ role: 'user', content: [{ type: 'text', text: textOrMsgs }] }]
      : textOrMsgs
    const chunks: StreamChunk[] = []
    for await (const chunk of call.stream({
      ...call.config,
      sessionId: SessionId(sendOpts.sessionId ?? sid),
      ...(sendOpts.purpose ? { purpose: sendOpts.purpose } : {}),
      ...(sendOpts.signal ? { signal: sendOpts.signal } : {}),
      ...(sendOpts.system ? { system: sendOpts.system } : {}),
      messages,
    })) {
      chunks.push(chunk)
    }
    const finish = chunks.at(-1) as Extract<StreamChunk, { type: 'finish' }> | undefined
    return { ok: finish?.reason.kind === 'stop', finish, chunks }
  }

  const createSubagent = async (childId: string, parentId = sid, depth = 1) => {
    return await (host.ctx as unknown as { agents: { create(o: unknown): Promise<{ dispose(): Promise<void> }> } }).agents.create({
      sessionId: SessionId(childId),
      agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      meta: { cwd: host.home, parentSession: SessionId(parentId), origin: 'subagent', delegationDepth: depth },
    })
  }

  const close = async () => {
    try { bridgeClient?.close() } catch { /* ignore */ }
    try { bridgeDb?.close() } catch { /* ignore */ }
    await host.close()
  }

  return {
    host,
    sid,
    agent,
    quota,
    posts,
    balanceFetches,
    bridgeClient,
    panel,
    send,
    createSubagent,
    setOnChat(fn: (post: RecordedPost, signal?: AbortSignal) => Response | Promise<Response>) { onChat = fn },
    setOnOfficialBalance(fn: () => Response | Promise<Response>) { onOfficialBalance = fn },
    officialPosts: () => posts.filter(p => p.category === 'official'),
    thirdPartyPosts: () => posts.filter(p => p.category === 'third-party'),
    subPosts: () => posts.filter(p => p.category === 'subscription'),
    peakOfficialInFlight: () => peakByCat.official,
    close,
  }
}

// ============================================================================
// 4. 确定性 PRNG 与 Router 单测构造工具
// ============================================================================

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface AccountFixture {
  id: string
  group: string
  route: LiveRoute
  providerRef: string
  account: string
  limit: number
  enabled?: boolean
  paidApproved?: boolean
}

export function buildPlanFromAccounts(accounts: readonly AccountFixture[]): EndpointPlan {
  const groups: PoolGroup[] = []
  const endpoints: EndpointConfig[] = []
  const seenGroup = new Set<string>()
  for (const a of accounts) {
    if (!seenGroup.has(a.group)) {
      seenGroup.add(a.group)
      groups.push({ id: a.group, route: a.route, label: a.group, limit: a.limit })
    }
    endpoints.push({
      id: a.id,
      label: a.id,
      route: a.route,
      group: a.group,
      limit: a.limit,
      enabled: a.enabled ?? true,
      providerRef: a.providerRef,
      ...(a.paidApproved !== undefined ? { paidApproved: a.paidApproved } : {}),
    })
  }
  for (const reqRoute of ['go', 'ollama', 'official'] as const) {
    if (!groups.some(g => g.route === reqRoute)) {
      groups.push({ id: `${reqRoute}-spare`, route: reqRoute, label: `${reqRoute}-spare`, limit: 1 })
      endpoints.push({ id: `${reqRoute}-spare-1`, label: `${reqRoute}-spare-1`, route: reqRoute, group: `${reqRoute}-spare`, limit: 1, enabled: false })
    }
  }
  return validateEndpoints({ revision: 0, groups, endpoints })
}

export function makeGoBinding(opts: {
  provider?: string
  account: string
  checkedAt: number
  rollingPct?: number
  weeklyPct?: number
  monthlyPct?: number
  monthlyResetDays?: number
  eligible?: boolean
}): LiveBinding {
  const days = opts.monthlyResetDays ?? 20
  const mPct = opts.monthlyPct ?? 4
  const rPct = opts.rollingPct ?? 5
  const wPct = opts.weeklyPct ?? 5
  const eligible = opts.eligible ?? (rPct < 90 && wPct < 90 && mPct < 90)
  return {
    route: 'go',
    provider: opts.provider ?? 'opencode-go',
    model: GO_FLASH_MODEL,
    baseURL: GO_CHAT_URL,
    account: opts.account,
    checkedAt: opts.checkedAt,
    eligible,
    windows: [
      { key: 'rolling', percent: rPct, resetsAt: new Date(opts.checkedAt + 4 * 3_600_000).toISOString(), status: rPct >= 100 ? 'rate-limited' : 'ok' },
      { key: 'weekly', percent: wPct, resetsAt: new Date(opts.checkedAt + 5 * 86_400_000).toISOString(), status: wPct >= 100 ? 'rate-limited' : 'ok' },
      { key: 'monthly', percent: mPct, resetsAt: new Date(opts.checkedAt + days * 86_400_000).toISOString(), status: mPct >= 100 ? 'rate-limited' : 'ok' },
    ],
  }
}

export function makeOllamaBinding(opts: {
  provider?: string
  account: string
  checkedAt: number
  includedUsd?: number
  allowanceUsd?: number
  eligible?: boolean
}): LiveBinding {
  const includedUsd = opts.includedUsd ?? 52.5
  const allowanceUsd = opts.allowanceUsd ?? 60
  const eligible = opts.eligible ?? (includedUsd >= 1)
  return {
    route: 'ollama',
    provider: opts.provider ?? 'ollama-cloud',
    model: OLLAMA_FLASH_MODEL,
    baseURL: OLLAMA_CHAT_URL,
    account: opts.account,
    checkedAt: opts.checkedAt,
    eligible,
    includedUsd,
    allowanceUsd,
  }
}

export function makeOfficialBinding(opts: {
  checkedAt: number
  route?: string
  account?: string
  eligible?: boolean
}): LiveBinding {
  return {
    route: opts.route ?? 'deepseek-api',
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseURL: OFFICIAL_BASE,
    account: opts.account ?? 'acct-official-ds',
    checkedAt: opts.checkedAt,
    eligible: opts.eligible ?? true,
    quotaUnknown: true,
  }
}

export { GO_MODEL, OLLAMA_MODEL, DEFAULT_REGISTRY, textReply, chatReply }
