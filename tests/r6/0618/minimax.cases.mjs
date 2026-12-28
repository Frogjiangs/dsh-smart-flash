import assert from 'node:assert/strict'
import minimaxAdapter, {
  MINIMAX_REMAINS_PATH, MINIMAX_TARGETS, parseMiniMaxRemains, resolveMiniMaxRemainsEndpoint,
} from '../../../subscription/quota-adapters/minimax.mjs'
import { MeterFailure } from '../../../subscription/quota-adapters/window.mjs'
import {
  MINIMAX_M_PLAN_CN, MINIMAX_M_PLAN_GLOBAL, MINIMAX_PROFILES_0618,
  isValidMiniMaxSubscriptionKey, resolveMiniMaxProfileBinding,
} from '../../../subscription/profiles/minimax-profiles.mjs'

const T0 = Date.UTC(2027, 0, 1, 12, 0, 0), HOUR = 3_600_000, DAY = 86_400_000
const END_5H = T0 + 4 * HOUR, END_7D = T0 + 5 * DAY
const ISO_5H = new Date(END_5H).toISOString(), ISO_7D = new Date(END_7D).toISOString()

const entry = (patch = {}) => ({
  model_name: 'general',
  current_interval_status: 1, current_interval_used_percent: '8%', current_interval_total_percent: '100%',
  end_time: END_5H, remains_time: 4 * HOUR,
  current_weekly_status: 1, current_weekly_used_percent: '24.5%', current_weekly_total_percent: '100%',
  weekly_end_time: END_7D, weekly_remains_time: 5 * DAY,
  ...patch,
})
const payload = (remains = [entry()], code = 0) => ({
  model_remains: remains, base_resp: { status_code: code, status_msg: code === 0 ? 'success' : 'error' },
})

function assertInv05(r) {
  assert.equal(r.spendPolicy, 'unknown')
  assert.equal('proof' in r, false)
  assert.equal('eligible' in r, false)
  assert.equal(Object.isFrozen(r), true)
  if (r.windows) {
    assert.equal(Object.isFrozen(r.windows), true)
    for (const w of r.windows) {
      assert.equal(Object.isFrozen(w), true)
      assert.notEqual(w.resetsAt, '')
    }
  }
}

