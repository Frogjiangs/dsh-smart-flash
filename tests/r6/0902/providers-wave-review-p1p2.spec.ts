/**
 * Red->Green regression suite for P1-1..P1-5 and P2-1..P2-3 from the 0.9.2 cross-provider billing review.
 * 100% offline fakes; zero outbound network calls; every test exercises real production paths.
 */
import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keyProblem, listSources, planAccount, settingsOps } from '../../../subscription/account-plan.ts'
import { allowMetered, makeConsentHarness } from './providers-wave-fixture.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { trPlan } from '../../../subscription/client-accounts-parts.tsx'
import { classify429, line400, mustPay, publicFailureCode, safeFailure, tell } from '../../../subscription/failures.ts'
import { openPoolStore } from '../../../subscription/harness/pool-store.mjs'
import { createGatewayLeases } from '../../../subscription/gateway-leases.ts'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { createGatewayTransport } from '../../../subscription/gateway-transport.ts'
import type { GatewayTurn } from '../../../subscription/harness/gateway-server.mjs'
import { checkModelControls } from '../../../subscription/harness/model-controls.mjs'
import { decodeChatRequest } from '../../../subscription/harness/openai-chat.mjs'
import { routeProfile } from '../../../subscription/host-providers.ts'
import { liveProof } from '../../../subscription/lines-types.ts'
import { resolveBailianBinding } from '../../../subscription/profiles/bailian-profiles.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { describeModel, FLASH_PUBLIC, gatewayQuota } from '../../../subscription/profiles/gateway-policy.ts'
import { parseOllamaBalance } from '../../../subscription/quota-adapters/ollama.mjs'
import { parseVeniceRateLimits } from '../../../subscription/quota-adapters/venice.mjs'
import { judge, tagRouteFailure } from '../../../subscription/send-helpers.ts'
import { sendOnce } from '../../../subscription/send.ts'

const T0 = Date.UTC(2027, 0, 15, 12, 0, 0)
const HOUR = 3_600_000
const FUTURE_ISO = new Date(T0 + 12 * HOUR).toISOString()

