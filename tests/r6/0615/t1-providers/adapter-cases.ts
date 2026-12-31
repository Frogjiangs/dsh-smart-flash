import assert from 'node:assert/strict'
import { createChannelRegistry, discoverChannels, matchFlashModel } from '../../../../subscription/channels.ts'
import { getCatalogProfile, resolveProfileBinding } from '../../../../subscription/profiles/catalog-0615.mjs'
import { QUOTA_TARGETS } from '../../../../subscription/quota-adapters/http.mjs'
import { parseGoUsage } from '../../../../subscription/quota-adapters/go.mjs'
import { dispatchQuotaRead, listRegisteredQuotaKinds, readingToMeterReasonCode } from '../../../../subscription/quota-adapters/registry.mjs'
import type { ApprovedOperation, HttpQuotaKind } from '../../../../subscription/quota-adapters/types.mjs'
import { runQuotaReadProbe } from '../../../../subscription/quota-probe.mjs'
import { subscriptionProfile } from '../../../../subscription/native.mjs'
import type { Register } from './host-cases.ts'

const now = Date.UTC(2027, 0, 1), resetAt = now + 3_600_000, resetsAt = new Date(resetAt).toISOString()
function go(percent: number) {
  const limited = { status: 'rate-limited', percent, resetsAt }
  const valid = { status: 'ok', percent: 10, resetsAt }
  return { usage: { rolling: limited, weekly: valid, monthly: valid } }
}
const nano = {
  active: true, state: 'active', allowOverage: false, period: { currentPeriodEnd: null },
  routing: { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false },
  limits: { dailyInputTokens: 100, weeklyInputTokens: null },
  dailyInputTokens: { used: 25, remaining: 75, percentUsed: .25, resetAt }, weeklyInputTokens: null,
}
const fixtures: Record<HttpQuotaKind, unknown> = {
  go: go(60),
  ollama: { included: { session: { remaining_percent: 0, resets_at: '' } } },
  deepseek: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.25' }] },
  'command-code': { credits: { monthlyCredits: 2, monthlyAllowance: 8 } },
  synthetic: { planWeeklyLimit: { percentRemaining: 75 } },
  nanogpt: nano,
  kimi: { goods_version: 2, usages: { limit_5h: { used_ratio: 0.25, reset_time: resetsAt } } },
  minimax: { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general', current_interval_status: 1,
    current_interval_used_percent: '25%', end_time: resetAt, current_weekly_status: 3 }] },
  mimo: { object: 'token_plan', plan_code: 'cn', auto_renew: false, claw_enabled: false,
    period: { start_at: '2026-12-28 00:00:00', end_at: '2027-01-28 00:00:00' },
    quota: { total_credits: 100, used_credits: 25, remaining_credits: 75 } },
  zenmux: { data: { account_status: 'healthy', plan: { tier: 'max', expires_at: resetsAt },
    quota_5_hour: { usage_percentage: 0, remaining_flows: 5, resets_at: null },
    quota_7_day: { usage_percentage: 0, remaining_flows: 10, resets_at: null } } },
  'stepfun-account': { object: 'account', type: 'prepaid' },
  stepfun: { schema_version: 1, scope: 'personal_account', plan: { state: 'known', subscription: { expires_at_ms: resetAt } },
    quota: { state: 'known', allowed: true, credit_buckets: [{ type: 'subscription', total: 1000, remaining: 750, resets_at_ms: resetAt }] } },
  chutes: {
    usage: { subscription: true, monthly_price: 10, custom: false,
      four_hour: { usage: 1, cap: 4, remaining: 3, reset_at: resetsAt },
      monthly: { usage: 10, cap: 100, remaining: 90, reset_at: resetsAt } },
    me: { balance: 0, permissions_bitmask: 0 },
  },
  venice: {
    data: { accessPermitted: true, apiTier: { id: 'pro-plus', isCharged: false },
      balances: { USD: 0, DIEM: 0, BUNDLED_CREDITS: 75 }, keyExpiration: null, nextEpochBegins: resetsAt },
  },
}
function read(kind: HttpQuotaKind, data: unknown) {
  const id = kind === 'kimi' ? 'kimi-code-plan-cn' : kind === 'minimax' ? 'minimax-m-plan-cn'
    : kind === 'stepfun-account' ? 'stepfun-step-plan-global' : kind === 'stepfun' ? 'stepfun-step-plan-cn' : kind === 'chutes' ? 'chutes-subscription'
    : kind === 'venice' ? 'venice-subscription' : kind
  const profile = getCatalogProfile(id)!
  return dispatchQuotaRead(kind, { model: profile.supportedModelIds[0], now,
    variant: QUOTA_TARGETS[kind].variant, signal: new AbortController().signal,
    get: async (op: ApprovedOperation) => op === 'subscriptions' ? [{ status: 'active' }] : kind === 'chutes' ? (data as Record<string, unknown>)[op] : data, diff: () => {} })
}

