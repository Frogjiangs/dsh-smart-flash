import test from 'node:test'
import assert from 'node:assert/strict'
import { blockingExpiry } from '../../../../subscription/quota-adapters/window.mjs'
import goAdapter, { GO_SNAPSHOT, parseGoUsage, runSnapshotPreflight, verifyGoCatalog } from '../../../../subscription/quota-adapters/go.mjs'
import ollamaAdapter, { parseOllamaBalance } from '../../../../subscription/quota-adapters/ollama.mjs'
import deepseekAdapter, { classifyDeepSeekLegacyError, parseDeepSeekBalance } from '../../../../subscription/quota-adapters/deepseek.mjs'
import commandCodeAdapter, { createCommandCodeAdapter, parseCommandCode } from '../../../../subscription/quota-adapters/command-code.mjs'
import syntheticAdapter, { parseSyntheticQuotas } from '../../../../subscription/quota-adapters/synthetic.mjs'
import {
  DECLARED_HTTP_QUOTA_KINDS, QUOTA_ADAPTERS, assertRegistryCompleteness,
  dispatchQuotaRead, getQuotaAdapter, isHttpQuotaKind, listRegisteredQuotaKinds, normalizeLegacyQuotaKind,
} from '../../../../subscription/quota-adapters/registry.mjs'
import {
  CATALOG_PROFILES_0615, getCatalogProfile, getCatalogProfileByBase, normalizeExactBase, resolveProfileBinding,
} from '../../../../subscription/profiles/catalog-0615.mjs'

import { createQuotaGet } from '../../../../subscription/quota-adapters/http.mjs'
const T0 = Date.UTC(2027, 0, 1), HOUR = 3_600_000, DAY = 86_400_000
const iso = ms => new Date(ms).toISOString()
const future = iso(T0 + 5 * HOUR), past = iso(T0 - HOUR), until = T0 + 20 * DAY
const fiveHour = { used: 2.17, cap: 14, exceeded: false, resetAt: 0 }
const weekly = { used: 13.91, cap: 35, exceeded: false, resetAt: 0 }

function mockHttp(adapterId, variant, baseURL, token, routes) {
  return createQuotaGet({ adapterId, variant, baseURL, token }, {
    lookup: async () => [{ address: '8.8.8.8' }], now: () => T0,
    transport: async ({ path }) => {
      const payload = typeof routes === 'function' ? routes(path) : routes[path]
      return { status: payload?.status ?? 200, headers: payload?.headers ?? {}, body: [Buffer.from(JSON.stringify(payload?.body ?? payload))] }
    },
  })
}

function assertNoEmptyResetsAt(obj, label) {
  assert.notEqual(obj?.resetsAt, '', `${label}: top-level resetsAt must never be ''`)
  for (const w of obj?.windows ?? []) {
    assert.notEqual(w?.resetsAt, '', `${label}: window ${w?.key} resetsAt must never be ''`)
    assert.notEqual(w?.nextRefillAt, '', `${label}: window ${w?.key} nextRefillAt must never be ''`)
    if (w?.resetsAt !== undefined) assert.ok(Number.isFinite(Date.parse(w.resetsAt)), `${label}: invalid resetsAt`)
  }
}

test('go.mjs preserves 0.6.14 usage parsing, catalog verify and QuotaAdapter contract', async () => {
  const ok = { usage: { rolling: { status: 'ok', percent: 15, resetsAt: future }, weekly: { status: 'ok', percent: 40, resetsAt: iso(until) }, monthly: { status: 'ok', percent: 20, resetsAt: iso(until) } } }
  assert.deepEqual(parseGoUsage(ok, T0), { eligible: true, snapshot: GO_SNAPSHOT, windows: [
    { key: 'rolling', status: 'ok', percent: 15, resetsAt: future },
    { key: 'weekly', status: 'ok', percent: 40, resetsAt: iso(until) },
    { key: 'monthly', status: 'ok', percent: 20, resetsAt: iso(until) },
  ] })
  assert.equal(parseGoUsage({ usage: { ...ok.usage, rolling: { status: 'ok', percent: 10, resetsAt: past } } }, T0).eligible, false)
  assert.equal(parseGoUsage({ usage: { ...ok.usage, rolling: { status: 'ok', percent: 10, resetsAt: 2027 } } }, T0), undefined)
  assert.equal(verifyGoCatalog({ data: [{ id: 'deepseek-v4.1-flash', canonical_id: GO_SNAPSHOT }] }), true)
  assert.equal(verifyGoCatalog({ data: [{ id: 'deepseek-v4.1-flash', canonical_id: 'other' }] }), false)
  let checked = 0
  await runSnapshotPreflight('opencode-go', undefined, async () => { checked++ })
  await runSnapshotPreflight(undefined, undefined, async () => { checked++ })
  assert.equal(checked, 1)
  const r = await goAdapter.read({ variant: 'default', now: T0, get: async () => ok })
  assert.deepEqual([r.state, r.spendPolicy, r.windows.length], ['measured', 'unknown', 3])
  assert.ok([goAdapter, r, r.windows, ...r.windows].every(Object.isFrozen) && !('eligible' in r))
  const out = await goAdapter.read({ variant: 'default', now: T0, get: async () => ({ usage: { ...ok.usage, rolling: { status: 'rate-limited', percent: 100, resetsAt: future } } }) })
  assert.deepEqual([out.state, out.reason, blockingExpiry(out.windows)], ['exhausted', 'QUOTA_EXHAUSTED', future])
})