async function drain(stream: AsyncIterable<unknown>) {
  for await (const _ of stream) { /* Consume the stream so any rejection reaches the assertion. */ }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('P1-1..P1-5 · Venice arithmetic, Gateway plan errors, Failure scoping, MiniMax Flash guards, StepFun step-5 cap', () => {
  it('P1-1: Venice rejects negative BUNDLED_CREDITS/DIEM, missing/expired nextEpochBegins, and money+windows low balance', () => {
    const mk = (patch: Record<string, unknown>, bal: Record<string, unknown>) => parseVeniceRateLimits({
      data: { accessPermitted: true, keyExpiration: null, nextEpochBegins: FUTURE_ISO, ...patch, balances: { USD: 0, BUNDLED_CREDITS: 2, DIEM: 0, ...bal } },
    }, T0)
    for (const r of [mk({}, { BUNDLED_CREDITS: 1, DIEM: -0.9 }), mk({}, { BUNDLED_CREDITS: -0.1, DIEM: 2 })]) {
      expect(r).toMatchObject({ state: 'forbidden', reason: 'BILLING_DENIED' })
      expect(r.proof).toBeUndefined()
    }
    for (const r of [mk({ nextEpochBegins: null }, {}), mk({ nextEpochBegins: new Date(T0 - 1000).toISOString() }, {})]) {
      expect(r).toMatchObject({ state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN' })
      expect(r.proof).toBeUndefined()
    }
    const forged = {
      eligible: true, checkedAt: T0, includedUsd: 0.5,
      windows: [{ key: 'daily', percent: 10, status: 'ok' as const, resetsAt: FUTURE_ISO }],
      proof: { state: 'active' as const, spendPolicy: 'subscription-only' as const, validUntil: T0 + HOUR },
    }
    expect(liveProof(forged, T0)).toBe(false)
    expect(gatewayQuota(getCatalogProfile('venice-subscription')!, forged, true, T0)).toBe(false)
  })

  it('P1-2: Gateway preserves Bailian 429 insufficient_quota & ZenMux 402 quote_exceeded cooldowns and pauses 404 model_not_available per-model', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(T0) // 12:00 UTC = 20:00 UTC+8 -> next UTC+8 midnight is 4h = 14,400,000ms away
    const resolve = async () => [{ address: '93.184.216.34', family: 4 }]
    const mkRes = (statusCode: number, body: string, headers: Record<string, string> = {}) =>
      Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers }) as unknown as IncomingMessage

    const bailian = getCatalogProfile('qwen-token-plan-individual-cn')!
    const bTarget = { route: bailian.id, ref: bailian.defaultProvider, model: FLASH_PUBLIC, baseURL: bailian.exactBases[0]! }
    const runEngine = async (product: typeof bailian, target: typeof bTarget, res: IncomingMessage, modelKey?: string) => {
      const finishes: unknown[] = [], paused: unknown[] = []
      const transport = createGatewayTransport({ resolve, send: async () => res })
      const row = { ep: { id: 'e1' }, product, target, ref: 'K', key: 'k1', id: modelKey ?? FLASH_PUBLIC, model: modelKey }
      const { engine } = createGatewayEngine({
        lines: {
          tryGatewaySeat: () => ({ endpointId: 'e1', finish() {} }),
          pauseModel: (id: string, m?: string) => paused.push([id, m]),
        } as never,
        resolveCredential: async () => ({ value: product.credentialKind === 'bearer-sk-sp' ? 'sk-sp-test1' : 'sk-ss-v1-test1' }),
        transport,
      }, {
        valid: () => true, renewing: () => false, candidates: () => [row], recheck: () => true, matchesCredential: () => true,
        outlook: () => ({ at: Date.now() + 60_000, guess: true }),
      } as never, {
        cooling: () => false, rest: () => undefined,
        reserve: () => ({ sent: true, admit: () => true, alive() {}, finish(_o: unknown, _u: unknown, r?: unknown) { finishes.push(r) } }),
      } as never, new AbortController().signal, () => true, () => {})
      const turn = {
        ...decodeChatRequest({ model: modelKey ?? FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }] }),
        requestId: 'r1', deadline: Date.now() + 60_000, session: { scope: 'c1' }, affinity: { kind: 'none' },
      } as unknown as GatewayTurn
      await expect(drain(engine.run(turn, new AbortController().signal))).rejects.toThrow()
      return { finishes, paused }
    }
    const r429 = await runEngine(bailian, bTarget, mkRes(429, '{"error":{"code":"insufficient_quota","message":"quota"}}'))
    expect(r429.finishes[0]).toEqual({ ms: 60_000, guess: true })
    const r429ra = await runEngine(bailian, bTarget, mkRes(429, '{"error":{"code":"insufficient_quota"}}', { 'retry-after': '180' }))
    expect(r429ra.finishes[0]).toEqual({ ms: 180_000, guess: false })
    const bailianIntl = getCatalogProfile('qwen-token-plan-individual')!
    const bIntlTarget = { route: bailianIntl.id, ref: bailianIntl.defaultProvider, model: FLASH_PUBLIC, baseURL: bailianIntl.exactBases[0]! }
    const rIntl429 = await runEngine(bailianIntl, bIntlTarget, mkRes(429, '{"error":{"code":"insufficient_quota","message":"Allocated quota exceeded, please increase your quota limit."}}'))
    expect(rIntl429.finishes[0]).toEqual({ ms: 60_000, guess: true })
    const rIntlRa = await runEngine(bailianIntl, bIntlTarget, mkRes(429, '{"error":{"code":"insufficient_quota"}}', { 'retry-after': '180' }))
    expect(rIntlRa.finishes[0]).toEqual({ ms: 180_000, guess: false })

    const zen = getCatalogProfile('zenmux-builder')!
    const zTarget = { route: zen.id, ref: zen.defaultProvider, model: zen.flash1214Ids[0]!, baseURL: zen.exactBases[0]! }
    const r402 = await runEngine(zen, zTarget, mkRes(402, '{"error":{"code":"quote_exceeded","message":"secret-upstream"}}'))
    expect(r402.finishes[0]).toEqual({ ms: 4 * HOUR, guess: true })
    const r404 = await runEngine(zen, zTarget, mkRes(404, '{"error":{"code":"model_not_available"}}'))
    expect(r404.finishes[0]).toEqual({ ms: 4 * HOUR, guess: true, ofModel: true })
    const ra = await runEngine(zen, zTarget, mkRes(404, '{"error":{"code":"unsupported_model"}}', { 'retry-after': '180' }))
    expect(ra.finishes[0]).toEqual({ ms: 180_000, guess: false, ofModel: true })
    for (const [product, target, status, code, message] of [
      [bailian, bTarget, 429, 'insufficient_quota', 'Allocated quota exceeded, please increase your quota limit.'],
      [bailian, bTarget, 429, 'insufficient_quota', 'You exceeded your current quota, check your plan and billing details.'],
      [bailian, bTarget, 429, 'insufficient_quota', 'requests per minute exhausted'],
      [bailian, bTarget, 429, 'insufficient_quota', 'TPM limit exceeded'],
      [bailian, bTarget, 429, 'insufficient_quota', 'QPM limit exceeded'],
      [bailian, bTarget, 429, 'insufficient_quota', '每分钟请求数超限'],
      [bailian, bTarget, 429, 'insufficient_quota', '每秒请求数超限'],
      [bailian, bTarget, 429, 'insufficient_quota', '请求频次超限'],
      [bailian, bTarget, 429, 'insufficient_quota', 'per-minute token limit'],
      [bailian, bTarget, 404, 'insufficient_quota', ''],
      [zen, zTarget, 429, 'quote_exceeded', 'RPM limit'],
      [zen, zTarget, 503, 'quote_exceeded', ''],
    ] as const) {
      const res = mkRes(status, JSON.stringify({ error: { code, message }, input: 'month allocated quota exceeded' }))
      const got = await runEngine(product, target, res)
      expect(got.finishes[0]).toEqual(status === 429 ? { ms: 60_000, guess: true } : undefined)
      expect(got.paused).toEqual([])
    }
  })

  it.each([
    { code: 'INVALID_REQUEST', status: 400, message: '400: {"error":{"code":"insufficient_balance","message":"Denied"}}' },
    { code: 'INVALID_REQUEST', status: 400, message: '{"error":{"type":"Arrearage","message":"Denied"}}' },
    { code: 'Arrearage', status: 400, message: '' },
    { code: 'Arrearage', message: '' },
  ])('recognizes billing even without explanatory text ($code $message)', failure => {
    expect(mustPay(failure)).toBe(true)
    expect(publicFailureCode(failure)).toBe('HTTP_402')
    const attempt = { approved: true, headerCalls: 1, scope: { signal: new AbortController().signal },
      lease: { route: 'deepseek-api', endpointId: 'official', model: FLASH_PUBLIC } }
    expect(judge({ registry: createChannelRegistry() } as never, attempt as never, failure as never, false, false, true))
      .toMatchObject({ state: 'refused', reason: 'billing', paused: true })
  })

  it('ignores echoed billing codes and rate text outside the error object', () => {
    const message = JSON.stringify({ error: { message: 'Denied' }, input: { code: 'Arrearage', type: 'insufficient_balance' } })
    expect(mustPay({ code: 'INVALID_REQUEST', status: 400, message })).toBe(false)
    const reg = createChannelRegistry(), lease = { route: 'qwen-token-plan-individual-cn', model: FLASH_PUBLIC }
    const raw = { code: 'UNKNOWN', status: 429, message: '{"error":{"code":"insufficient_quota"},"input":"每秒请求数超限"}' }
    expect(classify429(tagRouteFailure({ registry: reg }, { lease } as never, raw as never, false))).toBe('quota')
  })

  it('P1-3: Route-scoped error codes never pollute Official 402 or other vendors, and code-only failures map accurately', () => {
    const reg = createChannelRegistry()
    const attempt = (route: string) => ({ approved: true, headerCalls: 1, scope: { signal: new AbortController().signal }, lease: { route, endpointId: 'e1', model: FLASH_PUBLIC } })

    // Official 402 with quote_exceeded in body MUST remain billing / mustPay=true
    const off402 = { code: 'PAYMENT_REQUIRED', status: 402, message: '402 {"error":{"code":"quote_exceeded","message":"Insufficient balance"}}' }
    expect(mustPay(tell({ ...off402 }, { official: true }))).toBe(true)
    expect(mustPay(off402)).toBe(true)
    expect(judge({ registry: reg } as never, attempt('deepseek-api') as never, off402 as never, false, false, true)).toMatchObject({ state: 'refused', reason: 'billing' })

    // Code-only ZenMux 402 -> QUOTA_EXCEEDED + quota message (not billing/recharge)
    const zenCodeOnly = { code: 'quote_exceeded', status: 402, message: 'Payment Required' }
    expect(judge({ registry: reg } as never, attempt('zenmux-builder') as never, zenCodeOnly as never, false, false, false)).toMatchObject({ state: 'refused', reason: 'quota' })
    const zenTagged = tell({ ...zenCodeOnly }, { quota402: true } as never)
    expect(publicFailureCode(zenTagged)).toBe('QUOTA_EXCEEDED')
    expect(safeFailure(zenTagged, [], [], 'zh').message).toMatch(/额度用完/)
    expect(safeFailure(zenTagged, [], [], 'zh').message).not.toMatch(/充值/)

    // Code-only Bailian 429 insufficient_quota -> quota (not rate limit); explicit billing text on 429 stays billing
    const baiCodeOnly = { code: 'insufficient_quota', status: 429, message: 'Too many requests' }
    const scoped = (route: string, f: typeof baiCodeOnly | { code: string; message: string }) =>
      tagRouteFailure({ registry: reg }, attempt(route) as never, f as never, false)
    const bailian = 'qwen-token-plan-individual-cn'
    const baiOverdue = { code: 'insufficient_quota', status: 429, message: '{"error":{"code":"insufficient_quota","message":"The prepaid bill is overdue."}}' }
    expect(mustPay(scoped(bailian, baiOverdue))).toBe(true)
    expect(publicFailureCode(scoped(bailian, baiOverdue))).toBe('HTTP_402')
    expect(judge({ registry: reg } as never, attempt(bailian) as never, baiOverdue as never, false, false, false))
      .toMatchObject({ state: 'refused', reason: 'billing', exclude: true })
    expect(classify429(scoped(bailian, baiCodeOnly))).toBe('quota')
    for (const [route, code] of [[bailian, 'insufficient_quota'], ['zenmux-builder', 'quote_exceeded']] as const) {
      const failure = scoped(route, { code, message: '' })
      expect(publicFailureCode(failure)).toBe('QUOTA_EXCEEDED')
      expect(safeFailure(failure, [], [], 'zh').message).toMatch(/额度用完/)
    }
    for (const [route, status, code, message, expected] of [
      [bailian, 429, 'insufficient_quota', 'TPM exceeded', 'rate'],
      [bailian, 429, 'insufficient_quota', 'QPM exceeded', 'rate'],
      [bailian, 429, 'insufficient_quota', '每分钟请求数超限', 'rate'],
      [bailian, 429, 'insufficient_quota', '每秒请求数超限', 'rate'],
      [bailian, 429, 'insufficient_quota', '请求频次超限', 'rate'],
      [bailian, 429, 'insufficient_quota', 'per-minute token limit', 'rate'],
      [bailian, 429, 'insufficient_quota', 'Allocated quota exceeded, please increase your quota limit.', 'quota'],
      [bailian, 429, 'insufficient_quota', 'You exceeded your current quota, check your plan and billing details.', 'quota'],
      [bailian, 429, 'UNKNOWN', '', 'rate'], [bailian, 404, 'insufficient_quota', '', 'model'],
      ['venice-subscription', 429, 'insufficient_quota', '', 'rate'],
      ['zenmux-builder', 503, 'quote_exceeded', '', 'upstream'],
      ['zenmux-builder', 429, 'quote_exceeded', 'RPM exceeded', 'rate'],
    ] as const) {
      const f = { code, status, message: JSON.stringify({ error: { code, message }, input: 'month allocated quota exceeded' }) }
      const verdict = judge({ registry: reg } as never, attempt(route) as never, f as never, false, false, false)
      expect(verdict.reason).toBe(expected)
      expect(verdict.retryMs).toBeUndefined()
      expect(verdict.exclude).toBeUndefined()
      if (expected === 'rate') expect(publicFailureCode(scoped(route, f))).toBe('RATE_LIMITED')
    }

    // Other vendor 403 upgrade_required & 400 session_id_required must NOT show GOAT / Session ID text
    const other403 = { code: 'FORBIDDEN', status: 403, message: '403 {"error":{"code":"upgrade_required"}}' }
    expect(safeFailure(other403, [], [], 'zh').message).not.toMatch(/GOAT/)
    const other400 = { code: 'INVALID_REQUEST', status: 400, message: '400 {"error":{"code":"session_id_required"}}' }
    expect(safeFailure(other400, [], [], 'zh').message).not.toMatch(/Session ID|会话标识/)
    // Scoped Command Code failure DOES show GOAT & Session ID
    expect(line400(other403)).toBe('permission')
    expect(safeFailure(tell({ ...other403 }, { planErrorHints: true } as never), [], [], 'zh').message).toMatch(/GOAT/)
    expect(safeFailure(tell({ ...other400 }, { planErrorHints: true } as never), [], [], 'zh').message).toMatch(/Session ID|会话标识/)
  })

  it('P1-4: MiniMax DeepSeek-Flash rejects tool_choice=none and stale Venice->MiniMax swaps, while MiniMax-M4 retains full capabilities', async () => {
    const mm = getCatalogProfile('minimax-m-plan-cn')!, tools = [{ type: 'function', function: { name: 'ls', parameters: { type: 'object' } } }]
    const limits = { contextWindow: undefined, maxOutputTokens: undefined }
    const flashDesc = describeModel(FLASH_PUBLIC, [{ product: mm, target: { model: 'DeepSeek-Flash' }, ...limits }], ['chat'])
    const m4Desc = describeModel('minimax-m4', [{ product: mm, target: { model: 'MiniMax-M4' }, ...limits }], ['chat'])

    expect(() => checkModelControls(decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: 'none' }), flashDesc))
      .toThrow('UNSUPPORTED_TOOL_CHOICE')
    expect(checkModelControls(decodeChatRequest({
      model: 'minimax-m4', messages: [{ role: 'user', content: 'hi' }], tools, tool_choice: 'none', parallel_tool_calls: true, response_format: { type: 'json_object' },
    }), m4Desc).turn.model).toBe('minimax-m4')

    // Stale route swap: request validated against Venice, then engine candidate list has ONLY MiniMax DeepSeek-Flash
    let sent = 0
    const mmRow = { ep: { id: 'mm1' }, product: mm, target: { route: mm.id, ref: mm.defaultProvider, model: 'DeepSeek-Flash', baseURL: mm.exactBases[0]! }, ref: 'K', key: 'k', id: FLASH_PUBLIC }
    const { engine } = createGatewayEngine({
      lines: { tryGatewaySeat: () => ({ endpointId: 'mm1', finish() {} }) } as never,
      resolveCredential: async () => ({ value: 'sk-cp-test1' }),
      transport: async function* () { sent++; yield Buffer.from('data: [DONE]\n\n') },
    }, { valid: () => true, renewing: () => false, candidates: () => [mmRow], recheck: () => true, matchesCredential: () => true } as never, {
      cooling: () => false, reserve: () => ({ sent: false, admit: () => true, alive() {}, finish() {} }),
    } as never, new AbortController().signal, () => true, () => {})
    for (const [body, code] of [
      [{ tools, tool_choice: 'required' }, 'UNSUPPORTED_TOOL_CHOICE'],
      [{ tools, tool_choice: 'none' }, 'UNSUPPORTED_TOOL_CHOICE'],
      [{ tools, parallel_tool_calls: true }, 'UNSUPPORTED_PARALLEL_TOOL_CALLS'],
      [{ response_format: { type: 'json_schema', json_schema: { name: 'r', schema: { type: 'object' } } } }, 'UNSUPPORTED_RESPONSE_FORMAT'],
    ] as const) {
      const turn = {
        ...decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'hi' }], ...body }),
        requestId: 'swap-' + code, deadline: Date.now() + 60_000, session: { scope: 'c1' }, affinity: { kind: 'none' },
      } as unknown as GatewayTurn
      await expect(drain(engine.run(turn, new AbortController().signal)), code).rejects.toMatchObject({ status: 400, code })
    }
    expect(sent).toBe(0)
  })

  it('P1-5: Legacy StepFun step-5 without stored maxTokens clamps to 65,536 on desktop while preserving smaller user caps', async () => {
    const sf = getCatalogProfile('stepfun-step-plan-cn')!, base = sf.exactBases[0]!
    const legacy = { api: sf.api, baseURL: base, apiKeyEnv: 'SF_K', models: [{ id: 'step-5' }] }
    const smaller = { api: sf.api, baseURL: base, apiKeyEnv: 'SF_K', models: [{ id: 'step-5', maxTokens: 16_384 }] }
    const ep = { id: 'sf1', group: 'gsf', route: sf.id, label: 'SF', limit: 2, enabled: true, providerRef: sf.defaultProvider }
    const reg = createChannelRegistry()
    expect(routeProfile(() => ({ [sf.defaultProvider]: legacy }), ep, reg, undefined, () => ({ id: 'step-5' })).target.maxTokens).toBe(65_536)
    expect(routeProfile(() => ({ [sf.defaultProvider]: smaller }), ep, reg, undefined, () => ({ id: 'step-5', maxTokens: 16_384 })).target.maxTokens).toBe(16_384)
    expect(legacy.models[0]).toEqual({ id: 'step-5' })

    // Belt-and-suspenders in sendOnce even when lease omits maxTokens
    let seenMax = 0
    const live = {
      ctx: {
        get: () => undefined,
        llm: { prepareCall: async (req: { maxTokens?: number }) => { seenMax = req.maxTokens ?? 0; throw Error('STOP_EARLY') } },
        logger: { warn: () => {} },
      },
      registry: reg, tickets: new WeakMap(), attempts: new Set(), brokenSteps: new Map(),
      context: { run: (_a: unknown, fn: () => unknown) => fn() },
      disposed: false, heardAt: 0, isPaid: () => false,
    }
    const lease = {
      endpointId: 'sf1', route: sf.id, provider: sf.defaultProvider, model: 'step-5', baseURL: base,
      billing: 'subscription' as const, admit: () => true, finish: () => {},
    }
    const gen = sendOnce(live as never, { gateFailure: () => undefined, gateStopped: () => false, gateFinish: () => ({}) as never },
      { signal: new AbortController().signal, closed: false } as never,
      { provider: 'smart-flash-live', model: 'step-5', messages: [] } as never,
      { maxTokens: 200_000 } as never, lease as never, 's-sf', { key: 'k' })
    for await (const _ of gen) { /* drain */ }
    expect(seenMax).toBe(65_536)
  })
})

