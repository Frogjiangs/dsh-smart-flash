import test from 'node:test'
import assert from 'node:assert/strict'
import { CATALOG_PROFILES_0615 } from '../../../subscription/profiles/catalog-0615.mjs'
import { guideFor } from '../../../subscription/profiles/plan-guide.mjs'
import { customAccountAddress, planCustomAccount } from '../../../subscription/custom-account.ts'
import { inspectAddress } from '../../../subscription/setup-address.ts'

const request = baseURL => planCustomAccount({
  name: 'My provider', baseURL, model: 'model-a', api: 'openai-completions',
}, { routes: [], names: [], refs: [] })

test('catalog links can suggest their own plans but never become new chat endpoints', () => {
  const pages = new Map()
  for (const p of CATALOG_PROFILES_0615) {
    const guide = guideFor(p.id)
    if (!guide) continue
    const links = guide.links.map(l => l.href)
    if (p.keyPage) links.push('https://' + p.keyPage)
    for (const link of links) {
      const url = new URL(link).href
      if (!pages.has(url)) pages.set(url, new Set())
      pages.get(url).add(p.id)
    }
  }
  assert(pages.size > 80)
  for (const [url, ids] of pages) {
    const { matches, choices, payg } = inspectAddress(url)
    assert.deepEqual(new Set(choices.map(p => p.id)), ids, url)
    assert.deepEqual(matches, [], url)
    assert.equal(payg, false, url)
    assert.equal(customAccountAddress(url), undefined, url)
    assert.deepEqual(request(url), { error: 'address' }, url)
  }
})

test('a page on the same domain as a valid API cannot turn into a saved API address', () => {
  for (const url of ['https://OLLAMA.com/settings/keys/', 'https://ollama.com/', 'https://opencode.ai/console',
    'https://console.volcengine.com/ark', 'https://www.opencode.ai/', 'https://opencode.ai/docs/console/api/']) {
    assert.deepEqual(request(url), { error: 'address' }, url)
    assert.equal(inspectAddress(url).page, true, url)
  }
  for (const url of ['https://ollama.com/v1', 'https://ollama.com/alternate/v42',
    'https://ollama.com:8443/settings/keys', 'https://ollama.com.example.test/settings/keys',
    'https://gateway.example/console', 'https://opencode.ai/inference/go/openai/v1']) {
    assert.equal(request(url).plan?.baseURL, url, url)
    assert.equal(inspectAddress(url).page, false, url)
  }
})

test('the guide index never overrides an exact model endpoint or billing notice', () => {
  for (const p of CATALOG_PROFILES_0615) {
    for (const url of p.exactBases) {
      const result = inspectAddress(url)
      assert.equal(result.page, false, url)
      assert(result.matches.includes(p), url)
    }
  }
  assert.equal(inspectAddress('https://api.stepfun.ai/v1').payg, true)
})
