import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { createGatewayTransport } from '../../../subscription/gateway-transport.ts'
import { confirmSubscription } from '../../../subscription/native.mjs'
import { formatQuotaProbeResult, PROBE_I18N } from '../../../subscription/probe-format-i18n.mjs'
import { getCatalogProfile, resolveProfileBinding } from '../../../subscription/profiles/catalog-0615.mjs'
import { newAccountStepOf } from '../../../subscription/profiles/builtin.ts'
import kimiAdapter, { parseKimiUsages } from '../../../subscription/quota-adapters/glm-kimi.mjs'
import nanoGPTAdapter from '../../../subscription/quota-adapters/nanogpt.mjs'
import { createQuotaGet } from '../../../subscription/quota-adapters/http.mjs'
import { resolveSessionRouting } from '../../../subscription/session-routing.ts'

const T0 = Date.UTC(2027, 0, 1, 12, 0, 0), HOUR = 3_600_000, DAY = 86_400_000
const REPO = join(import.meta.dirname, '../../..')

test('Bug 1: NanoGPT percentUsed > 1 is treated as exhausted with resetAt and supports 6 v4-flash-latest model IDs', async () => {
  const resetAt = T0 + DAY
  const routing = { recommendedMode: 'subscription', subscriptionQuotaAvailable: false, paidSpendPolicyAllowsBalance: false }
  const makeBody = daily => ({
    active: true, state: 'active', allowOverage: false, routing, period: { currentPeriodEnd: null },
    limits: { dailyInputTokens: 100, weeklyInputTokens: 500, dailyImages: 50 },
    dailyInputTokens: daily,
    weeklyInputTokens: { used: 100, remaining: 400, percentUsed: 0.2, resetAt: T0 + 3 * DAY },
    dailyImages: { used: 0, remaining: 50, percentUsed: 0, resetAt },
  })
  const binding = { adapterId: 'nanogpt', variant: 'subscription-only', baseURL: 'https://api.nano-gpt.com/api/v1', token: 'nano-test-key' }
  for (const daily of [
    { used: 105, remaining: 0, percentUsed: 1.05, resetAt },
    { used: 100, remaining: 0, percentUsed: 1.05, resetAt },
  ]) {
    const get = createQuotaGet(binding, {
      lookup: async () => [{ address: '8.8.8.8' }], now: () => T0,
      transport: async () => ({ status: 200, headers: {}, body: [Buffer.from(JSON.stringify(makeBody(daily)))] }),
    })
    const r = await nanoGPTAdapter.read({ variant: 'subscription-only', now: T0, get })
    assert.deepEqual([r.state, r.reason, r.spendPolicy], ['exhausted', 'QUOTA_EXHAUSTED', 'balance-denied'])
    assert.equal(r.windows[0].percent, 100)
    assert.equal(r.windows[0].remaining, 0)
    assert.equal(r.windows[0].status, 'exhausted')
    assert.equal(r.windows[0].resetsAt, new Date(resetAt).toISOString())
  }

  for (const model of [
    'deepseek/deepseek-v4.1-flash-1214',
    'deepseek/deepseek-v4-flash-latest',
    'deepseek/deepseek-v4-flash-latest:thinking',
    'deepseek/deepseek-v4-flash-latest-thinking',
    'deepseek-v4-flash-latest',
    'deepseek-v4-flash-latest:thinking',
    'deepseek-v4-flash-latest-thinking',
  ]) {
    const match = resolveProfileBinding({ baseURL: 'https://api.nano-gpt.com/api/v1', api: 'openai-completions', model })
    assert.deepEqual([match.ok, match.isFlash1214, match.model], [true, true, model], model)
  }
})

