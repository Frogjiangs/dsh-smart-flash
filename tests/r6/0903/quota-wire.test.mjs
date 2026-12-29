import assert from 'node:assert/strict'
import test from 'node:test'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { runQuotaReadProbe } from '../../../subscription/quota-probe.mjs'
import { formatQuotaProbeResult } from '../../../subscription/probe-format-i18n.mjs'
import { createQuotaGet } from '../../../subscription/quota-adapters/http.mjs'
import { getCatalogProfile, resolveProfileBinding } from '../../../subscription/profiles/catalog-0615.mjs'
import { gatewayProduct, gatewayQuota, modelLimits } from '../../../subscription/profiles/gateway-policy.ts'
import { matchPlanQuotaRest } from '../../../subscription/retry-hint.ts'
import { bindAuthorization, confirmSubscription } from '../../../subscription/native.mjs'

const zen = 'zenmux-builder', global = 'stepfun-step-plan-global'
const inference = 'sk-ss-v1-test-only', management = 'sk-mg-v1-test-only'
const now = Date.UTC(2027, 0, 2), end = new Date(now + 3600000).toISOString()
const flow = { usage_percentage: 0.25, remaining_flows: 75, max_flows: 100, resets_at: end }
const detail = { data: { account_status: 'healthy', plan: { tier: 'max', expires_at: end },
  quota_5_hour: flow, quota_7_day: { ...flow, usage_percentage: 0, remaining_flows: 100, resets_at: null } } }
const noSecrets = data => assert.doesNotMatch(JSON.stringify(data), /sk-(?:ss|mg)-v1-test-only/)
const calls = []
const fetchImpl = async (url, init) => {
  calls.push([url, init.method, init.headers.authorization])
  return Response.json(detail)
}

test('ZenMux probe accepts only the management slot and reports both Flow windows without proof', async () => {
  for (const apiKey of [inference, 'sk-ai-v1-payg', 'sk-mg-v1-', management + '\n']) {
    const r = await runQuotaReadProbe({ adapterId: zen, apiKey, now, fetchImpl })
    assert.equal(r.reasonCode, 'AUTH_INVALID')
    noSecrets(r)
  }
  const absent = await runQuotaReadProbe({ adapterId: zen, now, fetchImpl })
  assert.match(formatQuotaProbeResult(absent, 'zh').text, /未配置管理密钥（可选）/)
  assert.equal(calls.length, 0)
  const r = await runQuotaReadProbe({ adapterId: zen, apiKey: management, now, fetchImpl })
  assert.deepEqual(calls.splice(0), [['https://zenmux.ai/api/v1/management/subscription/detail', 'GET', 'Bearer ' + management]])
  assert.deepEqual([r.ok, r.proof, r.billingGuard], [true, undefined, 'warn-hybrid'])
  assert.deepEqual(r.windows.map(w => [w.key, w.percent]), [['rolling', 25], ['weekly', 0]])
  assert.match(formatQuotaProbeResult(r, 'zh').text, /5 小时.*Flows.*7 天/)
  noSecrets(r)
  const product = gatewayProduct(zen), meter = { checkedAt: now, eligible: true, windows: r.windows }
  assert.equal(gatewayQuota(product, meter, true, now), true)
  assert.equal(gatewayQuota(product, meter, false, now), false)
  assert.equal(gatewayQuota(product, { ...meter, windows: r.windows.slice(1) }, true, now), false)
})

test('CLI selects an independent management environment variable, honors --key-env and hides errors', async () => {
  const probe = options => runQuotaReadProbe({ ...options, now, fetchImpl })
  const env = { SMART_FLASH_API_KEY: inference, ZENMUX_MANAGEMENT_KEY: management, OTHER: management }
  for (const args of [['zenmux'], [zen, '--key-env', 'OTHER']]) {
    const result = await runCli(['probe', ...args], { env, runQuotaReadProbe: probe })
    assert.equal(result.ok, true)
    assert.equal(calls.pop()[2], 'Bearer ' + management)
    noSecrets(result)
  }
  const wrong = await runCli(['probe', zen, '--key-env', 'SMART_FLASH_API_KEY'], { env, runQuotaReadProbe: probe })
  assert.equal(wrong.ok, false)
  assert.equal(calls.length, 0)
  const failed = await runQuotaReadProbe({ adapterId: zen, apiKey: management, now,
    fetchImpl: async () => { throw Error(inference + management) } })
  noSecrets([failed, wrong])
})