describe('P2-1..P2-3 · Bailian compat flag, Add-account prefix validation, Bailian team ID parity', () => {
  it('P2-1: Bailian Personal CN & Global emit compat.supportsDeveloperRole=false in planAccount & settingsOps', () => {
    const { sources } = listSources([], {}, new Set(), { includeCatalog: true })
    for (const route of ['qwen-token-plan-individual-cn', 'qwen-token-plan-individual'] as const) {
      const src = sources.find(s => s.route === route)!
      const plan = planAccount(src, { name: src.displayName, route: src.route }, undefined)
      expect(plan.profile.models.length).toBeGreaterThan(0)
      for (const m of plan.profile.models) expect(m.compat).toEqual({ supportsDeveloperRole: false })
      const opVal = settingsOps(plan)[0]!.value as { models: { compat?: unknown }[] }
      expect(opVal.models[0]?.compat).toEqual({ supportsDeveloperRole: false })
    }
  })

  it('P2-2: keyProblem validates credential prefix before writing config/credentials and translates to English', () => {
    for (const [route, bad, good] of [
      ['qwen-token-plan-individual-cn', 'sk-payg-1', 'sk-sp-ok1'],
      ['zenmux-builder', 'sk-ai-v1-1', 'sk-ss-v1-ok1'],
      ['zenmux-builder', 'sk-mg-v1-1', 'sk-ss-v1-ok1'],
      ['mimo-sgp', 'ttp-team-1', 'tp-' + 'ok1'],
      ['mimo-ams', 'sk-payg-1', 'tp-' + 'ok1'],
      ['minimax-m-plan-cn', 'sk-api-1', 'sk-cp-ok1'],
      ['tencent-tokenhub-personal', 'sk-payg-1', 'sk-tp-ok1'],
    ] as const) {
      const problem = keyProblem(bad, route)
      expect(problem, `${route}/${bad}`).toBeDefined()
      expect(trPlan(problem!)).toBeTruthy()
      expect(keyProblem(good, route), `${route}/${good}`).toBeUndefined()
    }
  })

  it('P2-3: resolveBailianBinding rejects all 4 reserved team IDs even on shared Token Plan URLs', () => {
    const cnBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    const cnAlt = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
    const glBase = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
    const glAlt = 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'
    for (const [providerId, baseURL] of [
      ['qwen-token-plan', glAlt], ['qwen-token-plan-cn', cnAlt],
      ['qwen-bailian-token-global', glBase], ['qwen-bailian-token-cn', cnBase],
    ] as const) {
      expect(resolveBailianBinding({ providerId, baseURL, api: 'openai-completions', model: FLASH_PUBLIC, token: 'sk-sp-test1' }), providerId)
        .toMatchObject({ ok: false, reason: 'PROVIDER_MISMATCH' })
    }
    expect(resolveBailianBinding({ providerId: 'custom-personal', baseURL: glAlt, api: 'openai-completions', model: FLASH_PUBLIC, token: 'sk-sp-test1' }))
      .toMatchObject({ ok: true, classification: 'mixed', profile: { id: 'qwen-token-plan-individual' } })
  })
})

