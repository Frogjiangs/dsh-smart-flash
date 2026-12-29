import assert from 'node:assert/strict'
import {
  renderHarnessPlan, renderCodexLaunch, renderHarnessConfig, getHarness, listHarnesses,
} from '../../../../../subscription/harness/client-templates.mjs'

const base = 'http://127.0.0.1:18432'
const model = 'flash:1214'
const config = { port: 18432, model, tokenEnvVar: 'TEST_TOKEN' }
const plan = (id, opts) => renderHarnessPlan(id, { ...config, ...opts })
const json = (id, wire) => JSON.parse(plan(id, { wire }).guide.snippet)

// The generated TOML subset contains only tables and single-line strings, zeros and booleans.
function readTables(snippet) {
  const tables = { root: {} }
  let current = tables.root
  for (const line of snippet.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const section = /^\[([a-z_-]+(?:\.[a-z_-]+)*)\]$|^\[\[([a-z_-]+)\]\]$/.exec(line)
    if (section) {
      const name = section[1] ?? section[2]
      assert.ok(!Object.hasOwn(tables, name))
      current = tables[name] = {}
      continue
    }
    const pair = /^([a-z_]+(?:\.[a-z_]+)*) = ("[^"\\]*"|\d+|true|false)$/.exec(line)
    assert.ok(pair, line)
    const keys = pair[1].split('.'), leaf = keys.pop()
    const target = keys.reduce((box, key) => box[key] ??= {}, current)
    assert.ok(!Object.hasOwn(target, leaf))
    target[leaf] = JSON.parse(pair[2])
  }
  return tables
}

