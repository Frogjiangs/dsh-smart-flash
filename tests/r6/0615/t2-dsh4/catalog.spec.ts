import assert from 'node:assert/strict'
import { test } from 'vitest'
import { catalogOf, completionOps, copyChatCatalog, planAccount } from '../../../../subscription/accounts.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { LiveFlashAdapter, lineEffort, lineLevels } from '../../../../subscription/flash-model.ts'

const flash = 'deepseek-v4.1-flash-1214'
const efforts = { low: 'low', high: 'high', max: 'max' }
const team = {
  id: flash, type: 'chat', api: 'openai-completions', contextWindow: 1_000_000, maxTokens: 384_000,
  reasoning: true, thinkingLevelMap: efforts, input: ['text', 'image'],
  compat: { thinkingFormat: 'deepseek', supportsStore: false, unknown: true },
}

// The local 0.3 harness embeds pi-ai 1.9. Exercise the 1.11 provider rows independently of the installed version.
for (const [provider, domain] of [['qwen-token-plan', 'qwencloudapi.com'], ['qwen-token-plan-cn', 'qianwenaiapi.com']]) {
  test(provider + ' retains the team catalog and does not synthesize a 1214 model for individual rows', () => {
    const baseUrl = 'https://token-plan.maas.' + domain + '/compatible-mode/v1'
    const catalog = copyChatCatalog([{ ...team, baseUrl }])
    const result = planAccount({ route: provider, displayName: provider, profile: {} }, { name: 'Copy', route: provider + '-copy' }, catalog)
    assert.equal(result.baseURL, baseUrl)
    assert.deepEqual(result.profile.models, [{
      id: flash, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text', 'image'],
      reasoningEfforts: { off: null, ...efforts }, compat: { thinkingFormat: 'deepseek', supportsStore: false },
    }])
    const individual = copyChatCatalog([{ id: 'deepseek-v4.1-flash', api: team.api, baseUrl }])
    assert.equal(individual.some(model => model.id === flash), false)
    assert.deepEqual(completionOps('individual', { models: [{ id: flash }] }, individual), [])
  })
}

test('pi-ai explicitly unsupported off stays absent and wire-specific off is retained', () => {
  const catalog = copyChatCatalog([
    { ...team, thinkingLevelMap: { ...efforts, off: null } },
    { ...team, thinkingLevelMap: { ...efforts, off: 'none' } },
    { ...team, thinkingLevelMap: { ...efforts, off: undefined } },
    { ...team, reasoning: false },
  ])
  assert.deepEqual(catalog.map(row => row.reasoningEfforts), [efforts, { ...efforts, off: 'none' }, { off: null, ...efforts }, undefined])
})

test('Google compat is copied to missing fields only, including false, without inherited keys', () => {
  for (const api of ['google-generative-ai', 'google-vertex']) {
    const compat = Object.assign(Object.create({ supportsStrictMode: true }), {
      thinkingConfig: { budget: 128 }, requiresToolCallId: false, privateField: 'ignored',
    })
    const catalog = copyChatCatalog([{ id: 'g', api, compat }])
    const expected = { thinkingConfig: { budget: 128 }, requiresToolCallId: false }
    assert.deepEqual(catalog[0].compat, expected)
    assert.deepEqual(completionOps('second', { api, models: [{ id: 'g' }, { id: 'g', compat: { requiresToolCallId: true } }] }, catalog),
      [{ op: 'set', path: ['providers', 'second', 'models', '0', 'compat'], value: expected }])
  }
  for (const api of ['constructor', 'toString', '__proto__']) {
    assert.equal(copyChatCatalog([{ id: 'g', api, compat: { supportsStrictMode: true } }])[0].compat, undefined)
  }
})

test('the installed table handles missing providers and inherited keys without returning a catalog', async () => {
  for (const provider of ['missing-test-only-provider', '__proto__', 'toString', 'constructor']) {
    assert.equal(await catalogOf(provider), undefined)
  }
})

test('only chat rows may enter the catalog, menu or resolved model list', async () => {
  const rows = [
    { id: 'legacy' }, { id: 'chat', type: 'chat' }, { id: 'image', type: 'image' },
    { id: 'classifier', type: 'classifier' }, { id: 'embedding', type: 'embedding' }, { id: ' ' },
  ]
  assert.deepEqual(copyChatCatalog([...rows, null, 42, {}]).map(row => row.id), ['legacy', 'chat'])
  const adapter = new LiveFlashAdapter(undefined, {
    otherModels: () => rows.map(row => ({ ...row, name: row.id, output: 8192 })),
  })
  assert.deepEqual((await adapter.listModels(LIVE_PROVIDER)).map(m => m.id), [LIVE_MODEL, 'legacy', 'chat'])
  await assert.rejects(adapter.resolveModel(LIVE_PROVIDER, 'image'))
  const call = await adapter.prepareCall(LIVE_PROVIDER, 'chat')
  const levels = lineLevels(call.model.reasoning)
  assert.equal(levels[0], 'off')
  assert.equal(lineEffort('off', levels, true, false).effort, 'off')
  assert.equal(lineEffort('off', ['low', 'high'], true, false).effort, 'low')
})
