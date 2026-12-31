import assert from 'node:assert/strict'
import test from 'node:test'
import { keyProblem, keyRefOf, settingsOps } from '../../../subscription/account-plan.ts'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { CUSTOM_ACCOUNT_APIS, planCustomAccount } from '../../../subscription/custom-account.ts'
import { CATALOG_PROFILES_0615 } from '../../../subscription/profiles/catalog-0615.mjs'

const draft = Object.freeze({
  name: '工作室 2', baseURL: 'https://gateway.example:8443/Tenant-A/v1',
  api: 'openai-completions', model: 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214:thinking',
})
const empty = Object.freeze({ routes: [], names: [], refs: [] })
const make = (changes = {}, taken = {}) => planCustomAccount({ ...draft, ...changes }, { ...empty, ...taken })
const reject = (changes, error) => assert.deepEqual(make(changes), { error })

test('all four DSH protocols keep a single exact model and only set the new provider', () => {
  assert.deepEqual(CUSTOM_ACCOUNT_APIS, [
    'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai',
  ])
  for (const api of CUSTOM_ACCOUNT_APIS) {
    const { plan } = make({ api, route: 'deepseek', ref: 'OTHER_API_KEY', subscription: 'go', apiKeyEnv: 'OTHER_API_KEY' })
    assert.match(plan.route, /^[a-z][a-z0-9-]{0,63}$/)
    assert.notEqual(plan.route, 'deepseek')
    assert.equal(plan.ref, keyRefOf(plan.route))
    assert.notEqual(plan.ref, 'OTHER_API_KEY')
    const profile = { displayName: draft.name, api, baseURL: draft.baseURL, apiKeyEnv: plan.ref, models: [{ id: draft.model }] }
    assert.deepEqual(plan, { route: plan.route, ref: plan.ref, displayName: draft.name, api, baseURL: draft.baseURL, dropped: [], profile })
    assert.deepEqual(settingsOps(plan), [{ op: 'set', path: ['providers', plan.route], value: profile }])
  }
  for (const api of ['', 'openai', 'auto', 'constructor']) reject({ api }, 'protocol')
})

test('a custom route with a Flash model gives no authority to use an unlisted paid endpoint', () => {
  const { plan } = make({ model: 'deepseek-v4.1-flash-1214' })
  const providers = { [plan.route]: plan.profile }
  const [row] = discoverChannels(providers, createChannelRegistry(() => providers))
  assert.equal(row.status, 'excluded')
  assert.equal(row.enabled, false)
})

test('route and credential allocation respects aliases, explicit refs and repeated planning', () => {
  const { plan: first } = planCustomAccount(draft, empty)
  const alias = first.route.toUpperCase().replaceAll('-', '._')
  const { plan: second } = make({}, { routes: [alias] })
  assert.notEqual(second.ref, first.ref)
  const taken = { routes: [first.route.toUpperCase()], refs: [second.ref.toLowerCase().replaceAll('_', '__')] }
  const { plan } = make({}, taken)
  assert.notEqual(plan.ref, first.ref)
  assert.notEqual(plan.ref, second.ref)
  assert.deepEqual(make({}, taken), { plan })
  assert.notEqual(make({}, { refs: [first.ref.toLowerCase()] }).plan.ref, first.ref)
  assert.deepEqual(make({ name: ' Team one ' }, { names: ['Ｔｅａｍ ONE'] }), { error: 'duplicate' })
  const routes = Array.from({ length: 999 }, (_, i) => 'custom-' + (i + 1))
  assert.deepEqual(make({}, { routes }), { error: 'occupied' })
})

test('names, models and errors keep credentials out of ordinary settings', () => {
  for (const text of ['', '  ', 'a\u0000b', 'x\u200by', 'sk-test', 'Bearer test-only', 'team sk-test-only',
    'tp-test-only', 'token=demo', 'https://gateway.example', 'ghp_testonly', 'ABC1234567890abcdef123456']) {
    reject({ name: text }, 'name')
    reject({ model: text }, 'model')
  }
  reject({ name: '账'.repeat(41) }, 'name')
  for (const model of ['two words', 'vendor/sk-test-only', 'org/../model', 'org/model?key=test', 'a#x', 'a\\b']) {
    reject({ model }, 'model')
  }
})

test('keep ordinary multi-segment paths, escaped text, model namespaces, case and suffixes', () => {
  const baseURL = 'https://api.example:9443/token-plan/Deployment-A/Engineering%20West/compatible-mode/v1'
  for (const model of ['Qwen/Qwen3-Coder-480B-A35B-Instruct', 'org/Model-v2+fast:latest', '~vendor/model@20261001', 'ep-20260401-abcde']) {
    const { plan } = make({ name: '  研发组  ', baseURL, model })
    assert.equal(plan.displayName, '研发组')
    assert.equal(plan.baseURL, baseURL)
    assert.deepEqual(plan.profile.models, [{ id: model }])
  }
})

