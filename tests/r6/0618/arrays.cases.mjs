import assert from 'node:assert/strict'
import { appendClientArray } from '../../../scripts/cli/config-arrays.mjs'

const baseUrl = 'http://127.0.0.1:18432/v1'
const name = 'Smart Flash', model = 'flash'
const qwen = { id: model, name, baseUrl, envKey: 'SMART_FLASH_TOKEN' }
const droid = { id: 'custom:smart-flash', model, displayName: name, baseUrl, provider: 'generic-chat-completion-api' }
const buddy = { id: model, name, url: baseUrl + '/chat/completions' }
const nano = { name, baseUrl, models: [model] }

// The marker supplies the one closing delimiter whose offset the edit may use.
function check(marked, target, id, path, value, expected) {
  const offset = marked.indexOf('|')
  const source = marked.replace('|', '')
  const nl = source.includes('\r\n') ? '\r\n' : '\n'
  const root = JSON.parse(source)
  const offsets = new WeakMap([[target(root), offset]])
  const edit = appendClientArray({ root, offsets }, id, path, value, nl)
  assert.equal(edit.offset, offset)
  if (nl === '\r\n') assert.doesNotMatch(edit.text, /(?<!\r)\n/)
  const output = source.slice(0, edit.offset) + edit.text + source.slice(edit.offset)
  const parsed = JSON.parse(output)
  assert.deepEqual(parsed, expected)
  assert.deepEqual(root, parsed)
  assert.equal(appendClientArray({ root: parsed, offsets: new WeakMap() }, id, path, value, nl), undefined)
}

function conflict(root, id, path, value) {
  const before = structuredClone(root)
  assert.throws(() => appendClientArray({ root, offsets: new WeakMap() }, id, path, value, '\n'),
    { message: 'CONFIG_CONFLICT' })
  assert.deepEqual(root, before)
}

export function registerArrays(test) {
  test('Qwen adds only the requested protocol and preserves auth and model defaults', () => {
    const defaults = { security: { auth: { selectedType: 'gemini' } }, model: { name: 'original' } }
    check('{\r\n  "security":{"auth":{"selectedType":"gemini"}}, "model":{"name":"original"}\r\n|}',
      r => r, 'qwen-code', 'modelProviders.openai', qwen, { ...defaults, modelProviders: { openai: [qwen] } })
    check('{"modelProviders":{"openai":[{"id":"flash"}]|},"enabled":true}',
      r => r.modelProviders, 'qwen-code', 'modelProviders.anthropic', qwen,
      { modelProviders: { openai: [{ id: model }], anthropic: [qwen] }, enabled: true })
    check('{"modelProviders":{"gemini":[ |]}}',
      r => r.modelProviders.gemini, 'qwen-code', 'modelProviders.gemini', qwen,
      { modelProviders: { gemini: [qwen] } })
  })

  test('Droid appends after models with generated IDs without changing their order or the selected model', () => {
    check('{"model":"kept","customModels":[{"model":"flash"}, {"model":"other","displayName":"旧 ]"}|],"extra":[]}',
      r => r.customModels, 'droid', 'customModels', droid,
      { model: 'kept', customModels: [{ model }, { model: 'other', displayName: '旧 ]' }, droid], extra: [] })
  })

  test('CodeBuddy preserves empty and matching allowlists and rejects a hidden model', () => {
    for (const availableModels of [[], ['other', model]]) {
      check('{"availableModels":' + JSON.stringify(availableModels) + '|}', r => r,
        'codebuddy', 'models', buddy, { availableModels, models: [buddy] })
    }
    for (const availableModels of [['other'], null, [model, 1]]) {
      conflict({ availableModels }, 'codebuddy', 'models', buddy)
    }
  })

  test('Nanocoder creates missing parents and keeps legacy providers visible', () => {
    check('{|}', r => r, 'nanocoder', 'nanocoder.providers', nano, { nanocoder: { providers: [nano] } })
    check('{"nanocoder":{|}}', r => r.nanocoder, 'nanocoder', 'nanocoder.providers', nano,
      { nanocoder: { providers: [nano] } })
    const old = { name: 'Local', models: ['a'] }
    conflict({ providers: [old] }, 'nanocoder', 'nanocoder.providers', nano)
    check('{"providers":[{"name":"Local","models":["a"]}|]}', r => r.providers, 'nanocoder', 'providers', nano,
      { providers: [old, nano] })
    conflict({ nanocoder: { providers: [] }, providers: [] }, 'nanocoder', 'providers', nano)
  })

  test('different settings under the same ID or name and ambiguous duplicates conflict', () => {
    for (const entry of [{ id: model }, { id: 'other', name }, { ...qwen, baseUrl: 'other' }]) {
      conflict({ modelProviders: { openai: [entry] } }, 'qwen-code', 'modelProviders.openai', qwen)
    }
    conflict({ customModels: [{ model, id: droid.id }] }, 'droid', 'customModels', droid)
    conflict({ customModels: [{ model: 'other', displayName: name }] }, 'droid', 'customModels', droid)
    conflict({ models: [{ id: model }] }, 'codebuddy', 'models', buddy)
    conflict({ models: [buddy, { id: 'other', name }] }, 'codebuddy', 'models', buddy)
    conflict({ models: [buddy, buddy] }, 'codebuddy', 'models', buddy)
    conflict({ nanocoder: { providers: [{ ...nano, name: 'SMART flash' }] } }, 'nanocoder', 'nanocoder.providers', nano)
  })

  test('wrong parent, list and item shapes conflict before mutation', () => {
    for (const modelProviders of [null, [], { openai: { models: [] } }, { openai: [false] }]) {
      conflict({ modelProviders }, 'qwen-code', 'modelProviders.openai', qwen)
    }
    conflict({ customModels: [{ displayName: 'other' }] }, 'droid', 'customModels', droid)
    conflict({ models: [{}] }, 'codebuddy', 'models', buddy)
    conflict({ nanocoder: { providers: [{ name: 'other', models: 'bad' }] } }, 'nanocoder', 'nanocoder.providers', nano)
  })

  test('an unrelated client or path cannot target auth defaults', () => {
    const root = {}
    for (const [id, path] of [['qwen-code', 'security.auth'], ['droid', 'models'], ['unknown', 'models']]) {
      assert.throws(() => appendClientArray({ root, offsets: new WeakMap([[root, 1]]) }, id, path, qwen, '\n'),
        { message: 'CONFIG_INVALID' })
    }
    assert.deepEqual(root, {})
  })
}
