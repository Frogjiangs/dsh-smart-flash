/**
 * Smart Flash 0.9.2 providers wave (SPEC Batch 1 + Batch 2) TDD regression suite.
 * Covers positive paths AND all billing red-lines with 100% offline fakes (zero network calls).
 */
import { describe, expect, it } from 'vitest'
import { listSources, planAccount, settingsOps } from '../../../subscription/account-plan.ts'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { classify429, line400, mustPay, publicFailureCode, safeFailure, tell } from '../../../subscription/failures.ts'
import { checkModelControls } from '../../../subscription/harness/model-controls.mjs'
import { decodeChatRequest } from '../../../subscription/harness/openai-chat.mjs'
import { formatQuotaProbeResult, planNoticeKey } from '../../../subscription/probe-format-i18n.mjs'
import { CATALOG_SUBSCRIPTION_PLANS, CUSTOM_HOST_RULES, maxOutputCapOf, minUsdWarnOf, peakHoursFor } from '../../../subscription/profiles/builtin.ts'
import {
  CATALOG_PROFILES_0615, getCatalogProfile, getCatalogProfileByBase, isValidCredentialForKind, resolveProfileBinding,
} from '../../../subscription/profiles/catalog-0615.mjs'
import { matchesProviderQuery, providerSearchMeta } from '../../../subscription/profiles/catalog-search.mjs'
import { describeModel, FLASH_PUBLIC, gatewayProduct, gatewayQuota, modelLimits, rowCapabilities } from '../../../subscription/profiles/gateway-policy.ts'
import { approvedTarget, createQuotaGet, QUOTA_TARGETS } from '../../../subscription/quota-adapters/http.mjs'
import { dispatchQuotaRead, getQuotaAdapter } from '../../../subscription/quota-adapters/registry.mjs'
import { getQuotaReader } from '../../../subscription/quota-adapters/readers.mjs'
import { runQuotaReadProbe } from '../../../subscription/quota-probe.mjs'
import { planQuotaRest } from '../../../subscription/retry-hint.ts'
import { judge } from '../../../subscription/send-helpers.ts'
import { assertConsentLifecycle, makeConsentHarness } from './providers-wave-fixture.ts'

const T0 = Date.UTC(2027, 0, 15, 12, 0, 0)
const HOUR = 3_600_000
const FUTURE_ISO = new Date(T0 + 12 * HOUR).toISOString()

