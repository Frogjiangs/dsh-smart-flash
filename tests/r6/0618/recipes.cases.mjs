import assert from 'node:assert/strict'
import { COMMUNITY_WIRES, renderCommunity } from '../../../subscription/harness/templates/community.mjs'
import { settingsFor } from '../../../subscription/harness/templates/providers.mjs'
import { parseToml, parseYaml } from '../../../scripts/cli/config-blocks.mjs'

const origin = 'http://127.0.0.1:18432', base = origin + '/v1'
const model = 'org/flash:1214', contextWindow = 64000
const ids = ['goose', 'mistral-vibe', 'junie-cli', 'kilo-code', 'command-code', 'crush', 'mimo-code', 'kimi-cli',
  'codewhale', 'qwen-code', 'droid', 'codebuddy', 'nanocoder', 'cline', 'copilot-byok', 'open-interpreter', 'deepagents', 'jcode',
  'gajae-code', 'docker-agent', 'octofriend', 'mini-swe-agent', 'nullclaw']
const pairs = Object.entries(COMMUNITY_WIRES).flatMap(([id, wires]) => wires.map(wire => [id, wire]))
const idFor = wire => wire === 'gemini' ? 'flash-1214' : model

function settings(id, options = {}) {
  const wires = COMMUNITY_WIRES[id]
  const row = { id, transport: 'http', wires, defaultWire: wires[0], shells: ['sh', 'pwsh'] }
  return settingsFor(row, { port: 18432, model: idFor(options.wire), tokenEnv: 'TEST_TOKEN', contextWindow, ...options })
}
const render = (id, options) => renderCommunity(settings(id, options))

