import test from 'node:test'
import assert from 'node:assert/strict'
import { getCatalogProfile, resolveProfileBinding } from '../../../../subscription/profiles/catalog-0615.mjs'
import {
  DEFAULT_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS, PROBE_REASON_CODES,
  redactEndpoint, runQuotaReadProbe, scrubSecrets,
} from '../../../../subscription/quota-probe.mjs'

const T0 = Date.UTC(2027, 0, 1), DAY = 86_400_000, HOUR = 3_600_000
const iso = ms => new Date(ms).toISOString()
const FUTURE = iso(T0 + 5 * HOUR), UNTIL = iso(T0 + 20 * DAY)
const ALLOWED_CODES = new Set(PROBE_REASON_CODES)

const NANO_ACTIVE = {
  active: true, state: 'active', allowOverage: false, period: { currentPeriodEnd: null },
  routing: { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false },
  limits: { dailyInputTokens: 1000, weeklyInputTokens: 5000, dailyImages: 100 },
  dailyInputTokens: { used: 250, remaining: 750, percentUsed: 0.25, resetAt: T0 + DAY },
  weeklyInputTokens: { used: 2000, remaining: 3000, percentUsed: 0.4, resetAt: T0 + 3 * DAY },
  dailyImages: { used: 100, remaining: 0, percentUsed: 1, resetAt: T0 + DAY },
}
const MIMO_OK = {
  object: 'token_plan', plan_code: 'cn-personal', auto_renew: false, claw_enabled: false,
  period: { start_at: '2026-12-15 00:00:00', end_at: '2027-01-15 00:00:00' },
  quota: { total_credits: 1000, used_credits: 200, remaining_credits: 800 },
}

function mockJsonFetch(body, status = 200, extra = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return {
      status, ok: status === 200, headers: extra.headers ?? {}, redirected: extra.redirected ?? false,
      url: extra.url ?? url, body: { cancel() {} },
      text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    }
  }
  return { fetchImpl, calls }
}

function assertCleanResult(res) {
  assert.ok(Object.isFrozen(res) && Object.isFrozen(res.windows))
  assert.ok(res.reasonCode === undefined || ALLOWED_CODES.has(res.reasonCode), `invalid reasonCode: ${res.reasonCode}`)
  assert.ok(res.billingGuard === 'subscription-only' || res.billingGuard === 'warn-hybrid')
  assert.ok(Number.isFinite(res.latencyMs) && res.latencyMs >= 0)
  assert.notEqual(res.resetsAt, '')
  for (const w of res.windows) {
    assert.notEqual(w.resetsAt, ''); assert.notEqual(w.nextRefillAt, '')
    assert.equal('resetsAt' in w && !w.resetsAt, false)
  }
}

test('NanoGPT active, inactive, exhausted, and 401 via the installed registry', async () => {
  const { fetchImpl, calls } = mockJsonFetch(NANO_ACTIVE, 200, {
    url: 'https://api.nano-gpt.com/api/subscription/v1/usage?api_key=sk-should-strip&x=1',
  })
  const ok = await runQuotaReadProbe({ adapterId: 'nanogpt', apiKey: 'nano-test-secret-01', fetchImpl, now: T0 })
  assertCleanResult(ok)
  assert.equal(calls.length, 1)
  assert.deepEqual([calls[0].init.method, calls[0].init.redirect, calls[0].init.credentials, calls[0].init.headers.cookie],
    ['GET', 'error', 'omit', undefined])
  assert.deepEqual([ok.ok, ok.state, ok.reasonCode, ok.httpStatus, ok.billingGuard],
    [true, 'measured', undefined, 200, 'subscription-only'])
  assert.equal(ok.redactedEndpoint, 'https://api.nano-gpt.com/api/subscription/v1/usage')
  assert.deepEqual(ok.windows.map(w => [w.key, w.percent]), [['daily', 25], ['weekly', 40]])

  const inactive = await runQuotaReadProbe({
    adapterId: 'nanogpt-sub', apiKey: 'nano-test-secret-02', now: T0,
    fetchImpl: mockJsonFetch({ ...NANO_ACTIVE, active: false, state: 'inactive' }).fetchImpl,
  })
  assertCleanResult(inactive)
  assert.deepEqual([inactive.ok, inactive.reasonCode, inactive.httpStatus, inactive.billingGuard],
    [false, 'METER_UNAVAILABLE', 200, 'warn-hybrid'])

  const unauth = await runQuotaReadProbe({
    adapterId: 'nanogpt', apiKey: 'sk-nano-401-secret', now: T0,
    fetchImpl: mockJsonFetch('{"error":"bad Bearer sk-nano-401-secret"}', 401).fetchImpl,
  })
  assertCleanResult(unauth)
  assert.equal(unauth.detailReason, 'AUTH_INVALID')
  assert.deepEqual([unauth.ok, unauth.reasonCode, unauth.httpStatus, unauth.billingGuard],
    [false, 'AUTH_INVALID', 401, 'warn-hybrid'])
  assert.doesNotMatch(JSON.stringify(unauth), /sk-nano-401-secret|Bearer/i)
})

