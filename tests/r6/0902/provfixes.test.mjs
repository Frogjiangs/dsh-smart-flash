import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { createChannelRegistry, discoverChannels, otherModels } from '../../../subscription/channels.ts'
import { classify429 } from '../../../subscription/failures.ts'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { createGatewayLeases } from '../../../subscription/gateway-leases.ts'
import { createGatewayRoutes } from '../../../subscription/gateway-routes.ts'
import { createGatewayTransport } from '../../../subscription/gateway-transport.ts'
import { createGatewayCatalog } from '../../../subscription/harness/gateway-catalog.mjs'
import { createFullGatewayOptions, createGateway } from '../../../subscription/harness/gateway-server.mjs'
import { openPoolStore } from '../../../subscription/harness/pool-store.mjs'
import { Lines } from '../../../subscription/lines.ts'
import { subscriptionProfile } from '../../../subscription/native.mjs'
import { changePlan } from '../../../subscription/plan-change.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { matchPlanQuotaRest } from '../../../subscription/retry-hint.ts'

const REPO = join(import.meta.dirname, '../../..')
const HOUR = 3_600_000, DAY = 86_400_000
// 2027-01-10 15:00:00 UTC === 2027-01-10 23:00:00 UTC+8 -> exactly 1 hour until next 00:00 UTC+8.
const T_UTC8_23 = Date.UTC(2027, 0, 10, 15, 0, 0)
const sseOk = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }) + '\n\n'
  + 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n'

function fakeResponse(statusCode, body = '', headers = {}) {
  return {
    statusCode, headers, destroy() {},
    async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body) },
  }
}