it('accepts both session and weekly legacy Ollama windows only with consent, while Venice needs money', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  const healthy = { remaining_percent: 90, resets_at: FUTURE_ISO }
  const parsed = parseOllamaBalance({ included: { session: healthy, weekly: healthy } }, { now: T0 })
  const meter = { ...parsed, checkedAt: T0 } as never
  const p = getCatalogProfile('ollama')!
  expect(gatewayQuota(p, meter, true, T0)).toBe(true)
  const { lines, gwRoutes } = makeConsentHarness('ollama', 'offline-fixture', { check: async () => meter })
  try {
    await lines.refresh()
    expect(gwRoutes.rows().some(r => r.eligible)).toBe(false)
    await allowMetered(gwRoutes)
    expect(gwRoutes.rows().some(r => r.eligible)).toBe(true)
  } finally { lines.dispose() }
  expect(gatewayQuota(p, meter, false, T0)).toBe(false)
  expect(gatewayQuota(getCatalogProfile('venice-subscription')!, { ...parsed, checkedAt: T0,
    proof: { state: 'active', validUntil: T0 + HOUR, spendPolicy: 'subscription-only' } } as never, true, T0)).toBe(false)
})

it.each([
  ['qwen-token-plan-individual', 'sk-sp-example'], ['qwen-token-plan-individual-cn', 'sk-sp-example'],
  ['zenmux-builder', 'sk-ss-v1-test1'], ['mimo-ams', 'tp-fixture'], ['mimo-sgp', 'tp-fixture'],
  ['minimax-m-plan-cn', 'sk-cp-ok1'], ['tencent-tokenhub-personal', 'sk-tp-ok1'],
])('copies %s with the source plan key rules but without enrolling it', (route, good) => {
  const p = getCatalogProfile(route)!, id = p.defaultProvider
  const profile = { apiKeyEnv: 'KEY', api: p.api, baseURL: p.exactBases[0], models: [{ id: p.supportedModelIds[0] }] }
  const row = { provider: id, settingsNs: 'llm-pi-ai', settingsPath: ['providers', id] }
  const source = listSources([row] as never, { [id]: profile }, new Set()).sources[0]!
  const plan = planAccount(source, { route: id + '-2', name: 'Test' }, undefined)
  expect(plan.subscription).toBeUndefined()
  expect(keyProblem('bad-key', plan.keyPlan)).toBeTruthy()
  expect(keyProblem(good, plan.keyPlan)).toBeUndefined()
  if (route.startsWith('qwen')) expect(settingsOps(plan)[0]?.value).toMatchObject({ models: [{ compat: { supportsDeveloperRole: false } }] })
})

