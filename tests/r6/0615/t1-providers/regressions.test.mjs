import assert from 'node:assert/strict'
import test from 'node:test'
import * as catalog from '../../../../subscription/profiles/catalog-0615.mjs'
import * as registry from '../../../../subscription/quota-adapters/registry.mjs'
import { parseGoUsage } from '../../../../subscription/quota-adapters/go.mjs'
import { parseOllamaBalance } from '../../../../subscription/quota-adapters/ollama.mjs'
import { createCommandCodeAdapter, parseCommandCode, parseCommandPlan } from '../../../../subscription/quota-adapters/command-code.mjs'
import { parseSyntheticQuotas } from '../../../../subscription/quota-adapters/synthetic.mjs'
import { parseDeepSeekBalance } from '../../../../subscription/quota-adapters/deepseek.mjs'

import { createQuotaGet } from '../../../../subscription/quota-adapters/http.mjs'
const now = Date.UTC(2027, 0, 1)
const future = '2027-01-02T00:00:00.000Z'
const binding = p => ({ providerId: p.defaultProvider, baseURL: p.exactBases[0], api: p.api, model: p.supportedModelIds[0] })
const command = (credits, subscriptions = [], summary = {}) => registry.dispatchQuotaRead('command-code', {
  now, variant: 'default', get: async op => ({ credits: { credits }, subscriptions, summary })[op],
})

test('P0-1 discovery cannot prove spend isolation', () => {
  const expected = { 'official-only': 'official-balance', 'hard-stop': 'subscription',
    'requires-proof': 'unverified', mixed: 'mixed' }
  assert.equal(catalog.resolveProfileBinding(binding(catalog.getCatalogProfile('nanogpt'))).classification, 'unverified')
  for (const profile of catalog.CATALOG_PROFILES_0615) {
    const result = catalog.resolveProfileBinding(binding(profile))
    assert.equal(result.ok, true, profile.id)
    assert.equal(result.classification, expected[profile.billingBoundary], profile.id)
  }
})

test('P0-2 bare Qwen stays opt-in and all Alibaba plans warn on custom IDs too', () => {
  for (const id of ['qwen-token-plan', 'qwen-token-plan-cn']) {
    const r = catalog.resolveProfileBinding({ providerId: id })
    assert.deepEqual([r.bare, r.profile.enrollment, r.classification], [true, 'opt-in', 'unverified'])
  }
  for (const id of ['qwen-token-plan', 'qwen-token-plan-cn', 'qwen-bailian-token-global',
    'qwen-bailian-token-cn', 'bailian-coding-global', 'bailian-coding-cn']) {
    const p = catalog.getCatalogProfile(id)
    assert.equal(p.enrollment, 'opt-in')
    assert.equal(p.billingBoundary, 'requires-proof')
    assert.equal(p.supportsDeveloperRole, false)
    // Coding Plan stops at its limit and sells no add-on packs, but it is limited to interactive tools.
    assert.equal(p.overageWarning, id.startsWith('qwen-') ? 'paid-addon-packs-auto-deducted' : 'interactive-coding-tools-only')
    const exact = catalog.resolveProfileBinding({ ...binding(p), token: 'sk-sp-test' })
    assert.equal(exact.classification, 'unverified')
    const custom = catalog.resolveProfileBinding({ ...binding(p), providerId: 'my-personal-qwen', token: 'sk-sp-test' })
    // Shared Token Plan URLs default to Personal (4-tier mixed + consent), while Coding Plan stays unverified.
    assert.equal(custom.classification, id.startsWith('qwen-') ? 'mixed' : 'unverified')
    assert.ok(custom.profile.overageWarning)
  }
})

test('P1-6 empty or unusable credits without windows are schema errors', async () => {
  for (const credits of [{}, { freeCredits: false, monthlyCredits: [] }, { monthlyAllowance: 10 }]) {
    assert.equal(parseCommandCode({ credits }, [], {}, now), undefined)
    assert.equal((await command(credits)).state, 'schema')
  }
})

test('P1-6 free credits, mixed top-ups and inferred allowances cannot prove a subscription', async () => {
  for (const credits of [{ freeCredits: 5 }, { freeCredits: 5, purchasedCredits: 50 },
    { freeCredits: 5, payAsYouGoCredits: 50 }, { monthlyCredits: 5 }]) {
    assert.equal(parseCommandCode({ credits }, [], { totalCost: 8 }, now).eligible, false)
    const r = await command(credits, [], { totalCost: 8 })
    assert.deepEqual([r.state, r.reason], ['partial', 'SUBSCRIPTION_UNPROVEN'])
  }
  const active = [{ status: 'active', currentPeriodEnd: future }]
  assert.equal((await command({ monthlyCredits: 5 }, active, { totalCost: 8 })).state, 'measured')
  assert.equal((await command({ monthlyCredits: 5, freeCredits: 2, purchasedCredits: 50 }, active)).state, 'partial')
})

test('P1-6 grace abort reaches both transports and blocks unconfirmed paid accounts', async () => {
  const aborted = []
  const get = createQuotaGet({
    adapterId: 'command-code', variant: 'default', token: 'fixture', baseURL: 'https://api.commandcode.ai/provider/v1',
  }, {
    lookup: async () => [{ address: '8.8.8.8' }],
    transport: ({ path, signal }) => {
      if (path.endsWith('/credits')) return { status: 200, body: [Buffer.from('{"credits":{"monthlyCredits":5,"purchasedCredits":12}}')] }
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted.push(path)
        reject(signal.reason)
      }, { once: true }))
    },
  })
  const result = await createCommandCodeAdapter(10).read({ variant: 'default', now, get })
  assert.deepEqual(aborted.sort(), ['/alpha/billing/subscriptions', '/alpha/usage/summary'])
  assert.deepEqual([result.state, result.reason], ['forbidden', 'BILLING_DENIED'])
})