describe('Batch 1 · modelSpecs vision/limits, MiniMax Flash restrictions, Command Code, NanoGPT, StepFun, Ark Agent', () => {
  it('propagates vision input, contextWindow, and per-model maxTokens through CATALOG_SUBSCRIPTION_PLANS and planAccount', () => {
    const planOf = (route: string) => CATALOG_SUBSCRIPTION_PLANS.find(p => p.route === route)
    const modelOf = (route: string, id: string) => planOf(route)?.models.find(m => m.id === id)

    for (const [route, id] of [
      ['go', 'deepseek-v4.1-flash'], ['ollama', 'deepseek-v4.1-flash:1214'],
      ['stepfun-step-plan-cn', 'deepseek-v4.1-flash'], ['stepfun-step-plan-cn', 'step-5'], ['stepfun-step-plan-cn', 'step-3.7-flash'],
      ['minimax-m-plan-cn', 'DeepSeek-Flash'], ['minimax-m-plan-cn', 'MiniMax-M4'], ['minimax-m-plan-global', 'DeepSeek-Flash'],
      ['tencent-tokenhub-personal', 'deepseek-v4.1-flash-1214'],
      ['synthetic', 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214'], ['synthetic', 'infinite:small:vision'],
      ['chutes-subscription', 'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE'],
      ['nanogpt-subscription', 'deepseek/deepseek-v4.1-flash-1214'], ['command-code', 'deepseek/deepseek-v4.1-flash'],
      ['mimo-cn-personal', 'mimo-v2.6-flash'], ['mimo-sgp', 'mimo-v2.6-flash'], ['mimo-ams', 'mimo-v2.6-pro'],
      ['venice-subscription', 'deepseek-v4-1-flash-1214'],
      ['qwen-token-plan-individual-cn', 'deepseek-v4.1-flash-1214'], ['qwen-token-plan-individual', 'deepseek-v4.1-flash-1214'],
      ['zenmux-builder', 'deepseek/deepseek-v4.1-flash'],
    ] as const) expect(modelOf(route, id)?.input, `${route}/${id}`).toEqual(['text', 'image'])
    expect(getCatalogProfile('synthetic')?.modelSpecs?.['syn:large:text']).toMatchObject({ input: ['text', 'image'], contextWindow: 524_288, maxTokens: 65_536 })

    expect(modelOf('baidu-qianfan-token-personal', FLASH_PUBLIC)).toBeUndefined()
    expect(modelOf('baidu-qianfan-token-personal', 'deepseek-v4.1-flash-1017')).toEqual({ id: 'deepseek-v4.1-flash-1017' })
    // Text-only models explicitly declare ['text']
    expect(modelOf('chutes-subscription', 'deepseek-ai/DeepSeek-V3.2-TEE')?.input).toEqual(['text'])
    expect(modelOf('stepfun-step-plan-cn', 'step-3.5-flash')?.input).toEqual(['text'])
    expect(modelOf('stepfun-step-plan-cn', 'step-3.5-flash-2603')?.input).toEqual(['text'])

    // Per-model maxTokens and contextWindow
    expect(modelOf('stepfun-step-plan-cn', 'step-5')?.maxTokens).toBe(65_536)
    expect(modelOf('stepfun-step-plan-cn', 'deepseek-v4.1-flash')?.maxTokens).toBe(384_000)
    expect(modelOf('chutes-subscription', 'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE')).toMatchObject({ contextWindow: 1_048_576, maxTokens: 393_216 })
    expect(modelOf('synthetic', 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214')).toMatchObject({ contextWindow: 524_288, maxTokens: 65_536 })
    expect(modelOf('venice-subscription', 'deepseek-v4-1-flash-1214')).toMatchObject({ contextWindow: 1_000_000, maxTokens: 262_144 })

    // StepFun step-5 modelLimits clamps to 65_536 even if stored profile omits maxTokens
    const sf = getCatalogProfile('stepfun-step-plan-cn')!
    const legacy = { apiKeyEnv: 'STEPFUN_KEY', models: [{ id: 'step-5' }] }
    expect(modelLimits(sf, legacy, { route: sf.id, ref: sf.defaultProvider, model: 'step-5', baseURL: sf.exactBases[0]! }))
      .toEqual({ contextWindow: 1_000_000, maxOutputTokens: 65_536 })

    // planAccount carries input/contextWindow/maxTokens into settingsOps for opt-in catalog plans
    const { sources } = listSources([], {}, new Set(), { includeCatalog: true })
    const veniceSrc = sources.find(s => s.route === 'venice-subscription')!
    const planned = planAccount(veniceSrc, { name: veniceSrc.displayName, route: veniceSrc.route }, undefined)
    expect(planned.profile.models[0]).toMatchObject({
      id: 'deepseek-v4-1-flash-1214', input: ['text', 'image'], contextWindow: 1_000_000, maxTokens: 262_144,
    })
    // Bailian personal opt-in writes full profile (including baseURL & vision input), not bare { apiKeyEnv }
    const bailianSrc = sources.find(s => s.route === 'qwen-token-plan-individual-cn')!
    const bailianPlan = planAccount(bailianSrc, { name: bailianSrc.displayName, route: bailianSrc.route }, undefined)
    const ops = settingsOps(bailianPlan)
    expect((ops[0]!.value as { baseURL?: string; models?: { id: string; input?: string[] }[] }).baseURL)
      .toBe('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')
    expect((ops[0]!.value as { models?: { id: string; input?: string[] }[] }).models?.[0])
      .toMatchObject({ id: 'deepseek-v4.1-flash-1214', input: ['text', 'image'] })
  })

  it('MiniMax DeepSeek-Flash restricts wire capabilities to text / auto / no parallelToolCalls and adds PEAK_STD', () => {
    for (const id of ['minimax-m-plan-cn', 'minimax-m-plan-global'] as const) {
      const mm = getCatalogProfile(id)!
      expect(mm.peakRules).toEqual([[1, 4], [6, 10]])
      expect(peakHoursFor(id)).toEqual([[1, 4], [6, 10]])

      const caps = rowCapabilities(FLASH_PUBLIC, { product: mm, target: { model: 'DeepSeek-Flash' } })
      expect(caps).toMatchObject({ responseFormats: ['text'], jsonObject: false, jsonSchema: false, toolChoices: ['auto'], parallelToolCalls: false })

      const desc = describeModel(FLASH_PUBLIC, [{
        product: mm, target: { model: 'DeepSeek-Flash' }, sees: true, contextWindow: undefined, maxOutputTokens: undefined,
      }], ['chat', 'responses', 'messages'])
      expect(desc.capabilities).toMatchObject({ json_object: false, json_schema: false, parallel_tool_calls: false })
      expect(desc.policy?.chat).toMatchObject({ responseFormats: ['text'], toolChoices: ['auto'], parallelToolCalls: false, strictSchema: false })
      expect(desc.images).toBe(true)

      const tools = [{ type: 'function', function: { name: 'ls', parameters: { type: 'object' } } }]
      // Allowed: plain text + auto tool_choice
      expect(checkModelControls(decodeChatRequest({
        model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }],
        response_format: { type: 'text' }, tools, tool_choice: 'auto',
      }), desc).turn.model).toBe(FLASH_PUBLIC)
      // Blocked: json_object, json_schema, required/function tool_choice, parallel_tool_calls
      expect(() => checkModelControls(decodeChatRequest({
        model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' },
      }), desc)).toThrow('UNSUPPORTED_RESPONSE_FORMAT')
      expect(() => checkModelControls(decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_schema', json_schema: { name: 'r', schema: { type: 'object' } } } }), desc)).toThrow('UNSUPPORTED_RESPONSE_FORMAT')
      expect(() => checkModelControls(decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: 'required' }), desc)).toThrow('UNSUPPORTED_TOOL_CHOICE')
      expect(() => checkModelControls(decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: { type: 'function', function: { name: 'ls' } } }), desc)).toThrow('UNSUPPORTED_TOOL_CHOICE')
      expect(() => checkModelControls(decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], tools, parallel_tool_calls: true }), desc)).toThrow('UNSUPPORTED_PARALLEL_TOOL_CALLS')
    }
  })

  it('Command Code prefers deepseek/deepseek-v4.1-flash, warns Go plan, forwards session header, and classifies 403 upgrade_required & 400 session_id_required', () => {
    const cc = getCatalogProfile('command-code')!
    expect([cc.supportedModelIds[0], cc.flash1214Ids[0], cc.sessionHeader]).toEqual(['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash', 'CommandCode-Session-Id'])
    expect(cc.supportedModelIds).toEqual(expect.arrayContaining(['deepseek/deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214']))
    expect(CUSTOM_HOST_RULES.find(r => r.quota === 'command-code')?.sessionHeader).toBe('CommandCode-Session-Id')
    expect(cc.intro?.planNote?.zh).toMatch(/Go.*\$1.*GOAT.*\$10.*Auto reload/i)
    expect(cc.intro?.planNote?.en).toMatch(/Go.*\$1.*GOAT.*\$10.*Auto reload/i)

    for (const model of ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214']) {
      const m = resolveProfileBinding({ baseURL: 'https://api.commandcode.ai/provider/v1', api: 'openai-completions', model })
      expect([m.ok, m.ok && m.isFlash1214, m.ok && m.model]).toEqual([true, true, model])
    }

    // 403 upgrade_required -> permission pause + GOAT+ upgrade hint in zh & en (scoped to Command Code)
    const upg = tell({ code: 'FORBIDDEN', status: 403, message: '403 {"error":{"code":"upgrade_required","message":"Go plan does not support Provider API"}}' }, { planErrorHints: true })
    expect([line400(upg), publicFailureCode(upg)]).toEqual(['permission', 'HTTP_403'])
    expect(safeFailure(upg, [], [], 'zh').message).toMatch(/GOAT/)
    expect(safeFailure(upg, [], [], 'en').message).toMatch(/GOAT/)

    // 400 session_id_required -> request classification + clear Session ID diagnostic (scoped to Command Code)
    const sid = tell({ code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"session_id_required","message":"Missing session id header"}}' }, { planErrorHints: true })
    expect(line400(sid)).toBe('request')
    expect(safeFailure(sid, [], [], 'zh').message).toMatch(/会话标识|Session ID/)
    expect(safeFailure(sid, [], [], 'en').message).toMatch(/Session ID/i)
  })

  it('NanoGPT accepts all 3 newly added Flash 1214 / thinking IDs with vision', () => {
    for (const model of ['deepseek/deepseek-v4.1-flash-1214', 'deepseek/deepseek-v4.1-flash-1214:thinking', 'deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash:thinking']) {
      const match = resolveProfileBinding({ baseURL: 'https://api.nano-gpt.com/api/v1', api: 'openai-completions', model })
      expect([match.ok, match.ok && match.isFlash1214, match.ok && match.model], model).toEqual([true, true, model])
    }
  })

  it('Volcengine Ark Agent Plan (/api/plan/v3) is cataloged as 5-tier disabled and never routed', () => {
    const ark = getCatalogProfile('volcengine-ark-agent')!
    expect(ark).toBeDefined()
    expect([ark.tier, ark.billingBoundary, ark.overageWarning, ark.exactBases[0]])
      .toEqual(['B', 'requires-proof', 'verify-overage-postpaid', 'https://ark.cn-beijing.volces.com/api/plan/v3'])
    expect(gatewayProduct('volcengine-ark-agent')).toBeUndefined()
    expect(gatewayQuota(ark, { eligible: true, checkedAt: T0, windows: [] }, true, T0)).toBe(false)
    expect(CATALOG_SUBSCRIPTION_PLANS.find(p => p.route === 'volcengine-ark-agent')?.joinable).toBe(false)
    expect(matchesProviderQuery('volcengine-ark-agent', ark.name, '火山方舟 agent')).toBe(true)
    expect(resolveProfileBinding({ baseURL: 'https://ark.cn-beijing.volces.com/api/v3', api: 'openai-completions', model: FLASH_PUBLIC }).ok).toBe(false)
  })
})