test('ollama.mjs preserves modern USD + legacy session/weekly + 0.6.14 exhausted session without resets_at', async () => {
  const usd = { included: { balance_usd: 12.5, allowance_usd: 20, period: { until: iso(until) } }, purchased: { balance_usd: 99 } }
  assert.deepEqual(parseOllamaBalance(usd, { model: 'deepseek-v4.1-flash:1214', now: T0 }),
    { eligible: true, hasIncludedCredit: true, model: 'deepseek-v4.1-flash:1214', includedUsd: 12.5, allowanceUsd: 20, resetsAt: iso(until) })
  assert.equal(parseOllamaBalance({ included: { balance_usd: 0.9 } }, { now: T0 }).eligible, false)
  assert.equal(parseOllamaBalance({ purchased: { balance_usd: 25 } }, { now: T0 }), undefined)

  // 0.6.14 fix: exhausted session (remaining_percent: 0) with empty resets_at blocks AND omits resetsAt (never '').
  const noReset = { included: { session: { remaining_percent: 0, resets_at: '' }, weekly: { remaining_percent: 60, resets_at: future } } }
  const parsed = parseOllamaBalance(noReset, { now: T0 })
  assert.deepEqual(parsed, {
    eligible: false,
    windows: [{ key: 'rolling', percent: 100, status: 'rate-limited' }, { key: 'weekly', percent: 40, resetsAt: future, status: 'ok' }],
  })
  assert.equal('resetsAt' in parsed.windows[0], false)
  const r = await ollamaAdapter.read({ variant: 'default', now: T0, get: async () => noReset })
  assert.deepEqual([r.state, r.reason, blockingExpiry(r.windows)], ['exhausted', 'QUOTA_EXHAUSTED', undefined])
  assert.equal(parseOllamaBalance({ included: { session: { remaining_percent: 120, resets_at: future }, weekly: { remaining_percent: 40, resets_at: '' } } }, { now: T0 }), undefined)
})