test('token paths do not put opaque credentials in a provider address', () => {
  const token = '0123456789abcdef'.repeat(2)
  for (const suffix of [`token/${token}/v1`, `ToKeN/${'a'.repeat(32)}`, `to%6ben%2F${token}/api`,
    ...['key/', 'keys/', 'secret/', 'auth/', 'api-token/', 'auth-token/', 'Auth_Token/', 'bearer/',
      'token//', 'token/./', 'token/%2E/'].map(p => p + token + '/v1')]) {
    reject({ baseURL: draft.baseURL + '/' + suffix }, 'address')
  }
  for (const suffix of ['token/v1', 'token/usage/v1', 'key/v1', 'auth/standard/v1',
    'token-plan/Engineering-West/v1', 'keys/public/v1', 'bearer/v1', 'auth-token/info/v1', 'tenant/' + token + '/v1']) {
    const baseURL = draft.baseURL + '/' + suffix
    assert.equal(make({ baseURL }).plan?.baseURL, baseURL)
  }
})

test('reject unsafe destinations and credentials, including encoded path content', () => {
  for (const baseURL of ['', 'http://api.example/v1', 'https://localhost/v1', 'https://127.1/v1',
    'https://[::ffff:10.0.0.1]/v1', 'https://169.254.169.254/v1', 'https://metadata.google.internal/v1',
    'https://api.deepseek.com/v1', 'https://api.deepseek.com.fake.example/v1', 'https://api.example:0/v1',
    'https://user:pass@api.example/v1', 'https://@api.example/v1', 'https://sk-test-only.example/v1',
    ...['?a=b', '#fragment', '?', '#', '/%2e%2e/admin', '/sk-test-only', '/%73k%2Dtest-only', '/tp-test-only',
      '/api_key=demo', '/api-key/demo', '/access_token/demo', '/token%3Ddemo', '/%3Fkey%3Ddemo', '/%00', '/%zz'].map(path => draft.baseURL + path)]) {
    reject({ baseURL }, 'address')
  }
})

test('catalog models round-trip verbatim without attaching credentials to an ambiguous product', () => {
  for (const product of CATALOG_PROFILES_0615) {
    if (product.billingBoundary === 'official-only') continue
    for (const baseURL of product.exactBases) {
      const shared = CATALOG_PROFILES_0615.some(p => p !== product && p.exactBases.includes(baseURL))
      for (const model of product.supportedModelIds) {
        const { plan } = make({ baseURL, model })
        assert.equal(plan.profile.models[0].id, model)
        assert.equal(plan.subscription, undefined)
        if (shared) assert.equal(plan.keyPlan, undefined)
        else if (product.credentialKind.startsWith('bearer-')) assert.equal(plan.keyPlan, product.id)
      }
    }
  }
})

test('an exact single-owner endpoint retains key policy without granting a subscription or replacing the model', () => {
  for (const [baseURL, keyPlan, wrong] of [
    ['https://ZENMUX.ai:443/api/v1/', 'zenmux-builder', 'sk-mg-v1-test-only'],
    ['https://token-plan-cn.xiaomimimo.com/v1', 'mimo-cn-personal', 'ttp-test-only'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'bailian-coding-cn', 'sk-test-only'],
  ]) {
    const { plan } = make({ baseURL, model: 'vendor/Unlisted-M1' })
    assert.equal(plan.keyPlan, keyPlan)
    assert.ok(keyProblem(wrong, plan.keyPlan))
    assert.equal(plan.subscription, undefined)
    assert.deepEqual(plan.profile.models, [{ id: 'vendor/Unlisted-M1' }])
  }
  for (const baseURL of ['https://zenmux.ai:8443/api/v1', 'https://zenmux.ai/api/v2']) {
    assert.equal(make({ baseURL }).plan.keyPlan, undefined)
  }
})

test('a shared Bailian address never silently selects the first plan or its protocol overrides', () => {
  const baseURL = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'
  for (const api of CUSTOM_ACCOUNT_APIS) {
    const { plan } = make({ baseURL, api, model: 'deepseek-v4.1-flash-1214' })
    assert.equal(plan.keyPlan, undefined)
    assert.equal(plan.subscription, undefined)
    assert.equal(plan.profile.api, api)
    assert.equal(plan.profile.baseURL, baseURL)
    assert.deepEqual(plan.profile.models, [{ id: 'deepseek-v4.1-flash-1214' }])
  }
})
