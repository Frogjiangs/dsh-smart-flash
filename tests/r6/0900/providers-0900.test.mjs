import assert from 'node:assert/strict'
import test from 'node:test'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { Lines } from '../../../subscription/lines.ts'
import { formatQuotaProbeResult } from '../../../subscription/probe-format-i18n.mjs'
import { CATALOG_PROFILES_0615, getCatalogProfile, resolveProfileBinding } from '../../../subscription/profiles/catalog-0615.mjs'
import { matchesProviderQuery, providerSearchMeta } from '../../../subscription/profiles/catalog-search.mjs'
import { gatewayProduct, gatewayQuota } from '../../../subscription/profiles/gateway-policy.ts'
import { STEPFUN_REJECTED_PAYG_BASES } from '../../../subscription/profiles/stepfun-profiles.mjs'
import { TENCENT_REJECTED_BASES, isValidTencentTokenPlanKey, unsupportedTencentUrlReason } from '../../../subscription/profiles/tencent-profiles.mjs'
import { listSources, planAccount } from '../../../subscription/account-plan.ts'
import { approvedTarget, createQuotaGet } from '../../../subscription/quota-adapters/http.mjs'
import { parseChutesReading, chutesAdapter } from '../../../subscription/quota-adapters/chutes.mjs'
import { parseStepFunUsage, stepfunAdapter } from '../../../subscription/quota-adapters/stepfun.mjs'
import { runQuotaReadProbe } from '../../../subscription/quota-probe.mjs'

const T0 = Date.UTC(2027, 0, 10, 12, 0, 0)
const HOUR = 3_600_000
const DAY = 86_400_000
const FUTURE_4H = new Date(T0 + 3 * HOUR).toISOString()
const FUTURE_MON = new Date(T0 + 20 * DAY).toISOString()

const stepfunPayload = (remaining = '983000000', total = '1600000000', extra = {}) => ({
  schema_version: 1,
  observed_at_ms: T0,
  scope: 'personal_account',
  plan: { state: 'known', family: 'token', name: 'Token-Plus', subscription: { id: '1', expires_at_ms: T0 + 20 * DAY }, ...(extra.plan ?? {}) },
  quota: {
    state: 'known', allowed: remaining !== '0', reason: null, windows: [],
    credit_buckets: [{
      type: 'subscription', total, remaining,
      used_percent: Number((((Number(total) - Number(remaining)) / Number(total)) * 100).toFixed(4)),
      resets_at_ms: null, expires_at_ms: T0 + 20 * DAY,
    }],
    ...(extra.quota ?? {}),
  },
})

const chutesUsage = (patch = {}) => ({
  subscription: true, custom: false, monthly_price: 10,
  four_hour: { usage: 1.25, cap: 4.1667, remaining: 2.9167, reset_at: FUTURE_4H },
  monthly: { usage: 12.5, cap: 50, remaining: 37.5, reset_at: FUTURE_MON },
  ...patch,
})
const chutesMe = (patch = {}) => ({ balance: 0, permissions_bitmask: 0, permissions: [], ...patch })

const minimaxReply = (p5 = '8%', p7 = '24.5%', s5 = 1, s7 = 1) => ({
  base_resp: { status_code: 0, status_msg: 'success' },
  model_remains: [{
    model_name: 'general',
    current_interval_status: s5, current_interval_used_percent: p5, end_time: T0 + 4 * HOUR,
    current_weekly_status: s7, current_weekly_used_percent: p7, weekly_end_time: T0 + 5 * DAY,
  }],
})

/** The gateway asks for its own word about metered plans; both shapes of that call. */
const allowMetered = async gw => gw.confirm ? (await gw.confirm())(() => {}) : (await gw.verifyMetered())?.approve()