test('deepseek.mjs preserves 0.6.14 balance parsing, F2 error classification and QuotaAdapter contract', async () => {
  const ok = { is_available: true, balance_infos: [{ currency: 'cny', total_balance: '42.5' }, { currency: 'USD', total_balance: '5.25' }] }
  assert.deepEqual(parseDeepSeekBalance(ok), { eligible: true, balanceCny: 42.5, balanceUsd: 5.25 })
  assert.deepEqual(parseDeepSeekBalance({ is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0' }] }),
    { eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT', balanceCny: 0 })
  assert.deepEqual(parseDeepSeekBalance({ is_available: true, balance_infos: [] }), { eligible: true, quotaUnknown: true })
  assert.equal(parseDeepSeekBalance({ is_available: 'yes' }), undefined)
  assert.deepEqual(classifyDeepSeekLegacyError(new TypeError('fetch failed')), { eligible: true, quotaUnknown: true, transientError: true, reason: 'QUOTA_UNAVAILABLE' })
  assert.deepEqual(classifyDeepSeekLegacyError(new Error('SERVICE_HTTP_500')), { eligible: true, quotaUnknown: true, transientError: true, reason: 'SERVICE_HTTP_500' })
  assert.deepEqual(classifyDeepSeekLegacyError(new Error('SERVICE_HTTP_404')), { eligible: true, quotaUnknown: true })
  assert.deepEqual(classifyDeepSeekLegacyError(new SyntaxError('bad json')), { eligible: true, quotaUnknown: true })
  assert.deepEqual(classifyDeepSeekLegacyError(new Error('SERVICE_HTTP_402')), { eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT' })
  assert.throws(() => classifyDeepSeekLegacyError(new Error('SERVICE_HTTP_401')), /401/)
  assert.throws(() => classifyDeepSeekLegacyError(new Error('SERVICE_HTTP_403')), /403/)
  const r = await deepseekAdapter.read({ variant: 'default', now: T0, get: async () => ok })
  assert.deepEqual([r.state, r.spendPolicy, r.balanceCny, r.balanceUsd], ['measured', 'balance-allowed', 42.5, 5.25])
})

test('command-code.mjs preserves 0.6.14 cashOnly, canceled/past_due/unpaid, overdraft and grace wait', async () => {
  const activeSubs = { subscriptions: [{ status: 'canceled', currentPeriodEnd: past }, { status: 'active', planId: 'goat', currentPeriodEnd: iso(until) }] }
  const full = parseCommandCode({ credits: { monthlyCredits: 26.6 }, windowLimits: { fiveHour, weekly } }, activeSubs, { totalCost: 43.4 }, T0)
  assert.deepEqual([full.eligible, full.includedUsd, full.allowanceUsd, full.windows.length], [true, 26.6, 70, 3])
  for (const status of ['canceled', 'past_due', 'unpaid']) {
    const res = parseCommandCode({ credits: { monthlyCredits: 10, freeCredits: 0.0001, purchasedCredits: 50 } }, [{ status, currentPeriodEnd: future }], {}, T0)
    assert.deepEqual([res.eligible, res.cashOnly, res.includedUsd, res.reason], [false, true, 0, 'INSUFFICIENT_CREDITS'])
    const rd = await commandCodeAdapter.read({
      variant: 'default', now: T0,
      get: async op => op === 'credits' ? { credits: { monthlyCredits: 10, purchasedCredits: 50 } } : op === 'subscriptions' ? [{ status, currentPeriodEnd: future }] : {},
    })
    assert.deepEqual([rd.state, rd.reason, rd.spendPolicy], ['forbidden', 'BILLING_DENIED', 'balance-allowed'])
  }
  assert.equal(parseCommandCode({ payAsYouGoCredits: 50 }, [], {}, T0).cashOnly, true)
  assert.equal(parseCommandCode({ credits: { monthlyCredits: -0.05, purchasedCredits: 50 } }, [], {}, T0).eligible, false)
  assert.deepEqual(parseCommandCode({ credits: { freeCredits: 5, purchasedCredits: 50 } }, [], {}, T0), { eligible: false, reason: 'SUBSCRIPTION_UNPROVEN', billingUnverified: true })
  const staleOk = parseCommandCode({ credits: { monthlyCredits: 10, monthlyAllowance: 20 }, windowLimits: { fiveHour: { used: 0, cap: 10, exceeded: false, resetAt: past } } },
    [{ status: 'active', currentPeriodEnd: past }], {}, T0)
  assert.deepEqual([staleOk.eligible, staleOk.windows[0].resetsAt, staleOk.windows[1].resetsAt], [false, undefined, undefined])
  assert.equal('resetsAt' in staleOk.windows[0], false)
  const slowReading = await createCommandCodeAdapter(25).read({
    variant: 'default', now: T0,
    get: op => op === 'credits' ? Promise.resolve({ credits: { monthlyCredits: 3 } }) : new Promise(() => {}),
  })
  assert.deepEqual([slowReading.state, slowReading.includedUsd], ['partial', 3])
})

test('synthetic.mjs preserves 3-generation formats, precedence, overdraft and regenerating nextRefillAt', async () => {
  const regen = iso(T0 + 202 * 60_000)
  assert.deepEqual(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: 100, nextRegenAt: past } }, T0),
    { eligible: true, windows: [{ key: 'weekly', percent: 0, status: 'ok' }] })
  assert.equal(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: '72.5', nextRegenAt: regen } }, T0).windows[0].percent, 27.5)
  assert.equal(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: 140 } }, T0).windows[0].percent, 0)
  assert.deepEqual(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: -3, nextRegenAt: regen } }, T0),
    { eligible: false, windows: [{ key: 'weekly', percent: 100, resetsAt: regen, status: 'rate-limited' }] })
  assert.equal(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: 80 }, rollingFiveHourLimit: { remaining: 0, max: 600, nextTickAt: regen } }, T0).eligible, true)
  assert.equal(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: 'most' }, weeklyTokenLimit: { percentRemaining: 40 } }, T0).windows[0].percent, 60)
  assert.equal(parseSyntheticQuotas({ rollingFiveHourLimit: { remaining: -5, max: 600, nextTickAt: regen } }, T0).eligible, false)
  assert.equal(parseSyntheticQuotas({ subscription: { requests: 27, limit: 135, renewsAt: iso(until) } }, T0).windows[0].percent, 20)
  const noRenew = parseSyntheticQuotas({ subscription: { requests: 27, limit: 135, renewsAt: 0 } }, T0)
  assert.deepEqual([noRenew.eligible, noRenew.windows[0].resetsAt], [true, undefined])
  assert.equal(parseSyntheticQuotas({ subscription: { requests: 27, limit: 135, renewsAt: past } }, T0).eligible, false)
  const rd = await syntheticAdapter.read({ variant: 'default', now: T0, get: async () => ({ planWeeklyLimit: { percentRemaining: 0, nextRegenAt: regen } }) })
  assert.deepEqual([rd.state, rd.windows[0].kind, rd.windows[0].nextRefillAt, blockingExpiry(rd.windows)], ['exhausted', 'regenerating', regen, regen])
})

