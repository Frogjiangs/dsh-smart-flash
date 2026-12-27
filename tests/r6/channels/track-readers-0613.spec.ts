/**
 * Smart Flash 0.6.13 Track 2 (t2-readers) 专项回归测试：
 * - F1: Command Code 无月度套餐（仅 purchasedCredits）严禁动用按量充值余额
 * - F2: readDeepSeek 遇断网/DNS/重定向返回 transientError + QUOTA_UNAVAILABLE，不污染 reach()
 * - F3: runAccountCommand 仅窗口过期（全部 ok 且 <100%）不误报 QUOTA_LOW
 * - F-04: readOllama 支持官方文档 LegacyIncludedBalance（included.session / included.weekly），0 onDiff
 * - P0 #2b: createOfficialLocks().seedFromPlan 重启后保留登录钱包锁（ACCOUNT_PROVIDER）
 * - P1 #7: configuredSettings().warmProfiles(false) 响应 loader/volatile-update 与 llm/adapters-updated 的 doubted 标记
 * - BUG-06: otherModels API 优先级修正 + LIVE_MODEL 保护 + 第二个 Go 账号补齐目录元数据
 * - BUG-08: compactionTriggerTokens 尊重模型 outputCap + routeProfile/ensureWindows 尊重 resolveModelInfo.defaultMaxTokens 与禁用端点回退
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { runAccountCommand, type AccountCommand } from '../../../subscription/accounts.ts'
import {
  ACCOUNT_PROVIDER, DEFAULT_REGISTRY, GO_CHAT_URL, GO_FLASH_MODEL, OFFICIAL_BALANCE_ROUTE,
  OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, createChannelRegistry, otherModels,
  type StoredProviderProfile,
} from '../../../subscription/channels.ts'
import { LIVE_CONTEXT_WINDOW, LIVE_DEFAULT_MAX_TOKENS, compactionTriggerTokens } from '../../../subscription/compaction.ts'
import { LIVE_MODEL, type LiveBinding } from '../../../subscription/contracts.ts'
import { LiveFlashAdapter } from '../../../subscription/flash-model.ts'
import {
  PROVIDERS_NS, configuredSettings, createHostProviders, createOfficialLocks, routeProfile,
} from '../../../subscription/host-providers.ts'
import { read as readHealth } from '../../../subscription/line-health.ts'
import { Lines, type LinesDeps } from '../../../subscription/lines.ts'
import { WAIT, type Line, type LinesState } from '../../../subscription/lines-state.ts'
import { createSubscriptionReader, subscriptionProfile, type Profile } from '../../../subscription/native.mjs'
import { statusOf } from '../../../subscription/panel-view.ts'
import { BALANCE_URL, T0, codeOf, host as nativeHost, iso, json, network, text, useClock } from '../native-usage/fixture.ts'

const CC_ORIGIN = 'https://api.commandcode.ai'
const CC_BASE = CC_ORIGIN + '/provider/v1'
const CC_CREDITS = CC_ORIGIN + '/alpha/billing/credits'
const CC_SUBS = CC_ORIGIN + '/alpha/billing/subscriptions'
const CC_SUMMARY = CC_ORIGIN + '/alpha/usage/summary'
const CC_MODEL = 'deepseek/deepseek-v4.1-flash'
const DS_BASE = 'https://api.deepseek.com/v1'
const DS_BALANCE = 'https://api.deepseek.com/user/balance'

const FIVE_HOUR = { used: 2.17, cap: 14, exceeded: false, resetAt: 0 }
const WEEKLY = { used: 13.91, cap: 35, exceeded: false, resetAt: 0 }

const ccProfile: Profile = {
  baseURL: CC_BASE, api: 'openai-completions', apiKeyEnv: 'FIXTURE_T2_CC',
  models: [{ id: CC_MODEL }],
}

const temps: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-t2-0613-'))
  temps.push(dir)
  return dir
}

function memStore(initial: EndpointPlan): EndpointStore {
  let cur = structuredClone(initial)
  return {
    read: () => structuredClone(cur),
    save: next => { cur = structuredClone({ ...next, revision: cur.revision + 1 }); return structuredClone(cur) },
  }
}

beforeEach(() => useClock(T0))
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

// ============================================================================
// 1. F1 · Command Code cashOnly 护栏（无月套餐绝不动用 purchasedCredits）
// ============================================================================
describe('F1 · Command Code cashOnly 护栏', () => {
  function ccSetup() {
    const registry = createChannelRegistry(() => ({ mine: ccProfile }))
    const ctx = Object.assign(nativeHost({ FIXTURE_T2_CC: { value: 'offline-t2-cc-key' } }).ctx, { on: vi.fn() })
    const reader = createSubscriptionReader(ctx, registry)
    const binding = subscriptionProfile('mine', 'mine', ccProfile, registry)
    return { registry, binding, meter: () => reader.read(binding, ccProfile, new AbortController().signal) }
  }

  it.each([
    ['monthlyCredits 缺失', { purchasedCredits: 50 }],
    ['monthlyCredits 为 null', { monthlyCredits: null, purchasedCredits: 50 }],
    ['monthlyCredits 为空串', { monthlyCredits: '', purchasedCredits: 50 }],
    ['monthlyCredits 为空白串', { monthlyCredits: '   ', purchasedCredits: '0.75' }],
    ['monthlyCredits 缺失且 freeCredits=0', { freeCredits: 0, purchasedCredits: 50 }],
    ['monthlyCredits 为 null 且 purchasedCredits=-5', { monthlyCredits: null, purchasedCredits: -5 }],
  ])('%s：判 cashOnly 耗尽，不放行且零推理请求', async (_label, credits) => {
    network({
      [CC_CREDITS]: json({ credits, windowLimits: { fiveHour: FIVE_HOUR, weekly: WEEKLY } }),
      [CC_SUBS]: json({}, 404),
      [CC_SUMMARY]: json({}, 403),
    })
    const { registry, binding, meter } = ccSetup()
    const m = await meter()
    expect(m).toMatchObject({ eligible: false, includedUsd: 0, reason: 'INSUFFICIENT_CREDITS' })

    const line = { ep: { route: 'mine' }, others: new Map() } as Line
    const state = {
      current: () => true, usable: () => true, paid: () => false, end: new AbortController(),
      d: { check: async () => ({ ...m, checkedAt: T0 }), registry }, wake: vi.fn(),
    } as unknown as LinesState
    await readHealth(state, line)
    expect(line.spent).toEqual({ look: T0 + WAIT.readEveryMs })
    expect(statusOf({ ...line, busy: 0, on: true, metered: true }, T0)).toEqual({ kind: 'quota' })

    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'mine-g1', route: 'mine', label: 'CC', limit: 2 }],
      endpoints: [{ id: 'mine-1', route: 'mine', group: 'mine-g1', label: 'CC', limit: 2, enabled: true, providerRef: 'mine' }],
    }
    const lines = new Lines({
      store: memStore(plan),
      registry,
      target: () => ({ route: binding.route, provider: binding.ref, model: binding.model, baseURL: binding.baseURL }),
      check: async () => ({ ...binding, provider: binding.ref, ...m, checkedAt: T0 }),
    })
    try {
      await lines.refresh()
      await expect(
        lines.acquire('s-cash', new AbortController().signal, undefined, undefined, { noQuotaWait: true }),
      ).rejects.toThrow(/额度/)
    } finally {
      lines.dispose()
    }
  })

  it('回归：仅 windowLimits 与含 freeCredits>0 仍保持可用，且 freeCredits 不混入 purchasedCredits', async () => {
    network({
      [CC_CREDITS]: [
        json({ windowLimits: { fiveHour: FIVE_HOUR, weekly: WEEKLY } }),
        json({ credits: { freeCredits: 5 } }),
        json({ credits: { freeCredits: 5, purchasedCredits: 50 } }),
      ],
      [CC_SUBS]: json({}, 404),
      [CC_SUMMARY]: json({}, 403),
    })
    const { meter } = ccSetup()
    expect(await meter()).toMatchObject({ eligible: true })
    expect(await meter()).toMatchObject({ eligible: true, includedUsd: 5 })
    const withBoth = await meter()
    expect(withBoth).toMatchObject({ eligible: true, includedUsd: 5 })
    expect(withBoth.reason).toBeUndefined()
  })
})

// ============================================================================
// 2. F2 · readDeepSeek 断网 / DNS / 重定向返回 transientError，不误导 reach()
// ============================================================================
describe('F2 · readDeepSeek 断网错误与 reach() 语义', () => {
  const dsProfile: Profile = { apiKeyEnv: 'FIXTURE_T2_DS', api: 'openai-completions', baseURL: DS_BASE }
  const dsBinding = { route: OFFICIAL_BALANCE_ROUTE, ref: 'deepseek', model: 'deepseek-flash', baseURL: DS_BASE }

  function dsReader() {
    const ctx = Object.assign(nativeHost({ FIXTURE_T2_DS: { value: 'offline-t2-ds-key' } }).ctx, { on: vi.fn() })
    return createSubscriptionReader(ctx, DEFAULT_REGISTRY)
  }

  it('断网 / DNS / 重定向（TypeError）返回 transientError:true + QUOTA_UNAVAILABLE，且 Lines.reach() 返回 false', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed') })
    const reader = dsReader()
    const reading = await reader.read(dsBinding, dsProfile, new AbortController().signal)
    expect(reading).toMatchObject({
      eligible: true,
      quotaUnknown: true,
      transientError: true,
      reason: 'QUOTA_UNAVAILABLE',
    })

    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'deepseek-api-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 4 }],
      endpoints: [{
        id: 'deepseek-api-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'deepseek-api-main',
        limit: 4, enabled: true, paidApproved: true, providerRef: 'deepseek',
      }],
    }
    const check: LinesDeps['check'] = async () => {
      const st = await reader.read(dsBinding, dsProfile, new AbortController().signal)
      return {
        route: dsBinding.route, provider: dsBinding.ref, model: dsBinding.model, baseURL: dsBinding.baseURL,
        account: st.account, checkedAt: Date.now(), eligible: st.eligible,
        ...(st.reason ? { reason: st.reason } : {}),
        ...(st.quotaUnknown ? { quotaUnknown: true } : {}),
        ...(st.transientError ? { transientError: true } : {}),
      } satisfies LiveBinding
    }
    const lines = new Lines({
      store: memStore(plan),
      registry: DEFAULT_REGISTRY,
      target: () => ({ route: dsBinding.route, provider: dsBinding.ref, model: dsBinding.model, baseURL: dsBinding.baseURL }),
      check,
    })
    try {
      expect(await lines.reach('deepseek-api-1')).toBe(false)
      expect(lines.view('s-ds').meters[OFFICIAL_BALANCE_ROUTE]).toMatchObject({ readFailed: true, reason: 'QUOTA_UNAVAILABLE' })
    } finally {
      lines.dispose()
    }
  })

  it('回归：404 与非 JSON 200 仍保持 { eligible: true, quotaUnknown: true }（无 transientError），500 保持 transientError', async () => {
    network({
      [DS_BALANCE]: [
        json({}, 404),
        text('<html>not json</html>', 200),
        json({}, 500),
      ],
    })
    const reader = dsReader()
    const r404 = await reader.read(dsBinding, dsProfile, new AbortController().signal)
    expect(r404).toMatchObject({ eligible: true, quotaUnknown: true })
    expect(r404.transientError).toBeUndefined()

    const rText = await reader.read(dsBinding, dsProfile, new AbortController().signal)
    expect(rText).toMatchObject({ eligible: true, quotaUnknown: true })
    expect(rText.transientError).toBeUndefined()

    const r500 = await reader.read(dsBinding, dsProfile, new AbortController().signal)
    expect(r500).toMatchObject({ eligible: true, quotaUnknown: true, transientError: true, reason: 'SERVICE_HTTP_500' })
  })
})

// ============================================================================
// 3. F3 · runAccountCommand 仅窗口过期不误报 QUOTA_LOW
// ============================================================================
describe('F3 · 加账号核对区分仅窗口过期与真实耗尽', () => {
  const bindGo2: AccountCommand = {
    kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false,
  }
  const basePlan = (): EndpointPlan => ({
    revision: 1,
    groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 2 }],
    endpoints: [{ id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' }],
  })

  it('窗口只是过期（全部 status=ok 且 percent<100，无 reason）时返回 verified:true 且不含 QUOTA_LOW', async () => {
    const out = await runAccountCommand(bindGo2, {
      read: basePlan, check: vi.fn(), save: vi.fn(),
      verify: async () => ({
        eligible: false,
        windows: [
          { key: 'rolling', status: 'ok', percent: 12, resetsAt: iso(T0 - 60_000) },
          { key: 'weekly', status: 'ok', percent: 45, resetsAt: iso(T0 + 3_600_000) },
        ],
      }),
    })
    expect(out).toEqual({ endpointId: 'go-2', verified: true })
  })

  it.each([
    ['无窗口的 eligible:false', { eligible: false }],
    ['带 INSUFFICIENT_CREDITS reason', { eligible: false, reason: 'INSUFFICIENT_CREDITS', windows: [{ key: 'rolling', status: 'ok', percent: 12, resetsAt: iso(T0 - 60_000) }] }],
    ['含 rate-limited 窗口', { eligible: false, windows: [{ key: 'rolling', status: 'rate-limited', percent: 100, resetsAt: iso(T0 + 3_600_000) }] }],
    ['含 percent=100 窗口', { eligible: false, windows: [{ key: 'rolling', status: 'ok', percent: 100, resetsAt: iso(T0 - 60_000) }] }],
  ])('回归：%s 仍返回 QUOTA_LOW', async (_label, meter) => {
    const out = await runAccountCommand(bindGo2, {
      read: basePlan, check: vi.fn(), save: vi.fn(), verify: async () => meter,
    })
    expect(out).toEqual({ endpointId: 'go-2', verified: true, reason: 'QUOTA_LOW' })
  })
})

// ============================================================================
// 4. F-04 · readOllama 支持 LegacyIncludedBalance（session / weekly）
// ============================================================================
describe('F-04 · Ollama LegacyIncludedBalance 额度读取', () => {
  const olProfile: Profile = {
    apiKeyEnv: 'FIXTURE_T2_OL', api: 'openai-completions', baseURL: OLLAMA_CHAT_URL,
    models: [{ id: OLLAMA_FLASH_MODEL }],
  }
  const olBinding = subscriptionProfile('ollama', 'ollama-cloud', olProfile, DEFAULT_REGISTRY)

  function olReader() {
    const diff = vi.fn()
    const ctx = Object.assign(nativeHost({ FIXTURE_T2_OL: { value: 'offline-t2-ol-key' } }).ctx, { on: vi.fn() })
    return { diff, reader: createSubscriptionReader(ctx, DEFAULT_REGISTRY, diff) }
  }

  it('正常双窗口（75% / 40%）映射为 rolling 25% 与 weekly 60%，不触发 onDiff，忽略 purchased', async () => {
    const sessionReset = iso(T0 + 3 * 3_600_000)
    const weeklyReset = iso(T0 + 4 * 86_400_000)
    network({
      [BALANCE_URL]: json({
        included: {
          session: { remaining_percent: 75, resets_at: sessionReset },
          weekly: { remaining_percent: 40, resets_at: weeklyReset },
        },
        purchased: { balance_usd: 25 },
      }),
    })
    const { diff, reader } = olReader()
    const res = await reader.read(olBinding, olProfile, new AbortController().signal)
    expect(diff).not.toHaveBeenCalled()
    expect(res).toMatchObject({
      eligible: true,
      model: OLLAMA_FLASH_MODEL,
      windows: [
        { key: 'rolling', percent: 25, resetsAt: sessionReset, status: 'ok' },
        { key: 'weekly', percent: 60, resetsAt: weeklyReset, status: 'ok' },
      ],
    })
    expect(res.includedUsd).toBeUndefined()
  })

  it('耗尽窗口（remaining_percent: 0）返回 eligible:false + status:rate-limited，不触发 onDiff', async () => {
    const sessionReset = iso(T0 + 2 * 3_600_000)
    const weeklyReset = iso(T0 + 5 * 86_400_000)
    network({
      [BALANCE_URL]: json({
        included: {
          session: { remaining_percent: 0, resets_at: sessionReset },
          weekly: { remaining_percent: 40, resets_at: weeklyReset },
        },
        purchased: { balance_usd: 25 },
      }),
    })
    const { diff, reader } = olReader()
    const res = await reader.read(olBinding, olProfile, new AbortController().signal)
    expect(diff).not.toHaveBeenCalled()
    expect(res).toMatchObject({
      eligible: false,
      model: OLLAMA_FLASH_MODEL,
      windows: [
        { key: 'rolling', percent: 100, resetsAt: sessionReset, status: 'rate-limited' },
        { key: 'weekly', percent: 60, resetsAt: weeklyReset, status: 'ok' },
      ],
    })
  })

  it('非法 LegacyIncludedBalance（超范围或缺少 resets_at）仍抛 INCLUDED_USAGE_UNKNOWN 并上报 schema_changed', async () => {
    network({
      [BALANCE_URL]: json({
        included: {
          session: { remaining_percent: 120, resets_at: iso(T0 + 3_600_000) },
          weekly: { remaining_percent: 40, resets_at: '' },
        },
      }),
    })
    const { diff, reader } = olReader()
    expect(await codeOf(reader.read(olBinding, olProfile, new AbortController().signal))).toBe('INCLUDED_USAGE_UNKNOWN')
    expect(diff).toHaveBeenCalledTimes(1)
  })
})

// ============================================================================
// 5. P0 #2b · createOfficialLocks().seedFromPlan 重启保留登录钱包锁
// ============================================================================
describe('P0 #2b · OfficialLocks.seedFromPlan 重启保留 Login Wallet 锁', () => {
  const mkOfficial = (id: string, providerRef: string, overrides: Partial<EndpointConfig> = {}): EndpointConfig => ({
    id, label: 'DeepSeek 官方余额', route: OFFICIAL_BALANCE_ROUTE, group: 'deepseek-api-main',
    limit: 4, enabled: true, paidApproved: true, providerRef, ...overrides,
  })

  it.each(['deepseek', 'deepseek-official', ACCOUNT_PROVIDER] as const)(
    'rows 可读且缺 %s 时锁定为 ACCOUNT_PROVIDER；rows=undefined 时仅 ACCOUNT_PROVIDER 锁定，其余待设置就绪后再锁',
    ref => {
      const locks1 = createOfficialLocks()
      const ep = mkOfficial('deepseek-api-1', ref)
      locks1.seedFromPlan([ep], DEFAULT_REGISTRY, { 'opencode-go': { apiKeyEnv: 'K' } })
      expect(locks1.get(ep.id)).toBe(ACCOUNT_PROVIDER)

      // 后续即使 rows 新增了 deepseek API Key，已有锁绝不被覆盖
      locks1.seedFromPlan([ep], DEFAULT_REGISTRY, { deepseek: { apiKeyEnv: 'DS_KEY' } })
      expect(locks1.get(ep.id)).toBe(ACCOUNT_PROVIDER)

      const locks2 = createOfficialLocks()
      locks2.seedFromPlan([ep], DEFAULT_REGISTRY, undefined)
      if (ref === ACCOUNT_PROVIDER) {
        expect(locks2.get(ep.id)).toBe(ACCOUNT_PROVIDER)
      } else {
        expect(locks2.get(ep.id)).toBeUndefined()
        // 设置读到含 API Key 后应锁到该 API Key，绝不误锁登录钱包
        locks2.seedFromPlan([ep], DEFAULT_REGISTRY, { [ref]: { apiKeyEnv: 'DS_KEY' } })
        expect(locks2.get(ep.id)).toBe(ref)
      }
    },
  )

  it('rows 已含 deepseek 时锁定为 API Key；关闭/未批准/自定义 ref 不误锁', () => {
    const locks = createOfficialLocks()
    const epKey = mkOfficial('ds-key', 'deepseek')
    const epOff = mkOfficial('ds-off', 'deepseek', { enabled: false })
    const epUnapproved = mkOfficial('ds-unapproved', 'deepseek', { paidApproved: false })
    const epCustom = mkOfficial('ds-custom', 'my-ds')
    locks.seedFromPlan([epKey, epOff, epUnapproved, epCustom], DEFAULT_REGISTRY, { deepseek: { apiKeyEnv: 'DS_KEY' } })
    expect(locks.get('ds-key')).toBe('deepseek')
    expect(locks.get('ds-off')).toBeUndefined()
    expect(locks.get('ds-unapproved')).toBeUndefined()
    expect(locks.get('ds-custom')).toBeUndefined()
  })
})

// ============================================================================
// 6. P1 #7 · configuredSettings().warmProfiles(false) 响应 doubted
// ============================================================================
describe('P1 #7 · warmProfiles(false) 感知 loader/volatile-update 与 llm/adapters-updated', () => {
  it('原地更新 apiKeyEnv/baseURL 并仅发 loader/volatile-update 或 llm/adapters-updated 后，warmProfiles(false) 立刻返回新值', () => {
    const ctx = new Context()
    let currentKey = 'WORK_GO_KEY_V1'
    let currentUrl = GO_CHAT_URL
    let workNs = 'work-go-row'
    const describeSpy = vi.fn(() => [
      { ns: PROVIDERS_NS, value: { providers: { 'opencode-go': { apiKeyEnv: 'MAIN_GO_KEY' } } }, revision: 1 },
      { ns: workNs, value: { apiKeyEnv: currentKey, baseURL: currentUrl }, revision: 1 },
    ])
    ctx.provide('settings' as never, { describe: describeSpy } as never)
    ctx.provide('llm' as never, {
      listConfigurableProviders: () => [
        { provider: 'opencode-go', settingsNs: PROVIDERS_NS, settingsPath: ['providers', 'opencode-go'] },
        { provider: 'opencode-go-2', settingsNs: workNs, settingsPath: [] },
      ],
    } as never)

    try {
      const settings = configuredSettings(ctx)
      expect(settings.warmProfiles(false)?.get('opencode-go-2')).toEqual({ ref: 'WORK_GO_KEY_V1', url: GO_CHAT_URL })
      describeSpy.mockClear()

      // 稳态命中缓存，0 次 describe
      expect(settings.warmProfiles(false)?.get('opencode-go-2')).toEqual({ ref: 'WORK_GO_KEY_V1', url: GO_CHAT_URL })
      expect(describeSpy).toHaveBeenCalledTimes(0)

      // 仅发 loader/volatile-update（带插件私有过滤，名单不变）
      currentKey = 'WORK_GO_KEY_V2'
      const scoped = Object.assign(Object.create(ctx), { [Context.filter]: () => false })
      ctx.emit(scoped, 'loader/volatile-update' as never, [['apiKeyEnv']] as never)
      expect(settings.warmProfiles(false)?.get('opencode-go-2')).toEqual({ ref: 'WORK_GO_KEY_V2', url: GO_CHAT_URL })
      expect(describeSpy).toHaveBeenCalledTimes(1)

      // 重读后恢复稳态缓存；无关适配器触发 llm/adapters-updated（目录未变）不重读 describe
      expect(settings.warmProfiles(false)?.get('opencode-go-2')).toEqual({ ref: 'WORK_GO_KEY_V2', url: GO_CHAT_URL })
      ctx.emit('llm/adapters-updated' as never)
      expect(settings.warmProfiles(false)?.get('opencode-go-2')).toEqual({ ref: 'WORK_GO_KEY_V2', url: GO_CHAT_URL })
      expect(describeSpy).toHaveBeenCalledTimes(1)

      // 独立行变更（目录结构变化）后发 llm/adapters-updated，warmProfiles(false) 立刻返回新值
      workNs = 'work-go-row-2'
      currentKey = 'WORK_GO_KEY_V3'
      currentUrl = 'https://proxy.example.org/v1'
      ctx.emit('llm/adapters-updated' as never)
      expect(settings.warmProfiles(false)?.get('opencode-go-2')).toEqual({ ref: 'WORK_GO_KEY_V3', url: 'https://proxy.example.org/v1' })
      expect(describeSpy).toHaveBeenCalledTimes(2)
    } finally {
      void ctx.fiber.dispose()
    }
  })
})

// ============================================================================
// 7. BUG-06 · otherModels API 优先级、LIVE_MODEL 护栏与第二 Go 账号目录补全
// ============================================================================
describe('BUG-06 · otherModels 协议优先级、LIVE_MODEL 撞名拦截与第二 Go 账号目录补全', () => {
  it('otherModels：model 级 api 优先于 profile.api，拦截 anthropic-messages / openai-responses 与 flash-1214，第二 Go 账号空列表不继承裸目录', () => {
    const goCh = DEFAULT_REGISTRY.get('go')!
    const known = new Map([
      ['glm-5.3', { id: 'glm-5.3', name: 'GLM-5.3', api: 'openai-completions', contextWindow: 1_000_000, maxTokens: 131_072 }],
      ['claude-haiku-5-5', { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', api: 'anthropic-messages', contextWindow: 1_000_000, maxTokens: 128_000 }],
      ['gpt-6-luna', { id: 'gpt-6-luna', name: 'GPT-6 Luna', api: 'openai-responses', contextWindow: 1_000_000, maxTokens: 131_072 }],
    ])

    const profile: StoredProviderProfile = {
      api: 'openai-completions',
      models: [
        { id: GO_FLASH_MODEL },
        { id: 'glm-5.3' },
        { id: 'claude-haiku-5-5' },
        { id: 'claude-sonnet-4-6', api: 'anthropic-messages' },
        { id: 'gpt-5', api: 'openai-responses' },
        { id: LIVE_MODEL },
        { id: 'Flash-1214' },
      ],
    }
    const res = otherModels(profile, goCh, 'opencode-go-2', LIVE_CONTEXT_WINDOW, known)
    expect([...res.keys()]).toEqual(['glm-5.3'])
    expect(res.get('glm-5.3')).toEqual({ id: 'glm-5.3', name: 'GLM-5.3', maxTokens: 131_072 })

    // 第二 Go 账号 models: [] 绝不凭空继承裸 Go 目录
    expect([...otherModels({ api: 'openai-completions', models: [] }, goCh, 'opencode-go-2', LIVE_CONTEXT_WINDOW, known).keys()]).toEqual([])
    // 默认裸 Go 账号仍继承 openai-completions 目录（且不含 anthropic/responses）
    expect([...otherModels({ apiKeyEnv: 'GO_KEY' } as StoredProviderProfile, goCh, 'opencode-go', LIVE_CONTEXT_WINDOW, known).keys()]).toEqual(['glm-5.3'])
  })

  it('HostProviders：首个 Go 账号未启用时，第二个 Go 账号仍使用 Go 目录元数据过滤非 completions 模型并补全 maxTokens', async () => {
    const dir = makeTempDir()
    const rows: Record<string, Profile> = {
      'opencode-go-2': {
        apiKeyEnv: 'GO_2_KEY',
        api: 'openai-completions',
        baseURL: GO_CHAT_URL,
        models: [
          { id: GO_FLASH_MODEL },
          { id: 'glm-5.3' },
          { id: 'claude-haiku-5-5' },
          { id: LIVE_MODEL },
        ],
      },
    }
    const epGo1: EndpointConfig = { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 2, enabled: false, providerRef: 'opencode-go' }
    const epGo2: EndpointConfig = { id: 'go-2', label: 'Go 2', route: 'go', group: 'go-g2', limit: 2, enabled: true, providerRef: 'opencode-go-2' }
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 1', limit: 2 },
        { id: 'go-g2', route: 'go', label: 'Go 2', limit: 2 },
      ],
      endpoints: [epGo1, epGo2],
    }
    const ctx = {
      on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() },
      llm: {
        resolveModelInfo: async (p: string, m: string) => ({ provider: p, id: m, context: { contextWindow: 1_000_000 }, inputModalities: ['text'] }),
      },
    }
    const ac = new AbortController()
    const hp = createHostProviders({
      ctx: ctx as never, root: dir, store: memStore(plan), registry: DEFAULT_REGISTRY,
      providers: () => rows, stored: () => undefined,
      account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) },
      officialLocks: createOfficialLocks(), endSignal: ac.signal, noteDiff: () => {}, setBindings: () => {},
    })
    hp.attachLines({
      enabledEndpoints: () => [epGo2],
      billingOf: () => 'subscription',
      endpointPlan: () => plan,
      pickVersion: () => 1,
      checkLinesChanged: () => {},
      isOfficialEnabled: () => false,
      syncOfficialDefault: () => {},
    } as unknown as Lines)

    try {
      await hp.readGoModels()
      const glm = hp.profileOf(epGo2, 'glm-5.3')
      expect(glm.target.model).toBe('glm-5.3')
      expect(glm.target.maxTokens).toBeGreaterThan(LIVE_DEFAULT_MAX_TOKENS)
      expect(() => hp.profileOf(epGo2, 'claude-haiku-5-5')).toThrow('MODEL_ABSENT')
      const ids = hp.modelRows().map(r => r.id)
      expect(ids).toContain('glm-5.3')
      expect(ids).not.toContain('claude-haiku-5-5')
      expect(ids).not.toContain(LIVE_MODEL)
    } finally {
      hp.dispose()
      ac.abort()
    }
  })
})

// ============================================================================
// 8. BUG-08 · 非 Flash 压缩点 outputCap、resolveModelInfo.defaultMaxTokens 与禁用回退
// ============================================================================
describe('BUG-08 · 非 Flash 压缩触发点与输出上限核算', () => {
  it('compactionTriggerTokens 在 DSH 0.3 尊重模型 outputCap，不改变 Flash 1214 与 DSH 0.4 行为', () => {
    // 1M + GLM-5.3 (131_072 output cap) on DSH 0.3 -> min(0.8*1M, 1M - 131_072 - 65_536) = 800_000
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.5', 131_072)).toBe(800_000)
    // 1M + 262_144 output cap on DSH 0.3 -> 1M - 262_144 - 65_536 = 672_320
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.5', 262_144)).toBe(672_320)
    // Flash 1214 (default Infinity) on DSH 0.3 & DSH 0.4 unchanged
    expect(compactionTriggerTokens(1_000_000, '0.3.0-rc.5')).toBe(541_248)
    expect(compactionTriggerTokens(1_000_000, '0.4.0-rc.1', 131_072)).toBe(900_000)
    expect(compactionTriggerTokens(1_000_000, '0.4.0-rc.1')).toBe(900_000)
  })

  it('routeProfile 缺 maxTokens 时不硬编码 65_536；ensureWindows 采纳 resolveModelInfo.defaultMaxTokens 且禁用回退同步更新 read.output', async () => {
    const olProfile: Profile = {
      apiKeyEnv: 'OL_KEY', api: 'openai-completions', baseURL: OLLAMA_CHAT_URL,
      models: [{ id: OLLAMA_FLASH_MODEL }, { id: 'glm-5.3' }],
    }
    const goProfile: Profile = {
      apiKeyEnv: 'GO_KEY', api: 'openai-completions', baseURL: GO_CHAT_URL,
      models: [{ id: GO_FLASH_MODEL }, { id: 'glm-5.3', maxTokens: 131_072 } as never],
    }
    const epOl: EndpointConfig = { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' }
    const epGo: EndpointConfig = { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' }

    // 1) routeProfile 不再把省略的 maxTokens 硬编码成 65_536
    const resolved = routeProfile(
      () => ({ 'ollama-cloud': olProfile }),
      epOl,
      DEFAULT_REGISTRY,
      undefined,
      () => ({ id: 'glm-5.3', name: 'GLM-5.3' }),
    )
    expect(resolved.target.maxTokens).toBeUndefined()

    // 2) Ollama 省略 maxTokens，resolveModelInfo 返回 defaultMaxTokens=16_384 -> ensureWindows.output === 16_384（非 65_536）
    const makeHp = (
      rows: Record<string, Profile>,
      endpoints: EndpointConfig[],
      infoMap: Record<string, { contextWindow: number; defaultMaxTokens?: number }>,
    ) => {
      const plan: EndpointPlan = {
        revision: 1,
        groups: [
          { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
          { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
        ],
        endpoints,
      }
      const ac = new AbortController()
      const hp = createHostProviders({
        ctx: {
          on: vi.fn(), emit: vi.fn(), logger: { warn: vi.fn() },
          llm: {
            resolveModelInfo: async (p: string, m: string) => {
              const hit = infoMap[`${p}/${m}`] ?? { contextWindow: 1_000_000 }
              return {
                provider: p, id: m, context: { contextWindow: hit.contextWindow }, inputModalities: ['text'],
                ...(hit.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: hit.defaultMaxTokens }),
              }
            },
          },
        } as never,
        root: makeTempDir(), store: memStore(plan), registry: DEFAULT_REGISTRY,
        providers: () => rows, stored: () => undefined,
        account: { ready: () => false, signedIn: () => false, balance: async () => ({ eligible: false }) },
        officialLocks: createOfficialLocks(), endSignal: ac.signal, noteDiff: () => {}, setBindings: () => {},
      })
      hp.attachLines({
        enabledEndpoints: () => endpoints.filter(e => e.enabled),
        billingOf: () => 'subscription',
        endpointPlan: () => plan,
        pickVersion: () => 1,
        checkLinesChanged: () => {},
        isOfficialEnabled: () => false,
        syncOfficialDefault: () => {},
      } as unknown as Lines)
      return { hp, close: () => { hp.dispose(); ac.abort() } }
    }

    // 2a: Ollama 省略 maxTokens 且 resolveModelInfo=16_384 -> 精准上报 16_384
    const caseSmall = makeHp(
      { 'ollama-cloud': olProfile },
      [epOl],
      { 'ollama-cloud/glm-5.3': { contextWindow: 1_000_000, defaultMaxTokens: 16_384 } },
    )
    try {
      caseSmall.hp.setModelTicked('glm-5.3', 'GLM-5.3', true)
      const w = await caseSmall.hp.ensureWindows(undefined, 'glm-5.3')
      expect(w.output).toBe(16_384)
      const adapter = new LiveFlashAdapter(async (_s, m) => Math.min(...(await caseSmall.hp.ensureWindows(undefined, m)).map.values()), {
        otherModels: caseSmall.hp.otherModels,
      })
      expect((await adapter.resolveModel('smart-flash-live', 'glm-5.3')).defaultMaxTokens).toBe(16_384)
    } finally { caseSmall.close() }

    // 2b: Go 131_072 + Ollama 省略 maxTokens 且 resolveModelInfo=131_072 -> 不被拦腰砍成 65_536
    const caseHigh = makeHp(
      { 'opencode-go': goProfile, 'ollama-cloud': olProfile },
      [epGo, epOl],
      {
        'opencode-go/glm-5.3': { contextWindow: 1_000_000, defaultMaxTokens: 131_072 },
        'ollama-cloud/glm-5.3': { contextWindow: 1_000_000, defaultMaxTokens: 131_072 },
      },
    )
    try {
      const w = await caseHigh.hp.ensureWindows(undefined, 'glm-5.3')
      expect(w.output).toBe(131_072)
      // 对照：Flash 1214 仍保持 Infinity（不误截断 393_216）
      const wFlash = await caseHigh.hp.ensureWindows(undefined, LIVE_MODEL)
      expect(wFlash.output).toBe(Infinity)
    } finally { caseHigh.close() }

    // 3) 禁用端点回退：启用的 Ollama 无 glm-5.3，禁用的 Go 有 glm-5.3(1M/131_072) -> read.output 须同步更新为 131_072（绝非 Infinity/393_216）
    const olNoGlm: Profile = {
      apiKeyEnv: 'OL_KEY', api: 'openai-completions', baseURL: OLLAMA_CHAT_URL,
      models: [{ id: OLLAMA_FLASH_MODEL }],
    }
    const caseDisabled = makeHp(
      { 'opencode-go': goProfile, 'ollama-cloud': olNoGlm },
      [{ ...epGo, enabled: false }, epOl],
      { 'opencode-go/glm-5.3': { contextWindow: 1_000_000, defaultMaxTokens: 131_072 } },
    )
    try {
      caseDisabled.hp.setModelTicked('glm-5.3', 'GLM-5.3', true)
      const w = await caseDisabled.hp.ensureWindows(undefined, 'glm-5.3')
      expect(w.map.get('go-1')).toBe(1_000_000)
      expect(w.output).toBe(131_072)
      const adapter = new LiveFlashAdapter(async (_s, m) => Math.min(...(await caseDisabled.hp.ensureWindows(undefined, m)).map.values()), {
        otherModels: caseDisabled.hp.otherModels,
      })
      expect((await adapter.resolveModel('smart-flash-live', 'glm-5.3')).defaultMaxTokens).toBe(131_072)
      expect(caseDisabled.hp.outputCap('glm-5.3')).toBe(131_072)
    } finally { caseDisabled.close() }

    // 4) 双方均省略 maxTokens 与 defaultMaxTokens 时，安全回退到 LIVE_DEFAULT_MAX_TOKENS (65_536)，不误沿用 Flash 393_216
    const caseFallback = makeHp(
      { 'ollama-cloud': olProfile },
      [epOl],
      { 'ollama-cloud/glm-5.3': { contextWindow: 1_000_000 } },
    )
    try {
      const w = await caseFallback.hp.ensureWindows(undefined, 'glm-5.3')
      expect(w.output).toBe(LIVE_DEFAULT_MAX_TOKENS)
    } finally { caseFallback.close() }
  })
})