const compatible = (npm, limit) => ({
  npm, name: 'Smart Flash', options: { baseURL: base, apiKey: '{env:TEST_TOKEN}' },
  models: { [model]: { name: model, ...(limit && { limit }) } },
})
const chat = {
  goose: ['$file', {
    name: 'smart_flash', engine: 'openai', display_name: 'Smart Flash', description: 'Smart Flash',
    api_key_env: 'TEST_TOKEN', base_url: base + '/chat/completions', models: [{ name: model, context_limit: contextWindow }],
    supports_streaming: true, requires_auth: true,
  }],
  'mistral-vibe': ['$file', [
    '[[providers]]', 'name = "smart-flash"', 'api_base = "' + base + '"', 'api_key_env_var = "TEST_TOKEN"',
    'api_style = "openai"', 'backend = "generic"', '', '[[models]]', 'name = "' + model + '"',
    'provider = "smart-flash"', 'alias = "smart-flash"', 'max_context_length = 64000',
  ].join('\n')],
  'junie-cli': ['$file', {
    id: model, displayName: 'Smart Flash', baseUrl: base + '/chat/completions', apiType: 'OpenAICompletion',
    apiKey: '${TEST_TOKEN}', maxContextLength: contextWindow,
  }],
  'kilo-code': ['provider.smart_flash', compatible('@ai-sdk/openai-compatible', { context: contextWindow, output: 8192 })],
  'command-code': ['provider.smart-flash', {
    name: 'Smart Flash', api: 'openai-completions', baseURL: base, apiKey: '$TEST_TOKEN', models: { [model]: { contextWindow } },
  }],
  crush: ['providers.smart-flash', {
    name: 'Smart Flash', type: 'openai-compat', base_url: base, api_key: '$TEST_TOKEN',
    models: [{ id: model, name: model, context_window: contextWindow }],
  }],
  'mimo-code': ['provider.smart_flash', { ...compatible('@ai-sdk/openai-compatible', { context: contextWindow, output: 8192 }), only_configured_models: true }],
  'kimi-cli': ['providers.smart-flash', {
    'providers.smart-flash': { type: 'openai', base_url: base, api_key_env: 'TEST_TOKEN' },
    'models.smart-flash': { provider: 'smart-flash', model, max_context_size: contextWindow },
  }],
  codewhale: ['providers.smart-flash', { 'providers.smart-flash': {
    kind: 'openai-compatible', base_url: base, api_key_env: 'TEST_TOKEN', model, context_window: contextWindow,
  } }],
  'qwen-code': ['modelProviders.openai', {
    id: model, name: 'Smart Flash', baseUrl: base, envKey: 'TEST_TOKEN', generationConfig: { contextWindowSize: contextWindow },
  }],
  droid: ['customModels', {
    id: 'custom:smart-flash', model, displayName: 'Smart Flash', baseUrl: base, apiKey: '${TEST_TOKEN}',
    provider: 'generic-chat-completion-api', maxContextLimit: contextWindow,
  }],
  codebuddy: ['models', {
    id: model, name: 'Smart Flash', vendor: 'OpenAI', url: base + '/chat/completions', apiKey: '${TEST_TOKEN}',
    maxInputTokens: contextWindow, supportsToolCall: true,
  }],
  nanocoder: ['nanocoder.providers', {
    name: 'Smart Flash', baseUrl: base, apiKey: '${TEST_TOKEN}', models: [model], contextWindow,
  }],
  cline: ['$file', { version: 1, lastUsedProvider: 'openai-compatible', modes: {}, providers: { 'openai-compatible': {
    settings: { provider: 'openai-compatible', model, contextWindow, baseUrl: base }, updatedAt: '2026-01-01T00:00:00.000Z', tokenSource: 'manual',
  } } }],
  'copilot-byok': ['$root', {
    name: 'Smart Flash', vendor: 'customendpoint', apiKey: '${input:chat.lm.secret.smart-flash}', apiType: 'chat-completions',
    models: [{ id: model, name: 'Smart Flash', url: base + '/chat/completions', toolCalling: true, vision: false, streaming: true,
      contextWindow, maxInputTokens: contextWindow - 8192, maxOutputTokens: 8192 }],
  }],
  'open-interpreter': ['model_providers.smart_flash', { 'model_providers.smart_flash': {
    name: 'Smart Flash', base_url: base, env_key: 'TEST_TOKEN', wire_api: 'chat',
  } }],
  deepagents: ['models.providers.smart_flash', {
    'models.providers.smart_flash': { class_path: 'langchain_openai:ChatOpenAI', base_url: base, api_key_env: 'TEST_TOKEN', models: [model] },
    'models.providers.smart_flash.params': { use_responses_api: false },
    'models.providers.smart_flash.profile': { tool_calling: true, max_input_tokens: contextWindow },
  }],
  jcode: ['providers.smart-flash', { 'providers.smart-flash': {
    type: 'openai-compatible', base_url: base, api_key_env: 'TEST_TOKEN', default_model: model, models: [{ id: model, context_window: contextWindow }],
  } }],
  'gajae-code': ['providers.smart-flash', {
    baseUrl: base, api: 'openai-completions', apiKey: 'TEST_TOKEN', auth: 'apiKey',
    models: [{ id: model, name: model, reasoning: false, input: ['text'], contextWindow, compat: { supportsStore: false } }],
  }],
  'docker-agent': ['providers.smart_flash', {
    provider: 'openai', api_type: 'openai_chatcompletions', base_url: base, token_key: 'TEST_TOKEN',
    provider_opts: { replay_reasoning: false },
  }],
  octofriend: ['models', {
    type: 'standard', nickname: 'Smart Flash', baseUrl: base, auth: { type: 'env', name: 'TEST_TOKEN' }, model, context: contextWindow,
    modalities: { image: { enabled: false, maxSizeMB: 10, acceptedMimeTypes: [] } },
  }],
  'mini-swe-agent': ['$file', {
    model: {
      model_name: 'openai/' + model, model_class: 'litellm', cost_tracking: 'ignore_errors',
      model_kwargs: { api_base: base, custom_llm_provider: 'openai' },
    },
  }],
  nullclaw: ['models.providers.anthropic', { base_url: origin }],
}
const arrays = ['qwen-code', 'droid', 'codebuddy', 'nanocoder', 'copilot-byok', 'octofriend']
const nested = (path, leaf) => path.split('.').reduceRight((inner, key) => ({ [key]: inner }), leaf)