test('registry.mjs enforces null-proto frozen 14-adapter completeness and rejects prototype keys', async () => {
  const expected = ['chutes', 'command-code', 'deepseek', 'go', 'kimi', 'mimo', 'minimax', 'nanogpt', 'ollama', 'stepfun', 'stepfun-account', 'synthetic', 'venice', 'zenmux']
  assert.equal(Object.getPrototypeOf(QUOTA_ADAPTERS), null)
  assert.equal(Object.isFrozen(QUOTA_ADAPTERS), true)
  assert.deepEqual(DECLARED_HTTP_QUOTA_KINDS, expected)
  assert.deepEqual(listRegisteredQuotaKinds(), expected)
  assert.deepEqual(assertRegistryCompleteness(), expected)
  assert.deepEqual([...new Set(CATALOG_PROFILES_0615.filter(p => p.meterMode === 'http').map(p => p.quota))].sort(), expected)
  for (const bad of ['toString', '__proto__', 'constructor', 'valueOf', 'hasOwnProperty', 'none', 'unknown', 'opencode-go', null, 42]) {
    assert.equal(isHttpQuotaKind(bad), false)
    assert.equal(getQuotaAdapter(bad), undefined)
  }
  assert.equal(normalizeLegacyQuotaKind('opencode-go'), 'go')
  assert.throws(() => assertRegistryCompleteness(Object.freeze({ ...QUOTA_ADAPTERS })), /INVALID_PROTOTYPE/)
  assert.throws(() => assertRegistryCompleteness(Object.assign(Object.create(null), QUOTA_ADAPTERS)), /NOT_FROZEN/)
  assert.throws(() => assertRegistryCompleteness(Object.freeze(Object.assign(Object.create(null), { go: goAdapter })), expected), /missing=/)
  assert.throws(() => assertRegistryCompleteness(Object.freeze(Object.assign(Object.create(null), QUOTA_ADAPTERS, { extra: goAdapter })), expected), /extra=/)
  let calls = 0
  const noNet = { now: T0, get() { calls++ } }
  assert.deepEqual(await dispatchQuotaRead('none', noNet), { observedAt: T0, state: 'unmetered', reason: 'UNSUPPORTED_QUOTA_KIND' })
  for (const bad of ['__proto__', 'toString', 'constructor', 'ark']) {
    assert.deepEqual(await dispatchQuotaRead(bad, noNet), { observedAt: T0, state: 'unsupported', reason: 'UNSUPPORTED_QUOTA_KIND' })
  }
  assert.equal(calls, 0)
})

