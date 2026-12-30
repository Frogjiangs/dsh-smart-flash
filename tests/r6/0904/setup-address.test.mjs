import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CATALOG_SUBSCRIPTION_PLANS as plans } from '../../../subscription/profiles/builtin.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { inspectAddress } from '../../../subscription/setup-address.ts'

test('every setup plan is suggested for each of its exact addresses, including legacy IDs and regional endpoints', () => {
  for (const plan of plans) {
    const product = getCatalogProfile(plan.route)
    assert.equal(plan.provider, product.defaultProvider)
    for (const url of product.exactBases) {
      const { choices, payg, shared } = inspectAddress(' ' + url + '/ ')
      assert.deepEqual(choices.map(p => p.id), [product.id], url)
      assert.equal(payg, false, url)
      assert.equal(shared, ['bailian-personal-plan', 'tencent-personal-plan'].includes(product.overageConsent), url)
    }
  }
})

test('unlisted paths can point to presets on the same origin but cannot borrow a plan or its key rules', () => {
  for (const plan of plans) {
    const product = getCatalogProfile(plan.route)
    const { origin } = new URL(plan.baseURL)
    const { matches, choices, shared, payg } = inspectAddress(origin + '/another/path')
    assert.deepEqual(matches, [])
    assert.ok(choices.includes(product))
    assert.ok(choices.every(p => p.exactBases.some(base => new URL(base).origin === origin)))
    assert.equal(shared, false)
    assert.equal(payg, false)
  }
})

test('keeps known metered addresses separate from both verified plans and unknown URLs', () => {
  for (const url of ['https://api.deepseek.com', 'https://api.deepseek.com/v1', 'https://api.stepfun.ai/v1',
    'https://api-us.minimax.io/v1', 'https://api.moonshot.cn/v1', 'https://api.z.ai/api/paas/v4',
    'https://tokenhub.tencentmaas.com/v1', 'https://ark.cn-beijing.volces.com/api/v3', 'https://qianfan.baidubce.com/v2']) {
    const r = inspectAddress(url)
    assert.ok(r.payg, url)
    assert.ok(r.choices.every(p => !p.exactBases.includes(url)))
  }
  for (const url of ['https://api.stepfun.ai/step_plan', 'https://example.org/v1', 'https://tokenhub-intl.tencentmaas.com/plan/v3']) {
    assert.equal(inspectAddress(url).payg, false)
  }
})

test('never points a mistyped, private or modified endpoint at a catalog account', () => {
  for (const url of ['', 'http://ollama.com/v1', 'https://ollama.com:8080/v1', 'https://ollama.com/v1?key=x',
    'https://ollama.com/v1#x', 'https://api.stepfun.com/../v1', 'https://myhost@ollama.com/v1',
    'https://ollama.com.evil.example/v1', 'https://offsite.example/https://ollama.com/v1',
    'https://ollama.com/%2fv1', 'https://ollama.com./v1', 'https://proxy.example/v1/ollama.com']) {
    const r = inspectAddress(url)
    assert.deepEqual(r.choices, [], url)
    assert.deepEqual(r.matches, [])
    assert.equal(r.payg, false)
  }
})
