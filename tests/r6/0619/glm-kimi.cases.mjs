import assert from 'node:assert/strict'
import { MeterFailure } from '../../../subscription/quota-adapters/window.mjs'
import { readQuotaResponse } from '../../../subscription/quota-adapters/http.mjs'
import kimiAdapter, { KIMI_TARGETS, parseKimiUsages, resolveKimiUsagesEndpoint } from '../../../subscription/quota-adapters/glm-kimi.mjs'
import {
  GLM_KIMI_OVERAGE_NOTICES, GLM_KIMI_PROFILES_0619, GLM_KIMI_REJECTED_PAYG_BASES, isValidKimiCodeKey, resolveGlmKimiProfileBinding,
} from '../../../subscription/profiles/glm-kimi-profiles.mjs'

const T0 = Date.UTC(2026, 11, 28, 12), HOUR = 3_600_000, DAY = 86_400_000
const at = ms => new Date(T0 + ms).toISOString()
const H5 = { used_ratio: 0.3, reset_time: '2026-12-28T15:00:00Z' }
const MONTH = { used_ratio: 0.4, reset_time: '2027-01-01T00:00:00Z' }
const payload = (usages = { limit_5h: H5, limit_month_total: MONTH }, rest = {}) => ({ goods_version: 2, usages, ...rest })
const parse = usages => checked(parseKimiUsages(payload(usages), T0))
const read = (get, ctx = {}) => kimiAdapter.read({ variant: 'cn', now: T0, get, ...ctx }).then(checked)

/** INV-05: no reading may ever claim that extra charges are off. */
function checked(r) {
  assert.equal(r.spendPolicy, 'unknown')
  for (const key of ['proof', 'eligible']) assert.equal(key in r, false)
  assert.ok(Object.isFrozen(r) && (r.windows === undefined || [r.windows, ...r.windows].every(Object.isFrozen)))
  for (const w of r.windows ?? []) assert.notEqual(w.resetsAt, '')
  return r
}
const outcome = r => [r.state, r.reason]