test('Item 1: MiniMax with only MiniMax-M4 can read quota via canRead and confirm without allowing pre-consent sends', async () => {
  const p = getCatalogProfile('minimax-m-plan-cn')
  const base = p.exactBases[0]
  const profile = { api: p.api, baseURL: base, apiKeyEnv: 'FIXTURE_MM', models: [{ id: 'MiniMax-M4' }] }
  const ep = { id: 'mm1', group: 'g1', route: p.id, label: 'MiniMax', limit: 2, enabled: true, providerRef: p.defaultProvider }
  const plan = { revision: 1, groups: [{ id: 'g1', route: p.id, label: 'MiniMax', limit: 2 }], endpoints: [ep] }
  const registry = createChannelRegistry(() => ({ [p.defaultProvider]: profile }), () => [{ ...ep, baseURL: base }])
  let reads = 0
  const lines = new Lines({
    store: { unreadable: false, read: () => structuredClone(plan), save: next => next },
    registry,
    // Mirror host-providers.ts: LIVE_MODEL requires Flash 1214, other models are looked up by modelKey (lowercase).
    target: (_ep, model) => {
      if (model === undefined) throw Error('MODEL_NOT_CONFIGURED')
      const hit = otherModels(profile, registry.get(p.id), p.defaultProvider, 128_000).get(model)
      if (!hit) throw Error('MODEL_ABSENT')
      return { route: p.id, provider: p.defaultProvider, model: hit.id, baseURL: base }
    },
    keyStamp: async () => `${p.id}|${p.defaultProvider}|sk-cp-fixture-1`,
    check: async () => {
      reads++
      const now = Date.now()
      return {
        route: p.id, provider: p.defaultProvider, model: 'MiniMax-M4', baseURL: base, account: 'g1', checkedAt: now, eligible: true,
        windows: [
          { key: 'rolling', percent: 5, status: 'ok', resetsAt: new Date(now + 4 * HOUR).toISOString() },
          { key: 'weekly', percent: 12, status: 'ok', resetsAt: new Date(now + 5 * DAY).toISOString() },
        ],
      }
    },
  })
  try {
    await lines.refresh()
    assert.equal(reads, 1, 'canRead must resolve mixed-case supportedModelIds (MiniMax-M4) to read quota before consent')
    assert.equal(lines.view('').meters[p.id]?.eligible, true)
    assert.equal(lines.billingOf(p.id), 'unknown')
    await assert.rejects(() => lines.acquire('s1', new AbortController().signal, undefined, undefined, { until: Date.now() }),
      { code: 'SMART_FLASH_LIVE_NO_ROUTE' })
    await assert.rejects(() => lines.acquire('s2', new AbortController().signal, undefined, undefined, { model: 'minimax-m4', until: Date.now() }),
      { code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    await lines.setOverageConsent('mm1', true)
    assert.equal(reads, 2)
    assert.deepEqual(lines.view('').channels.find(c => c.id === p.id)?.overageConsent?.confirmed, ['mm1'])
    const seat = await lines.acquire('s3', new AbortController().signal, undefined, undefined, { model: 'minimax-m4' })
    assert.deepEqual([seat.route, seat.model, seat.billing, seat.admit()], [p.id, 'MiniMax-M4', 'subscription', true])
    seat.finish({ state: 'ok' })
    // Flash 1214 is not configured on this account and must still never route to MiniMax-M4.
    await assert.rejects(() => lines.acquire('s4', new AbortController().signal, undefined, undefined, { until: Date.now() }),
      { code: 'SMART_FLASH_LIVE_NO_ROUTE' })

    await lines.setOverageConsent('mm1', false)
    await assert.rejects(() => lines.acquire('s5', new AbortController().signal, undefined, undefined, { model: 'minimax-m4', until: Date.now() }),
      { code: 'SMART_FLASH_LIVE_NO_ROUTE' })
  } finally {
    lines.dispose()
  }
})

test('Review P1-1: fresh MiniMax-M4-only discovery is opt-in-required and addProvider succeeds without Flash', () => {
  const p = getCatalogProfile('minimax-m-plan-cn')
  const base = p.exactBases[0]
  const rows = {
    [p.defaultProvider]: { api: p.api, baseURL: base, apiKeyEnv: 'FIXTURE_MM', models: [{ id: 'MiniMax-M4' }] },
  }
  const registry = createChannelRegistry(() => rows)
  const discovered = discoverChannels(rows, registry)
  const item = discovered.find(d => d.providerId === p.defaultProvider)
  assert.ok(item)
  assert.equal(item.route, p.id)
  assert.equal(item.model, 'MiniMax-M4')
  assert.equal(item.status, 'opt-in-required')
  const added = changePlan(defaultEndpoints(), { addProvider: p.defaultProvider }, discovered)
  assert.ok(added.endpoints.some(e => e.route === p.id && e.providerRef === p.defaultProvider && e.enabled))

  // Wrong Flash variant or unknown model must remain excluded.
  for (const models of [[{ id: 'DeepSeek-V4-Flash' }], [{ id: 'unknown-model' }], [{ id: 'MiniMax-M4' }, { id: 'DeepSeek-V4-Flash' }]]) {
    const bad = { [p.defaultProvider]: { api: p.api, baseURL: base, apiKeyEnv: 'FIXTURE_MM', models } }
    const [entry] = discoverChannels(bad, createChannelRegistry(() => bad))
    assert.equal(entry.status, 'excluded', JSON.stringify(models))
  }
})

test('Item 2a: gateway transport detects StepFun 10% Flash cap (ofModel) and Tencent 20097 monthly cap', async t => {
  t.mock.method(Date, 'now', () => T_UTC8_23)
  const runCase = async (routeId, model, apiKey, statusCode, body, headers = {}) => {
    const product = getCatalogProfile(routeId)
    const transport = createGatewayTransport({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      send: async () => fakeResponse(statusCode, body, headers),
    })
    const binding = {
      product, apiKey,
      target: { route: routeId, ref: product.defaultProvider, model, baseURL: product.exactBases[0] },
    }
    try {
      for await (const _ of transport({ model }, binding, () => true, new AbortController().signal)) { /* drain */ }
      assert.fail('expected refusal')
    } catch (err) {
      return err
    }
  }

  // StepFun 10% Flash daily cap across 402 / 429 / 400 / 403 -> ofModel: true + msUntilNextUtc8Midnight (1h).
  for (const [status, body] of [
    [402, JSON.stringify({ error: { message: '余额不足' } })],
    [429, JSON.stringify({ error: { code: 'QUOTA', message: 'monthly credits exhausted' } })],
    [400, JSON.stringify({ error: { message: 'monthly quota exhausted' } })],
    [403, JSON.stringify({ error: { message: 'daily limit exceeded' } })],
  ]) {
    const err = await runCase('stepfun-step-plan-cn', 'deepseek-v4.1-flash', 'step-fixture-key', status, body)
    assert.deepEqual(
      { refused: err.refused, status: err.status, quota: err.quota, retryMs: err.retryMs, ofModel: err.ofModel },
      { refused: true, status: 429, quota: true, retryMs: HOUR, ofModel: true },
      `stepfun ${status}`,
    )
  }

  // StepFun plain RPM 429 rate-limit must NOT trigger 10% daily model cooldown.
  const rate = await runCase('stepfun-step-plan-cn', 'deepseek-v4.1-flash', 'step-fixture-key', 429,
    JSON.stringify({ error: { message: 'Requests per minute quota exceeded' } }), { 'retry-after': '5' })
  assert.deepEqual([rate.status, rate.quota, rate.retryMs, rate.ofModel], [429, false, 5000, undefined])

  // StepFun non-Flash model 402 must NOT mark ofModel: true.
  const nonFlash = await runCase('stepfun-step-plan-cn', 'step-5', 'step-fixture-key', 402,
    JSON.stringify({ error: { message: '余额不足' } }))
  assert.deepEqual([nonFlash.quota, nonFlash.ofModel], [true, undefined])

  // Tencent TokenHub 20097 across 400 / 402 / 403 / 429 -> account-level rest until UTC+8 midnight (no ofModel).
  for (const [status, body] of [
    [400, JSON.stringify({ error: { code: '20097', message: 'month allocated quota exceeded' } })],
    [429, JSON.stringify({ error: { code: 20097, message: 'quota exceeded' } })],
    [403, '20097 | month allocated quota exceeded'],
    [402, JSON.stringify({ code: '20097', message: 'quota' })],
  ]) {
    const err = await runCase('tencent-tokenhub-personal', 'deepseek-v4.1-flash-1214', 'sk-tp-fixture-1', status, body)
    assert.deepEqual(
      { refused: err.refused, status: err.status, quota: err.quota, retryMs: err.retryMs, ofModel: err.ofModel },
      { refused: true, status: 429, quota: true, retryMs: HOUR, ofModel: undefined },
      `tencent ${status}`,
    )
  }

  // Tencent 429 mentioning 20097 only in request_id must NOT be treated as 20097 monthly cap.
  const txRate = await runCase('tencent-tokenhub-personal', 'deepseek-v4.1-flash-1214', 'sk-tp-fixture-1', 429,
    JSON.stringify({ error: { code: '429', message: 'tpm rate limit', request_id: '20097' } }), { 'retry-after': '2' })
  assert.deepEqual([txRate.status, txRate.quota, txRate.retryMs, txRate.ofModel], [429, false, 2000, undefined])
})

test('Review P2-3 & P2-4: JSON outer input echo never triggers cooldown, and RPM/TPM beats generic QUOTA code', async t => {
  t.mock.method(Date, 'now', () => T_UTC8_23)
  const runCase = async (routeId, model, apiKey, statusCode, body, headers = {}) => {
    const product = getCatalogProfile(routeId)
    const transport = createGatewayTransport({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      send: async () => fakeResponse(statusCode, body, headers),
    })
    const binding = {
      product, apiKey,
      target: { route: routeId, ref: product.defaultProvider, model, baseURL: product.exactBases[0] },
    }
    try {
      for await (const _ of transport({ model }, binding, () => true, new AbortController().signal)) { /* drain */ }
      assert.fail('expected refusal')
    } catch (err) {
      return err
    }
  }

  // P2-3: HTTP 400 whose error.message is 'bad request' while outer input echoes quota text must stay HTTP 400 (no cooldown).
  const txEcho = await runCase('tencent-tokenhub-personal', 'deepseek-v4.1-flash-1214', 'sk-tp-fixture-1', 400,
    JSON.stringify({ error: { code: 'bad_request', message: 'bad request' }, input: 'month allocated quota exceeded' }))
  assert.deepEqual([txEcho.refused, txEcho.status, txEcho.code, txEcho.quota, txEcho.retryMs, txEcho.ofModel],
    [true, 400, 'UNSUPPORTED_PARAMETER', undefined, undefined, undefined])

  const sfEcho = await runCase('stepfun-step-plan-cn', 'deepseek-v4.1-flash', 'step-fixture-key', 400,
    JSON.stringify({ error: { code: 'bad_request', message: 'bad request' }, input: 'quota exhausted' }))
  assert.deepEqual([sfEcho.refused, sfEcho.status, sfEcho.code, sfEcho.quota, sfEcho.retryMs, sfEcho.ofModel],
    [true, 400, 'UNSUPPORTED_PARAMETER', undefined, undefined, undefined])

  // Status-prefixed JSON echo also ignored, while plain text and real error.message still match.
  const txPlan = getCatalogProfile('tencent-tokenhub-personal')
  const sfPlan = getCatalogProfile('stepfun-step-plan-cn')
  assert.equal(matchPlanQuotaRest(txPlan, 'deepseek-v4.1-flash-1214', {
    status: 400, message: '400: ' + JSON.stringify({ error: { code: 'bad_request', message: 'bad request' }, input: 'month allocated quota exceeded' }),
  }, T_UTC8_23), undefined)
  assert.equal(matchPlanQuotaRest(sfPlan, 'deepseek-v4.1-flash', {
    status: 400, message: '400: ' + JSON.stringify({ error: { code: 'bad_request', message: 'bad request' }, input: 'quota exhausted' }),
  }, T_UTC8_23), undefined)
  assert.deepEqual(matchPlanQuotaRest(txPlan, 'deepseek-v4.1-flash-1214', { status: 400, message: '20097 | month allocated quota exceeded' }, T_UTC8_23),
    { retryMs: HOUR })
  assert.deepEqual(matchPlanQuotaRest(sfPlan, 'deepseek-v4.1-flash', { status: 400, message: 'quota exhausted' }, T_UTC8_23),
    { retryMs: HOUR, ofModel: true })

  // P2-4: StepFun Flash 429 with error.code=QUOTA and explicit RPM/TPM wording (no Retry-After) must stay ordinary rate limit.
  for (const message of ['Requests per minute quota exceeded', 'Tokens per minute quota exceeded', 'RPM limit exceeded', 'TPM quota exceeded']) {
    assert.equal(classify429({ code: 'QUOTA', message }), 'rate', message)
    assert.equal(classify429({ code: 'ACCOUNT_QUOTA', message }), 'rate', message)
    const err = await runCase('stepfun-step-plan-cn', 'deepseek-v4.1-flash', 'step-fixture-key', 429,
      JSON.stringify({ error: { code: 'QUOTA', message } }))
    assert.deepEqual([err.refused, err.status, err.quota, err.retryMs, err.ofModel],
      [true, 429, false, undefined, undefined], message)
  }
  // Genuine QUOTA without RPM/TPM wording still classifies as quota & daily model cap.
  assert.equal(classify429({ code: 'QUOTA', message: 'monthly credits exhausted' }), 'quota')
  const genuine = await runCase('stepfun-step-plan-cn', 'deepseek-v4.1-flash', 'step-fixture-key', 429,
    JSON.stringify({ error: { code: 'QUOTA', message: 'monthly credits exhausted' } }))
  assert.deepEqual([genuine.status, genuine.quota, genuine.retryMs, genuine.ofModel], [429, true, HOUR, true])
})

test('Item 2b: gateway cools StepFun Flash per-(account, model) until UTC+8 midnight while step-5 stays usable; Tencent 20097 cools whole account', async t => {
  let now = T_UTC8_23
  t.mock.method(Date, 'now', () => now)

  async function runScenario(routeId, apiKey, triggerModel, siblingModel, failStatus, failBody) {
    const dir = mkdtempSync(join(tmpdir(), 'sf-gw-cap-'))
    const product = getCatalogProfile(routeId)
    const base = product.exactBases[0]
    const profile = { api: product.api, baseURL: base, apiKeyEnv: 'K_TEST', models: [{ id: triggerModel }, { id: siblingModel }] }
    const basePlan = defaultEndpoints()
    for (const e of basePlan.endpoints) e.enabled = false
    const groups = [...basePlan.groups, { id: 'g1', route: routeId, label: 'acct', limit: 2 }]
    const endpoints = [...basePlan.endpoints, { id: 'e1', group: 'g1', route: routeId, label: 'acct', limit: 2, enabled: true, providerRef: product.defaultProvider }]
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), { revision: 0, groups, endpoints })
    const registry = createChannelRegistry(() => ({ [product.defaultProvider]: profile }), () => [{ ...endpoints.at(-1), baseURL: base }])
    const profileOf = (ep, logical) => {
      const m = logical === undefined || logical === 'flash-1214' ? triggerModel : siblingModel
      return { profile, target: subscriptionProfile(ep.route, ep.providerRef, profile, registry, m) }
    }
    const lines = new Lines({
      store, registry,
      target: (ep, m) => { const { ref, ...t0 } = profileOf(ep, m).target; return { ...t0, provider: ref } },
      identifyCredential: value => value === apiKey ? 'g1' : undefined,
      keyStamp: async ep => JSON.stringify([ep.route, ep.providerRef, base, 'K_TEST', apiKey]),
      check: async ep => {
        const { ref, ...t0 } = profileOf(ep).target
        return {
          ...t0, provider: ref, account: 'g1', checkedAt: now, eligible: true,
          ...(product.meterMode === 'http'
            ? { windows: [{ key: 'monthly', percent: 10, status: 'ok', resetsAt: new Date(now + 20 * DAY).toISOString() }] }
            : { quotaUnknown: true }),
        }
      },
    })
    lines.trackBindings(() => [{ id: 'e1', route: routeId, provider: product.defaultProvider, ref: 'K_TEST', url: base }])
    const pool = openPoolStore(join(dir, 'pool.sqlite'), { busyTimeoutMs: 0 })
    const boot = pool.bootOwner(now)
    const grants = openGrants(dir)
    const flashGrant = grants.create({ harnessId: 'opencode', wire: 'openai-chat', model: 'deepseek-v4.1-flash-1214' }, id => grants.issuer.issue(id))
    const siblingGrant = grants.create({ harnessId: 'opencode', wire: 'openai-chat', model: siblingModel }, id => grants.issuer.issue(id))
    const routes = createGatewayRoutes({
      lines, registry, store, profileOf, otherModels: () => [{ id: siblingModel }],
      getProviderSeq: () => 1, resolveCredential: async () => ({ value: apiKey }), current: () => true,
    }, grants, () => {})
    const leases = createGatewayLeases(pool, boot.epoch, lines, routes)
    const sent = []
    let failFlash = true
    const transport = createGatewayTransport({
      resolve: async () => [{ address: '93.184.216.34', family: 4 }],
      send: async (_opts, bodyParts) => {
        const req = JSON.parse(Buffer.concat(bodyParts).toString())
        sent.push(req.model)
        if (req.model === triggerModel && failFlash) return fakeResponse(failStatus, failBody)
        return fakeResponse(200, sseOk, { 'content-type': 'text/event-stream' })
      },
    })
    const gw = createGatewayEngine({ lines, transport, resolveCredential: async () => ({ value: apiKey }) },
      routes, leases, new AbortController().signal, () => true, () => {})
    try {
      await lines.refresh()
      if (product.overageConsent) await lines.setOverageConsent('e1', true)
      leases.sync()
      const ask = async (scope, model) => {
        const turn = {
          requestId: 'req-' + sent.length + '-' + model + '-' + now, deadline: now + 30_000, model, wire: 'chat',
          affinity: { kind: 'none' }, session: { scope, source: 'gateway', subscriptionOnly: true },
          tools: [], messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'hi' }] }],
        }
        const out = []
        for await (const ev of gw.engine.run(turn, new AbortController().signal)) out.push(ev)
        return out
      }
      // 1. Trigger cap refusal on Flash.
      const err1 = await ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => null, e => e)
      assert.ok(err1 && err1.status === 429 && err1.at === T_UTC8_23 + HOUR && err1.guess === false)
      assert.deepEqual(sent, [triggerModel])

      // 2. 61 seconds later (past old 60s fallback, even after a fresh /usage refresh): Flash MUST stay cooled and NOT send upstream.
      now += 61_000
      await lines.refresh()
      const err2 = await ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => null, e => e)
      assert.ok(err2 && err2.status === 429 && err2.at === T_UTC8_23 + HOUR)
      assert.deepEqual(sent, [triggerModel], 'must not retry after 60s before UTC+8 midnight')

      // 3. Sibling model on the SAME account.
      const sibResult = await ask(siblingGrant.clientId, siblingModel).then(() => 'ok', e => e.status)
      // 4. At next 00:00 UTC+8 (with fresh meter), Flash recovers and answers again.
      failFlash = false
      now = T_UTC8_23 + HOUR
      await lines.refresh()
      leases.sync()
      const nextDay = await ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => 'ok', e => e.status)
      return { sibResult, nextDay, sent: [...sent] }
    } finally {
      await leases.drain()
      grants.issuer.close()
      pool.close()
      lines.dispose()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // StepFun: Flash cooled per-model until UTC+8 midnight, sibling step-5 succeeds, and Flash recovers next day!
  const stepRes = await runScenario('stepfun-step-plan-cn', 'step-fixture-key', 'deepseek-v4.1-flash', 'step-5',
    402, JSON.stringify({ error: { message: '余额不足' } }))
  assert.equal(stepRes.sibResult, 'ok', 'StepFun sibling step-5 must stay usable when Flash hits 10% cap')
  assert.equal(stepRes.nextDay, 'ok', 'StepFun Flash must recover at next UTC+8 midnight')
  assert.deepEqual(stepRes.sent, ['deepseek-v4.1-flash', 'step-5', 'deepseek-v4.1-flash'])

  // Tencent 20097: entire account cooled (both Flash and sibling step-5 blocked until UTC+8 midnight).
  now = T_UTC8_23
  const txRes = await runScenario('tencent-tokenhub-personal', 'sk-tp-fixture-1', 'deepseek-v4.1-flash-1214', 'step-5',
    400, JSON.stringify({ error: { code: '20097', message: 'month allocated quota exceeded' } }))
  assert.equal(txRes.sibResult, 429, 'Tencent 20097 must cool the entire account including sibling models')
  assert.equal(txRes.nextDay, 'ok', 'Tencent account recovers at next UTC+8 midnight')
  assert.deepEqual(txRes.sent, ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1214'])
})