describe('Batch 1 · Xiaomi MiMo Global (SGP / AMS) Tier A hard-stop promotion', () => {
  const mimoBody = {
    object: 'token_plan', plan_code: 'global-personal', auto_renew: false, claw_enabled: false,
    period: { start_at: '2027-01-01 00:00:00', end_at: '2027-02-01 00:00:00' },
    quota: { total_credits: 1000, used_credits: 150, remaining_credits: 850 },
  }

  it.each([
    ['mimo-sgp', 'sgp-personal', 'https://token-plan-sgp.xiaomimimo.com/v1', 'https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan', 'https://token-plan-ams.xiaomimimo.com/v1'],
    ['mimo-ams', 'ams-personal', 'https://token-plan-ams.xiaomimimo.com/v1', 'https://token-plan-ams.xiaomimimo.com/v1/platform/token_plan', 'https://token-plan-sgp.xiaomimimo.com/v1'],
  ] as const)('%s: positive quota read, gateway admission, vision models, and strict tp- / URL red-lines', async (id, variant, base, endpoint, otherBase) => {
    const p = getCatalogProfile(id)!
    expect([p.tier, p.variant, p.quota, p.billingBoundary]).toEqual(['A', variant, 'mimo', 'hard-stop'])
    expect(gatewayProduct(id)?.id).toBe(id)
    expect(p.intro?.planNote?.zh).toMatch(/未用真海外账号|尚未用真海外账号/)
    expect(p.intro?.planNote?.en).toMatch(/not yet verified with a live overseas account/i)

    const goodKey = 'tp-' + 'gl1'
    const probe = await runQuotaReadProbe({
      adapterId: id, apiKey: goodKey, now: T0,
      fetchImpl: async url => {
        expect(url).toBe(endpoint)
        return { status: 200, json: async () => mimoBody }
      },
    })
    // A fresh overseas usage reading is not a statement about how Xiaomi bills overages.
    expect([probe.ok, probe.state, probe.billingGuard, probe.redactedEndpoint]).toEqual([true, 'measured', 'warn-hybrid', endpoint])
    expect(gatewayQuota(p, { eligible: true, checkedAt: T0, windows: [...probe.windows] as never }, false, T0)).toBe(true)

    // Red-lines: reject ttp- team key, sk- PAYG key, empty tp-, PAYG domain, cross-region URL with 0 network calls
    let calls = 0
    const noNet = async () => { calls++; return { status: 200, json: async () => mimoBody } }
    for (const badKey of ['ttp-team-1', 'sk-payg-1', 'tp-', '']) {
      expect(resolveProfileBinding({ baseURL: base, api: 'openai-completions', model: 'mimo-v2.6-flash', token: badKey }).ok, badKey).toBe(false)
      const r = await runQuotaReadProbe({ adapterId: id, apiKey: badKey, now: T0, fetchImpl: noNet })
      expect([r.ok, r.reasonCode], badKey).toEqual([false, 'AUTH_INVALID'])
    }
    for (const badBase of ['https://api.xiaomimimo.com/v1', otherBase, 'https://token-plan-cn.xiaomimimo.com/v1']) {
      expect(approvedTarget({ adapterId: 'mimo', variant, baseURL: badBase }, 'token-plan')).toBeUndefined()
      const r = await runQuotaReadProbe({ adapterId: id, apiKey: goodKey, config: { baseURL: badBase }, now: T0, fetchImpl: noNet })
      expect([r.ok, r.detailReason], badBase).toEqual([false, 'UNAPPROVED_PROVIDER_TARGET'])
    }
    expect(calls).toBe(0)
  })
})

