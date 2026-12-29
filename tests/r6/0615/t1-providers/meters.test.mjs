import test from 'node:test'
import assert from 'node:assert/strict'
import nano from '../../../../subscription/quota-adapters/nanogpt.mjs'
import mimo from '../../../../subscription/quota-adapters/mimo.mjs'
import { blockingExpiry, normalizeWindow, parseIso, parseRetryAfter, parseUtc } from '../../../../subscription/quota-adapters/window.mjs'
import { QUOTA_TARGETS, approvedTarget, createDiffCollector, createQuotaGet } from '../../../../subscription/quota-adapters/http.mjs'

const now = Date.UTC(2027, 0, 1)
const day = 86_400_000
const token = 'fake-secret-for-redaction'
const bucket = { used: 25, remaining: 75, percentUsed: 0.25, resetAt: now + day }
const full = { ...bucket, used: 100, remaining: 0, percentUsed: 1 }
const routing = { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false }
const usage = {
  active: true, state: 'active', allowOverage: false, routing, period: { currentPeriodEnd: null },
  limits: { dailyInputTokens: 100, weeklyInputTokens: 100, dailyImages: 100 },
  dailyInputTokens: bucket, weeklyInputTokens: { ...bucket, resetAt: now + 3 * day }, dailyImages: full,
}
const period = { start_at: '2026-12-01 00:00:00', end_at: '2027-12-01 00:00:00' }
const quota = { total_credits: 100, used_credits: 25, remaining_credits: 75 }
const plan = { object: 'token_plan', plan_code: 'test', period, quota, auto_renew: false, claw_enabled: false }
const binding = { adapterId: 'nanogpt', variant: 'subscription-only', baseURL: 'https://api.nano-gpt.com/api/v1', token }
const cn = { adapterId: 'mimo', variant: 'cn-personal', baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', token: 'tp-' + token }
const answer = (text, status = 200, headers = {}) => ({ status, headers, body: [Buffer.from(text)] })
const io = {
  lookup: async () => [{ address: '8.8.8.8' }], now: () => now,
  transport: async () => answer(JSON.stringify(usage)),
}
function read(adapter, data, diff) {
  const b = adapter === nano ? binding : cn
  const get = createQuotaGet({ ...b, diff }, { ...io, transport: async () => answer(JSON.stringify(data)) })
  return adapter.read({ variant: b.variant, now, get, diff })
}
const get = (transport, b = binding) => createQuotaGet(b, { ...io, transport })('usage')

test('NanoGPT projects only text, converts the fraction once and returns frozen data', async () => {
  const r = await read(nano, usage)
  assert.deepEqual([r.state, r.spendPolicy, r.observedAt], ['measured', 'balance-denied', now])
  assert.deepEqual(r.windows.map(w => [w.key, w.percent, w.remaining]), [['daily', 25, 75], ['weekly', 25, 75]])
  assert.ok([nano, mimo, r, r.windows, ...r.windows].every(Object.isFrozen))
  assert.ok(!('eligible' in r) && !('mayRoute' in r))
})
test('only paired nulls disable a bucket and at least one text window must remain', async () => {
  const one = { ...usage, weeklyInputTokens: null, limits: { ...usage.limits, weeklyInputTokens: null } }
  assert.equal((await read(nano, one)).state, 'measured')
  for (const data of [{ ...usage, weeklyInputTokens: null }, { ...usage, weeklyInputTokens: undefined },
    { ...one, weeklyInputTokens: bucket }, { ...one, dailyInputTokens: null, limits: { ...one.limits, dailyInputTokens: null } }])
    assert.equal((await read(nano, data)).state, 'schema')
})
test('every spend proof is required, including valid state and no degradation', async () => {
  for (const patch of [{ active: false }, { active: 1 }, { state: 'expired' }, { state: undefined },
    { allowOverage: true }, { allowOverage: undefined }, { routing: null }, { degraded: true },
    { weeklyInputTokens: { ...bucket, degraded: true } }, { routing: { ...routing, recommendedMode: 'paygo' } },
    { routing: { ...routing, subscriptionQuotaAvailable: null } }, { routing: { ...routing, subscriptionQuotaAvailable: false } },
    { routing: { ...routing, paidSpendPolicyAllowsBalance: true } },
    { routing: { ...routing, paidSpendPolicyAllowsBalance: undefined } }]) {
    const r = await read(nano, { ...usage, ...patch })
    assert.deepEqual([r.state, r.spendPolicy], ['partial', 'balance-allowed'])
  }
})
test('bad counts, fractions, timestamp units and stale periods fail closed', async () => {
  for (const patch of [{ percentUsed: 25 }, { percentUsed: 0.26 }, { percentUsed: null }, { percentUsed: -1 },
    { used: '25' }, { used: null }, { remaining: 76 }, { remaining: null }, { resetAt: now / 1000 }, { resetAt: null }])
    assert.equal((await read(nano, { ...usage, dailyInputTokens: { ...bucket, ...patch } })).state, 'schema')
  for (const patch of [{ dailyInputTokens: { ...bucket, resetAt: now } }, { period: { currentPeriodEnd: new Date(now).toISOString() } }])
    assert.equal((await read(nano, { ...usage, ...patch })).reason, 'STALE_PERIOD')
  assert.equal(normalizeWindow({ ...bucket, limit: 100, percent: 33 }), undefined)
})
test('one exhausted window blocks, multiple blocks wait for the latest known expiry', async () => {
  assert.equal((await read(nano, { ...usage, dailyInputTokens: full })).state, 'exhausted')
  const r = await read(nano, { ...usage, dailyInputTokens: full, weeklyInputTokens: { ...full, resetAt: now + 3 * day } })
  assert.equal(blockingExpiry(r.windows), '2027-01-04T00:00:00.000Z')
  assert.equal(blockingExpiry([...r.windows, { status: 'exhausted' }]), undefined)
  assert.equal(blockingExpiry([{ status: 'exhausted', kind: 'regenerating', nextRefillAt: r.windows[0].resetsAt }]), r.windows[0].resetsAt)
})
test('UTC wall clock and zoned ISO parsing reject normalization and coercion', () => {
  assert.equal(parseUtc('2027-01-01 00:00:00'), now)
  assert.equal(parseIso('2027-01-01T08:00:00.000+08:00'), now)
  for (const bad of ['2027-02-29 00:00:00', '2027-01-01 24:00:00', '2027-01-01T00:00:00Z', ['2027-01-01 00:00:00']])
    assert.equal(parseUtc(bad), undefined)
  for (const bad of ['2027-02-29T00:00:00Z', '2027-01-01T00:00:00', '2027-01-01', 2027]) assert.equal(parseIso(bad), undefined)
})
test('MiMo distinguishes monthly anchors from multi-month and annual periods', async () => {
  for (const [start_at, end_at, key] of [
    ['2026-12-31 00:00:00', '2027-01-31 00:00:00', 'monthly'],
    ['2026-12-01 00:00:00', '2027-02-01 00:00:00', 'period'], [period.start_at, period.end_at, 'period']]) {
    const r = await read(mimo, { ...plan, period: { start_at, end_at } })
    assert.deepEqual([r.state, r.windows[0].key, r.windows[0].percent], ['measured', key, 25])
    assert.equal(r.windows[0].resetsAt, new Date(parseUtc(end_at)).toISOString())
  }
  const feb = { start_at: '2028-01-31 00:00:00', end_at: '2028-02-29 00:00:00' }
  const r = await mimo.read({ variant: cn.variant, now: Date.UTC(2028, 1, 1), get: async () => ({ ...plan, period: feb }) })
  assert.equal(r.windows[0].key, 'monthly')
})
test('MiMo validates plan, count types, consistency, time bounds and overdraw', async () => {
  for (const patch of [{ total_credits: 0 }, { total_credits: 2 ** 53 }, { used_credits: -1 }, { used_credits: 25.1 },
    { remaining_credits: 74 }, { remaining_credits: '75' }, { remaining_credits: -1 }])
    assert.equal((await read(mimo, { ...plan, quota: { ...quota, ...patch } })).state, 'schema')
  for (const patch of [{ object: 'balance' }, { period: { ...period, end_at: '2027-02-29 00:00:00' } },
    { period: { ...period, start_at: period.end_at } }]) assert.equal((await read(mimo, { ...plan, ...patch })).state, 'schema')
  assert.equal((await read(mimo, { ...plan, period: { ...period, end_at: '2027-01-01 00:00:00' } })).state, 'partial')
  assert.equal((await read(mimo, { ...plan, quota: { ...quota, used_credits: 101, remaining_credits: 0 } })).state, 'exhausted')
})
test('only exact approved triples accept a binding, before reading credentials or resolving DNS', async () => {
  assert.deepEqual(Object.keys(QUOTA_TARGETS).sort(), ['chutes', 'command-code', 'deepseek', 'go', 'kimi', 'mimo', 'minimax', 'nanogpt', 'ollama', 'stepfun', 'stepfun-account', 'synthetic', 'venice', 'zenmux'])
  let calls = 0
  const url = approvedTarget(binding, 'usage')
  assert.equal(url, 'https://api.nano-gpt.com/api/subscription/v1/usage')
  assert.equal(approvedTarget(cn, 'token-plan'), 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan')
  for (const patch of [
    ...['none', 'ark', 'unknown', '__proto__', 'toString', 'constructor'].map(adapterId => ({ adapterId })),
    { variant: 'default' }, { baseURL: 'https://api.nano-gpt.com/api' }, { baseURL: 'https://api.xiaomimimo.com/v1' },
    { operation: 'balance' }, { operation: '__proto__' }, { operation: 'constructor' }, { operation: 'toString' },
    ...['http://api.nano-gpt.com/', url + '#x', url + '?a=1', url + '/', url.replace('https://', 'https://u@'),
      url.replace('.com/', '.com:443/'), url.replace('/api/', '/private/../api/')].map(url => ({ url })),
  ]) {
    const b = { ...binding, ...patch, get token() { calls++ } }
    await assert.rejects(createQuotaGet(b, { lookup() { calls++ } })(patch.operation ?? 'usage'), { reason: 'UNAPPROVED_PROVIDER_TARGET' })
  }
  assert.equal(calls, 0)
  for (const token of ['', 'a\rb', 'a\nb', 'a b', 'a\t', 'a\x7f', '中文'])
    await assert.rejects(get(io.transport, { ...binding, token }), { reason: 'INVALID_CREDENTIAL' })
})
test('mixed, non-public, scoped and mapped addresses never reach transport', async () => {
  let sent = 0
  for (const address of ['10.1.2.3', '127.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '0.0.0.0',
    '::1', '::', '2::1', 'fc00::1', 'fe80::1', '2606:4700::1%2', '::ffff:8.8.8.8', '::ffff:c0a8:1', 'invalid']) {
    const lookup = async () => [{ address: '8.8.8.8' }, { address }]
    await assert.rejects(createQuotaGet(binding, { lookup, transport() { sent++ } })('usage'), { state: 'forbidden' })
  }
  assert.equal(sent, 0)
})
test('a single checked address is pinned, retaining Host/SNI and no chat or cookie headers', async () => {
  let request, count = 0
  const b = { ...binding, headers: { cookie: token, 'x-chat': token } }
  const lookup = async (_, options) => { count++; assert.ok(options.all); return [{ address: '2606:4700::1111' }] }
  await createQuotaGet(b, { lookup, transport: r => { request = r; return answer('{}') } })('usage')
  assert.equal(count, 1)
  const { method, redirect, cache, credentials, headers, address, servername, path } = request
  assert.deepEqual([method, redirect, cache, credentials], ['GET', 'error', 'no-store', 'omit'])
  assert.deepEqual([address, servername, path], ['2606:4700::1111', 'api.nano-gpt.com', '/api/subscription/v1/usage'])
  assert.deepEqual([headers.host, headers.authorization, headers.cookie, headers['x-chat']], [servername, 'Bearer ' + token, undefined, undefined])
})
test('redirects and errors cancel before reading or relaying a body', async () => {
  let closed = 0
  for (const [status, state] of [[302, 'forbidden'], [401, 'auth'], [402, 'forbidden'], [403, 'forbidden'],
    [404, 'unsupported'], [429, 'rate'], [503, 'transient']])
    await assert.rejects(get(() => ({ status, body: { destroy() { closed++ } } })), { state })
  assert.equal(closed, 7)
  await assert.rejects(get(() => ({ ...answer('{}'), redirected: true })), { reason: 'REDIRECT_BLOCKED' })
})
test('256 KiB stream cap counts bytes, stops on overflow and never accepts truncated JSON', async () => {
  const chunk = Buffer.alloc(256 * 1024 - 2, 32)
  let pulled = 0
  function* body() { yield Buffer.from('{}'); yield chunk; yield Buffer.from(' '); pulled++ }
  assert.deepEqual(await get(() => ({ status: 200, body: [Buffer.from('{}'), chunk] })), {})
  await assert.rejects(get(() => ({ status: 200, body: body() })), { reason: 'RESPONSE_TOO_LARGE' })
  assert.equal(pulled, 0)
  await assert.rejects(get(() => answer('{}', 200, { 'content-length': '262145' })), { reason: 'RESPONSE_TOO_LARGE' })
  await assert.rejects(get(() => answer('{')), { reason: 'INVALID_RESPONSE' })
  await assert.rejects(get(() => answer('{}', 200, { 'content-length': '5' })), { reason: 'INVALID_RESPONSE' })
})
test('429 hints support strict seconds, HTTP dates, missing values and millisecond precedence', async () => {
  const date = new Date(now + 2000).toUTCString()
  for (const value of [undefined, null, '-1', '+2', '1.5', '3s', '2, 5', 'NaN', '1e3', ' 2', '9999999999999999999',
    '2027-01-02', new Date(now).toUTCString(), date.replace('Fri', 'Thu')])
    assert.equal(parseRetryAfter({ 'Retry-After': value }, now), undefined)
  for (const [headers, retryAfterMs] of [[{ 'retry-after': '3' }, 3000], [{ 'Retry-After': date }, 2000],
    [{ 'Retry-After': '9', 'retry-after-ms': '120' }, 120], [{ 'retry-after-ms': '-1', 'retry-after': '0' }, 0]])
    await assert.rejects(get(() => answer(token, 429, headers)), { state: 'rate', retryAfterMs })
  assert.equal(parseRetryAfter({}, now), undefined)
})
test('one 8 second deadline covers all operations including pending DNS', async t => {
  const controller = new AbortController()
  const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal)
  let sent = 0
  const readOp = createQuotaGet(binding, { lookup: () => new Promise(() => {}), transport() { sent++ } })
  const waiting = readOp('usage')
  controller.abort(token)
  await assert.rejects(waiting, { reason: 'TIMEOUT' })
  await assert.rejects(readOp('usage'), { reason: 'TIMEOUT' })
  assert.deepEqual(timeout.mock.calls.map(c => c.arguments), [[8000]])
  assert.equal(sent, 0)
})
test('cancelling a rotated credential stops the stream, next binding reads with its own key', async () => {
  const c = new AbortController()
  let stopped = false, auth
  async function* body() { yield Buffer.from('{}'); c.abort(token) }
  const stream = Object.assign(body(), { destroy() { stopped = true } })
  await assert.rejects(get(() => ({ status: 200, body: stream }), { ...binding, signal: c.signal }), { reason: 'CANCELLED' })
  assert.equal(stopped, true)
  await get(r => { auth = r.headers.authorization; return answer('{}') }, { ...binding, token: 'rotated' })
  assert.equal(auth, 'Bearer rotated')
})
test('200 error envelopes, empty or purchased-only replies never prove subscription', async () => {
  for (const adapter of [nano, mimo]) {
    for (const data of [null, {}, [], { ...usage, error: token }, { ...plan, success: false }, { purchased: { balance_usd: 50 } }])
      assert.equal((await read(adapter, data)).state, 'schema')
  }
})
test('diagnostics discard arbitrary keys, values, thrown messages, stacks and upstream error bodies', async () => {
  const { diff, snapshot } = createDiffCollector()
  diff(token, 'object', 'null')
  diff('body', token, 'null')
  diff('body', 'object', token)
  const invalid = await read(nano, { ...usage, dailyInputTokens: { [token]: token } }, diff)
  const b = { ...binding, diff }
  const failures = []
  for (const send of [() => answer(token), () => answer(token, 403), () => { throw Error(token) }]) {
    const result = await nano.read({ now, variant: b.variant, diff, get: createQuotaGet(b, { ...io, transport: send }) })
    assert.ok(['schema', 'forbidden', 'transient'].includes(result.state))
    failures.push(result)
  }
  assert.deepEqual(snapshot(), [{ path: 'dailyInputTokens.used', expected: 'integer', actual: 'missing' },
    { path: 'body', expected: 'json', actual: 'invalid' }])
  assert.doesNotMatch(JSON.stringify([invalid, failures, snapshot()]), /fake-secret|stack|authorization|https:/i)
})
test('CN rejects non-plan keys, cross-region and general payment bases without transport', async () => {
  let calls = 0
  const noIO = { lookup() { calls++ }, transport() { calls++ } }
  for (const patch of [{ token }, { token: 'tp-' }, { variant: 'sgp' },
    { baseURL: 'https://token-plan-sgp.xiaomimimo.com/v1' }, { baseURL: 'https://api.xiaomimimo.com/v1' }]) {
    const failure = 'token' in patch ? 'INVALID_CREDENTIAL' : 'UNAPPROVED_PROVIDER_TARGET'
    await assert.rejects(createQuotaGet({ ...cn, ...patch }, noIO)('token-plan'), { reason: failure })
  }
  assert.equal(calls, 0)
})
test('pre-cancelled reads and mismatched variants never fetch, even with an injected getter', async () => {
  let calls = 0
  const ctx = { variant: binding.variant, now, get() { calls++ } }
  assert.equal((await nano.read({ ...ctx, signal: AbortSignal.abort(token) })).reason, 'CANCELLED')
  assert.equal((await mimo.read(ctx)).reason, 'UNAPPROVED_PROVIDER_TARGET')
  assert.equal(calls, 0)
})