test('Bug 2: Command Code attaches CommandCode-Session-Id on chat, subagent, aux, gateway transport, and key check', async () => {
  const ccBase = 'https://api.commandcode.ai/provider/v1'
  const ccModel = 'deepseek/deepseek-v4.1-flash-1214'
  const ccProfile = { api: 'openai-completions', baseURL: ccBase, apiKeyEnv: 'CC_TEST_KEY', models: [{ id: ccModel }] }
  const registry = createChannelRegistry(() => ({ 'command-code': ccProfile }), () => [{ route: 'command-code', providerRef: 'command-code', baseURL: ccBase }])
  const channel = registry.get('command-code')
  assert.equal(channel?.sessionHeader, 'CommandCode-Session-Id')

  // 2a. Auxiliary session routing guarantees non-empty sessionId (send-gate & session-warmer tested in provbuild-host.spec.ts)
  const auxRoute = resolveSessionRouting({ sessionId: undefined, purpose: 'session-title' })
  assert.ok(auxRoute.sessionId && auxRoute.sessionId.length > 0)

  // 2b. Gateway transport guarantees CommandCode-Session-Id even when sessionHeader is omitted
  let capturedHeaders
  const transport = createGatewayTransport({
    resolve: async () => [{ address: '8.8.8.8' }],
    send: async options => {
      capturedHeaders = options.headers
      return { statusCode: 200, headers: { 'content-type': 'text/event-stream' }, destroy() {}, async *[Symbol.asyncIterator]() { yield Buffer.from('data: [DONE]\n\n') } }
    },
  })
  const product = getCatalogProfile('command-code')
  const binding = { product, target: { ref: 'command-code', model: ccModel, baseURL: ccBase }, apiKey: 'cc-test-key', sessionHeader: undefined }
  for await (const _ of transport({ model: ccModel }, binding, () => true, new AbortController().signal)) { /* drain */ }
  assert.ok(typeof capturedHeaders?.['CommandCode-Session-Id'] === 'string' && capturedHeaders['CommandCode-Session-Id'].length > 0, 'gateway transport omitted CommandCode-Session-Id')

  // 2c. Key check confirmSubscription (run=true) attaches CommandCode-Session-Id
  const listeners = []
  let keyCheckHeaders
  const originalFetch = globalThis.fetch
  globalThis.fetch = async url => {
    const u = String(url)
    const body = u.includes('/credits') ? { credits: { monthlyCredits: 10, monthlyAllowance: 20 } }
      : u.includes('/subscriptions') ? [{ status: 'active', currentPeriodEnd: new Date(T0 + DAY).toISOString() }] : {}
    return { ok: true, status: 200, json: async () => body, body: { cancel() {} } }
  }
  try {
    const report = { attempts: 0 }
    const ctx = {
      credentials: { resolve: async () => ({ value: 'cc-test-key' }) },
      on: (event, fn) => { if (event === 'llm-pi-ai/request-headers') listeners.push(fn); return () => {} },
      llm: {
        prepareCall: async req => ({
          config: req,
          stream: async function* (opts) {
            report.attempts++
            const h = new Headers()
            const run = i => i < listeners.length ? listeners[i]({ provider: opts.provider, model: opts.model, sessionId: opts.sessionId, baseURL: ccBase }, h, () => run(i + 1)) : h
            keyCheckHeaders = run(0)
            const challenge = opts.messages[0].content[0].text.match(/SF-[a-z0-9-]+/i)[0]
            yield { type: 'text-delta', text: challenge }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      },
    }
    await confirmSubscription(ctx, ccProfile, 'command-code', 'command-code', report, true, registry)
    assert.ok(keyCheckHeaders?.get('CommandCode-Session-Id'), 'confirmSubscription omitted CommandCode-Session-Id')
  } finally {
    globalThis.fetch = originalFetch
  }

  // 2d. scripts/check-subscription.mjs must derive sessionHeader from registry, not hardcode route === 'go'
  const checkScript = readFileSync(join(REPO, 'scripts/check-subscription.mjs'), 'utf8')
  assert.doesNotMatch(checkScript, /if\s*\(\s*route\s*===\s*'go'\s*\)\s*headers\.set\(\s*'x-opencode-session'/)
})

test('Bug 3: Synthetic enforces hf:/syn: prefix, auto-maps legacy catalog IDs, and gives clear CN diagnostic', () => {
  // 3a. Catalog binding supports hf:, syn:large:text, /openai/v1, and auto-maps legacy unprefixed IDs
  for (const baseURL of ['https://api.synthetic.new/v1', 'https://api.synthetic.new/openai/v1']) {
    const prefixed = resolveProfileBinding({ baseURL, api: 'openai-completions', model: 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214' })
    assert.deepEqual([prefixed.ok, prefixed.model, prefixed.isFlash1214], [true, 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214', true])
    const synAlias = resolveProfileBinding({ baseURL, api: 'openai-completions', model: 'syn:large:text' })
    assert.deepEqual([synAlias.ok, synAlias.model, synAlias.isFlash1214], [true, 'syn:large:text', true])
    for (const legacy of ['deepseek-v4.1-flash-1214', 'deepseek/deepseek-v4.1-flash-1214']) {
      const mapped = resolveProfileBinding({ baseURL, api: 'openai-completions', model: legacy })
      assert.deepEqual([mapped.ok, mapped.model, mapped.isFlash1214], [true, 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214', true], legacy)
    }
  }

  // 3b. DSH discovery surfaces a clear human-readable message for bare unprefixed Synthetic models and accepts syn:large:text
  const rows = {
    'syn-legacy': { api: 'openai-completions', baseURL: 'https://api.synthetic.new/openai/v1', apiKeyEnv: 'SYN_KEY', models: [{ id: 'deepseek-v4.1-flash-1214' }] },
    'syn-alias': { api: 'openai-completions', baseURL: 'https://api.synthetic.new/openai/v1', apiKeyEnv: 'SYN_KEY2', models: [{ id: 'syn:large:text' }] },
  }
  const found = discoverChannels(rows, createChannelRegistry(() => rows))
  const legacyItem = found.find(d => d.providerId === 'syn-legacy')
  const aliasItem = found.find(d => d.providerId === 'syn-alias')
  assert.equal(legacyItem?.status, 'opt-in-required')
  assert.match(legacyItem?.reason ?? '', /hf:|syn:/)
  assert.equal(aliasItem?.status, 'opt-in-required')
  assert.equal(aliasItem?.model, 'syn:large:text')
  assert.doesNotMatch(aliasItem?.reason ?? '', /hf:|syn:/)
})

test('Bug 4: OpenCode Go Teams default Use balance warning is present in CN and EN', () => {
  const step = newAccountStepOf('go') ?? ''
  assert.match(step + ' ' + (PROBE_I18N.zh.goTeamsBalance ?? ''), /团队版.*关掉|Go Teams.*关掉/)
  assert.match(PROBE_I18N.en.goTeamsBalance ?? '', /Go Teams.*Use balance.*off/i)
})

test('Bug 5: Kimi Code Plan without weekly limit (omitted, null, or cleared limit_7d) parses and formats cleanly', async () => {
  const H5 = { used_ratio: 0.3, reset_time: new Date(T0 + 3 * HOUR).toISOString() }
  const MONTH = { used_ratio: 0.4, reset_time: new Date(T0 + 10 * DAY).toISOString() }
  for (const usages of [
    { limit_5h: H5, limit_month_total: MONTH },
    { limit_5h: H5, limit_7d: null, limit_month_total: MONTH },
    { limit_5h: H5, limit_7d: { used_ratio: null, reset_time: null }, limit_month_total: MONTH },
    { limit_5h: H5, limit_7d: { used_ratio: null, reset_time: '' }, limit_month_total: MONTH },
  ]) {
    const r = parseKimiUsages({ goods_version: 2, usages }, T0)
    assert.equal(r.state, 'measured', JSON.stringify(usages))
    assert.deepEqual(r.windows.map(w => w.key), ['rolling', 'monthly'])
    const zh = formatQuotaProbeResult({ ok: true, adapterId: 'kimi-code-plan-cn', billingGuard: 'warn-hybrid', windows: r.windows }, 'zh')
    const en = formatQuotaProbeResult({ ok: true, adapterId: 'kimi-code-plan-cn', billingGuard: 'warn-hybrid', windows: r.windows }, 'en')
    assert.equal(zh.windows.length, 2)
    assert.equal(en.windows.length, 2)
    assert.match(zh.text, /滚动窗口.*每月额度/)
    assert.match(en.text, /Rolling.*Monthly/)
  }
  const live = await kimiAdapter.read({ variant: 'cn', now: T0, get: async () => ({ goods_version: 2, usages: { limit_5h: H5, limit_7d: { used_ratio: null, reset_time: null }, limit_month_total: MONTH } }) })
  assert.equal(live.state, 'measured')
})