describe('Batch 2 · Venice.ai (Pro Plus / Max / DIEM) Tier A requires-proof & strict USD===0 red-lines', () => {
  const veniceReply = (patch: Record<string, unknown> = {}, balPatch: Record<string, unknown> = {}) => ({
    data: {
      accessPermitted: true,
      apiTier: { id: 'pro-plus', isCharged: false },
      balances: { USD: 0, DIEM: 0, BUNDLED_CREDITS: 75, ...balPatch },
      keyExpiration: null,
      nextEpochBegins: FUTURE_ISO,
      ...patch,
    },
  })

  it('admits valid USD===0 + (BUNDLED_CREDITS + DIEM >= 1) with active proof in probe, gatewayQuota, and Lines', async () => {
    const p = getCatalogProfile('venice-subscription')!
    expect([p.tier, p.quota, p.billingBoundary, p.quotaDisplay, minUsdWarnOf(p.id), maxOutputCapOf(p.id)])
      .toEqual(['A', 'venice', 'requires-proof', 'money', 1, 262_144])
    expect(gatewayProduct('venice-subscription')?.id).toBe('venice-subscription')
    expect(getQuotaAdapter('venice')).toBeDefined()
    expect(getQuotaReader('venice')).toBeDefined()
    expect(QUOTA_TARGETS.venice.endpoints['rate-limits']).toBe('https://api.venice.ai/api/v1/api_keys/rate_limits')

    // Positive: bundled credits only, DIEM only, and combined
    for (const bal of [{ USD: 0, BUNDLED_CREDITS: 75, DIEM: 0 }, { USD: 0, BUNDLED_CREDITS: 0, DIEM: 4.5 }, { USD: 0, BUNDLED_CREDITS: 0.6, DIEM: 0.5 }]) {
      const get = createQuotaGet(
        { adapterId: 'venice', variant: 'default', baseURL: 'https://api.venice.ai/api/v1', token: 'venice-test-1' },
        { lookup: async () => [{ address: '8.8.8.8' }], now: () => T0, transport: async () => ({ status: 200, headers: {}, body: [Buffer.from(JSON.stringify(veniceReply({}, bal)))] }) },
      )
      const reading = await dispatchQuotaRead('venice', { variant: 'default', model: 'deepseek-v4-1-flash-1214', now: T0, get, signal: new AbortController().signal, diff: () => {} })
      expect([reading.state, reading.spendPolicy, reading.proof?.state, reading.proof?.spendPolicy])
        .toEqual(['measured', 'balance-denied', 'active', 'subscription-only'])
      expect(reading.includedUsd).toBeCloseTo((bal.BUNDLED_CREDITS ?? 0) + (bal.DIEM ?? 0))
      expect(gatewayQuota(p, {
        eligible: true, checkedAt: T0, includedUsd: reading.includedUsd, resetsAt: reading.resetsAt, proof: reading.proof,
      }, false, T0)).toBe(true)
    }

    // Probe end-to-end
    const probe = await runQuotaReadProbe({
      adapterId: 'venice', apiKey: 'venice-test-1', now: T0,
      fetchImpl: async url => {
        expect(url).toBe('https://api.venice.ai/api/v1/api_keys/rate_limits')
        return { status: 200, json: async () => veniceReply() }
      },
    })
    expect([probe.ok, probe.state, probe.billingGuard, probe.includedUsd]).toEqual([true, 'measured', 'subscription-only', 75])

    // Lines end-to-end with money + proof (no windows)
    const now = Date.now(), validUntil = now + HOUR
    const h = makeConsentHarness('venice-subscription', 'venice-test-1', {
      check: async () => ({
        eligible: true, includedUsd: 75, resetsAt: new Date(validUntil).toISOString(),
        proof: { state: 'active', spendPolicy: 'subscription-only', validUntil },
      }),
    })
    try {
      await h.lines.refresh()
      expect(h.lines.billingOf('venice-subscription')).toBe('subscription')
      const seat = await h.lines.acquire('v1', new AbortController().signal)
      expect([seat.route, seat.model, seat.billing]).toEqual(['venice-subscription', 'deepseek-v4-1-flash-1214', 'subscription'])
      seat.finish({ state: 'ok' })
      expect(h.gwRoutes.rows().some(r => r.eligible)).toBe(true)
    } finally { h.lines.dispose() }

    // Venice minimax-m4 disables json_schema while deepseek-v4-1-flash-1214 keeps it
    const limits = { contextWindow: undefined, maxOutputTokens: undefined }
    expect(describeModel('minimax-m4', [{ product: p, target: { model: 'minimax-m4' }, ...limits }], ['chat']).capabilities?.json_schema).toBe(false)
    expect(describeModel(FLASH_PUBLIC, [{ product: p, target: { model: 'deepseek-v4-1-flash-1214' }, ...limits }], ['chat']).capabilities?.json_schema).toBe(true)
  })

  it('blocks every Venice billing red-line (USD>0, USD<0, USD missing/non-number, included<1, expired key, accessPermitted=false, bad URL)', async () => {
    const p = getCatalogProfile('venice-subscription')!
    const readWith = async (body: unknown) => {
      const r = await dispatchQuotaRead('venice', {
        variant: 'default', model: 'deepseek-v4-1-flash-1214', now: T0, signal: new AbortController().signal, diff: () => {},
        get: async () => body,
      })
      return r
    }

    // USD > 0 -> forbidden VENICE_USD_BALANCE_POSITIVE, bilingual message, zero proof
    for (const usd of [0.01, 5, 100]) {
      const r = await readWith(veniceReply({}, { USD: usd }))
      expect([r.state, r.reason, r.spendPolicy, r.proof], `USD=${usd}`).toEqual(['forbidden', 'VENICE_USD_BALANCE_POSITIVE', 'balance-allowed', undefined])
      const probe = await runQuotaReadProbe({
        adapterId: 'venice-subscription', apiKey: 'venice-test-1', now: T0,
        fetchImpl: async () => ({ status: 200, json: async () => veniceReply({}, { USD: usd }) }),
      })
      expect([probe.ok, probe.detailReason, probe.billingGuard]).toEqual([false, 'VENICE_USD_BALANCE_POSITIVE', 'warn-hybrid'])
      expect(formatQuotaProbeResult(probe, 'zh').text).toMatch(/预充美元余额.*归零/)
      expect(formatQuotaProbeResult(probe, 'en').text).toMatch(/positive prepaid USD balance.*\$0/i)
    }

    // USD < 0 -> forbidden BILLING_DENIED
    const neg = await readWith(veniceReply({}, { USD: -0.5 }))
    expect([neg.state, neg.reason, neg.proof]).toEqual(['forbidden', 'BILLING_DENIED', undefined])

    // USD missing / null / string / NaN -> partial SUBSCRIPTION_UNPROVEN
    for (const badUsd of [undefined, null, '0', NaN]) {
      const r = await readWith(veniceReply({}, { USD: badUsd }))
      expect([r.state, r.reason, r.proof], String(badUsd)).toEqual(['partial', 'SUBSCRIPTION_UNPROVEN', undefined])
    }

    // BUNDLED_CREDITS + DIEM < 1 -> exhausted QUOTA_EXHAUSTED, no proof
    for (const bal of [{ USD: 0, BUNDLED_CREDITS: 0.99, DIEM: 0 }, { USD: 0, BUNDLED_CREDITS: 0, DIEM: 0.5 }, { USD: 0, BUNDLED_CREDITS: 0, DIEM: 0 }]) {
      const r = await readWith(veniceReply({}, bal))
      expect([r.state, r.reason, r.spendPolicy, r.proof]).toEqual(['exhausted', 'QUOTA_EXHAUSTED', 'balance-denied', undefined])
      expect(gatewayQuota(p, { eligible: false, checkedAt: T0, includedUsd: r.includedUsd }, true, T0)).toBe(false)
    }

    // Expired key -> auth AUTH_INVALID
    const exp = await readWith(veniceReply({ keyExpiration: new Date(T0 - 1000).toISOString() }))
    expect([exp.state, exp.reason, exp.proof]).toEqual(['auth', 'AUTH_INVALID', undefined])

    // accessPermitted !== true -> forbidden BILLING_DENIED
    const denied = await readWith(veniceReply({ accessPermitted: false }))
    expect([denied.state, denied.reason, denied.proof]).toEqual(['forbidden', 'BILLING_DENIED', undefined])

    // gatewayQuota refuses without proof or with includedUsd < 1 even if proof were forged
    expect(gatewayQuota(p, { eligible: true, checkedAt: T0, includedUsd: 50 }, true, T0)).toBe(false)
    expect(gatewayQuota(p, {
      eligible: true, checkedAt: T0, includedUsd: 0.5,
      proof: { state: 'active', spendPolicy: 'subscription-only', validUntil: T0 + HOUR },
    }, true, T0)).toBe(false)

    // Unapproved bases rejected with 0 calls
    for (const badBase of ['https://venice.ai/api/v1', 'https://api.venice.ai/v1']) {
      expect(resolveProfileBinding({ baseURL: badBase, api: 'openai-completions', model: 'deepseek-v4-1-flash-1214' }).ok).toBe(false)
      expect(approvedTarget({ adapterId: 'venice', variant: 'default', baseURL: badBase }, 'rate-limits')).toBeUndefined()
    }
  })
})

