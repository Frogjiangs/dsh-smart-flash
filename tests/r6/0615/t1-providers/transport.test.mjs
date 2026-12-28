import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import dns from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'
import test from 'node:test'
import nano from '../../../../subscription/quota-adapters/nanogpt.mjs'
import * as http from '../../../../subscription/quota-adapters/http.mjs'
import * as windows from '../../../../subscription/quota-adapters/window.mjs'

const now = Date.UTC(2027, 0, 1)
const binding = { adapterId: 'nanogpt', variant: 'subscription-only', baseURL: 'https://api.nano-gpt.com/api/v1', token: 'test' }
const lookup = async () => [{ address: '8.8.8.8' }]
const reply = (headers = {}) => ({ status: 200, headers, body: [Buffer.from('{}')] })
const get = (transport, options = {}) => http.createQuotaGet({ ...binding, ...options }, { lookup, transport })('usage')

test('exhausted text windows require active, isolated billing even when routing is unavailable', async () => {
  const routing = { paidSpendPolicyAllowsBalance: false, subscriptionQuotaAvailable: false, recommendedMode: 'unavailable' }
  const usage = {
    active: true, state: 'active', allowOverage: false, period: { currentPeriodEnd: null }, routing,
    limits: { dailyInputTokens: 1, weeklyInputTokens: null }, weeklyInputTokens: null,
    dailyInputTokens: { used: 1, remaining: 0, percentUsed: 1, resetAt: now + 1000 },
  }
  const read = patch => nano.read({ variant: binding.variant, now, get: async () => ({ ...usage, ...patch }) })
  const fields = r => [r.state, r.reason, r.spendPolicy]
  for (const patch of [{ active: false }, { state: 'canceled' }, { allowOverage: true }, { routing: null },
    { routing: { ...routing, paidSpendPolicyAllowsBalance: true } },
    { active: false, state: 'canceled', allowOverage: true, routing: { recommendedMode: 'paygo', paidSpendPolicyAllowsBalance: true } }])
    assert.deepEqual(fields(await read(patch)), ['partial', 'SUBSCRIPTION_UNPROVEN', 'balance-allowed'])
  assert.deepEqual(fields(await read({})), ['exhausted', 'QUOTA_EXHAUSTED', 'balance-denied'])
  assert.deepEqual(fields(await read({ degraded: true })), ['partial', 'DEGRADED', 'balance-allowed'])
})

test('length and encoding checks ignore header casing and reject ambiguous values', async () => {
  for (const name of ['content-length', 'Content-Length', 'CONTENT-LENGTH']) {
    await assert.rejects(get(() => reply({ [name]: '262145' })), { reason: 'RESPONSE_TOO_LARGE' })
    await assert.rejects(get(() => reply({ [name]: '4' })), { reason: 'INVALID_RESPONSE' })
  }
  for (const h of [{ 'Content-Encoding': 'gzip' }, { 'CONTENT-ENCODING': 'br' }, { 'Content-Length': 2 },
    { 'Content-Length': '3', 'content-length': '2' }, { 'Content-Encoding': ['identity'] },
    { 'content-encoding': 'identity', 'Content-Encoding': 'gzip' }, new Headers({ 'Content-Length': '3' })])
    await assert.rejects(get(() => reply(h)), { reason: 'INVALID_RESPONSE' })
  assert.deepEqual(await get(() => reply(new Headers({ 'Content-Length': '2' }))), {})
})