export function registerGlmKimi(test) {
  test('Kimi CN and Global read the 5h, weekly and monthly windows of the official payload', async () => {
    for (const variant of ['cn', 'global']) {
      const ops = []
      const r = await read(async op => { ops.push(op); return payload({
        limit_5h: H5, limit_7d: { used_ratio: '0.07', reset_time: at(5 * DAY) }, limit_month_total: MONTH,
      }) }, { variant, baseURL: KIMI_TARGETS[variant].baseURL })
      assert.deepEqual(ops, ['usages'])
      assert.deepEqual(outcome(r), ['measured', undefined])
      const shared = { unit: 'percent', scope: 'account', status: 'ok' }
      assert.deepEqual(r.windows, [
        { ...shared, key: 'rolling', kind: 'rolling', durationMs: 5 * HOUR, percent: 30, resetsAt: at(3 * HOUR) },
        { ...shared, key: 'weekly', kind: 'fixed', durationMs: 7 * DAY, percent: 7, resetsAt: at(5 * DAY) },
        { ...shared, key: 'monthly', kind: 'fixed', percent: 40, resetsAt: '2027-01-01T00:00:00.000Z' },
      ])
    }
  })

  test('Kimi monthly code share is not a window, and a missing reset time is left out', () => {
    const r = parse({ limit_5h: { used_ratio: 0 }, limit_month_total: { ...MONTH, reset_time: '' }, limit_month_code: { used_ratio: 1 } })
    assert.deepEqual(outcome(r), ['measured', undefined])
    assert.deepEqual(r.windows.map(w => [w.key, w.percent, 'resetsAt' in w]), [['rolling', 0, false], ['monthly', 40, false]])
    assert.deepEqual(outcome(parse({ limit_month_code: { used_ratio: 0.2 } })), ['schema', 'INVALID_RESPONSE'])
  })

  test('Kimi exhausted windows block, including ratios above 1', () => {
    for (const used_ratio of [1, 1.4, '1', 0.99999999]) {
      for (const field of ['limit_5h', 'limit_7d', 'limit_month_total']) {
        const r = parse({ limit_5h: H5, limit_month_total: MONTH, [field]: { used_ratio, reset_time: at(HOUR) } })
        assert.deepEqual(outcome(r), ['exhausted', 'QUOTA_EXHAUSTED'])
        assert.deepEqual(r.windows.filter(w => w.status === 'exhausted').map(w => w.percent), [100])
      }
    }
  })

  test('Kimi expired or unread windows are partial, never measured', () => {
    for (const ms of [0, -1, -DAY])
      assert.deepEqual(outcome(parse({ limit_5h: { ...H5, reset_time: at(ms) }, limit_month_total: MONTH })), ['partial', 'STALE_PERIOD'])
    const unread = parse({ limit_5h: H5, limit_7d: {} })
    assert.deepEqual([...outcome(unread), unread.windows.map(w => w.key)], ['partial', 'INVALID_WINDOW', ['rolling']])
    assert.deepEqual(outcome(parse({ limit_5h: {}, limit_7d: {} })), ['schema', 'INVALID_RESPONSE'])
  })

  test('Kimi malformed bodies fail closed without leaking values', () => {
    const diffs = [], diff = (...row) => diffs.push(row)
    const bad = [
      null, [], 'text', {}, { usages: null }, { usages: [] }, payload({}), payload(undefined, { error: 'sk-kimi-secret' }),
      payload(undefined, { success: false }), payload(undefined, { ok: false }),
      // The retired rows of the older CLI are not guessed at.
      { usage: { limit: 1000, used: 240 }, limits: [{ detail: { limit: 100, remaining: 72 } }] },
      ...['half', [], 0.3, true].map(limit_5h => payload({ limit_5h, limit_month_total: MONTH })),
      ...[-0.1, NaN, Infinity, '', '30%', ' 0.3', '-1', true, {}].map(used_ratio => payload({ limit_5h: { ...H5, used_ratio } })),
      ...[42, 'soon', '2026-12-28', '2026-13-01T00:00:00Z', '2026-12-28T15:00:00', {}].map(reset_time => payload({ limit_5h: { ...H5, reset_time } })),
    ]
    for (const body of bad) assert.deepEqual(outcome(checked(parseKimiUsages(body, T0, diff))), ['schema', 'INVALID_RESPONSE'], JSON.stringify(body))
    assert.equal(diffs.length, bad.length)
    assert.ok(diffs.every(([path, want, got]) => path === 'body' && want === 'object' && /^[a-z]+$/.test(got)))
  })

  test('INV-05: an Extra Usage wallet, or none, never changes the spend policy or shows in the reading', () => {
    const wallet = { balance: { type: 'BOOSTER', amount: '20000000000', amountLeft: '0' }, status: 'STATUS_INACTIVE', monthlyChargeLimitEnabled: true }
    const plain = checked(parseKimiUsages(payload(), T0))
    for (const rest of [{ booster_wallet: wallet }, { boosterWallet: wallet }, { booster_wallet: null }, { extra_usage: false }])
      assert.deepEqual(checked(parseKimiUsages(payload(undefined, rest), T0)), plain)
  })

  test('real HTTP failures keep their reason: 401, 402, 403, 404, 429, 503, redirect and broken JSON', async () => {
    const reply = (status, headers = {}, text = '{}') => () =>
      readQuotaResponse({ status, headers, body: [Buffer.from(text)] }, new AbortController().signal, T0)
    for (const [get, state, reason, retryAfterMs] of [
      [reply(401), 'auth', 'AUTH_INVALID'], [reply(402), 'forbidden', 'BILLING_DENIED'], [reply(403), 'forbidden', 'FORBIDDEN'],
      [reply(404), 'unsupported', 'QUOTA_UNAVAILABLE'], [reply(429, { 'retry-after': '3' }), 'rate', 'RATE_LIMITED', 3000],
      [reply(503, { 'retry-after-ms': '1500' }), 'transient', 'QUOTA_UNAVAILABLE', 1500], [reply(302), 'forbidden', 'REDIRECT_BLOCKED'],
      [reply(200, {}, '{"usages":'), 'schema', 'INVALID_RESPONSE'], [reply(200, {}, '<html>'), 'schema', 'INVALID_RESPONSE'],
    ]) {
      const r = await read(get)
      assert.deepEqual([r.state, r.reason, r.retryAfterMs], [state, reason, retryAfterMs])
    }
    assert.equal((await read(reply(200, {}, JSON.stringify(payload())))).state, 'measured')
  })

  test('only a real MeterFailure is trusted, under any class name; aborts and crashes leak nothing', async () => {
    const thrown = error => read(async () => { throw error })
    assert.deepEqual(outcome(await thrown(new (class a extends MeterFailure {})('rate', 'RATE_LIMITED'))), ['rate', 'RATE_LIMITED'])
    const Fake = { MeterFailure: class { state = 'measured'; reason = 'sk-kimi-leak' } }.MeterFailure
    assert.equal(Fake.name, 'MeterFailure')
    for (const error of [new Fake(), new Error('sk-kimi-leak'), 'sk-kimi-leak', undefined]) {
      const r = await thrown(error)
      assert.deepEqual(outcome(r), ['transient', 'QUOTA_UNAVAILABLE'])
      assert.doesNotMatch(JSON.stringify(r), /leak/)
    }
    let calls = 0
    assert.deepEqual(outcome(await read(async () => { calls++ }, { signal: AbortSignal.abort('sk-kimi-leak') })), ['transient', 'CANCELLED'])
    assert.equal(calls, 0)
  })

  test('host pinning: other regions, Moonshot platform, GLM and look-alike addresses are refused before any read', async () => {
    const { cn, global } = KIMI_TARGETS
    assert.deepEqual([cn, global].map(resolveKimiUsagesEndpoint), ['https://api.kimi.com/coding/v1/usages', 'https://api.kimi.ai/coding/v1/usages'])
    let calls = 0
    const refused = [
      { variant: 'cn', baseURL: global.baseURL }, { variant: 'global', baseURL: cn.baseURL },
      { variant: 'cn', baseURL: cn.baseURL, url: global.endpoint }, { variant: 'us', baseURL: cn.baseURL }, { variant: '__proto__', baseURL: cn.baseURL },
      ...GLM_KIMI_REJECTED_PAYG_BASES.map(baseURL => ({ variant: 'cn', baseURL })),
      ...['https://open.bigmodel.cn/api/coding/paas/v4', 'https://api.z.ai/api/coding/paas/v4', 'http://api.kimi.com/coding/v1',
        'https://api.kimi.com:443/coding/v1', 'https://api.kimi.com/coding/v1/', 'https://api.kimi.com/v1', 'https://api.kimi.com.evil.test/coding/v1',
        'https://u@api.kimi.com/coding/v1', 'https://api.kimi.com/coding/v1?x=1'].map(baseURL => ({ variant: 'cn', baseURL })),
    ]
    for (const ctx of refused) {
      assert.equal(resolveKimiUsagesEndpoint(ctx), undefined)
      assert.deepEqual(outcome(await read(async () => { calls++ }, ctx)), ['forbidden', 'UNAPPROVED_PROVIDER_TARGET'], JSON.stringify(ctx))
    }
    assert.equal(calls, 0)
  })

  test('profiles are frozen, opt-in, unproven, and carry a warning in both languages', () => {
    assert.deepEqual(GLM_KIMI_PROFILES_0619.map(p => [p.id, p.tier, p.quota, p.meterMode, p.credentialKind, ...p.exactBases]), [
      ['glm-coding-plan-cn', 'B', 'none', 'none', 'bearer', 'https://open.bigmodel.cn/api/coding/paas/v4'],
      ['glm-coding-plan-global', 'B', 'none', 'none', 'bearer', 'https://api.z.ai/api/coding/paas/v4'],
      ['kimi-code-plan-cn', 'A', 'kimi', 'http', 'bearer-sk-kimi', 'https://api.kimi.com/coding/v1'],
      ['kimi-code-plan-global', 'A', 'kimi', 'http', 'bearer-sk-kimi', 'https://api.kimi.ai/coding/v1'],
    ])
    for (const p of GLM_KIMI_PROFILES_0619) {
      assert.ok([p, ...Object.values(p).filter(v => typeof v === 'object')].every(Object.isFrozen))
      assert.deepEqual([p.billingBoundary, p.enrollment, p.allowBuiltinBare, p.supportsDeveloperRole, p.interactiveOnly, p.flash1214Ids.length],
        ['requires-proof', 'opt-in', false, false, true, 0])
      assert.deepEqual(p.peakRules, p.quota === 'kimi' ? [] : [[6, 10]])
      const { en, zh } = GLM_KIMI_OVERAGE_NOTICES[p.overageWarning]
      assert.match(en, /confirmed online, so neither automatic nor manual routing will use it/)
      assert.match(zh, /无法在线确认，因此自动和手动选路都不会使用它/)
    }
  })

  test('bindings accept only the exact address, key and model of one region', () => {
    const bind = input => resolveGlmKimiProfileBinding({ api: 'openai-completions', ...input })
    for (const p of GLM_KIMI_PROFILES_0619) {
      const [baseURL] = p.exactBases, token = p.quota === 'kimi' ? 'sk-kimi-fixture' : 'fixture.key', ok = { providerId: p.id, baseURL, token }
      for (const model of p.supportedModelIds) {
        const r = bind({ ...ok, model })
        assert.deepEqual([r.ok, r.profile, r.classification, r.isFlash1214], [true, p, 'unverified', false])
        assert.doesNotMatch(JSON.stringify(r), /fixture/)
      }
      const model = p.supportedModelIds[0], reason = patch => bind({ ...ok, model, ...patch }).reason
      for (const other of GLM_KIMI_PROFILES_0619) if (other !== p) assert.equal(reason({ baseURL: other.exactBases[0] }), 'PROVIDER_MISMATCH')
      for (const url of [...GLM_KIMI_REJECTED_PAYG_BASES, new URL('/api/anthropic', baseURL).href]) assert.equal(reason({ baseURL: url }), 'UNKNOWN_ENDPOINT')
      for (const id of ['zai', 'zai-coding-cn', 'kimi-coding', 'moonshotai', 'moonshotai-cn']) assert.equal(reason({ providerId: id }), 'PROVIDER_MISMATCH')
      for (const url of [baseURL.replace('https', 'http'), baseURL + '?a=1', baseURL.replace('://', '://u@'), baseURL + '/../v1',
        baseURL.replace(new URL(baseURL).host, '$&.'), baseURL.replace(new URL(baseURL).host, '$&:443')]) assert.equal(reason({ baseURL: url }), 'INVALID_BASE_URL')
      for (const [patch, want] of [[{ baseURL: undefined }, 'BARE_NOT_ALLOWED'], [{ api: 'anthropic-messages' }, 'UNSUPPORTED_API'], [{ token: 'a b' }, 'AUTH_INVALID'],
        [{ model: '' }, 'MODEL_MISSING'], [{ model: 'deepseek-v4.1-flash-1214' }, 'MODEL_NOT_ALLOWED'], [{ model: model.toUpperCase() }, 'MODEL_NOT_ALLOWED'],
        [{ requireFlash1214: true }, 'FLASH_1214_NOT_SUPPORTED']]) assert.equal(reason(patch), want)
    }
    assert.ok(isValidKimiCodeKey('sk-kimi-a_1'))
    for (const key of ['sk-kimi-', 'sk-abc', 'sk-cp-abc', 'sk-kimi-a b', 'sk-kimi-a\n', 'sk-kimi-中', '', null]) assert.equal(isValidKimiCodeKey(key), false)
  })
}