describe('Batch 2 · 4-tier overageConsent promotions (Bailian Personal, Baidu Qianfan Personal, ZenMux Builder)', () => {
  it('Bailian Personal CN/Global: URL precedence over team, sk-sp- lock, consent lifecycle, team stays 5-tier disabled, 429 insufficient_quota', async () => {
    for (const [id, teamId, bases] of [
      ['qwen-token-plan-individual-cn', 'qwen-token-plan-cn', [
        'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
      ]],
      ['qwen-token-plan-individual', 'qwen-token-plan', [
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
      ]],
    ] as const) {
      const p = getCatalogProfile(id)!
      expect([p.billingBoundary, p.overageConsent, p.supportsDeveloperRole, p.peakRules])
        .toEqual(['mixed', 'bailian-personal-plan', false, [[1, 4], [6, 10]]])
      expect(gatewayProduct(id)?.id).toBe(id)
      expect(gatewayProduct(teamId)).toBeUndefined()
      expect(planNoticeKey(p.overageWarning)).toBe('bailianPersonalUnmetered')

      // URL precedence: default owner & custom provider ID resolve to Personal (NOT Team!)
      for (const base of bases) {
        expect(getCatalogProfileByBase(base)?.id).toBe(id)
        const custom = resolveProfileBinding({ providerId: 'my-bailian-personal', baseURL: base, api: 'openai-completions', model: FLASH_PUBLIC, token: 'sk-sp-test1' })
        expect([custom.ok, custom.ok && custom.profile.id]).toEqual([true, id])
      }
      // Explicit Team IDs remain 5-tier disabled
      const team = getCatalogProfile(teamId)!
      expect([team.billingBoundary, team.overageConsent]).toEqual(['requires-proof', undefined])
      expect(resolveProfileBinding({ providerId: teamId, baseURL: bases[1], api: 'openai-completions', model: FLASH_PUBLIC, token: 'sk-sp-test1' })).toMatchObject({ ok: true, profile: team })

      // Red-lines: reject standard sk- key, DashScope PAYG URL, and Coding Plan URL
      for (const badKey of ['sk-payg-test1', 'sk-cp-test1', 'sk-sp-', '']) {
        expect(resolveProfileBinding({ baseURL: bases[0], api: 'openai-completions', model: FLASH_PUBLIC, token: badKey }).ok, badKey).toBe(false)
      }
      for (const badBase of [
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        'https://coding.dashscope.aliyuncs.com/v1',
        'https://coding-intl.dashscope.aliyuncs.com/v1',
      ]) {
        const res = resolveProfileBinding({ providerId: id, baseURL: badBase, api: 'openai-completions', model: FLASH_PUBLIC, token: 'sk-sp-test1' })
        expect(res.ok, badBase).toBe(false)
      }

      // 429 insufficient_quota -> quota classification without UTC+8 midnight daily cap rest
      const q429 = { code: 'RATE_LIMIT', status: 429, message: '429 {"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}' }
      expect(classify429(q429)).toBe('quota')
      expect(publicFailureCode(q429)).toBe('QUOTA_EXCEEDED')
      expect(mustPay(q429)).toBe(false)
      const reg = createChannelRegistry()
      expect(planQuotaRest({ registry: reg }, { lease: { route: id, model: FLASH_PUBLIC } as never }, q429, T0)).toBeUndefined()
      const judged = judge({ registry: reg } as never, {
        approved: true, headerCalls: 1, scope: { signal: new AbortController().signal },
        lease: { route: id, endpointId: 'b1', model: FLASH_PUBLIC },
      } as never, q429 as never, false, false, false)
      expect(judged).toMatchObject({ state: 'refused', reason: 'quota', again: true })
      expect(judged.retryMs).toBeUndefined()
      expect(judged.exclude).toBeUndefined()
      const judgedWithRetry = judge({ registry: reg } as never, {
        approved: true, headerCalls: 1, scope: { signal: new AbortController().signal },
        lease: { route: id, endpointId: 'b1', model: FLASH_PUBLIC },
      } as never, { ...q429, providerRetryAfterMs: 180_000 } as never, false, false, false)
      expect(judgedWithRetry).toMatchObject({ state: 'refused', reason: 'quota', retryMs: 180_000, again: true })
      expect(judgedWithRetry.exclude).toBeUndefined()
    }

    await assertConsentLifecycle('qwen-token-plan-individual-cn', 'sk-sp-test1', FLASH_PUBLIC, 'b1')
  })

  it('Baidu Qianfan Personal: requires explicit Flash 1017, locks /v2/tokenplan/personal, blocks enterprise/PAYG, enforces consent', async () => {
    const p = getCatalogProfile('baidu-qianfan-token-personal')!
    const older = 'deepseek-v4.1-flash-1017'
    expect([p.billingBoundary, p.overageConsent, p.flash1214Ids]).toEqual(['mixed', 'qianfan-personal-plan', []])
    expect(gatewayProduct('baidu-qianfan-token-personal')?.id).toBe('baidu-qianfan-token-personal')
    expect(planNoticeKey(p.overageWarning)).toBe('qianfanPersonalUnmetered')

    const entry = { baseURL: 'https://qianfan.baidubce.com/v2/tokenplan/personal', api: 'openai-completions', model: older, token: 'bce-test-1' }
    expect(resolveProfileBinding(entry)).toMatchObject({ ok: true, model: older, isFlash1214: false })
    expect(resolveProfileBinding({ ...entry, model: FLASH_PUBLIC }).ok).toBe(false)
    expect(resolveProfileBinding({ ...entry, requireFlash1214: true }).ok).toBe(false)

    for (const badBase of [
      'https://api.baiduqianfan.ai/v2/tokenplan/team',
      'https://qianfan.baidubce.com/v2',
      'https://qianfan.baidubce.com/v2/tokenplan',
      'https://qianfan.baidubce.com/v2/tokenplan/team',
    ]) {
      expect(resolveProfileBinding({ ...entry, baseURL: badBase }).ok, badBase).toBe(false)
      expect(resolveProfileBinding({ baseURL: badBase, api: 'openai-completions', model: FLASH_PUBLIC }).ok, badBase).toBe(false)
    }

    await assertConsentLifecycle('baidu-qianfan-token-personal', 'bce-test-1', older, 'q1')
  })

  it('ZenMux Builder Plan: strict sk-ss-v1- prefix (rejects sk-ai-v1- & sk-mg-v1-), consent gate, 402 quote_exceeded & 404 model_not_available', async () => {
    const p = getCatalogProfile('zenmux-builder')!
    expect(p).toBeDefined()
    expect([p.tier, p.credentialKind, p.billingBoundary, p.overageConsent, p.flash1214Ids])
      .toEqual(['A', 'bearer-sk-ss-v1', 'mixed', 'zenmux-extra-usage', ['deepseek/deepseek-v4.1-flash']])
    expect(gatewayProduct('zenmux-builder')?.id).toBe('zenmux-builder')
    expect(planNoticeKey(p.overageWarning)).toBe('zenmuxExtraUsageUnmetered')
    expect(matchesProviderQuery('zenmux-builder', p.name, 'zenmux builder')).toBe(true)
    expect(providerSearchMeta('zenmux-builder')?.overageSwitch?.en).toMatch(/Extra Usage/i)

    // Key prefix red-lines: ONLY sk-ss-v1-* accepted; sk-ai-v1-* (PAYG) & sk-mg-v1-* (management) rejected with 0 calls
    expect(resolveProfileBinding({ baseURL: 'https://zenmux.ai/api/v1', api: 'openai-completions', model: 'deepseek/deepseek-v4.1-flash', token: 'sk-ss-v1-test1' }).ok).toBe(true)
    let calls = 0
    const noNet = async () => { calls++; return { status: 200 } }
    for (const badKey of ['sk-ai-v1-test1', 'sk-mg-v1-test1', 'sk-ss-v1-', 'sk-test1', '']) {
      expect(isValidCredentialForKind('bearer-sk-ss-v1', badKey), badKey).toBe(false)
      expect(resolveProfileBinding({ baseURL: 'https://zenmux.ai/api/v1', api: 'openai-completions', model: 'deepseek/deepseek-v4.1-flash', token: badKey }).ok, badKey).toBe(false)
      if (badKey === 'sk-mg-v1-test1') continue // Accepted only for the separate management probe.
      const probe = await runQuotaReadProbe({ adapterId: 'zenmux-builder', apiKey: badKey, now: T0, fetchImpl: noNet })
      expect([probe.ok, probe.reasonCode], badKey).toEqual([false, 'AUTH_INVALID'])
    }
    const okProbe = await runQuotaReadProbe({ adapterId: 'zenmux-builder', apiKey: 'sk-ss-v1-test1', now: T0, fetchImpl: noNet })
    expect([okProbe.ok, okProbe.state, calls]).toEqual([false, 'auth', 0])

    // Unapproved endpoints rejected
    for (const badBase of ['https://zenmux.ai/api/anthropic', 'https://zenmux.ai/api/vertex-ai', 'https://api.zenmux.ai/v1']) {
      expect(resolveProfileBinding({ baseURL: badBase, api: 'openai-completions', model: 'deepseek/deepseek-v4.1-flash', token: 'sk-ss-v1-test1' }).ok, badBase).toBe(false)
    }

    // 402 quote_exceeded -> QUOTA_EXCEEDED (not billing unpaid!) + planQuotaRest (scoped to ZenMux)
    const q402 = { code: 'PAYMENT_REQUIRED', status: 402, message: '402 {"error":{"code":"quote_exceeded","message":"Subscription flow quota exceeded"}}' }
    const q402Scoped = tell({ ...q402 }, { quota402: true })
    expect(mustPay(q402Scoped)).toBe(false)
    expect(publicFailureCode(q402Scoped)).toBe('QUOTA_EXCEEDED')
    const reg = createChannelRegistry()
    const v402 = judge({ registry: reg } as never, {
      approved: true, headerCalls: 1, scope: { signal: new AbortController().signal },
      lease: { route: 'zenmux-builder', endpointId: 'z1', model: 'deepseek/deepseek-v4.1-flash' },
    } as never, q402 as never, false, false, false)
    expect(v402).toMatchObject({ state: 'refused', reason: 'quota', again: true, exclude: true })
    expect(v402.retryMs).toBeGreaterThan(0)

    // 404 model_not_available -> HTTP_404 + paused as model
    const m404 = { code: 'NOT_FOUND', status: 404, message: '404 {"error":{"code":"model_not_available","message":"Model not available on Starter tier"}}' }
    expect(publicFailureCode(m404)).toBe('HTTP_404')
    const v404 = judge({ registry: reg } as never, {
      approved: true, headerCalls: 1, scope: { signal: new AbortController().signal },
      lease: { route: 'zenmux-builder', endpointId: 'z1', model: 'deepseek/deepseek-v4.1-flash' },
    } as never, m404 as never, false, false, false)
    expect(v404).toMatchObject({ state: 'refused', reason: 'model', paused: true, again: true })

    await assertConsentLifecycle('zenmux-builder', 'sk-ss-v1-test1', 'deepseek/deepseek-v4.1-flash', 'z1')
  })

  it('every catalog overageWarning maps to a valid notice in both languages', () => {
    for (const p of CATALOG_PROFILES_0615) {
      if (p.overageWarning) expect(planNoticeKey(p.overageWarning), p.id).toBeDefined()
    }
  })

  it('discoverChannels keeps new 4-tier plans off by default and excludes invalid keys/URLs', () => {
    const rows = {
      zen: { api: 'openai-completions', baseURL: 'https://zenmux.ai/api/v1', apiKeyEnv: 'Z_KEY', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] },
      qf: { api: 'openai-completions', baseURL: 'https://qianfan.baidubce.com/v2/tokenplan/personal', apiKeyEnv: 'Q_KEY', models: [{ id: FLASH_PUBLIC }] },
      bl: { api: 'openai-completions', baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', apiKeyEnv: 'B_KEY', models: [{ id: FLASH_PUBLIC }] },
    }
    const found = discoverChannels(rows, createChannelRegistry(() => rows))
    expect(Object.fromEntries(found.map(d => [d.providerId, [d.route, d.billing, d.enabled]]))).toEqual({
      bl: ['qwen-token-plan-individual-cn', 'unknown', false],
      qf: ['baidu-qianfan-token-personal', 'unknown', false],
      zen: ['zenmux-builder', 'unknown', false],
    })
  })
})