it.each([
  ['zenmux-builder', 'sk-ss-v1-test1', 404, 'model_not_available', true],
  ['zenmux-builder', 'sk-ss-v1-test1', 402, 'quote_exceeded', false],
  ['qwen-token-plan-individual-cn', 'sk-sp-test1', 429, 'insufficient_quota', false],
] as const)('%s persists exactly the rejected scope through gateway restart (#%#)', async (route, key, status, code, byModel) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  const { lines, gwRoutes } = makeConsentHarness(route, key)
  const pool = openPoolStore(':memory:', { busyTimeoutMs: 0 })
  const mount = () => {
    const boot = pool.bootOwner(Date.now())
    assert.ok('epoch' in boot, 'Expected to acquire the in-memory gateway owner')
    return createGatewayLeases(pool, boot.epoch, lines, gwRoutes)
  }
  const leases = mount()
  try {
    await lines.setOverageConsent('e1', true)
    await lines.refresh()
    const row = gwRoutes.rows().find(r => r.eligible)!
    expect(row).toBeDefined()
    const send = vi.fn(async () => Object.assign(Readable.from([Buffer.from(JSON.stringify({ error: { code } }))]),
      { statusCode: status, headers: { 'retry-after': '180' } }) as unknown as IncomingMessage)
    const transport = createGatewayTransport({ resolve: async () => [{ address: '93.184.216.34', family: 4 }], send })
    const { engine } = createGatewayEngine({ lines, resolveCredential: async () => ({ value: key }), transport },
      gwRoutes, leases, new AbortController().signal, () => true, () => {})
    const turn = {
      ...decodeChatRequest({ model: FLASH_PUBLIC, messages: [{ role: 'user', content: 'test' }] }),
      wire: 'chat', requestId: 'cap', deadline: T0 + 60_000, session: { scope: 'client', source: 'gateway', subscriptionOnly: true }, affinity: { kind: 'none' },
    } as unknown as GatewayTurn
    await expect(drain(engine.run(turn, new AbortController().signal))).rejects.toMatchObject({ status: 429 })
    expect(send).toHaveBeenCalledTimes(1)
    await leases.drain()
    vi.setSystemTime(T0 + 61_000)
    const restarted = mount()
    restarted.sync()
    expect(restarted.rest('e1', row.account, row.target.model)?.at).toBe(T0 + 180_000)
    expect(restarted.cooling('e1', row.account, 'sibling')).toBe(!byModel)
    vi.setSystemTime(T0 + 180_000)
    expect(restarted.cooling('e1', row.account, row.target.model)).toBe(false)
  } finally { await leases.drain(); lines.dispose(); pool.close() }
})