export function adapterCases(test: Register) {
  test('complete fourteen-adapter registry and zero empty reset strings', async () => {
    assert.deepEqual(listRegisteredQuotaKinds(), Object.keys(fixtures).sort())
    for (const kind of listRegisteredQuotaKinds()) {
      const reading = await read(kind, fixtures[kind])
      assert.equal(reading.state, kind === 'go' ? 'rate' : kind === 'ollama' ? 'exhausted' : kind === 'stepfun-account' ? 'unmetered' : 'measured', kind)
      assert.doesNotMatch(JSON.stringify(reading), /"resetsAt":""/)
      if (kind === 'deepseek') assert.equal(reading.balanceCny, 1.25)
      else if (kind === 'stepfun-account') assert.equal(reading.prepaid, true)
      else if (kind === 'venice') assert.equal(reading.includedUsd, 75)
      else assert.ok(reading.windows?.length)
    }
  })
  test('Go 60% rate-limited is ineligible without reporting exhaustion, 100% is exhausted', async () => {
    for (const percent of [60, 100]) {
      const data = go(percent)
      assert.equal(parseGoUsage(data, now)?.eligible, false)
      const reading = await read('go', data)
      assert.equal(reading.windows?.[0].status, percent === 60 ? 'rate-limited' : 'exhausted')
      assert.equal(reading.reason, percent === 60 ? 'RATE_LIMITED' : 'QUOTA_EXHAUSTED')
      assert.equal(readingToMeterReasonCode(reading), percent === 60 ? undefined : 'QUOTA_EXHAUSTED')
      const result = await runQuotaReadProbe({ adapterId: 'opencode-go', now, apiKey: 'fixture',
        fetchImpl: async () => ({ status: 200, json: async () => data }) })
      assert.equal(result.reasonCode === 'QUOTA_EXHAUSTED', percent === 100)
    }
  })
  test('NanoGPT requires explicit isolation, valid windows and an active subscription', async () => {
    for (const patch of [{ state: 'expired' }, { active: false }, { allowOverage: true }, { spendPolicy: 'mixed' },
      { routing: { ...nano.routing, paidSpendPolicyAllowsBalance: true } }, { routing: null }, { degraded: true },
      { dailyInputTokens: { ...nano.dailyInputTokens, resetAt: now } }]) {
      const reading = await read('nanogpt', { ...nano, ...patch })
      assert.equal(reading.proof, undefined)
      assert.notEqual(reading.state, 'measured')
    }
    assert.deepEqual((await read('nanogpt', nano)).proof, { state: 'active', spendPolicy: 'subscription-only', validUntil: resetAt })
  })
  test('Tier B is opt-in on exact bases only, Qwen plans carry paid pack warnings', async () => {
    for (const id of ['qwen-token-plan', 'qwen-token-plan-cn',
      'qwen-bailian-token-global', 'qwen-bailian-token-cn', 'volcengine-ark-coding']) {
      const p = getCatalogProfile(id)!
      const row = { api: p.api, baseURL: p.exactBases[0], apiKeyEnv: 'SAVED', models: [{ id: p.supportedModelIds[0] }] }
      const ref = id.startsWith('qwen-') ? id : 'alternate'
      const registry = createChannelRegistry(() => ({ [ref]: row }))
      const [found] = discoverChannels({ [ref]: row }, registry)
      assert.deepEqual([found.route, found.enrollment, found.enabled, found.status, found.quota],
        [id, 'opt-in', false, 'opt-in-required', 'none'])
      if (id === 'volcengine-ark-coding') {
        assert.equal(found.overageWarning, 'ark-coding-overage-unconfirmed')
        assert.equal(p.billingBoundary, 'requires-proof')
      } else assert.ok(found.overageWarning?.includes('paid-addon-packs'))
      assert.throws(() => subscriptionProfile(id, ref, { ...row, models: [{ id: 'ep-unconfirmed' }] }, registry))
      assert.throws(() => subscriptionProfile(id, ref, { ...row, baseURL: row.baseURL + '?api_key=fake' }, registry))
      let calls = 0
      const result = await dispatchQuotaRead('none', { now, profile: p, token: 'sk-sp-fixture', get: () => ++calls })
      assert.deepEqual([result.reason, result.windows, calls], ['UNSUPPORTED_QUOTA_KIND', undefined, 0])
    }
  })
  test('bare team Qwen stays off, individual plans keep their own route and paid paths inherit none', () => {
    const p = getCatalogProfile('qwen-token-plan')!
    const individual = { api: p.api, apiKeyEnv: 'KEY', baseURL: p.exactBases[0], models: [{ id: p.supportedModelIds[0] }] }
    const rows = { [p.id]: { apiKeyEnv: 'KEY' }, 'qwen-token-plan-individual': individual }
    const registry = createChannelRegistry(() => rows)
    const own = registry.matchProvider('qwen-token-plan-individual', individual)
    assert.deepEqual([own?.id, own?.billing], ['qwen-token-plan-individual', 'unknown'])
    assert.equal(discoverChannels(rows, registry).find(d => d.providerId === own?.id)?.enabled, false)
    assert.equal(discoverChannels(rows, registry).find(d => d.providerId === p.id)?.enabled, false)
    assert.equal(registry.matchProvider('volcengine-ark-coding', { ...individual, baseURL: 'https://ark.cn-beijing.volces.com/api/v3' }), undefined)
  })
  test('MiMo CN requires tp- and exact region, never contributes a Flash 1214 model', async () => {
    const p = getCatalogProfile('mimo-cn-personal')!
    const row = { api: p.api, baseURL: p.exactBases[0], apiKeyEnv: 'KEY', models: [{ id: 'mimo-v2.6-pro' }] }
    const registry = createChannelRegistry(() => ({ personal: row }))
    const entry = discoverChannels({ personal: row }, registry)[0]
    assert.deepEqual([entry.model, entry.quota, entry.enabled], ['mimo-v2.6-pro', 'mimo', false])
    assert.equal(matchFlashModel(row.models, registry.get(p.id)).kind, 'none')
    let calls = 0
    for (const [apiKey, baseURL] of [['tp-', row.baseURL], ['standard', row.baseURL], ['tp-ok', 'https://api.xiaomimimo.com/v1'],
      ['tp-ok', 'https://token-plan-sgp.xiaomimimo.com/v1']]) {
      const config = { baseURL, model: row.models[0].id }
      assert.equal(resolveProfileBinding({ ...config, api: p.api, providerId: p.id, token: apiKey }).ok, false)
      const probe = await runQuotaReadProbe({ adapterId: p.id, apiKey, config, fetchImpl: async () => { calls++; return { status: 200 } } })
      assert.equal(probe.ok, false)
    }
    assert.equal(calls, 0)
  })
}