test('zero empty-string resetsAt across all 8 adapters (both Reading outputs and legacy parsers)', async () => {
  const nanoBody = {
    active: true, state: 'active', allowOverage: false, period: { currentPeriodEnd: null },
    routing: { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false },
    limits: { dailyInputTokens: 100, weeklyInputTokens: null, dailyImages: null },
    dailyInputTokens: { used: 25, remaining: 75, percentUsed: 0.25, resetAt: T0 + DAY }, weeklyInputTokens: null, dailyImages: null,
  }
  const mimoBody = { object: 'token_plan', plan_code: 'p', auto_renew: false, claw_enabled: false,
    period: { start_at: '2026-12-15 00:00:00', end_at: '2027-01-15 00:00:00' }, quota: { total_credits: 100, used_credits: 10, remaining_credits: 90 } }
  const remains = { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general',
    current_interval_status: 1, current_interval_used_percent: '8%', end_time: T0 + HOUR,
    current_weekly_status: 1, current_weekly_used_percent: '24.5%', weekly_end_time: T0 + DAY }] }
  const stepfunBody = { schema_version: 1, scope: 'personal_account', plan: { state: 'known', subscription: { expires_at_ms: T0 + DAY } },
    quota: { state: 'known', allowed: true, credit_buckets: [{ type: 'subscription', total: '1000', remaining: '600', used_percent: 40, expires_at_ms: T0 + DAY }] } }
  const chutesUsage = { subscription: true, custom: false, monthly_price: 10,
    four_hour: { usage: 1, cap: 4, remaining: 3, reset_at: future }, monthly: { usage: 10, cap: 50, remaining: 40, reset_at: future } }
  const chutesMe = { balance: 0, permissions_bitmask: 0 }
  const veniceBody = { data: { accessPermitted: true, balances: { USD: 0, BUNDLED_CREDITS: 75, DIEM: 0 }, keyExpiration: null, nextEpochBegins: future } }
  const cases = [
    ['stepfun', 'cn', 'https://api.stepfun.com/step_plan/v1', 'k', { '/step_plan/v1/usage': stepfunBody }, 'measured'],
    ['chutes', 'default', 'https://llm.chutes.ai/v1', 'k', { '/users/me/subscription_usage': chutesUsage, '/users/me': chutesMe }, 'measured'],
    ['venice', 'default', 'https://api.venice.ai/api/v1', 'k', { '/api/v1/api_keys/rate_limits': veniceBody }, 'measured'],
    ['minimax', 'cn', 'https://api.minimax.cn/v1', 'sk-cp-k', { '/backend/account/token_plan/remains_percent': remains }, 'measured'],
    ['minimax', 'global', 'https://api.minimax.io/v1', 'sk-cp-k', { '/backend/account/token_plan/remains_percent': remains }, 'measured'],
    ['go', 'default', 'https://opencode.ai/inference/go/openai/v1', 'k', { '/inference/go/v1/usage': { usage: { rolling: { status: 'ok', percent: 5, resetsAt: future }, weekly: { status: 'ok', percent: 5, resetsAt: future }, monthly: { status: 'ok', percent: 5, resetsAt: future } } } }, 'measured'],
    ['ollama', 'default', 'https://ollama.com/v1', 'k', { '/api/balance': { included: { session: { remaining_percent: 0, resets_at: '' }, weekly: { remaining_percent: 60, resets_at: future } } } }, 'exhausted'],
    ['deepseek', 'default', 'https://api.deepseek.com/v1', 'k', { '/user/balance': { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10' }] } }, 'measured'],
    ['command-code', 'default', 'https://api.commandcode.ai/provider/v1', 'k', { '/alpha/billing/credits': { credits: { monthlyCredits: 5, monthlyAllowance: 20 }, windowLimits: { fiveHour, weekly } }, '/alpha/billing/subscriptions': [{ status: 'active' }], '/alpha/usage/summary': {} }, 'measured'],
    ['synthetic', 'default', 'https://api.synthetic.new/v1', 'k', { '/v2/quotas': { planWeeklyLimit: { percentRemaining: 0 } } }, 'exhausted'],
    ['nanogpt', 'subscription-only', 'https://api.nano-gpt.com/api/v1', 'k', { '/api/subscription/v1/usage': nanoBody }, 'measured'],
    ['mimo', 'cn-personal', 'https://token-plan-cn.xiaomimimo.com/v1', 'tp-k', { '/v1/platform/token_plan': mimoBody }, 'measured'],
  ]
  for (const [kind, variant, baseURL, token, routes, wantState] of cases) {
    const res = await dispatchQuotaRead(kind, { variant, now: T0, get: mockHttp(kind, variant, baseURL, token, routes) })
    assert.equal(res.state, wantState, `${kind}: got ${res.state} (${res.reason})`)
    assertNoEmptyResetsAt(res, `adapter:${kind}`)
  }
  assertNoEmptyResetsAt(parseOllamaBalance({ included: { balance_usd: 5, period: { until: '' } } }, { now: T0 }), 'legacy:ollama-usd')
  assertNoEmptyResetsAt(parseOllamaBalance({ included: { session: { remaining_percent: 0, resets_at: '' } } }, { now: T0 }), 'legacy:ollama-legacy')
  assertNoEmptyResetsAt(parseCommandCode({ credits: { monthlyCredits: 5, monthlyAllowance: 20 }, windowLimits: { fiveHour, weekly } }, [], {}, T0), 'legacy:cc')
  assertNoEmptyResetsAt(parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: 0 } }, T0), 'legacy:syn-week')
  assertNoEmptyResetsAt(parseSyntheticQuotas({ subscription: { requests: 1, limit: 10, renewsAt: 0 } }, T0), 'legacy:syn-sub')
})