test('socket errors after abort remain handled, including a second error', async t => {
  const controller = new AbortController()
  const req = new EventEmitter()
  const ready = Promise.withResolvers()
  req.end = () => ready.resolve()
  req.destroy = t.mock.fn()
  const dnsMock = t.mock.method(dns, 'lookup', lookup)
  const requestMock = t.mock.method(https, 'request', ({ signal }) => {
    signal.addEventListener('abort', () => req.emit('error', Error('aborted')), { once: true })
    return req
  })
  syncBuiltinESMExports()
  try {
    const pending = http.createQuotaGet({ ...binding, signal: controller.signal })('usage')
    await ready.promise
    controller.abort()
    await assert.rejects(pending, { reason: 'CANCELLED' })
    assert.doesNotThrow(() => req.emit('error', Error('socket hang up')))
    assert.ok(req.destroy.mock.callCount() > 0)
  } finally {
    dnsMock.mock.restore()
    requestMock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('abort cancels a locked web reader and absorbs a rejected cleanup', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers()
  let cancelled = 0
  const body = new ReadableStream({
    pull() { started.resolve() },
    cancel() { cancelled++; return Promise.reject(Error('cleanup')) },
  }, { highWaterMark: 0 })
  const pending = get(() => ({ status: 200, body }), { signal: controller.signal })
  await started.promise
  assert.ok(body.locked)
  controller.abort()
  await assert.rejects(pending, { reason: 'CANCELLED' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(cancelled, 1)
  assert.equal(body.locked, false)
})

test('dual-stack DNS supports IPv4-only hosts and checks every answer before dialing', async () => {
  const calls = []
  const io = {
    lookup: async () => [{ address: '2606:4700::1111' }, { address: '8.8.8.8' }],
    transport({ address }) {
      calls.push(address)
      if (address.includes(':')) throw Object.assign(Error(), { code: 'ENETUNREACH' })
      return reply()
    },
  }
  assert.deepEqual(await http.createQuotaGet(binding, io)('usage'), {})
  assert.equal(calls.at(-1), '8.8.8.8')
  calls.length = 0
  const mixed = async () => [...await io.lookup(), { address: '::1' }]
  await assert.rejects(http.createQuotaGet(binding, { ...io, lookup: mixed })('usage'), { state: 'forbidden' })
  assert.equal(calls.length, 0)
})

test('401 is AUTH_INVALID', async () => {
  await assert.rejects(get(() => ({ status: 401 })), { state: 'auth', reason: 'AUTH_INVALID' })
})

test('Bridge projection maps legacy inputs', () => {
  const map = windows.readingToMeterReasonCode
  for (const reason of ['AUTH_INVALID', 'AUTH_REQUIRED', 'INVALID_CREDENTIAL']) assert.equal(map({ reason }), 'AUTH_INVALID')
  for (const reason of ['QUOTA_EXHAUSTED', 'MODEL_NOT_FOUND', 'UNSUPPORTED_QUOTA_KIND', 'METER_UNAVAILABLE'])
    assert.equal(map({ reason }), reason)
  for (const [state, expected] of [['auth', 'AUTH_INVALID'], ['exhausted', 'QUOTA_EXHAUSTED'],
    ['schema', 'METER_UNAVAILABLE'], ['transient', 'METER_UNAVAILABLE']]) assert.equal(map({ state }), expected)
  for (const state of ['measured', 'forbidden', 'rate', 'unmetered', 'partial']) assert.equal(map({ state }), undefined)
})

test('credential validation accepts only kind-specific, printable, nonempty tokens', () => {
  for (const [kind, prefix] of [['bearer-tp', 'tp-'], ['bearer-sk-sp', 'sk-sp-'], ['bearer-ark', '']]) {
    const valid = prefix + 'abc'
    assert.equal(windows.validateCredentialPrefix(kind, valid), true)
    for (const value of [prefix, '', null, 10, valid + ' ', valid + '\n', valid + '\x7f', valid + '中'])
      assert.equal(windows.validateCredentialPrefix(kind, value), false)
    if (prefix) assert.equal(windows.validateCredentialPrefix(kind, 'sk-normal'), false)
  }
  assert.equal(windows.validateCredentialPrefix('unknown', 'abc'), false)
})

test('rounded fractions are accepted without rounding away exhaustion or broken math', () => {
  const input = { key: 'daily', kind: 'fixed', unit: 'tokens', scope: 'account', used: 1e6, limit: 3e6, remaining: 2e6 }
  assert.equal(windows.normalizeWindow({ ...input, percentUsed: 0.3333 })?.percent, 1 / 3 * 100)
  assert.equal(windows.normalizeWindow({ ...input, percentUsed: 0.335 }), undefined)
  assert.equal(windows.normalizeWindow({ ...input, used: 2999999, remaining: 1, percentUsed: 1 }), undefined)
  assert.equal(windows.normalizeWindow({ ...input, used: 3e6, remaining: 0, percentUsed: 0.9999 }), undefined)
})

test('strict ISO parsing checks the calendar and requires a timezone', () => {
  const parse = windows.parseStrictIsoTimestamp
  assert.equal(parse('2028-02-29T00:00:00.123Z'), Date.UTC(2028, 1, 29, 0, 0, 0, 123))
  for (const invalid of ['2028', '0', '2027-02-29T00:00:00Z', '2028-02-29T00:00:00', '2027-01-01', now])
    assert.equal(parse(invalid), undefined)
})

test('null targets, dot segments and control bytes fail before URL normalization', async () => {
  assert.equal(http.approvedTarget(null, 'usage'), undefined)
  await assert.rejects(http.createQuotaGet(null, { lookup, transport: reply })('usage'), { reason: 'UNAPPROVED_PROVIDER_TARGET' })
})

test('exact bases reject dot segments and controls', () => {
  assert.equal(http.normalizeExactBase(binding.baseURL), binding.baseURL)
  for (const part of ['./', '../', '\0', '\t', '\r', '\n', '\x1f', '\x7f']) {
    const baseURL = binding.baseURL.replace('/api/', '/api/' + part)
    assert.equal(http.normalizeExactBase(baseURL), undefined)
    assert.equal(http.approvedTarget({ ...binding, baseURL }, 'usage'), undefined)
  }
})

test('caller cancellation survives a later timeout', async t => {
  const caller = new AbortController(), deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  const options = { lookup, transport: () => reply() }
  const read = http.createQuotaGet({ ...binding, signal: caller.signal }, options)
  caller.abort()
  deadline.abort()
  await assert.rejects(read('usage'), { reason: 'CANCELLED' })
})

test('per-operation abort leaves siblings live', async () => {
  const other = http.createQuotaGet(binding, { lookup, transport: () => reply() })
  await assert.rejects(other('usage', AbortSignal.abort()), { reason: 'CANCELLED' })
  assert.deepEqual(await other('usage'), {})
})

test('retry hints must fit the timer, safe integer and Date ranges', () => {
  const parse = windows.parseRetryAfter
  assert.equal(parse({ 'Retry-After-Ms': '2147483647' }, now), 2147483647)
  for (const h of [{ 'Retry-After-Ms': '9007199254740991' }, { 'Retry-After-Ms': '2147483648' },
    { 'Retry-After': '2147484' }, { 'Retry-After': new Date(now + 30 * 86400000).toUTCString() }])
    assert.equal(parse(h, now), undefined)
  assert.equal(parse({ 'Retry-After': '1' }, 8.64e15), undefined)
})