test('Review P1-2: StepFun Flash per-model cooldown survives gateway restart (epoch 2) while step-5 succeeds in-flight, cooling, and after restart; rekey clears it', async t => {
  let now = T_UTC8_23
  t.mock.method(Date, 'now', () => now)

  const dir = mkdtempSync(join(tmpdir(), 'sf-gw-restart-'))
  const product = getCatalogProfile('stepfun-step-plan-cn')
  const base = product.exactBases[0]
  const profile = { api: product.api, baseURL: base, apiKeyEnv: 'K_TEST', models: [{ id: 'deepseek-v4.1-flash' }, { id: 'step-5' }] }
  const basePlan = defaultEndpoints()
  for (const e of basePlan.endpoints) e.enabled = false
  const groups = [...basePlan.groups, { id: 'g1', route: product.id, label: 'acct', limit: 2 }]
  const endpoints = [...basePlan.endpoints, { id: 'e1', group: 'g1', route: product.id, label: 'acct', limit: 2, enabled: true, providerRef: product.defaultProvider }]
  const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), { revision: 0, groups, endpoints })
  const registry = createChannelRegistry(() => ({ [product.defaultProvider]: profile }), () => [{ ...endpoints.at(-1), baseURL: base }])
  const profileOf = (ep, logical) => {
    const m = logical === undefined || logical === 'flash-1214' ? 'deepseek-v4.1-flash' : 'step-5'
    return { profile, target: subscriptionProfile(ep.route, ep.providerRef, profile, registry, m) }
  }
  let apiKey = 'step-fixture-key-1'
  let keyRef = 'K_TEST'
  const identities = new Map([['step-fixture-key-1', 'g1'], ['step-fixture-key-2', 'g2']])
  const lines = new Lines({
    store, registry,
    target: (ep, m) => { const { ref, ...t0 } = profileOf(ep, m).target; return { ...t0, provider: ref } },
    identifyCredential: value => identities.get(value),
    keyStamp: async ep => JSON.stringify([ep.route, ep.providerRef, base, keyRef, apiKey]),
    check: async ep => {
      const { ref, ...t0 } = profileOf(ep).target
      return {
        ...t0, provider: ref, account: identities.get(apiKey), checkedAt: now, eligible: true,
        windows: [{ key: 'monthly', percent: 10, status: 'ok', resetsAt: new Date(now + 20 * DAY).toISOString() }],
      }
    },
  })
  lines.trackBindings(() => [{ id: 'e1', route: product.id, provider: product.defaultProvider, ref: keyRef, url: base }])
  const pool = openPoolStore(':memory:', { busyTimeoutMs: 0 })
  const grants = openGrants(dir)
  const flashGrant = grants.create({ harnessId: 'opencode', wire: 'openai-chat', model: 'deepseek-v4.1-flash-1214' }, id => grants.issuer.issue(id))
  const sibGrant = grants.create({ harnessId: 'opencode', wire: 'openai-chat', model: 'step-5' }, id => grants.issuer.issue(id))

  const sent = []
  const flashStarted = Promise.withResolvers()
  let flashGate = null
  let failFlash = true
  let reqSeq = 0
  const transport = createGatewayTransport({
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: async (_opts, bodyParts) => {
      const req = JSON.parse(Buffer.concat(bodyParts).toString())
      sent.push(req.model)
      if (req.model === 'deepseek-v4.1-flash' && flashGate) {
        flashStarted.resolve('sent')
        const wait = flashGate
        flashGate = null
        await wait
      }
      if (req.model === 'deepseek-v4.1-flash' && failFlash) {
        return fakeResponse(402, JSON.stringify({ error: { message: '余额不足' } }))
      }
      return fakeResponse(200, sseOk, { 'content-type': 'text/event-stream' })
    },
  })

  function mountOwner() {
    const boot = pool.bootOwner(now)
    const routes = createGatewayRoutes({
      lines, registry, store, profileOf, otherModels: () => [{ id: 'step-5' }],
      getProviderSeq: () => 1, resolveCredential: async () => ({ value: apiKey }), current: () => true,
    }, grants, () => {})
    const leases = createGatewayLeases(pool, boot.epoch, lines, routes)
    const gw = createGatewayEngine({ lines, transport, resolveCredential: async () => ({ value: apiKey }) },
      routes, leases, new AbortController().signal, () => true, () => {})
    leases.sync()
    const ask = async (scope, model) => {
      const turn = {
        requestId: 'req-' + (++reqSeq), deadline: now + 30_000, model, wire: 'chat',
        affinity: { kind: 'none' }, session: { scope, source: 'gateway', subscriptionOnly: true },
        tools: [], messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'hi' }] }],
      }
      const out = []
      for await (const ev of gw.engine.run(turn, new AbortController().signal)) out.push(ev)
      return out
    }
    return { boot, leases, ask }
  }

  let owner = null
  try {
    await lines.refresh()
    owner = mountOwner()
    assert.equal(owner.boot.epoch, 1)

    // 1. Start Flash in-flight; while Flash is in-flight, sibling step-5 on the same account succeeds!
    const gate = Promise.withResolvers()
    flashGate = gate.promise
    const flashP = owner.ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => null, e => e)
    // Reject an early refusal immediately. The mocked clock never advances while waiting here.
    let timer
    try {
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 10_000) })
      assert.equal(await Promise.race([flashStarted.promise, flashP, timeout]), 'sent', 'Flash must reach the transport')
      const inFlightSib = await owner.ask(sibGrant.clientId, 'step-5').then(() => 'ok', e => e)
      assert.equal(inFlightSib, 'ok', 'step-5 must succeed while Flash is in-flight')
    } finally {
      clearTimeout(timer)
      gate.resolve()
    }

    // Complete Flash with 402 -> Flash cooled until midnight, account-level cooldownUntil stays 0.
    const err1 = await flashP
    assert.ok(err1 && err1.status === 429 && err1.at === T_UTC8_23 + HOUR && err1.guess === false)
    assert.equal(pool.getAccount('e1').cooldownUntil, 0)
    await owner.leases.drain()

    // 2. While Flash is cooling in epoch 1: step-5 succeeds and Flash at +61s is blocked locally (no upstream hit).
    now += 61_000
    await lines.refresh()
    const countBeforeRetry = sent.length
    const err2 = await owner.ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => null, e => e)
    assert.ok(err2 && err2.status === 429 && err2.at === T_UTC8_23 + HOUR)
    assert.equal(sent.length, countBeforeRetry, 'Flash retry at 61s must be blocked locally')
    assert.equal(await owner.ask(sibGrant.clientId, 'step-5').then(() => 'ok', e => e), 'ok')

    // 3. Restart gateway on the SAME SQLite pool (epoch 2, fresh leases + engine) BEFORE midnight!
    now += 60_000
    await lines.refresh()
    owner = mountOwner()
    assert.equal(owner.boot.epoch, 2)
    const countBeforeRestartFlash = sent.length
    const errAfterRestart = await owner.ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => null, e => e)
    assert.ok(errAfterRestart && errAfterRestart.status === 429 && errAfterRestart.at === T_UTC8_23 + HOUR,
      'Flash must remain cooled until UTC+8 midnight across gateway restart')
    assert.equal(sent.length, countBeforeRestartFlash, 'restarted gateway must NOT send Flash upstream before midnight')
    assert.equal(await owner.ask(sibGrant.clientId, 'step-5').then(() => 'ok', e => e), 'ok',
      'step-5 must still succeed after gateway restart')

    // 4. After UTC+8 midnight, Flash recovers and succeeds upstream!
    failFlash = false
    now = T_UTC8_23 + HOUR
    await lines.refresh()
    owner.leases.sync()
    assert.equal(await owner.ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => 'ok', e => e), 'ok')

    // 5. Rekey clears persisted per-model cooldown even before midnight on restart!
    failFlash = true
    now = T_UTC8_23 + DAY // next night 23:00 UTC+8
    await lines.refresh()
    const errNight2 = await owner.ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => null, e => e)
    assert.ok(errNight2 && errNight2.status === 429)
    await owner.leases.drain()
    // Rotate credential reference (rekey) + restart -> new binding is NOT blocked by old binding's model cooldown.
    assert.ok(JSON.parse(pool.getAccount('e1').windowsJson).models, 'persisted model cooldown expected before rekey')
    failFlash = false
    keyRef = 'K_TEST_2'
    apiKey = 'step-fixture-key-2'
    profile.apiKeyEnv = keyRef
    now += 60_000
    lines.accountsChanged(keyRef)
    await lines.refresh()
    owner = mountOwner()
    assert.equal(owner.boot.epoch, 3)
    assert.equal(JSON.parse(pool.getAccount('e1').windowsJson).models, undefined, 'rekey must clear old persisted model cooldown')
    assert.equal(await owner.ask(flashGrant.clientId, 'deepseek-v4.1-flash-1214').then(() => 'ok', e => e), 'ok',
      'rekeyed account must not inherit persisted model cooldown from previous binding')
  } finally {
    await owner?.leases.drain()
    grants.issuer.close()
    pool.close()
    lines.dispose()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Item 3: /v1/models and catalog emit architecture.input_modalities while keeping input_modalities', async t => {
  const mounted = { wires: ['chat', 'responses', 'messages'], toolWires: ['chat', 'responses', 'messages'] }
  const cat = createGatewayCatalog([
    { id: 'vision-model', images: true },
    { id: 'text-model', images: false },
    { id: 'plain-model' },
  ], mounted)
  const vis = cat.get('vision-model').model
  assert.deepEqual(vis.input_modalities, ['text', 'image'])
  assert.deepEqual(vis.architecture, { input_modalities: ['text', 'image'] })
  assert.notEqual(vis.input_modalities, vis.architecture.input_modalities)

  const txt = cat.get('text-model').model
  assert.deepEqual(txt.input_modalities, ['text'])
  assert.deepEqual(txt.architecture, { input_modalities: ['text'] })

  const plain = cat.get('plain-model').model
  assert.equal('input_modalities' in plain, false)
  assert.equal('architecture' in plain, false)

  // Live loopback /v1/models and /v1/models/:id
  const gw = await createGateway({ async *run() {} }, createFullGatewayOptions({
    listModels: () => [{ id: 'deepseek-v4.1-flash-1214', images: true }, { id: 'step-5', images: false }],
  }))
  t.after(() => gw.close())
  const tok = gw.issueToken('forgecode')
  const headers = { authorization: 'Bearer ' + tok }
  const list = await (await fetch(gw.baseUrl + '/v1/models', { headers })).json()
  assert.deepEqual(list.data[0].input_modalities, ['text', 'image'])
  assert.deepEqual(list.data[0].architecture, { input_modalities: ['text', 'image'] })
  assert.deepEqual(list.data[1].input_modalities, ['text'])
  assert.deepEqual(list.data[1].architecture, { input_modalities: ['text'] })
  const detail = await (await fetch(gw.baseUrl + '/v1/models/deepseek-v4.1-flash-1214', { headers })).json()
  assert.deepEqual(detail.architecture, { input_modalities: ['text', 'image'] })
})

test('Item 4: the 5 cleaned public test files contain no ../../repo/ or integrate-0618 workspace fallbacks', () => {
  const files = [
    'tests/r6/0618/command-code-fix.cases.mjs',
    'tests/r6/0618/responses-tools.cases.mjs',
    'tests/r6/0618/sse-drain-fix.cases.mjs',
    'tests/r6/0618/wave3-fixes.cases.mjs',
    'tests/r6/0619/resilience-real-modules.cases.mjs',
  ]
  for (const rel of files) {
    const src = readFileSync(join(REPO, rel), 'utf8')
    assert.doesNotMatch(src, /\.\.\/\.\.\/repo\/|integrate-0618/, rel)
  }
})