export function registerRecipes(test) {
  test('all JSON configurations parse as strict JSON on each wire', () => {
    for (const id of ['opencode', 'crush', 'goose', 'qwen-code', 'droid', 'pi', 'plandex', 'codebuddy',
      'iflow', 'kilo-code', 'copilot-byok', 'zed', 'openclaw', 'nanobot', 'picoclaw']) {
      for (const wire of getHarness(id).wires) {
        const value = json(id, wire)
        assert.ok(typeof value === 'object' && JSON.stringify(value).includes(model), id)
      }
    }
  })

  test('OpenCode v2 and v1 expose exactly one additive provider without model defaults', () => {
    for (const [wire, pkg] of [['chat', 'openai-compatible'], ['responses', 'openai-compatible/responses'], ['messages', 'anthropic']]) {
      const { guide, patch } = plan('opencode', { wire })
      assert.deepEqual(JSON.parse(guide.snippet), { providers: { smart_flash: patch.value } })
      assert.equal(patch.value.package, '@opencode/ai/providers/' + pkg)
      assert.deepEqual(patch.value.env, ['TEST_TOKEN'])
      assert.equal(patch.value.settings.baseURL, base + '/v1')
      assert.equal(patch.ownedPath, 'providers.smart_flash')
      assert.ok(guide.text.includes('smart_flash/' + model))
    }
    const { guide, patch } = plan('opencode', { opencodeVersion: 1 })
    assert.deepEqual(JSON.parse(guide.snippet), { provider: { smart_flash: patch.value } })
    assert.equal(patch.ownedPath, 'provider.smart_flash')
    assert.equal(patch.value.npm, '@ai-sdk/openai-compatible')
    assert.equal(patch.value.options.apiKey, '{env:TEST_TOKEN}')
  })

  test('Codex selection is confined to the separate launch, outside the additive TOML table', () => {
    const { patch, guide } = plan('codex')
    assert.equal(patch.operation, 'append-table')
    assert.deepEqual(readTables(guide.snippet), { root: {}, 'model_providers.smart_flash': patch.value })
    assert.equal(patch.ownedPath, 'model_providers.smart_flash')
    assert.deepEqual(patch.value, {
      name: 'Smart Flash', base_url: base + '/v1', env_key: 'TEST_TOKEN', wire_api: 'responses',
      supports_standalone_web_search: false,
      capabilities: { remote_compaction: 'unsupported', external_web_access: false },
      supports_websockets: false,
    })
    assert.match(guide.launch, /codex -c 'model_provider="smart_flash"' -m 'flash:1214'/)
    for (const shell of ['sh', 'pwsh']) {
      const cmd = renderCodexLaunch({ ...config, shell })
      assert.doesNotMatch(cmd, /multi_agent|goals|request_user_input/)
      for (const option of ['web_search="disabled"', 'model_providers.smart_flash.model_catalog_url=' + base + '/v1/models ']) {
        assert.ok(cmd.includes(shell === 'pwsh' ? option.replaceAll('"', "''") : option))
        assert.ok(!guide.snippet.includes(option))
      }
    }
    assert.match(guide.text, /web search/)
    assert.doesNotMatch(guide.snippet, /^(model|model_provider) = |export |\$env:/m)
    assert.equal(guide.launch, renderCodexLaunch(config))
    assert.match(renderCodexLaunch(), /SMART_FLASH_TOKEN/)
  })

  test('Kimi, Vibe and ZeroClaw table boundaries and provider URLs', () => {
    assert.equal(readTables(plan('kimi').guide.snippet)['providers.smart-flash'].base_url, base + '/v1')
    assert.match(plan('kimi').guide.launch, /KIMI_MODEL_API_KEY[\s\S]*KIMI_MODEL_NAME[\s\S]*KIMI_MODEL_BASE_URL/)
    const vibe = readTables(plan('vibe').guide.snippet)
    assert.equal(vibe.providers.api_style, 'openai')
    assert.equal(vibe.providers.backend, 'generic')
    assert.equal(vibe.models.name, model)
    assert.equal(readTables(plan('zeroclaw').guide.snippet)['providers.models.custom.smart_flash'].uri, base + '/v1')
  })

  test('Continue YAML matches one model insertion, with the CLI secret reference intact', () => {
    for (const wire of ['chat', 'messages']) {
      const { guide, patch } = plan('continue', { wire })
      const provider = wire === 'chat' ? 'openai' : 'anthropic'
      const apiBase = base + '/v1'
      assert.equal(patch.ownedPath, 'models[Smart Flash]')
      assert.deepEqual(patch.value, {
        name: 'Smart Flash', provider, model, apiBase, apiKey: '${{ secrets.TEST_TOKEN }}',
        ...(wire === 'chat' && { useResponsesApi: false }),
      })
      assert.deepEqual(guide.snippet.split('\n'), [
        'name: Smart Flash', 'version: 1.0.0', 'schema: v1', 'models:', '  - name: Smart Flash',
        '    provider: ' + provider, '    model: "flash:1214"', '    apiBase: "' + apiBase + '"',
        '    apiKey: ${{ secrets.TEST_TOKEN }}', ...(wire === 'chat' ? ['    useResponsesApi: false'] : []),
      ])
    }
  })

  test('Goose appends the Messages path itself', () => {
    assert.equal(json('goose', 'messages').base_url + '/v1/messages', base + '/v1/messages')
    assert.equal(json('goose', 'chat').base_url, base + '/v1/chat/completions')
  })

  test('Hermes YAML quotes model keys and never owns the default selection', () => {
    const { guide, patch } = plan('赫尔墨斯')
    assert.deepEqual(guide.snippet.split('\n'), [
      'providers:', '  smart_flash:', '    base_url: "' + base + '/v1"', '    key_env: "TEST_TOKEN"',
      '    api_mode: "chat_completions"', '    models:', '      "flash:1214": {}', 'model:',
      '  default: "flash:1214"', '  provider: "custom:smart_flash"',
    ])
    assert.equal(patch.ownedPath, 'providers.smart_flash')
    assert.deepEqual(patch.value, {
      base_url: base + '/v1', key_env: 'TEST_TOKEN', api_mode: 'chat_completions', models: { [model]: {} },
    })
    assert.match(guide.text, /hermes mcp add dsh-bridge/)
  })

  test('Pi JSON and Oh My Pi YAML use separate targets and credential syntax across all four wires', () => {
    const ids = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
    for (const [i, wire] of getHarness('pi').wires.entries()) {
      const { guide, patch } = plan('pi', { wire })
      const baseUrl = base + ['/v1', '/v1', '', '/v1beta'][i]
      assert.equal(patch.targetId, 'pi')
      const omp = plan('omp', { wire })
      assert.equal(omp.patch.targetId, 'oh-my-pi')
      assert.equal(omp.patch.format, 'yaml')
      assert.deepEqual(omp.patch.value, {
        baseUrl, api: ids[i], apiKey: 'TEST_TOKEN', auth: 'apiKey', models: [{ id: model, name: model, reasoning: false }],
      })
      assert.match(omp.guide.snippet, /^providers:\n  smart-flash:\n/)
      assert.match(omp.guide.snippet, /apiKey: "TEST_TOKEN"/)
      assert.match(omp.guide.snippet, /auth: "apiKey"/)
      assert.match(omp.guide.snippet, /reasoning: false$/)
      assert.match(omp.guide.snippet, /models:\n      - id: "flash:1214"/)
      assert.equal(patch.ownedPath, 'providers.smart-flash')
      assert.deepEqual(JSON.parse(guide.snippet), {
        $schema: 'https://pi.dev/schemas/models.schema.json', providers: { 'smart-flash': patch.value },
      })
      assert.deepEqual(patch.value, {
        name: 'Smart Flash', baseUrl, api: ids[i], apiKey: '$TEST_TOKEN', models: [{ id: model, name: model }],
      })
      assert.equal(json('openclaw', wire).models.providers['smart-flash'].api, ids[i])
      assert.equal(json('openclaw', wire).models.providers['smart-flash'].baseUrl, baseUrl)
    }
    assert.match(plan('pi').guide.text, /~\/.pi\/agent\/mcp.json/)
    assert.match(plan('omp').guide.text, /~\/\.omp\/agent\/models\.yml/)
    assert.doesNotMatch(plan('omp').guide.text, /\.pi\/agent\/models\.json/)
    assert.equal(plan('continue', { wire: 'chat' }).patch.value.apiBase, base + '/v1')
    assert.equal(plan('continue', { wire: 'messages' }).patch.value.apiBase, base + '/v1')
  })

  test('Copilot and Factory use current provider names, paths and URL conventions', () => {
    for (const [wire, type, provider, path] of [
      ['chat', 'chat-completions', 'generic-chat-completion-api', 'chat/completions'],
      ['responses', 'responses', 'openai', 'responses'], ['messages', 'messages', 'anthropic', 'messages'],
    ]) {
      const [cp] = json('copilot', wire)
      assert.equal(cp.vendor, 'customendpoint')
      assert.equal(cp.apiType, type)
      assert.equal(cp.models[0].url, base + '/v1/' + path)
      if (wire === 'responses') assert.equal(cp.models[0].statefulResponses, false)
      const [droid] = json('droid', wire).customModels
      assert.equal(droid.provider, provider)
      assert.equal(droid.apiKey, '${TEST_TOKEN}')
      assert.equal(droid.baseUrl, wire === 'messages' ? base : base + '/v1')
    }
    for (const [id, text] of [
      ['copilot', 'Code/User/chatLanguageModels.json'], ['droid', '~/.factory/settings.json'],
      ['kilo', '~/.config/kilo/kilo.jsonc'], ['agy', '~/.gemini/config/mcp_config.json'],
      ['plandex', 'WSL2'], ['void', 'mcp.json'], ['qoder', '~/.qoder/settings.json'],
      ['nanobot', 'tools.mcpServers'], ['picoclaw', 'tools.mcp.servers'], ['gptel', 'gptel-make-openai'],
    ]) assert.ok(plan(id).guide.text.includes(text), id)
    for (const lang of ['en', 'zh']) {
      for (const id of ['augment', 'auggie', 'augment-cli']) {
        const snippet = plan(id, { lang }).guide.snippet
        assert.equal(snippet.includes('node dsh-bridge.mjs init --client augment --lang ' + lang), id === 'augment', id + ':' + lang)
        assert.ok(snippet.includes('node dsh-bridge.mjs init --client auggie --lang ' + lang), id + ':' + lang)
      }
    }
  })

  test('legacy renderers keep context fallback and local references', () => {
    for (const [opts, size] of [[{}, 128000], [{ maxContextTokens: 32768 }, 32768], [{ contextWindow: 64000 }, 64000]]) {
      const snippet = renderHarnessConfig('zed', { ...config, ...opts })
      assert.ok(snippet.includes('"max_tokens": ' + size))
      assert.match(snippet, /SMART_FLASH_API_KEY.*TEST_TOKEN/)
    }
    for (const id of ['claude-code', 'codex-cli', 'opencode', 'cline', 'aider', 'continue', 'zed', 'roo-code', 'generic']) {
      // These snippets are settings files. Only the launch command names the token variable.
      const text = ['aider', 'cline'].includes(id) ? plan(id).guide.text : renderHarnessConfig(id, config)
      for (const value of [base, model, 'TEST_TOKEN']) assert.ok(text.includes(value), id)
      assert.doesNotMatch(text, /https:\/\/|localhost|0\.0\.0\.0/)
    }
  })

  for (const shell of ['sh', 'pwsh']) {
    test(shell + ' validates the named source before clearing competing credentials', () => {
      for (const row of listHarnesses().filter(r => r.shells.includes(shell))) {
        for (const wire of row.wires) {
          const { guide } = plan(row.id, { shell, wire })
          const command = guide.launch ?? guide.snippet
          if (shell === 'sh') {
            assert.match(command, /\(\n  export \w+="\$\{TEST_TOKEN:\?Missing gateway token\}"/)
            assert.ok(command.endsWith('\n)'))
            assert.doesNotMatch(command, /\$env:/)
          } else {
            assert.match(command, /pwsh -NoProfile -Command @'\n[\s\S]*if \(-not \$env:TEST_TOKEN\)/)
            assert.ok(command.endsWith("exit $LASTEXITCODE\n'@"))
            assert.doesNotMatch(command, /export /)
          }
        }
      }
      const claude = plan('claude', { shell, tokenEnv: 'ANTHROPIC_API_KEY' }).guide.snippet
      assert.match(claude, /CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS\s*=\s*'1'/)
      assert.match(claude, /DISABLE_INTERLEAVED_THINKING\s*=\s*'1'/)
      assert.equal(claude.match(/ANTHROPIC_\w*MODEL\b/g).length, 7)
      const clear = shell === 'sh' ? 'unset ANTHROPIC_API_KEY' : '$env:ANTHROPIC_API_KEY = $null'
      assert.ok(claude.indexOf('ANTHROPIC_AUTH_TOKEN') < claude.indexOf(clear))
      assert.ok(!claude.includes(base + '/v1'))
      const gemini = plan('gemini', { shell, tokenEnv: 'GOOGLE_API_KEY' }).guide.snippet
      assert.match(gemini, /GEMINI_CLI_AUTH_OVERRIDE\s*=\s*'gemini-api-key'/)
      assert.match(gemini, /GEMINI_API_KEY[\s\S]*GOOGLE_GEMINI_BASE_URL[\s\S]*x-goog-api-key[\s\S]*GEMINI_GENAI_API_VERSION/)
      assert.ok(!gemini.includes(base + '/v1'))
    })
  }
}