// How each client turns its configured address into a request, taken from the sources listed in INTEGRATION.md.
const same = url => url
const suffix = { chat: '/chat/completions', responses: '/responses', messages: '/messages' }
const versioned = (url, wire) => url + suffix[wire]
const sdk = (url, wire) => url + (wire === 'messages' ? '/v1/messages' : suffix[wire])
const requests = {
  goose: [v => v.base_url, (url, wire) => wire === 'messages' ? url + '/v1/messages' : url],
  'junie-cli': [v => v.baseUrl, same], codebuddy: [v => v.url, same],
  'kilo-code': [v => v.options.baseURL, versioned], 'mimo-code': [v => v.options.baseURL, versioned],
  'command-code': [v => v.baseURL, versioned], crush: [v => v.base_url, sdk],
  'kimi-cli': [v => v['providers.smart-flash'].base_url, versioned],
  codewhale: [v => v['providers.smart-flash'].base_url, sdk],
  'qwen-code': [v => v.baseUrl, (url, wire) => wire === 'gemini'
    ? url + '/v1beta/models/' + idFor(wire) + ':generateContent' : sdk(url, wire)],
  droid: [v => v.baseUrl, sdk], nanocoder: [v => v.baseUrl, versioned],
  'mistral-vibe': [v => /^api_base = "(.+)"$/m.exec(v)[1], versioned],
  cline: [v => Object.values(v.providers)[0].settings.baseUrl, versioned], 'copilot-byok': [v => v.models[0].url, same],
  'open-interpreter': [v => v['model_providers.smart_flash'].base_url, versioned],
  deepagents: [v => v['models.providers.smart_flash'].base_url, sdk], jcode: [v => v['providers.smart-flash'].base_url, versioned],
  'gajae-code': [v => v.baseUrl, (url, wire) => wire === 'gemini' ? url + '/models/' + idFor(wire) + ':generateContent' : sdk(url, wire)],
  'docker-agent': [v => v.base_url, (url, wire) => wire === 'gemini' ? url + '/v1beta/models/' + idFor(wire) + ':generateContent' : sdk(url, wire)],
  octofriend: [v => v.baseUrl, sdk],
  'mini-swe-agent': [v => v.model.model_kwargs.api_base, (url, wire) => wire === 'gemini' ? url + '/v1beta/models/' + idFor(wire) + ':generateContent' : sdk(url, wire)],
  nullclaw: [v => v.base_url, sdk],
}