test('NanoGPT discovery and available quota alone do not prove spend isolation', async () => {
  const profile = getCatalogProfile('nanogpt')
  const binding = resolveProfileBinding({ baseURL: profile.exactBases[0], api: profile.api, model: profile.supportedModelIds[0] })
  assert.equal(binding.classification, 'unverified')
  for (const [overage, balance, expected] of [
    [true, false, 'warn-hybrid'], [false, true, 'warn-hybrid'], [false, undefined, 'warn-hybrid'],
    [false, false, 'subscription-only'],
  ]) {
    const payload = { ...NANO_ACTIVE, allowOverage: overage,
      routing: { ...NANO_ACTIVE.routing, paidSpendPolicyAllowsBalance: balance } }
    const { fetchImpl, calls } = mockJsonFetch(payload)
    const result = await runQuotaReadProbe({ adapterId: profile.id, apiKey: 'fixture', fetchImpl, now: T0 })
    assert.equal(calls.length, 1)
    assert.equal(result.billingGuard, expected)
    assert.equal(result.ok, expected === 'subscription-only')
    assert.equal(result.detailReason, result.ok ? undefined : 'SUBSCRIPTION_UNPROVEN')
  }
  const dailyInputTokens = { ...NANO_ACTIVE.dailyInputTokens, used: 1000, remaining: 0, percentUsed: 1 }
  const exhausted = await runQuotaReadProbe({ adapterId: profile.id, apiKey: 'fixture', now: T0,
    fetchImpl: mockJsonFetch({ ...NANO_ACTIVE, dailyInputTokens }).fetchImpl })
  assert.deepEqual([exhausted.ok, exhausted.billingGuard, exhausted.reasonCode], [false, 'subscription-only', 'QUOTA_EXHAUSTED'])
})

test('Qwen Tier B plans require valid credentials, warn on paid packs and never query a meter', async () => {
  const { fetchImpl, calls } = mockJsonFetch({})
  for (const adapterId of ['qwen-token-plan', 'qwen-token-plan-cn', 'qwen-bailian-token-global', 'qwen-bailian-token-cn']) {
    const p = getCatalogProfile(adapterId)
    assert.deepEqual([p.tier, p.enrollment, p.billingBoundary, p.overageWarning, p.quota],
      ['B', 'opt-in', 'requires-proof', 'paid-addon-packs-auto-deducted', 'none'])
    const probe = apiKey => runQuotaReadProbe({ adapterId, apiKey, fetchImpl, now: T0 })
    const invalid = await probe('sk-ordinary')
    assert.deepEqual([invalid.state, invalid.reasonCode], ['auth', 'AUTH_INVALID'])
    const valid = await probe('sk-sp-fixture')
    assert.deepEqual([valid.state, valid.reasonCode, valid.billingGuard], ['unmetered', 'UNSUPPORTED_QUOTA_KIND', 'warn-hybrid'])
  }
  assert.equal(calls.length, 0)
})