test('catalog-0615.mjs covers S3 A-04 bare Qwen, Tier A/B profiles, and exact URL/model PAYG rejection', () => {
  assert.equal(CATALOG_PROFILES_0615.length, 30)
  assert.ok(CATALOG_PROFILES_0615.every(p => Object.isFrozen(p) && Object.isFrozen(p.exactBases) && Object.isFrozen(p.supportedModelIds)))
  assert.equal(getCatalogProfile('__proto__'), undefined)
  assert.equal(getCatalogProfile('toString'), undefined)
  for (const id of ['qwen-token-plan', 'qwen-token-plan-cn']) {
    assert.equal(getCatalogProfile(id).allowBuiltinBare, true)
    const r = resolveProfileBinding({ providerId: id })
    assert.deepEqual([r.ok, r.bare, r.model, r.isFlash1214, r.classification], [true, true, 'deepseek-v4.1-flash-1214', true, 'unverified'])
  }
  // Personal plans precede team plans on shared addresses; explicit team IDs still select the 5-tier disabled team plan.
  for (const [id, base, team, wrong] of [
    ['qwen-token-plan-individual', 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', 'qwen-token-plan', 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'],
    ['qwen-token-plan-individual-cn', 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', 'qwen-token-plan-cn', 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'],
  ]) {
    const at = (providerId, baseURL) => resolveProfileBinding({ providerId, baseURL, api: 'openai-completions', model: 'deepseek-v4.1-flash-1214' })
    const bare = resolveProfileBinding({ providerId: id })
    assert.deepEqual([bare.ok, bare.bare, bare.profile.id, bare.isFlash1214, bare.classification], [true, true, id, true, 'mixed'])
    assert.deepEqual([at(id, base).profile.id, at(team, base).profile.id, at('my-qwen', base).profile.id, at(undefined, base).profile.id], [id, team, id, id])
    assert.equal(getCatalogProfileByBase(base).id, id)
    assert.equal(at(id, wrong).reason, 'PROVIDER_MISMATCH')
  }
  const nano = resolveProfileBinding({ baseURL: 'https://api.nano-gpt.com/api/v1/', api: 'openai-completions', model: 'deepseek/deepseek-v4.1-flash-1214' })
  assert.deepEqual([nano.ok, nano.profile.id, nano.profile.quota, nano.profile.billingBoundary, nano.isFlash1214], [true, 'nanogpt-subscription', 'nanogpt', 'requires-proof', true])
  assert.equal(resolveProfileBinding({ baseURL: 'https://api.nano-gpt.com/api/v1', api: 'openai-completions', model: 'deepseek/deepseek-unlisted-model' }).reason, 'MODEL_NOT_ALLOWED')
  const mimoCn = resolveProfileBinding({ baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', api: 'openai-completions', model: 'mimo-v2.6-flash' })
  assert.deepEqual([mimoCn.ok, mimoCn.profile.id, mimoCn.profile.quota, mimoCn.profile.billingBoundary, mimoCn.isFlash1214], [true, 'mimo-cn-personal', 'mimo', 'hard-stop', false])
  assert.equal(resolveProfileBinding({ baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', api: 'openai-completions', model: 'mimo-v2.6-flash', requireFlash1214: true }).reason, 'FLASH_1214_NOT_SUPPORTED')
  assert.equal(resolveProfileBinding({ baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', api: 'openai-completions', model: 'deepseek-v4.1-flash-1214' }).reason, 'MODEL_NOT_ALLOWED')
  for (const [id, baseURL, model, isFlash1214, meterMode] of [
    ['volcengine-ark-coding', 'https://ark.cn-beijing.volces.com/api/coding/v3', 'deepseek-v4.1-flash-1214', true, 'none'],
    ['volcengine-ark-agent', 'https://ark.cn-beijing.volces.com/api/plan/v3', 'deepseek-v4.1-flash-1214', true, 'none'],
    ['bailian-coding-plan', 'https://coding-intl.dashscope.aliyuncs.com/v1', 'qwen3.7-plus', false, 'none'],
    ['bailian-coding-cn', 'https://coding.dashscope.aliyuncs.com/v1', 'MiniMax-M2.5', false, 'none'],
    ['qwen-bailian-token-global', 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'deepseek-v4.1-flash-1214', true, 'none'],
    ['qwen-bailian-token-cn', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'deepseek-v4.1-flash-1214', true, 'none'],
    ['mimo-sgp', 'https://token-plan-sgp.xiaomimimo.com/v1', 'mimo-v2.6-pro', false, 'http'],
    ['mimo-ams', 'https://token-plan-ams.xiaomimimo.com/v1', 'mimo-v2.6-pro-ultraspeed', false, 'http'],
  ]) {
    const r = resolveProfileBinding({ providerId: id, baseURL, api: 'openai-completions', model })
    const boundary = id.startsWith('mimo') ? 'hard-stop' : 'requires-proof'
    assert.deepEqual([r.ok, r.profile.id, r.profile.meterMode, r.profile.billingBoundary, r.isFlash1214], [true, id, meterMode, boundary, isFlash1214])
    assert.equal(resolveProfileBinding({ providerId: id }).reason, 'BARE_NOT_ALLOWED')
  }
  for (const badModel of ['ep-20261214-flash', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-economy', 'deepseek-v4-flash']) {
    assert.equal(resolveProfileBinding({ baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3', api: 'openai-completions', model: badModel }).reason, 'MODEL_NOT_ALLOWED')
  }
  for (const paygBase of ['https://ark.cn-beijing.volces.com/api/v3', 'https://ark.cn-beijing.volces.com/api/coding', 'https://api.xiaomimimo.com/v1',
    'https://token-plan-cn.xiaomimimo.com/anthropic', 'https://opencode.ai/inference/openai/v1', 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://nano-gpt.com/api/v1', 'https://openrouter.ai/api/v1']) {
    assert.equal(getCatalogProfileByBase(paygBase), undefined)
    assert.deepEqual(resolveProfileBinding({ baseURL: paygBase, api: 'openai-completions', model: 'deepseek-v4.1-flash-1214' }), { ok: false, classification: 'payg-or-unknown', reason: 'UNKNOWN_ENDPOINT' })
  }
  assert.equal(resolveProfileBinding({ providerId: 'mimo-sgp', baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', api: 'openai-completions', model: 'mimo-v2.6-flash' }).reason, 'PROVIDER_MISMATCH')
  assert.equal(resolveProfileBinding({ baseURL: 'https://api.deepseek.com/v1', api: 'openai-completions', model: 'deepseek-flash' }).classification, 'official-balance')
  assert.equal(resolveProfileBinding({ providerId: 'custom-ds', baseURL: 'https://api.deepseek.com/v1', api: 'openai-completions', model: 'deepseek-flash' }).reason, 'PROVIDER_MISMATCH')
  for (const badUrl of ['http://ark.cn-beijing.volces.com/api/coding/v3', 'https://ark.cn-beijing.volces.com:443/api/coding/v3',
    'https://u@ark.cn-beijing.volces.com/api/coding/v3', 'https://ark.cn-beijing.volces.com/api/coding/v3?a=1',
    'https://ark.cn-beijing.volces.com/api/coding/v3#h', 'https://ark.cn-beijing.volces.com/api/v3/../coding/v3']) {
    assert.equal(normalizeExactBase(badUrl), undefined)
    assert.equal(resolveProfileBinding({ baseURL: badUrl, api: 'openai-completions', model: 'deepseek-v4.1-flash-1214' }).reason, 'INVALID_BASE_URL')
  }
  assert.equal(resolveProfileBinding({ baseURL: 'https://ark.cn-beijing.volces.com/api/coding/v3', api: 'anthropic-messages', model: 'deepseek-v4.1-flash-1214' }).reason, 'UNSUPPORTED_API')
})
