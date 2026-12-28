import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import https from 'node:https'
import dns from 'node:dns/promises'
import * as native from '../../../../subscription/native.mjs'
import * as readers from '../../../../subscription/quota-adapters/readers.mjs'
import { createChannelRegistry } from '../../../../subscription/channels.ts'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'

const ctx = { on() {}, credentials: { resolve: async () => ({ value: 'fixture-key' }) } }
const stored = p => ({ apiKeyEnv: 'FIXTURE_KEY', api: p.api, baseURL: p.exactBases[0], models: [{ id: p.supportedModelIds[0] }] })

test('preserves the native and legacy reader surfaces, including null-prototype lookup', () => {
  for (const name of ['GO', 'FLASH', 'SNAPSHOT', 'ORIGIN', 'GO_CHAT', 'subscriptionProfile', 'subscriptionStatus',
    'createSubscriptionReader', 'confirmSubscription']) assert.ok(Object.hasOwn(native, name))
  for (const name of ['confirmGoCatalog', 'getQuotaReader', 'runSnapshotPreflight', 'isWindowExpired', 'QUOTA_READERS'])
    assert.ok(Object.hasOwn(readers, name))
  assert.equal(Object.getPrototypeOf(readers.QUOTA_READERS), null)
  for (const kind of ['opencode-go', 'ollama', 'deepseek', 'command-code', 'synthetic', 'none', 'mimo', 'nanogpt', 'minimax'])
    assert.equal(typeof readers.getQuotaReader(kind), 'function')
  assert.equal(readers.getQuotaReader('constructor'), undefined)
})

test('legacy Go catalog preflight is anonymous and shared, rate-limited 60% stays ineligible', async t => {
  const calls = []
  const window = { status: 'rate-limited', percent: 60, resetsAt: new Date(Date.now() + 60_000).toISOString() }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.headers.authorization])
    return Response.json(url.endsWith('/models')
      ? { data: [{ id: native.FLASH, canonical_id: native.SNAPSHOT }] }
      : { usage: { rolling: window, weekly: window, monthly: window } })
  })
  const row = { apiKeyEnv: 'FIXTURE_KEY' }
  const target = native.subscriptionProfile('go', native.GO, row)
  const reader = native.createSubscriptionReader(ctx)
  const results = await Promise.all([1, 2].map(() => reader.read(target, row, new AbortController().signal)))
  assert.deepEqual(calls, [
    [native.ORIGIN + '/v1/models', undefined],
    [native.ORIGIN + '/v1/usage', 'Bearer fixture-key'],
    [native.ORIGIN + '/v1/usage', 'Bearer fixture-key'],
  ])
  assert.equal(results[0].account, results[1].account)
  assert.equal(results[0].eligible, false)
  assert.equal(results[0].windows[0].status, 'rate-limited')
  assert.notEqual(results[0].reason, 'QUOTA_EXHAUSTED')
})

test('unmetered legacy readings retain unknown quota, never call a transport', async t => {
  const network = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request') })
  for (const id of ['qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn',
    'qwen-bailian-token-global', 'qwen-bailian-token-cn', 'volcengine-ark-coding']) {
    const row = stored(getCatalogProfile(id))
    const target = native.subscriptionProfile(id, id, row)
    const read = value => native.subscriptionStatus({ credentials: { resolve: async () => ({ value }) } }, target, row, new AbortController().signal)
    if (id !== 'volcengine-ark-coding') await assert.rejects(read('sk-ordinary-key'), /INVALID_CREDENTIAL/)
    assert.deepEqual(await read('sk-sp-fixture-key'),
      { eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' })
  }
  // Coding Plan has no Flash 1214 and forbids unattended use, so it is no longer a route.
  for (const id of ['bailian-coding-plan', 'bailian-coding-cn'])
    assert.throws(() => native.subscriptionProfile(id, id, stored(getCatalogProfile(id))), /UNAPPROVED_PROVIDER_TARGET/)
  assert.equal(network.mock.callCount(), 0)
})

test('native metering uses the approved operation and never promotes mixed NanoGPT or non-plan MiMo keys', async t => {
  const dnsMock = t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8' }])
  const payload = {
    active: true, state: 'active', allowOverage: false, period: { currentPeriodEnd: null },
    routing: { recommendedMode: 'subscription', subscriptionQuotaAvailable: true, paidSpendPolicyAllowsBalance: false },
    limits: { dailyInputTokens: 5, weeklyInputTokens: null }, weeklyInputTokens: null,
    dailyInputTokens: { used: 1, remaining: 4, percentUsed: .2, resetAt: Date.now() + 100_000 },
  }
  const paths = []
  const requestMock = t.mock.method(https, 'request', (opts, callback) => {
    const req = new EventEmitter()
    paths.push([opts.servername, opts.method, opts.path])
    req.destroy = () => {}
    req.end = () => callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { statusCode: 200 }))
    return req
  })
  syncBuiltinESMExports()
  try {
    const read = id => {
      const row = stored(getCatalogProfile(id))
      const registry = createChannelRegistry(() => ({ saved: row }))
      const target = native.subscriptionProfile(id, 'saved', row, registry)
      return native.subscriptionStatus(ctx, target, row, new AbortController().signal, registry)
    }
    await assert.rejects(read('mimo-cn-personal'), /INVALID_CREDENTIAL/)
    assert.equal(dnsMock.mock.callCount(), 0)
    const measured = await read('nanogpt-subscription')
    assert.equal(measured.eligible, true)
    assert.equal(measured.proof.spendPolicy, 'subscription-only')
    payload.routing.paidSpendPolicyAllowsBalance = true
    await assert.rejects(read('nanogpt-subscription'), /SUBSCRIPTION_UNPROVEN/)
    assert.deepEqual(paths, Array(2).fill(['api.nano-gpt.com', 'GET', '/api/subscription/v1/usage']))
    // The MiniMax reply is complete and healthy, but it can never prove that paid credit packs are off.
    await assert.rejects(read('minimax-m-plan-global'), /INVALID_CREDENTIAL/)
    const hour = Date.now() + 3_600_000
    for (const key of Object.keys(payload)) delete payload[key]
    Object.assign(payload, { base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general',
      current_interval_status: 1, current_interval_used_percent: '1%', end_time: hour,
      current_weekly_status: 1, current_weekly_used_percent: '2%', weekly_end_time: hour }] })
    t.mock.method(ctx.credentials, 'resolve', async () => ({ value: 'sk-cp-fixture' }))
    const plan = await read('minimax-m-plan-global')
    assert.deepEqual([plan.eligible, plan.proof, plan.windows.map(w => w.percent)], [true, undefined, [1, 2]])
    assert.deepEqual(paths.at(-1), ['api.minimax.io', 'GET', '/backend/account/token_plan/remains_percent'])
  } finally {
    dnsMock.mock.restore()
    requestMock.mock.restore()
    syncBuiltinESMExports()
  }
})