test('MiMo CN accepts tp- prefix and rejects bad prefixes with 0 network calls', async () => {
  const { fetchImpl, calls } = mockJsonFetch(MIMO_OK)
  const ok = await runQuotaReadProbe({ adapterId: 'mimo', apiKey: 'tp-' + 'valid-cn-key-123', fetchImpl, now: T0 })
  assertCleanResult(ok)
  assert.equal(calls.length, 1)
  assert.deepEqual([ok.ok, ok.reasonCode, ok.httpStatus, ok.billingGuard, ok.windows[0].key, ok.windows[0].percent],
    [true, undefined, 200, 'subscription-only', 'monthly', 20])
  assert.equal(ok.redactedEndpoint, 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan')

  let netCalls = 0
  for (const badKey of ['sk-wrong-prefix', 'tp-', '', 'tp-has space', 'tp-bad\nline']) {
    const res = await runQuotaReadProbe({
      adapterId: 'mimo-cn-personal', apiKey: badKey, now: T0,
      fetchImpl: async () => { netCalls++; throw new Error('must not call') },
    })
    assertCleanResult(res)
    assert.deepEqual([res.ok, res.reasonCode, res.httpStatus], [false, 'AUTH_INVALID', undefined])
  }
  assert.equal(netCalls, 0)
})

test('Go, Ollama (incl. missing resetsAt omitted), Tier C, and unknown kinds', async () => {
  const goRes = await runQuotaReadProbe({
    adapterId: 'opencode-go', apiKey: 'oc-key-1234', now: T0,
    fetchImpl: mockJsonFetch({
      usage: {
        rolling: { status: 'ok', percent: 15, resetsAt: FUTURE },
        weekly: { status: 'ok', percent: 40, resetsAt: UNTIL },
        monthly: { status: 'ok', percent: 20, resetsAt: UNTIL },
      },
    }).fetchImpl,
  })
  assertCleanResult(goRes)
  assert.deepEqual([goRes.ok, goRes.reasonCode, goRes.billingGuard, goRes.windows.length], [true, undefined, 'warn-hybrid', 3])

  const ollUsd = await runQuotaReadProbe({
    adapterId: 'ollama', apiKey: 'oll-key-1234', now: T0,
    fetchImpl: mockJsonFetch({ included: { balance_usd: 12.5, allowance_usd: 20, period: { until: '' } } }).fetchImpl,
  })
  assertCleanResult(ollUsd)
  assert.deepEqual([ollUsd.ok, ollUsd.includedUsd, ollUsd.allowanceUsd, 'resetsAt' in ollUsd], [true, 12.5, 20, false])

  const ollEmptyReset = await runQuotaReadProbe({
    adapterId: 'ollama-cloud', apiKey: 'oll-key-5678', now: T0,
    fetchImpl: mockJsonFetch({
      included: { session: { remaining_percent: 0, resets_at: '' }, weekly: { remaining_percent: 60, resets_at: FUTURE } },
    }).fetchImpl,
  })
  assertCleanResult(ollEmptyReset)
  assert.deepEqual([ollEmptyReset.ok, ollEmptyReset.reasonCode, 'resetsAt' in ollEmptyReset.windows[0]], [false, 'QUOTA_EXHAUSTED', false])

  let calls = 0
  const noNet = async () => { calls++; throw new Error('must not fetch') }
  for (const [adapterId, config, wantGuard] of [
    ['none', {}, 'warn-hybrid'], ['volcengine-ark-coding', {}, 'warn-hybrid'],
    ['deepseek', {}, 'warn-hybrid'], ['chutes', { tier: 'C' }, 'warn-hybrid'],
    ['__proto__', {}, 'warn-hybrid'], ['toString', {}, 'warn-hybrid'], ['constructor', {}, 'warn-hybrid'],
  ]) {
    const r = await runQuotaReadProbe({ adapterId, config, apiKey: 'k', fetchImpl: noNet, now: T0 })
    assertCleanResult(r)
    assert.deepEqual([r.ok, r.reasonCode, r.billingGuard], [false, 'UNSUPPORTED_QUOTA_KIND', wantGuard])
  }
  const missingReg = await runQuotaReadProbe({ adapterId: 'nanogpt', apiKey: 'k', fetchImpl: noNet, now: T0, registry: Object.create(null) })
  assert.deepEqual([missingReg.ok, missingReg.reasonCode], [false, 'UNSUPPORTED_QUOTA_KIND'])
  const badModel = await runQuotaReadProbe({
    adapterId: 'nanogpt', config: { model: 'deepseek/deepseek-v4.1-flash-1214:thinking' }, apiKey: 'k', fetchImpl: noNet, now: T0,
  })
  assert.deepEqual([badModel.ok, badModel.reasonCode], [false, 'MODEL_NOT_FOUND'])
  assert.equal(calls, 0)
})

test('secret scrubbing removes apiKey, Authorization, Cookie, Bearer sk-... and query params', async () => {
  const secret = 'sk-super-secret-9988776655'
  const thrown = `ECONNRESET Authorization: Bearer ${secret}; Cookie: sid=topsecret99; apiKey=${secret}; x-api-key: ${secret}`
  const res = await runQuotaReadProbe({ adapterId: 'nanogpt', apiKey: secret, now: T0, fetchImpl: async () => { throw new Error(thrown) } })
  assertCleanResult(res)
  assert.deepEqual([res.ok, res.reasonCode], [false, 'METER_UNAVAILABLE'])
  assert.doesNotMatch(JSON.stringify(res), /sk-super-secret|9988776655|topsecret99|Authorization|Cookie|Bearer\s+sk-|apiKey=/i)
  assert.match(res.error ?? '', /ECONNRESET/)
  assert.equal(redactEndpoint('https://user:pass@api.nano-gpt.com/api/subscription/v1/usage?api_key=sk-123#frag'),
    'https://api.nano-gpt.com/api/subscription/v1/usage')
  assert.doesNotMatch(scrubSecrets(`failed with Bearer sk-other-1234567890 & ${encodeURIComponent(secret)}`, secret),
    /sk-other|sk-super|Bearer/i)
})

test('hard timeout aborts hung fetch, clamps max 10000ms, and strips empty resetsAt from custom registry', async () => {
  assert.deepEqual([DEFAULT_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS], [8000, 10000])
  let abortedObserved = false
  const res = await runQuotaReadProbe({
    adapterId: 'nanogpt', apiKey: 'nano-timeout-key', timeoutMs: 30, now: T0,
    fetchImpl: (_url, init) => new Promise(() => { init.signal.addEventListener('abort', () => { abortedObserved = true }, { once: true }) }),
  })
  assertCleanResult(res)
  assert.deepEqual([res.ok, res.reasonCode, res.detailReason, res.timedOut, abortedObserved],
    [false, 'METER_UNAVAILABLE', 'TIMEOUT', true, true])

  const custom = await runQuotaReadProbe({
    adapterId: 'synthetic', apiKey: 'syn-key-123', timeoutMs: 99_999, now: T0,
    registry: Object.freeze(Object.assign(Object.create(null), {
      synthetic: Object.freeze({
        id: 'synthetic',
        read: async ({ now }) => ({
          observedAt: now, state: 'measured', spendPolicy: 'unknown',
          windows: [{ key: 'weekly', kind: 'regenerating', unit: 'percent', scope: 'account', percent: 30, status: 'ok', resetsAt: '' }],
        }),
      }),
    })),
  })
  assertCleanResult(custom)
  assert.deepEqual([custom.ok, 'resetsAt' in custom.windows[0]], [true, false])

  const gen = await runQuotaReadProbe({
    adapterId: 'custom-gen', config: { endpoint: 'https://example.com/v1/chat/completions' },
    apiKey: 'k-123', now: T0, fetchImpl: async () => { throw new Error('must not call') },
    registry: Object.freeze(Object.assign(Object.create(null), {
      'custom-gen': Object.freeze({
        id: 'custom-gen',
        read: async ({ get, now }) => {
          try { await get('chat'); return { observedAt: now, state: 'measured' } }
          catch (e) { return { observedAt: now, state: e.state ?? 'forbidden', reason: e.reason } }
        },
      }),
    })),
  })
  assert.deepEqual([gen.ok, gen.reasonCode, gen.detailReason], [false, 'METER_UNAVAILABLE', 'UNAPPROVED_PROVIDER_TARGET'])
})