export function registerMinimax(test) {
  test('CN and Global normal 5h + weekly readings parse frozen windows and enforce INV-05', async () => {
    const ops = []
    const cn = await minimaxAdapter.read({
      variant: 'cn', baseURL: 'https://api.minimax.cn/v1', now: T0,
      get: async op => { ops.push(op); return payload() },
    })
    assert.deepEqual(ops, ['remains'])
    assertInv05(cn)
    assert.equal(cn.state, 'measured')
    assert.deepEqual(cn.windows, [
      { key: 'rolling', kind: 'rolling', unit: 'percent', scope: 'account', durationMs: 5 * HOUR, percent: 8, status: 'ok', resetsAt: ISO_5H },
      { key: 'weekly', kind: 'fixed', unit: 'percent', scope: 'account', durationMs: 7 * DAY, percent: 24.5, status: 'ok', resetsAt: ISO_7D },
    ])
    const globalMulti = await minimaxAdapter.read({
      variant: 'global', baseURL: 'https://api.minimax.io/v1', now: T0,
      get: async () => payload([{ model_name: 'image-01' }, entry({ current_interval_used_percent: '0%', current_weekly_used_percent: '15%' })]),
    })
    assertInv05(globalMulti)
    assert.deepEqual([globalMulti.state, globalMulti.windows[0].percent, globalMulti.windows[1].percent], ['measured', 0, 15])
    // The page calls the plan's pool `general`, always. Another pool alone says nothing about the plan.
    const single = parseMiniMaxRemains(payload([entry({ model_name: 'MiniMax-M4' })]), T0)
    assertInv05(single)
    assert.equal(single.state, 'schema')
  })

  test('Scale weekly-only (interval_status: 3) omits 5h window; both omitted fails schema', () => {
    const scale = parseMiniMaxRemains(payload([entry({
      current_interval_status: 3, current_interval_used_percent: '', end_time: 0,
      current_weekly_status: 1, current_weekly_used_percent: '37%',
    })]), T0)
    assertInv05(scale)
    assert.equal(scale.state, 'measured')
    assert.deepEqual(scale.windows.map(w => [w.key, w.percent, w.resetsAt]), [['weekly', 37, ISO_7D]])

    const rollingOnly = parseMiniMaxRemains(payload([entry({ current_weekly_status: 3, current_weekly_used_percent: '', weekly_end_time: 0 })]), T0)
    assertInv05(rollingOnly)
    assert.deepEqual([rollingOnly.state, rollingOnly.windows.map(w => w.key)], ['measured', ['rolling']])

    const none = parseMiniMaxRemains(payload([entry({ current_interval_status: 3, current_weekly_status: 3 })]), T0)
    assertInv05(none)
    assert.deepEqual([none.state, none.reason], ['schema', 'INVALID_RESPONSE'])
  })

  test('5h exhausted (status: 2) and weekly exhausted (100%) block with QUOTA_EXHAUSTED', () => {
    const fiveEx = parseMiniMaxRemains(payload([entry({ current_interval_status: 2, current_interval_used_percent: '99%' })]), T0)
    assertInv05(fiveEx)
    assert.deepEqual([fiveEx.state, fiveEx.reason, fiveEx.windows[0].status, fiveEx.windows[1].status], ['exhausted', 'QUOTA_EXHAUSTED', 'exhausted', 'ok'])

    const weekPct = parseMiniMaxRemains(payload([entry({ current_weekly_status: 1, current_weekly_used_percent: '100.0%' })]), T0)
    assertInv05(weekPct)
    assert.deepEqual([weekPct.state, weekPct.reason, weekPct.windows[1].status, weekPct.windows[1].percent], ['exhausted', 'QUOTA_EXHAUSTED', 'exhausted', 100])

    const weekSt = parseMiniMaxRemains(payload([entry({ current_interval_status: 3, current_weekly_status: 2, current_weekly_used_percent: '100%' })]), T0)
    assertInv05(weekSt)
    assert.deepEqual([weekSt.state, weekSt.reason], ['exhausted', 'QUOTA_EXHAUSTED'])
  })

  test('expired end_time or weekly_end_time returns partial STALE_PERIOD', () => {
    for (const patch of [{ end_time: T0 }, { end_time: T0 - 1 }, { weekly_end_time: T0 }, { weekly_end_time: T0 - HOUR }]) {
      const res = parseMiniMaxRemains(payload([entry(patch)]), T0)
      assertInv05(res)
      assert.deepEqual([res.state, res.reason], ['partial', 'STALE_PERIOD'])
    }
  })

  test('base_resp.status_code maps 1016 -> AUTH_INVALID, 1003 -> BILLING_DENIED, others -> INVALID_RESPONSE', () => {
    const invalidKey = parseMiniMaxRemains({ model_remains: null, base_resp: { status_code: 1016, status_msg: 'invalid key' } }, T0)
    assertInv05(invalidKey)
    assert.deepEqual([invalidKey.state, invalidKey.reason], ['auth', 'AUTH_INVALID'])

    const denied = parseMiniMaxRemains({ base_resp: { status_code: 1003, status_msg: 'no permission' } }, T0)
    assertInv05(denied)
    assert.deepEqual([denied.state, denied.reason], ['auth', 'BILLING_DENIED'])

    for (const bad of [payload([entry()], 1004), payload([entry()], -1), { model_remains: [entry()], base_resp: { status_code: '0' } }, { model_remains: [entry()] }]) {
      const res = parseMiniMaxRemains(bad, T0)
      assertInv05(res)
      assert.deepEqual([res.state, res.reason], ['schema', 'INVALID_RESPONSE'])
    }
  })

  test('malformed percentages, missing arrays, bad statuses/timestamps fail closed to INVALID_RESPONSE', () => {
    const diffs = [], diff = (p, e, a) => diffs.push([p, e, a])
    const badBodies = [
      null, [], {}, { ...payload(), error: 'sk-cp-secret' }, { ...payload(), success: false }, { ...payload(), ok: false },
      payload(null), payload([]), payload([null]), payload([entry(), entry()]),
      payload([entry({ model_name: 'MiniMax-M4' }), entry({ model_name: 'MiniMax-M3.1-Flash' })]),
      ...['', '8', '101%', '-1%', 'NaN%', 'abc%', '8%%', ' 8%', 8, null].map(p => payload([entry({ current_interval_used_percent: p })])),
      ...['', '105%', 'bad', null].map(p => payload([entry({ current_weekly_used_percent: p })])),
      ...[0, 4, '1', null].map(s => payload([entry({ current_interval_status: s })])),
      ...[0, 4, '2', undefined].map(s => payload([entry({ current_weekly_status: s })])),
      ...[0, Math.floor(END_5H / 1000), ISO_5H, null].map(t => payload([entry({ end_time: t })])),
      ...[0, Math.floor(END_7D / 1000), ISO_7D, null].map(t => payload([entry({ weekly_end_time: t })])),
    ]
    for (const body of badBodies) {
      const res = parseMiniMaxRemains(body, T0, diff)
      assertInv05(res)
      assert.deepEqual([res.state, res.reason], ['schema', 'INVALID_RESPONSE'])
    }
    assert.ok(diffs.length === badBodies.length && diffs.every(([p]) => p === 'body'))
    assert.doesNotMatch(JSON.stringify(diffs), /sk-cp-secret/)
  })

  test('sk-cp- keys accepted; sk-api- and malformed keys rejected', () => {
    for (const ok of ['sk-cp-abc123', 'sk-cp-A_1-z.9!~']) assert.equal(isValidMiniMaxSubscriptionKey(ok), true)
    for (const bad of ['sk-api-abc123', 'sk-cp-', 'sk-sp-abc', 'tp-abc', 'sk-cp-a b', 'sk-cp-a\n', 'sk-cp-中', '', null, 123]) {
      assert.equal(isValidMiniMaxSubscriptionKey(bad), false)
    }
    const good = resolveMiniMaxProfileBinding({ baseURL: 'https://api.minimax.cn/v1', api: 'openai-completions', model: 'DeepSeek-Flash', token: 'sk-cp-live-1' })
    assert.deepEqual([good.ok, good.profile.id, good.isFlash1214, good.classification], [true, 'minimax-m-plan-cn', true, 'mixed'])
    assert.doesNotMatch(JSON.stringify(good), /sk-cp-live-1/)
    const payg = resolveMiniMaxProfileBinding({ baseURL: 'https://api.minimax.io/v1', api: 'openai-completions', model: 'DeepSeek-Flash', token: 'sk-api-payg-1' })
    assert.deepEqual([payg.ok, payg.reason], [false, 'AUTH_INVALID'])
  })

  test('exact CN/Global hosts enforced; api-us.minimax.io, MiniMax-M4-Highspeed, PAYG IDs rejected', async () => {
    assert.equal(resolveMiniMaxRemainsEndpoint({ variant: 'cn', baseURL: 'https://api.minimax.cn/v1' }), 'https://api.minimax.cn' + MINIMAX_REMAINS_PATH)
    assert.equal(resolveMiniMaxRemainsEndpoint({ variant: 'global', baseURL: 'https://api.minimax.io/v1' }), 'https://api.minimax.io' + MINIMAX_REMAINS_PATH)
    let calls = 0
    for (const bad of [
      { variant: 'global', baseURL: 'https://api-us.minimax.io/v1' }, { variant: 'cn', baseURL: 'https://api.minimax.io/v1' },
      { variant: 'global', baseURL: 'https://api.minimax.cn/v1' }, { variant: 'cn', baseURL: 'https://api.minimaxi.com/v1' },
      { variant: 'cn', baseURL: 'http://api.minimax.cn/v1' }, { variant: 'cn', baseURL: 'https://api.minimax.cn:443/v1' },
      { variant: 'cn', baseURL: 'https://api.minimax.cn/v1', url: 'https://api-us.minimax.io' + MINIMAX_REMAINS_PATH },
      { variant: 'us', baseURL: 'https://api-us.minimax.io/v1' }, { variant: '__proto__', baseURL: 'https://api.minimax.cn/v1' },
    ]) {
      assert.equal(resolveMiniMaxRemainsEndpoint(bad), undefined)
      const r = await minimaxAdapter.read({ ...bad, now: T0, get: async () => { calls++; return payload() } })
      assertInv05(r)
      assert.deepEqual([r.state, r.reason], ['forbidden', 'UNAPPROVED_PROVIDER_TARGET'])
    }
    assert.equal(calls, 0)

    for (const baseURL of ['https://api-us.minimax.io/v1', 'https://api-us.minimax.io/anthropic', 'https://api.minimax.cn/anthropic', 'https://api.minimaxi.com/v1']) {
      assert.equal(resolveMiniMaxProfileBinding({ baseURL, api: 'openai-completions', model: 'DeepSeek-Flash' }).reason, 'UNKNOWN_ENDPOINT')
    }
    for (const baseURL of ['https://api.minimax.cn/v1', 'https://api.minimax.io/v1']) {
      assert.equal(resolveMiniMaxProfileBinding({ baseURL, api: 'openai-completions', model: 'MiniMax-M4-Highspeed' }).reason, 'MODEL_NOT_ALLOWED')
      assert.equal(resolveMiniMaxProfileBinding({ baseURL, api: 'openai-completions', model: 'MiniMax-M4', requireFlash1214: true }).reason, 'MODEL_NOT_ALLOWED')
      const m4 = resolveMiniMaxProfileBinding({ baseURL, api: 'openai-completions', model: 'MiniMax-M4' })
      assert.deepEqual([m4.ok, m4.isFlash1214], [true, false])
    }
    for (const pid of ['minimax', 'minimax-cn']) {
      assert.equal(resolveMiniMaxProfileBinding({ providerId: pid, baseURL: 'https://api.minimax.cn/v1', api: 'openai-completions', model: 'DeepSeek-Flash' }).reason, 'PROVIDER_MISMATCH')
    }
    assert.equal(resolveMiniMaxProfileBinding({ providerId: 'minimax-m-plan-cn' }).reason, 'BARE_NOT_ALLOWED')
  })

  test('adapter contract, profile invariants, abort and MeterFailure handling never leak secrets', async () => {
    assert.ok([minimaxAdapter, MINIMAX_TARGETS, MINIMAX_PROFILES_0618, MINIMAX_M_PLAN_CN, MINIMAX_M_PLAN_GLOBAL].every(Object.isFrozen))
    assert.equal(minimaxAdapter.id, 'minimax')
    for (const p of MINIMAX_PROFILES_0618) {
      assert.deepEqual([p.tier, p.enrollment, p.quota, p.credentialKind, p.billingBoundary, p.overageWarning],
        ['A', 'opt-in', 'minimax', 'bearer-sk-cp', 'mixed', 'paid-credit-packs-auto-deducted'])
    }
    let calls = 0
    const aborted = await minimaxAdapter.read({ variant: 'cn', now: T0, signal: AbortSignal.abort('sk-cp-leak'), get: async () => { calls++ } })
    assertInv05(aborted)
    assert.deepEqual([aborted.state, aborted.reason, calls], ['transient', 'CANCELLED', 0])

    const rate = await minimaxAdapter.read({ variant: 'global', now: T0, get: async () => { throw new MeterFailure('rate', 'RATE_LIMITED', 3000) } })
    assertInv05(rate)
    assert.deepEqual([rate.state, rate.reason, rate.retryAfterMs], ['rate', 'RATE_LIMITED', 3000])
    // A minified build renames classes, so only the real class counts and never its name.
    const Renamed = class e extends MeterFailure {}, Lookalike = { MeterFailure: class { state = 'rate'; reason = 'sk-cp-leak' } }.MeterFailure
    assert.deepEqual([Renamed.name, Lookalike.name], ['e', 'MeterFailure'])
    for (const [failure, state, reason] of [[new Renamed('transient', 'TIMEOUT'), 'transient', 'TIMEOUT'],
      [new Renamed('auth', 'AUTH_INVALID'), 'auth', 'AUTH_INVALID'], [new Lookalike(), 'transient', 'QUOTA_UNAVAILABLE']]) {
      const reading = await minimaxAdapter.read({ variant: 'cn', now: T0, get: async () => { throw failure } })
      assertInv05(reading)
      assert.deepEqual([reading.state, reading.reason], [state, reason])
    }

    const crashed = await minimaxAdapter.read({ variant: 'cn', now: T0, get: async () => { throw new Error('sk-cp-leak') } })
    assertInv05(crashed)
    assert.deepEqual([crashed.state, crashed.reason], ['transient', 'QUOTA_UNAVAILABLE'])
    assert.doesNotMatch(JSON.stringify(crashed), /sk-cp-leak/)
  })
}
