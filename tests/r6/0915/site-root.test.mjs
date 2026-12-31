import assert from 'node:assert/strict'
import test from 'node:test'
import { listSources, planAccount } from '../../../subscription/account-plan.ts'
import { planCustomAccount } from '../../../subscription/custom-account.ts'
import { filterAccountSources, inspectAddress, websitePreset } from '../../../subscription/setup-address.ts'

const create = baseURL => planCustomAccount({ name: 'My provider', baseURL, model: 'model-a', api: 'openai-completions' },
  { routes: [], names: [], refs: [] })
const homes = {
  'minimax.cn': ['minimax-m-plan-cn'], 'minimax.io': ['minimax-m-plan-global'],
  'stepfun.com': ['stepfun-step-plan-cn'], 'stepfun.ai': ['stepfun-step-plan-global'],
  'kimi.com': ['kimi-code-plan-cn', 'kimi-code-plan-global'], 'kimi.ai': ['kimi-code-plan-global'],
}
const old = baseURL => ({ displayName: 'Old site', baseURL, api: 'anthropic-messages', apiKeyEnv: 'OLD_API_KEY', models: [{ id: 'own-model' }] })
const sourcesOf = stored => listSources(Object.keys(stored).map(provider => ({ provider, displayName: provider, settingsNs: 'llm-pi-ai' })),
  stored, new Set(), { includeCatalog: true }).sources

test('a regional provider home page is a website with or without its www. or platform. prefix', () => {
  for (const [host, plans] of Object.entries(homes)) {
    for (const url of ['https://' + host, 'https://www.' + host, 'https://' + host.toUpperCase() + '/', 'https://' + host + ':443']) {
      assert.deepEqual(create(url), { error: 'address' }, url)
    }
    const { page, matches, choices } = inspectAddress('https://' + host)
    assert.equal(page, true, host)
    assert.deepEqual(matches, [], host)
    assert.deepEqual(choices.map(p => p.defaultProvider).sort(), plans, host)
    for (const q of [host, 'www.' + host, 'https://' + host]) {
      const found = filterAccountSources(sourcesOf({}), true, '', q)
      assert.deepEqual(found.matches.map(s => s.route).sort(), plans, q)
      assert.equal(found.byHost, true, q)
    }
  }
})

test('a gateway that only resembles a provider home page keeps its exact address', () => {
  for (const url of ['https://minimax.io/v1', 'https://kimi.com/coding/v1', 'https://stepfun.com:8443', 'https://gw.minimax.io/Tenant-A/v1',
    'https://minimax.io.example.com', 'https://my-minimax.io', 'https://kimi.com.cn', 'https://www.minimax.io.proxy.example/v1',
    'https://platform.example.com', 'https://www.example.com', 'https://gateway.example/minimax.io']) {
    assert.equal(create(url).plan?.baseURL, url, url)
    assert.equal(inspectAddress(url).page, false, url)
  }
})

test('an account already saved at a home page is only copied as it is, or replaced by an explicit choice', () => {
  for (const [host, plans] of Object.entries(homes)) {
    const stored = { 'custom-1': old('https://' + host) }, before = structuredClone(stored)
    const sources = sourcesOf(stored), saved = sources.find(s => s.route === 'custom-1')
    const copy = planAccount(saved, { name: 'Copy', route: 'custom-1-2' }, undefined)
    assert.equal(copy.baseURL, 'https://' + host)
    assert.equal(copy.api, 'anthropic-messages')
    assert.deepEqual(copy.profile.models, [{ id: 'own-model' }])
    assert.equal(copy.subscription, undefined)
    assert.equal(websitePreset(copy.baseURL, sources)?.defaultProvider,
      plans.length === 1 && sources.some(s => s.route === plans[0] && s.subscription) ? plans[0] : undefined, host)
    assert.deepEqual(stored, before)
  }
  const own = { 'custom-1': old('https://minimax.io/v1') }
  assert.equal(websitePreset('https://minimax.io/v1', sourcesOf(own)), undefined)
})