export function registerRecipes(test) {
  test('twenty-three clients render and every other ID is left to the existing recipes', () => {
    assert.deepEqual(Object.keys(COMMUNITY_WIRES).sort(), [...ids].sort())
    assert.ok(Object.isFrozen(COMMUNITY_WIRES) && Object.values(COMMUNITY_WIRES).every(Object.isFrozen))
    for (const id of ['grok-build', 'opencode', 'kilo', 'toString', '', undefined]) {
      assert.equal(renderCommunity({ ...settings('goose'), id }), undefined)
    }
  })

  for (const id of ids) {
    const wire = COMMUNITY_WIRES[id].includes('chat') ? 'chat' : COMMUNITY_WIRES[id][0]
    test(id + ' owns one exact ' + wire + ' entry and shows nothing else', () => {
      const [ownedPath, value] = chat[id]
      const result = render(id, { wire })
      assert.equal(result.ownedPath, ownedPath)
      assert.deepEqual(result.value, value)
      if (typeof value === 'string') assert.equal(result.snippet, value)
      else if (ownedPath === '$root') assert.deepEqual(JSON.parse(result.snippet), [value])
      else if (result.snippet.startsWith('[')) {
        const expected = {}
        for (const [path, fields] of Object.entries(value)) {
          const keys = path.split('.'), last = keys.pop()
          Object.assign(keys.reduce((box, key) => box[key] ??= {}, expected)[last] ??= {}, fields)
        }
        assert.deepEqual(parseToml(result.snippet, id).root, expected)
      } else if (['gajae-code', 'docker-agent', 'mini-swe-agent'].includes(id)) {
        assert.deepEqual(parseYaml(result.snippet, id).root, ownedPath === '$file' ? value : nested(ownedPath, value))
      } else {
        const leaf = arrays.includes(id) ? [value] : value
        assert.deepEqual(JSON.parse(result.snippet), ownedPath === '$file' ? value : nested(ownedPath, leaf))
      }
    })
  }

  test('every advertised wire reaches its gateway path and other wires are refused', () => {
    for (const [id, wire] of pairs) {
      const [address, join] = requests[id]
      assert.equal(join(address(render(id, { wire }).value), wire), settings(id, { wire }).endpoint, id + ' ' + wire)
    }
    for (const id of ids) {
      for (const wire of ['chat', 'responses', 'messages', 'gemini'].filter(w => !COMMUNITY_WIRES[id].includes(w))) {
        for (const lang of ['en', 'zh']) {
          assert.throws(() => renderCommunity({ ...settings(id), wire, lang }), { code: 'UNSUPPORTED_WIRE' }, id + ' ' + wire)
        }
      }
    }
  })

  test('other wires change only the protocol fields', () => {
    const value = (id, wire) => render(id, { wire }).value
    assert.equal(value('goose', 'messages').engine, 'anthropic')
    assert.equal(value('junie-cli', 'responses').apiType, 'OpenAIResponses')
    assert.equal(value('command-code', 'responses').api, 'openai-responses')
    assert.equal(value('kilo-code', 'messages').npm, '@ai-sdk/anthropic')
    assert.equal(value('mimo-code', 'messages').npm, '@ai-sdk/anthropic')
    assert.equal(value('crush', 'messages').type, 'anthropic')
    assert.deepEqual(value('crush', 'messages').extra_headers, { 'anthropic-version': '2023-06-01' })
    assert.equal(value('codewhale', 'responses')['providers.smart-flash'].wire, 'responses')
    assert.equal(value('codewhale', 'messages')['providers.smart-flash'].wire, 'anthropic')
    assert.equal(value('droid', 'responses').provider, 'openai')
    assert.equal(value('droid', 'messages').provider, 'anthropic')
    assert.equal(render('qwen-code', { wire: 'messages' }).ownedPath, 'modelProviders.anthropic')
  })

  test('Qwen Gemini names its key header so that only one credential is sent', () => {
    const { ownedPath, value } = render('qwen-code', { wire: 'gemini' })
    assert.equal(ownedPath, 'modelProviders.gemini')
    assert.deepEqual(value.generationConfig, {
      contextWindowSize: contextWindow, customHeaders: { 'x-goog-api-key': '${TEST_TOKEN}' },
    })
    for (const wire of ['chat', 'messages']) {
      assert.equal(render('qwen-code', { wire }).value.generationConfig.customHeaders, undefined)
    }
  })

  test('Qwen Chat sends only reasoning_effort for the models that would get enable_thinking', () => {
    const capabilities = (id, wire) => renderCommunity({ ...settings('qwen-code', { wire }), model: id }).value.capabilities
    for (const id of ['deepseek-v4.1-flash-1214', 'deepseek-v4-pro', 'org/DeepSeek-V4.1-Flash']) {
      assert.deepEqual(capabilities(id, 'chat'), { reasoning: { profile: 'openai-effort', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' } })
      for (const wire of ['messages', 'gemini']) assert.equal(capabilities(id, wire), undefined)
    }
    // The gateway refuses any effort for plans without Flash, so other models must not declare one.
    for (const id of ['mimo-v2.6-pro', 'glm-5', 'deepseek-flash', 'my-deepseek-v4']) assert.equal(capabilities(id, 'chat'), undefined)
  })

  test('the output limit is validated and leaves half of the context window for input', () => {
    const limit = options => settings('kilo-code', options).maxOutputTokens
    assert.equal(limit(), undefined)
    assert.deepEqual([[8192, 64000], [32000, 64000], [384000, 64000], [384000, 128000], [384000, 1000000]]
      .map(([maxOutputTokens, contextWindow]) => limit({ maxOutputTokens, contextWindow })), [8192, 32000, 32000, 64000, 384000])
    for (const maxOutputTokens of [0, -1, 1.5, '8192', NaN, null]) for (const lang of ['en', 'zh'])
      assert.throws(() => limit({ maxOutputTokens, lang }), RangeError)
  })

  test('a published output limit replaces the conservative or missing value', () => {
    const limit = { context: contextWindow, output: 32000 }
    for (const id of ['kilo-code', 'mimo-code']) {
      const known = render(id, { maxOutputTokens: 32000 })
      assert.deepEqual(known.value.models[model].limit, limit)
      assert.equal(known.instructions.length + 1, render(id).instructions.length)
    }
    assert.equal(render('mimo-code', { contextWindow: undefined }).value.models[model].limit, undefined)
    for (const wire of COMMUNITY_WIRES.droid) assert.equal(render('droid', { wire, maxOutputTokens: 32000 }).value.maxOutputTokens, 32000)
    const crush = wire => render('crush', { wire, maxOutputTokens: 32000 }).value.models[0].default_max_tokens
    assert.equal(crush('messages'), 32000)
    assert.equal(crush('chat'), undefined)
  })

  test('Nanocoder refuses variable names that it would send as literal text', () => {
    for (const tokenEnv of ['test_token', 'Test_TOKEN']) {
      assert.throws(() => render('nanocoder', { tokenEnv }), TypeError)
      assert.throws(() => render('nanocoder', { tokenEnv, lang: 'zh' }), /大写/)
      assert.ok(render('droid', { tokenEnv }).snippet.includes('${' + tokenEnv + '}'))
    }
  })

  test('guidance is localized, names the credential variable and never changes a default', () => {
    const cjk = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/u
    for (const [id, wire] of pairs) {
      const [en, zh] = ['en', 'zh'].map(lang => render(id, { wire, lang }))
      assert.deepEqual(zh.value, en.value)
      assert.equal(zh.snippet, en.snippet)
      assert.equal(zh.instructions?.length, en.instructions?.length)
      assert.doesNotMatch(JSON.stringify(en), cjk)
      for (const line of zh.instructions ?? []) assert.match(line, cjk)
      // The launch command sets the variable that Cline, mini-SWE-agent and NullClaw read. VS Code asks for the token.
      assert.match(['cline', 'mini-swe-agent', 'nullclaw'].includes(id) ? en.launch : id === 'copilot-byok' ? en.instructions[0] : en.snippet, /TEST_TOKEN/)
      assert.ok(en.instructions?.length || en.launch, id)
      // default_model is a field of the jcode provider itself. Elsewhere it would change the choice of the user.
      assert.doesNotMatch(id === 'jcode' ? en.snippet.replace(/^default_model = .*\n/m, '') : en.snippet, /selectedType|security|active_model|default_model|"model": \{/)
      assert.doesNotMatch(JSON.stringify([en, zh]), /https:|localhost|0\.0\.0\.0|v1\/v1/)
      const secret = 'sk-fixture-do-not-print'
      const options = { ...settings(id, { wire }), token: secret, get env() { return assert.fail() } }
      assert.ok(!JSON.stringify(renderCommunity(options)).includes(secret))
    }
  })

  test('launch commands select the new entry for one session', () => {
    const launch = (id, wire) => render(id, { wire }).launch
    assert.equal(launch('goose'), 'goose session --provider smart_flash --model ' + model)
    assert.equal(launch('junie-cli'), 'junie --model custom:smart-flash')
    assert.equal(launch('codewhale').split('\n').at(-2).trim(), 'codewhale --provider smart-flash exec task')
    assert.equal(launch('codebuddy').split('\n').at(-2).trim(), 'codebuddy --model ' + model)
    assert.match(launch('codebuddy'), /export CODEBUDDY_DISABLE_SHELL_SNAPSHOT='1'/)
    for (const [wire, type] of [['chat', 'openai'], ['messages', 'anthropic'], ['gemini', 'gemini']]) {
      assert.equal(launch('qwen-code', wire), 'qwen --auth-type ' + type + ' --model ' + idFor(wire))
    }
    for (const [shell, check] of [['sh', /\$\{TEST_TOKEN:\?/], ['pwsh', /if \(-not \$env:TEST_TOKEN\)/]]) {
      const kimi = render('kimi-cli', { shell }).launch
      assert.match(kimi, check)
      assert.match(kimi, /KIMI_MODEL_API_KEY[\s\S]*KIMI_MODEL_NAME[\s\S]*KIMI_MODEL_BASE_URL/)
    }
    assert.match(render('mistral-vibe').instructions.join(' '), /3\.2\.4/)
    assert.match(render('kimi-cli').instructions.join(' '), /2\.0\.1[\s\S]*kimi -m smart-flash/)
  })
}