test('P1-6 caller cancellation stops both optional reads', async () => {
  const controller = new AbortController()
  const signals = []
  const result = await createCommandCodeAdapter().read({
    now, variant: 'default', signal: controller.signal,
    get: async (op, signal) => {
      if (op === 'credits') return { credits: { monthlyCredits: 5 } }
      signals.push(signal)
      if (signals.length === 2) controller.abort()
      return []
    },
  })
  assert.equal(result.reason, 'CANCELLED')
  assert.deepEqual(signals.map(s => s?.aborted), [true, true])
})

test('P1-7 Tier B credentials checked before unmetered dispatch', async () => {
  for (const profile of catalog.CATALOG_PROFILES_0615.filter(p => p.tier === 'B')) {
    const prefix = { 'bearer-sk-sp': 'sk-sp-', 'bearer-sk-tp': 'sk-tp-', 'bearer-sk-ss-v1': 'sk-ss-v1-', 'bearer-tp': 'tp-', 'bearer-ark': '', bearer: '' }[profile.credentialKind]
    assert.notEqual(prefix, undefined, profile.id)
    const valid = prefix + 'fixture'
    for (const token of [undefined, null, prefix, 'bad key', valid + '\n', ...(prefix ? ['payg-key'] : [])]) {
      const result = catalog.resolveProfileBinding({ ...binding(profile), token })
      assert.deepEqual([result.ok, result.reason], [false, 'AUTH_INVALID'], profile.id)
      const read = await registry.dispatchQuotaRead('none', { now, profile, token })
      assert.deepEqual([read.state, read.reason], ['auth', 'AUTH_INVALID'])
    }
    assert.equal(catalog.isValidCredentialForKind(profile.credentialKind, valid), true)
    assert.equal(catalog.resolveProfileBinding({ ...binding(profile), token: valid }).ok, true)
    assert.equal((await registry.dispatchQuotaRead('none', { now, profile, token: valid })).state, 'unmetered')
  }
  assert.equal(catalog.resolveProfileBinding({ providerId: 'qwen-token-plan', token: 'sk-ordinary' }).reason, 'AUTH_INVALID')
})

test('P1-7 invalid prefix and HTTP 401 project to the Bridge auth reason', async () => {
  let calls = 0
  for (const token of ['wrong', 'tp-fixture']) {
    const get = createQuotaGet({
      adapterId: 'mimo', variant: 'cn-personal', baseURL: 'https://token-plan-cn.xiaomimimo.com/v1', token,
    }, {
      lookup: async () => { calls++; return [{ address: '8.8.8.8' }] },
      transport: () => ({ status: 401 }),
    })
    const read = await registry.dispatchQuotaRead('mimo', { variant: 'cn-personal', now, get })
    assert.equal(registry.readingToMeterReasonCode(read), 'AUTH_INVALID')
    assert.equal(calls, token === 'wrong' ? 0 : 1)
  }
  assert.equal(registry.readingToMeterReasonCode({ state: 'rate' }), undefined)
})

const badDates = ['2028', '0', '2027-02-29T00:00:00Z', '2028-03-01T00:00:00', '2028-03-01']
test('P2-2 Go requires valid zoned ISO resets on every window', () => {
  for (const resetsAt of badDates) {
    const w = { percent: 10, status: 'ok', resetsAt }
    assert.equal(parseGoUsage({ usage: { rolling: w, weekly: w, monthly: w } }, now), undefined, resetsAt)
  }
})

test('P2-2 optional resets omit invalid values and preserve exhausted windows', () => {
  for (const resetAt of [...badDates, 0, 1_800_000_000.5, Number.MAX_SAFE_INTEGER]) {
    const usd = parseOllamaBalance({ included: { balance_usd: 2, period: { until: resetAt } } }, { now })
    const empty = parseOllamaBalance({ included: { session: { remaining_percent: 0, resets_at: resetAt } } }, { now })
    const cmd = parseCommandCode({ windowLimits: { weekly: { cap: 2, used: 2, resetAt } } }, [], {}, now)
    const syn = parseSyntheticQuotas({ planWeeklyLimit: { percentRemaining: 0, nextRegenAt: resetAt } }, now)
    for (const parsed of [empty, cmd, syn]) {
      assert.equal(parsed.eligible, false)
      assert.equal('resetsAt' in parsed.windows[0], false, String(resetAt))
    }
    assert.equal('resetsAt' in usd, false)
    assert.equal(parseCommandPlan([{ status: 'active', currentPeriodEnd: resetAt }], now).end, undefined)
  }
  for (const time of ['2027-01-02T01:00:00+01:00', now + 86400000, (now + 86400000) / 1000]) {
    assert.equal(parseCommandPlan([{ status: 'active', currentPeriodEnd: time }], now).end, future)
  }
})

test('P2-3 DeepSeek accepts only numbers and nonempty numeric strings', () => {
  for (const total_balance of [true, false, [], [9], {}, null, ' ']) {
    const result = parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: 'USD', total_balance }] })
    assert.deepEqual(result, { eligible: true, quotaUnknown: true })
  }
  const result = parseDeepSeekBalance({ is_available: true, balance_infos: [
    { currency: 'CNY', total_balance: 0 }, { currency: 'USD', total_balance: '1.25' },
  ] })
  assert.deepEqual(result, { eligible: true, balanceCny: 0, balanceUsd: 1.25 })
})

test('P2-4 catalog rejects dot segments and control bytes before URL normalization', () => {
  for (const path of ['/./v1', '/v1/.', '/v1\u0001', '/v1\u007f']) {
    assert.equal(catalog.normalizeExactBase('https://ollama.com' + path), undefined)
  }
})