function makeLinesHarness(routeId, { check, baseURL, model, providerRef } = {}) {
  const p = getCatalogProfile(routeId)
  const base = baseURL ?? p.exactBases[0]
  const mdl = model ?? p.supportedModelIds[0]
  const ref = providerRef ?? p.defaultProvider
  let endpoints = [{ route: routeId, id: 'e1', group: 'g1', limit: 2, enabled: true, providerRef: ref }]
  let groups = [{ id: 'g1', route: routeId, label: p.shortName, limit: 2 }]
  let rev = 1
  const store = {
    unreadable: false,
    read: () => ({ revision: rev, groups: structuredClone(groups), endpoints: structuredClone(endpoints) }),
    save: plan => { rev++; groups = structuredClone(plan.groups); endpoints = structuredClone(plan.endpoints); return { revision: rev, groups, endpoints } },
  }
  const profile = { api: p.api, baseURL: base, apiKeyEnv: 'KEY_REF', models: [{ id: mdl }] }
  const rows = () => ({ [ref]: profile })
  const registry = createChannelRegistry(rows, () => endpoints.map(e => ({ ...e, baseURL: base })))
  const target = { route: routeId, baseURL: base, model: mdl, provider: ref, ref }
  const lines = new Lines({
    store, registry,
    target: () => target,
    keyStamp: async () => 'KEY_REF',
    check: check ? async (ep, sig) => ({ ...target, account: 'g1', checkedAt: Date.now(), ...(await check(ep, sig)) }) : undefined,
  })
  lines.trackBindings(() => endpoints.map(e => ({ id: e.id, provider: ref, route: routeId, ref: 'KEY_REF', url: base })))
  const gwRoutes = createGatewayRoutes({
    lines, registry, store,
    profileOf: () => ({ profile, target }),
    otherModels: () => [],
    current: () => true,
    getProviderSeq: () => 1,
    resolveCredential: async () => ({ value: p.credentialKind === 'bearer-sk-cp' ? 'sk-cp-test1' : 'sk-tp-test1' }),
  }, new Map(), () => {})
  return { lines, gwRoutes, store, registry, setPlan(next) { lines.save(next) } }
}