test('an explicit missing management key variable is a CLI error, unlike optional default lookup', async () => {
  const env = { ZENMUX_MANAGEMENT_KEY: management, SMART_FLASH_API_KEY: inference }
  let calls = 0
  const runQuotaReadProbe = async () => { calls++; throw Error('unexpected read') }
  for (const lang of ['en', 'zh']) {
    const result = await runCli(['probe', 'zenmux', '--key-env', 'MISSING_KEY', '--lang', lang], { env, runQuotaReadProbe })
    assert.equal(result.error, 'key')
    assert.match(result.text, lang === 'zh' ? /环境变量/ : /environment variable/)
    noSecrets(result)
  }
  assert.equal(calls, 0)
  const optional = await runCli(['probe', 'zenmux', '--lang', 'zh'], { env: {} })
  assert.match(optional.text, /未配置管理密钥（可选）/)
})

test('HTTP operation allowlist rejects crossed keys and the PAYG base before lookup', async () => {
  const headers = new Headers()
  assert.equal(bindAuthorization(headers, management), false)
  assert.equal(headers.has('authorization'), false)
  let count = 0
  for (const [adapterId, variant, baseURL, token, operation] of [
    ['zenmux', 'default', 'https://zenmux.ai/api/v1', inference, 'detail'],
    ['stepfun-account', 'global', 'https://api.stepfun.ai/v1', 'test-key', 'accounts'],
    ['stepfun-account', 'global', 'https://api.stepfun.ai/step_plan/v1', management, 'accounts'],
    ['stepfun-account', 'global', 'https://api.stepfun.ai/step_plan/v1', inference, 'accounts'],
  ]) {
    const get = createQuotaGet({ adapterId, variant, baseURL, token }, { lookup: async () => { count++ } })
    await assert.rejects(get(operation))
  }
  assert.equal(count, 0)
})

test('StepFun Global serves only the plan base and checks prepaid separately from remaining quota', async () => {
  const p = getCatalogProfile(global)
  assert.equal(gatewayProduct(global), p)
  assert.equal(p.overageConsent, 'stepfun-global-unmetered')
  assert.equal(p.dailyModelCapRest, true)
  assert.equal(matchPlanQuotaRest(p, p.flash1214Ids[0], { status: 400, message: 'monthly quota exhausted' }, now)?.ofModel, true)
  assert.equal(matchPlanQuotaRest(p, 'step-5', { status: 400, message: 'monthly quota exhausted' }, now), undefined)
  assert.deepEqual(p.supportedModelIds, getCatalogProfile('stepfun-step-plan-cn').supportedModelIds)
  assert.equal(modelLimits(p, {}, { model: 'step-5', maxTokens: 384000 }).maxOutputTokens, 65536)
  assert.equal(resolveProfileBinding({ providerId: global, baseURL: 'https://api.stepfun.ai/v1', model: 'step-5' }).ok, false)
  for (const [status, type, pass] of [[200, 'prepaid', true], [200, 'postpaid', false], [200, undefined, false], [503, 'prepaid', false]]) {
    const requests = []
    const result = await runQuotaReadProbe({ adapterId: global, apiKey: 'test-key', now, fetchImpl: async (url, init) => {
      requests.push([url, init.method])
      return Response.json({ object: 'account', type }, { status })
    } })
    assert.deepEqual(requests, [['https://api.stepfun.ai/v1/accounts', 'GET']])
    assert.equal(result.ok, pass)
    assert.equal(result.proof, undefined)
    assert.equal(result.billingGuard, 'warn-hybrid')
    assert.deepEqual(result.windows, [])
  }
  const m = { eligible: true, quotaUnknown: true, checkedAt: now }
  assert.equal(gatewayQuota(p, m, true, now), false)
  assert.equal(gatewayQuota(p, { ...m, prepaid: true }, true, now), true)
  assert.equal(gatewayQuota(p, { ...m, prepaid: true }, false, now), false)
  assert.equal(gatewayQuota(p, { ...m, prepaid: true }, true, now + 120001), false)
})

test('standalone chat confirmation cannot bypass per-account consent', async () => {
  const p = getCatalogProfile(zen), profile = { api: p.api, apiKeyEnv: 'K', baseURL: p.exactBases[0], models: [{ id: p.flash1214Ids[0] }] }
  let prepared = false
  await assert.rejects(confirmSubscription({ credentials: { resolve: async ref => ref === 'K' ? { value: inference } : undefined },
    llm: { prepareCall() { prepared = true } } }, profile, zen, p.defaultProvider, {}, true), /SUBSCRIPTION_UNPROVEN/)
  assert.equal(prepared, false)
})