test('StepFun CN fake-upstream 7 scenarios + Global catalog-only + PAYG URL red-line', async () => {
  // 1. Normal
  const normal = await runQuotaReadProbe({
    adapterId: 'stepfun-step-plan-cn', apiKey: 'test-sf-1', now: T0,
    fetchImpl: async url => {
      assert.equal(url, 'https://api.stepfun.com/step_plan/v1/usage')
      return { status: 200, json: async () => stepfunPayload() }
    },
  })
  assert.deepEqual([normal.ok, normal.state, normal.billingGuard], [true, 'measured', 'subscription-only'])
  assert.equal(normal.windows.length, 1)
  assert.equal(normal.windows[0].key, 'monthly')
  assert.equal(normal.windows[0].resetsAt, FUTURE_MON)
  assert.ok(gatewayProduct('stepfun-step-plan-cn'))
  assert.equal(gatewayQuota(getCatalogProfile('stepfun-step-plan-cn'), { eligible: true, checkedAt: T0, windows: [...normal.windows] }, false, T0), true)

  // 2. Nearly exhausted (95% used)
  const near = parseStepFunUsage(stepfunPayload('80000000', '1600000000'), T0)
  assert.deepEqual([near.state, near.spendPolicy, near.windows[0].percent, near.windows[0].status], ['measured', 'balance-denied', 95, 'ok'])

  // 3. Exhausted
  const empty = parseStepFunUsage(stepfunPayload('0', '1600000000'), T0)
  assert.deepEqual([empty.state, empty.reason, empty.windows[0].status], ['exhausted', 'QUOTA_EXHAUSTED', 'exhausted'])
  assert.equal(gatewayQuota(getCatalogProfile('stepfun-step-plan-cn'), { eligible: false, checkedAt: T0, windows: [...empty.windows] }, true, T0), false)

  // 4. Plan expired/inactive
  const expired = parseStepFunUsage(stepfunPayload('100', '1000', { plan: { state: 'expired' } }), T0)
  assert.deepEqual([expired.state, expired.reason, expired.spendPolicy], ['forbidden', 'BILLING_DENIED', 'balance-allowed'])

  // 5. Unreadable (500 & malformed JSON)
  const err500 = await runQuotaReadProbe({
    adapterId: 'stepfun-step-plan-cn', apiKey: 'test-sf-1', now: T0,
    fetchImpl: async () => ({ status: 500, headers: {}, body: [] }),
  })
  assert.deepEqual([err500.ok, err500.reasonCode], [false, 'METER_UNAVAILABLE'])
  assert.equal(parseStepFunUsage({ schema_version: 2 }, T0).state, 'schema')

  // 6. Wrong key (401)
  const badKey = await runQuotaReadProbe({
    adapterId: 'stepfun-step-plan-cn', apiKey: 'test-sf-bad', now: T0,
    fetchImpl: async () => ({ status: 401, headers: {}, body: [] }),
  })
  assert.deepEqual([badKey.ok, badKey.reasonCode], [false, 'AUTH_INVALID'])

  // 7. PAYG URL strictly rejected with 0 network calls
  let calls = 0
  for (const paygBase of STEPFUN_REJECTED_PAYG_BASES) {
    assert.equal(resolveProfileBinding({ baseURL: paygBase, api: 'openai-completions', model: 'deepseek-v4.1-flash' }).ok, false, paygBase)
    assert.equal(approvedTarget({ adapterId: 'stepfun', variant: 'cn', baseURL: paygBase }, 'usage'), undefined)
    const denied = await stepfunAdapter.read({ variant: 'cn', baseURL: paygBase, now: T0, get: async () => { calls++ } })
    assert.deepEqual([denied.state, denied.reason], ['forbidden', 'UNAPPROVED_PROVIDER_TARGET'])
  }
  assert.equal(calls, 0)

  // Global: the account check cannot be replaced by a normal quota reading.
  const gl = getCatalogProfile('stepfun-step-plan-global')
  assert.deepEqual([gl.tier, gl.quota, gl.billingBoundary], ['A', 'stepfun-account', 'mixed'])
  assert.equal(gatewayProduct('stepfun-step-plan-global'), gl)
  assert.equal(gatewayQuota(gl, { eligible: true, checkedAt: T0, windows: [] }, true, T0), false)
  const glProbe = await runQuotaReadProbe({ adapterId: 'stepfun-step-plan-global', apiKey: 'test-sf-gl', now: T0, fetchImpl: async () => { calls++; return Response.json({ object: 'account', type: 'postpaid' }) } })
  assert.deepEqual([glProbe.ok, glProbe.state, calls], [false, 'forbidden', 1])
  assert.match(formatQuotaProbeResult(glProbe, 'zh').warning, /阶跃星辰国际区.*暂无公开额度/)
  assert.match(formatQuotaProbeResult(glProbe, 'en').warning, /StepFun Global.*no public quota/)
})

test('Chutes AI dual-endpoint 7 scenarios + billing red-lines (balance>0, invoice, <$10, /me 403)', async () => {
  const mkFetch = (usageRes, meRes) => async url => {
    if (url === 'https://api.chutes.ai/users/me/subscription_usage') return usageRes
    if (url === 'https://api.chutes.ai/users/me') return meRes
    assert.fail('unexpected URL: ' + url)
  }

  // 1. Normal ($10 Plus, balance === 0, no invoice) -> admitted with active proof
  const normal = await runQuotaReadProbe({
    adapterId: 'chutes-subscription', apiKey: 'test-ch-1', now: T0,
    fetchImpl: mkFetch({ status: 200, json: async () => chutesUsage() }, { status: 200, json: async () => chutesMe() }),
  })
  assert.deepEqual([normal.ok, normal.state, normal.billingGuard], [true, 'measured', 'subscription-only'])
  assert.deepEqual(normal.windows.map(w => [w.key, w.resetsAt]), [['4h', FUTURE_4H], ['monthly', FUTURE_MON]])
  const rawNormal = parseChutesReading(chutesUsage(), chutesMe(), T0)
  assert.deepEqual([rawNormal.state, rawNormal.spendPolicy, rawNormal.proof?.spendPolicy], ['measured', 'balance-denied', 'subscription-only'])
  assert.ok(gatewayProduct('chutes-subscription'))
  assert.equal(gatewayQuota(getCatalogProfile('chutes-subscription'), {
    eligible: true, checkedAt: T0, windows: [...rawNormal.windows], proof: rawNormal.proof,
  }, false, T0), true)

  // Custom uncapped monthly plan with valid 4h window
  const customPlan = parseChutesReading(chutesUsage({ custom: true, monthly: { uncapped: true } }), chutesMe(), T0)
  assert.deepEqual([customPlan.state, customPlan.windows.map(w => w.key), customPlan.proof?.spendPolicy], ['measured', ['4h'], 'subscription-only'])

  // 2. Nearly exhausted (96% 4h)
  const near = parseChutesReading(chutesUsage({ four_hour: { usage: 4.0, cap: 4.1667, remaining: 0.1667, reset_at: FUTURE_4H } }), chutesMe(), T0)
  assert.equal(near.state, 'measured')
  assert.ok(near.windows[0].percent > 95 && near.windows[0].percent < 100)

  // 3. Exhausted (4h or monthly remaining 0)
  const ex4h = parseChutesReading(chutesUsage({ four_hour: { usage: 4.1667, cap: 4.1667, remaining: 0, reset_at: FUTURE_4H } }), chutesMe(), T0)
  assert.deepEqual([ex4h.state, ex4h.reason, ex4h.proof], ['exhausted', 'QUOTA_EXHAUSTED', undefined])
  assert.equal(gatewayQuota(getCatalogProfile('chutes-subscription'), { eligible: false, checkedAt: T0, windows: [...ex4h.windows] }, true, T0), false)

  // 4. Overage / billing-risk states — ALL blocked with clear CN & EN reasons & 0 proof!
  for (const [label, usageObj, meObj, wantDetail, zhRe, enRe] of [
    ['balance > 0', chutesUsage(), chutesMe({ balance: 0.5 }), 'CHUTES_BALANCE_POSITIVE', /预充余额.*归零/, /positive prepaid balance.*\$0/i],
    ['invoice bitmask 256', chutesUsage(), chutesMe({ permissions_bitmask: 256 }), 'CHUTES_INVOICE_ENABLED', /后付费发票/, /postpaid invoice billing/i],
    ['invoice perm string', chutesUsage(), chutesMe({ permissions: ['invoice_billing'] }), 'CHUTES_INVOICE_ENABLED', /后付费发票/, /postpaid invoice billing/i],
    ['$3 tier too low', chutesUsage({ monthly_price: 3 }), chutesMe(), 'CHUTES_TIER_TOO_LOW', /低于 10 美元/, /under \$10/i],
    ['$5 one-time too low', chutesUsage({ monthly_price: 5 }), chutesMe(), 'CHUTES_TIER_TOO_LOW', /低于 10 美元/, /under \$10/i],
    ['no subscription', { subscription: false }, chutesMe(), 'CHUTES_NO_SUBSCRIPTION', /未开通订阅/, /No active Chutes subscription/i],
  ]) {
    const r = await runQuotaReadProbe({
      adapterId: 'chutes-subscription', apiKey: 'test-ch-1', now: T0,
      fetchImpl: mkFetch({ status: 200, json: async () => usageObj }, { status: 200, json: async () => meObj }),
    })
    assert.deepEqual([r.ok, r.detailReason, r.billingGuard], [false, wantDetail, 'warn-hybrid'], label)
    assert.match(formatQuotaProbeResult(r, 'zh').text, zhRe, label)
    assert.match(formatQuotaProbeResult(r, 'en').text, enRe, label)
    const parsed = parseChutesReading(usageObj, meObj, T0)
    assert.equal(parsed.proof, undefined, label)
  }

  // /users/me 403 -> AUTH_INVALID + CHUTES_ME_FORBIDDEN
  const me403 = await runQuotaReadProbe({
    adapterId: 'chutes-subscription', apiKey: 'test-ch-1', now: T0,
    fetchImpl: mkFetch({ status: 200, json: async () => chutesUsage() }, { status: 403, headers: {}, body: [] }),
  })
  assert.deepEqual([me403.ok, me403.reasonCode, me403.detailReason], [false, 'AUTH_INVALID', 'CHUTES_ME_FORBIDDEN'])
  assert.match(formatQuotaProbeResult(me403, 'zh').text, /账户读取权限/)
  assert.match(formatQuotaProbeResult(me403, 'en').text, /account-read permission/i)

  // 5. Unreadable (/users/me 500 or missing balance)
  const me500 = await runQuotaReadProbe({
    adapterId: 'chutes-subscription', apiKey: 'test-ch-1', now: T0,
    fetchImpl: mkFetch({ status: 200, json: async () => chutesUsage() }, { status: 500, headers: {}, body: [] }),
  })
  assert.deepEqual([me500.ok, me500.reasonCode], [false, 'METER_UNAVAILABLE'])
  assert.equal(parseChutesReading(chutesUsage(), { permissions_bitmask: 0 }, T0).reason, 'SUBSCRIPTION_UNPROVEN')

  // 6. Wrong key (401)
  const badKey = await runQuotaReadProbe({
    adapterId: 'chutes-subscription', apiKey: 'test-ch-bad', now: T0,
    fetchImpl: mkFetch({ status: 401, headers: {}, body: [] }, { status: 401, headers: {}, body: [] }),
  })
  assert.deepEqual([badKey.ok, badKey.reasonCode], [false, 'AUTH_INVALID'])

  // 7. Wrong/PAYG URL rejected with 0 calls
  let calls = 0
  for (const badUrl of ['https://api.chutes.ai/v1', 'https://llm.chutes.ai/v2']) {
    assert.equal(resolveProfileBinding({ baseURL: badUrl, api: 'openai-completions', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1214-TEE' }).ok, false)
    const denied = await chutesAdapter.read({ variant: 'default', baseURL: badUrl, now: T0, get: async () => { calls++ } })
    assert.deepEqual([denied.state, denied.reason], ['forbidden', 'UNAPPROVED_PROVIDER_TARGET'])
  }
  assert.equal(calls, 0)
})

// What the confirmation covers, and what takes it back: plan-consent.spec.ts.
test('MiniMax M Plan CN opt-in consent, sk-cp- + live meter hard gates, and immediate revocation', async () => {
  const now = Date.now()
  const healthyMeter = {
    eligible: true,
    windows: [
      { key: 'rolling', percent: 8, status: 'ok', resetsAt: new Date(now + 4 * HOUR).toISOString() },
      { key: 'weekly', percent: 24.5, status: 'ok', resetsAt: new Date(now + 5 * DAY).toISOString() },
    ],
  }
  let meterReply = healthyMeter
  const h = makeLinesHarness('minimax-m-plan-cn', { check: async () => meterReply })
  try {
    await h.lines.refresh()
    // 1. Default OFF: 0 sends in BOTH DSH & Gateway even with healthy meter + gateway metered ON!
    assert.equal(h.lines.billingOf('minimax-m-plan-cn'), 'unknown')
    await allowMetered(h.gwRoutes)
    assert.equal(h.gwRoutes.rows().some(r => r.eligible), false)
    await assert.rejects(() => h.lines.acquire('s1', new AbortController().signal, undefined, undefined, { until: Date.now() }), { code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    // 2. User confirms "我已在 MiniMax 后台关掉积分包自动扣除" -> immediately routable + gateway eligible!
    await h.lines.setOverageConsent('e1', true)
    assert.equal(h.lines.billingOf('minimax-m-plan-cn'), 'subscription')
    const seat = await h.lines.acquire('s1', new AbortController().signal)
    assert.equal(seat.route, 'minimax-m-plan-cn')
    assert.equal(seat.billing, 'subscription')
    seat.finish({ state: 'ok' })
    await allowMetered(h.gwRoutes)
    assert.equal(h.gwRoutes.rows().some(r => r.eligible), true)

    // 3. Uncheck revokes IMMEDIATELY -> 0 sends!
    await h.lines.setOverageConsent('e1', false)
    assert.equal(h.lines.billingOf('minimax-m-plan-cn'), 'unknown')
    assert.equal(h.gwRoutes.rows().some(r => r.eligible), false)
    await assert.rejects(() => h.lines.acquire('s2', new AbortController().signal, undefined, undefined, { until: Date.now() }), { code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    // 4. Hard condition: even WITH consent, bad/unreadable/exhausted meter blocks sends!
    meterReply = { eligible: false, readFailed: true, reason: 'INVALID_CREDENTIAL' }
    await h.lines.refresh()
    await h.lines.setOverageConsent('e1', true)
    assert.equal(h.lines.billingOf('minimax-m-plan-cn'), 'unknown')
    await assert.rejects(() => h.lines.acquire('s3', new AbortController().signal, undefined, undefined, { until: Date.now() }), { code: 'SMART_FLASH_LIVE_NO_ROUTE' })
  } finally {
    h.lines.dispose()
  }

  // 5. sk-cp- prefix & PAYG URL red-line
  const badPrefix = await runQuotaReadProbe({
    adapterId: 'minimax-m-plan-cn', apiKey: 'sk-api-wrong', now: T0,
    fetchImpl: async () => assert.fail('must not fetch on sk-api-'),
  })
  assert.deepEqual([badPrefix.ok, badPrefix.reasonCode], [false, 'AUTH_INVALID'])
  const near = await runQuotaReadProbe({
    adapterId: 'minimax-m-plan-cn', apiKey: 'sk-cp-ok1', now: T0,
    fetchImpl: async () => ({ status: 200, json: async () => minimaxReply('96%', '92%') }),
  })
  assert.deepEqual([near.ok, near.windows.map(w => w.percent)], [true, [96, 92]])
})

test('Tencent TokenHub Personal: exact /plan/v3 lock, sk-tp- key, unmetered console note, consent & revocation', async () => {
  // 1. Exact URL lock & unsupported explanations (PAYG /v1, Singapore, Coding)
  assert.equal(resolveProfileBinding({
    baseURL: 'https://tokenhub.tencentmaas.com/plan/v3', api: 'openai-completions', model: 'deepseek-v4.1-flash-1214', token: 'sk-tp-test1',
  }).ok, true)
  assert.equal(resolveProfileBinding({
    baseURL: 'https://tokenhub.tencentmaas.com/plan/v3', api: 'openai-completions', model: 'deepseek/deepseek-flash', token: 'sk-tp-test1',
  }).isFlash1214, true)
  assert.equal(isValidTencentTokenPlanKey('sk-tp-ok1'), true)
  assert.equal(isValidTencentTokenPlanKey('sk-payg-bad'), false)
  for (const badBase of TENCENT_REJECTED_BASES) {
    assert.equal(resolveProfileBinding({ baseURL: badBase, api: 'openai-completions', model: 'deepseek-v4.1-flash-1214', token: 'sk-tp-test1' }).ok, false, badBase)
  }
  assert.match(unsupportedTencentUrlReason('https://tokenhub.tencentmaas.com/v1') ?? '', /按量付费.*\/plan\/v3/)
  assert.match(unsupportedTencentUrlReason('https://tokenhub-intl.tencentmaas.com/plan/v3') ?? '', /新加坡站/)
  assert.match(unsupportedTencentUrlReason('https://api.lkeap.cloud.tencent.com/coding/v3') ?? '', /Coding Plan/)

  const rows = {
    payg: { api: 'openai-completions', baseURL: 'https://tokenhub.tencentmaas.com/v1', apiKeyEnv: 'K1', models: [{ id: 'deepseek-v4.1-flash-1214' }] },
    sgp: { api: 'openai-completions', baseURL: 'https://tokenhub-intl.tencentmaas.com/plan/v3', apiKeyEnv: 'K2', models: [{ id: 'deepseek-v4.1-flash-1214' }] },
    coding: { api: 'openai-completions', baseURL: 'https://api.lkeap.cloud.tencent.com/coding/v3', apiKeyEnv: 'K3', models: [{ id: 'Auto' }] },
  }
  const disc = discoverChannels(rows, createChannelRegistry(() => rows))
  assert.deepEqual(disc.map(d => [d.providerId, d.status]), [['coding', 'excluded'], ['payg', 'excluded'], ['sgp', 'excluded']])

  // 2. Unmetered probe: 0 network calls, honest "腾讯云不提供查余量的接口" + console path
  let calls = 0
  const probe = await runQuotaReadProbe({
    adapterId: 'tencent-tokenhub-personal', apiKey: 'sk-tp-test1', now: T0,
    fetchImpl: async () => { calls++ },
  })
  assert.deepEqual([probe.ok, probe.state, calls], [false, 'unmetered', 0])
  assert.match(formatQuotaProbeResult(probe, 'zh').warning, /腾讯云不提供查余量的接口.*大模型服务平台/)
  assert.match(formatQuotaProbeResult(probe, 'en').warning, /Tencent Cloud offers no way to read the quota here/)
  const badKeyProbe = await runQuotaReadProbe({
    adapterId: 'tencent-tokenhub-personal', apiKey: 'sk-wrong-1', now: T0, fetchImpl: async () => { calls++ },
  })
  assert.deepEqual([badKeyProbe.ok, badKeyProbe.reasonCode, calls], [false, 'AUTH_INVALID', 0])

  // 3. Consent lifecycle + local sk-tp- validation gate
  let keyOk = true
  const h = makeLinesHarness('tencent-tokenhub-personal', {
    check: async () => {
      if (!keyOk) throw Error('INVALID_CREDENTIAL')
      return { eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' }
    },
  })
  try {
    // Default OFF -> 0 sends in DSH & Gateway!
    assert.equal(h.lines.billingOf('tencent-tokenhub-personal'), 'unknown')
    await allowMetered(h.gwRoutes)
    assert.equal(h.gwRoutes.rows().some(r => r.eligible), false)
    await assert.rejects(() => h.lines.acquire('t1', new AbortController().signal, undefined, undefined, { until: Date.now() }), { code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    // Confirm personal plan -> valid sk-tp- -> routable + gateway eligible!
    await h.lines.refresh()
    await h.lines.setOverageConsent('e1', true)
    assert.equal(h.lines.billingOf('tencent-tokenhub-personal'), 'subscription')
    const seat = await h.lines.acquire('t1', new AbortController().signal)
    assert.equal(seat.route, 'tencent-tokenhub-personal')
    seat.finish({ state: 'ok' })
    await allowMetered(h.gwRoutes)
    assert.equal(h.gwRoutes.rows().some(r => r.eligible), true)

    // Revoke immediately on uncheck
    await h.lines.setOverageConsent('e1', false)
    assert.equal(h.lines.billingOf('tencent-tokenhub-personal'), 'unknown')
    assert.equal(h.gwRoutes.rows().some(r => r.eligible), false)

    // Wrong key prefix blocks even after consent
    keyOk = false
    await h.lines.refresh()
    await h.lines.setOverageConsent('e1', true)
    assert.equal(h.lines.billingOf('tencent-tokenhub-personal'), 'unknown')
  } finally {
    h.lines.dispose()
  }
})

test('Add-account searchability (CN/EN/pinyin/aliases), ToS one-liners, and Ark/Qianfan/MiMo catalog accuracy', () => {
  // Search matches CN, EN, pinyin, aliases
  for (const [id, queries] of [
    ['stepfun-step-plan-cn', ['阶跃', '阶跃星辰', 'jieyue', 'stepfun', 'StepFun']],
    ['chutes-subscription', ['chutes', 'Chutes AI', '降落伞']],
    ['minimax-m-plan-cn', ['minimax', '稀宇', 'xiyu', 'm-plan']],
    ['tencent-tokenhub-personal', ['腾讯', '腾讯云', 'tengxun', 'tokenhub', 'tencent']],
    ['volcengine-ark-coding', ['火山', '火山方舟', 'huoshan', 'fangzhou', 'ark', '豆包']],
    ['baidu-qianfan-token-personal', ['百度', '千帆', 'qianfan', 'baidu', 'ernie']],
    ['mimo-cn-personal', ['小米', 'mimo', 'xiaomi']],
  ]) {
    for (const q of queries) {
      assert.equal(matchesProviderQuery(id, id, q), true, `${id} should match "${q}"`)
    }
    const meta = providerSearchMeta(id)
    assert.ok(meta?.keyPage, `${id} missing keyPage`)
    assert.ok(meta?.tos?.zh && meta?.tos?.en, `${id} missing bilingual ToS`)
  }
  // Ark ToS explicitly mentions request aggregation & multi-account splitting
  assert.match(providerSearchMeta('volcengine-ark-coding').tos.zh, /请求聚合/)
  assert.match(providerSearchMeta('volcengine-ark-coding').tos.zh, /多账号/)
  // Ark stays read-only. Qianfan supports explicit models after account confirmation.
  assert.equal(gatewayProduct('volcengine-ark-coding'), undefined)
  assert.equal(gatewayProduct('volcengine-ark-agent'), undefined)
  assert.ok(gatewayProduct('baidu-qianfan-token-personal'))
  assert.deepEqual(getCatalogProfile('baidu-qianfan-token-personal').flash1214Ids, [])
  assert.equal(getCatalogProfile('baidu-qianfan-token-personal').supportedModelIds[0], 'deepseek-v4.1-flash-1017')
  // One list, read off the catalog: whatever has an `intro` or can join is offered, and nothing else is.
  const { sources } = listSources([], {}, new Set(), { includeCatalog: true })
  const offered = CATALOG_PROFILES_0615.filter(p => p.intro).map(p => p.defaultProvider)
  assert.deepEqual(sources.map(s => s.route).sort(), offered.sort())
  assert.deepEqual(sources.slice(0, 2).map(s => s.route), ['opencode-go', 'ollama-cloud'])
  for (const id of ['stepfun-step-plan-cn', 'stepfun-step-plan-global', 'chutes-subscription', 'venice-subscription', 'minimax-m-plan-cn', 'minimax-m-plan-global', 'tencent-tokenhub-personal', 'qwen-token-plan-individual-cn', 'baidu-qianfan-token-personal', 'zenmux-builder', 'nanogpt-subscription', 'mimo-cn-personal', 'mimo-sgp', 'mimo-ams']) {
    const profile = getCatalogProfile(id), src = sources.find(s => s.route === profile.defaultProvider)
    const plan = planAccount(src, { name: src.displayName, route: src.route }, undefined)
    assert.deepEqual([plan.baseURL, plan.subscription, plan.optIn], [profile.exactBases[0], id, true])
    // Flash once, under one name, and the plan's other models, honoring per-model maxTokens specs when declared.
    assert.deepEqual(plan.profile.models.map(m => m.id), [...profile.flash1214Ids.slice(0, 1), ...profile.supportedModelIds.filter(m => !profile.flash1214Ids.includes(m))])
    assert.ok(plan.profile.models.every(m => m.maxTokens === (profile.modelSpecs?.[m.id]?.maxTokens ?? (profile.flash1214Ids.includes(m.id) ? profile.maxOutputCap : undefined))), id)
  }
  // Plans that are only explained are found by search, listed last, and never join.
  const reference = ['kimi-code-plan-cn', 'kimi-code-plan-global', 'volcengine-ark-coding', 'volcengine-ark-agent']
  assert.deepEqual(sources.slice(-reference.length).map(s => s.route).sort(), [...reference].sort())
  for (const id of reference) {
    const src = sources.find(s => s.route === id)
    assert.deepEqual([src.subscription, src.optIn], [undefined, undefined], id)
  }
})
