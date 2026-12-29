import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { parseToml, parseYaml } from '../../../scripts/cli/config-blocks.mjs'
import { contextWindows, outputLimits, overridesEntry } from '../../../scripts/cli/community-write.mjs'
import { DEFAULT_MODEL, formats } from '../../../scripts/cli/usage.mjs'
import { COMMUNITY_FORMATS, communityWires, isCommunity } from '../../../subscription/harness/templates/community-plan.mjs'
import { getHarness, listHarnesses, renderHarnessPlan, takesContextWindow, takesOutputLimit } from '../../../subscription/harness/templates/index.mjs'
import { home, run, secret } from '../0616/harness/e-cli/fixtures.mjs'

export const ids = Object.keys(COMMUNITY_FORMATS)
const whole = ['goose', 'mistral-vibe', 'junie-cli', 'cline', 'mini-swe-agent']
const settings = { lang: 'en', port: 18432, model: DEFAULT_MODEL, tokenEnvVar: 'SMART_FLASH_TOKEN' }
const plan = (id, text, opts = {}) => {
  const all = { ...settings, wire: getHarness(id).defaultWire, ...opts }
  return planPatch(text === undefined ? undefined : Buffer.from(text), id, renderHarnessPlan(id, all).patch, all)
}
const read = (id, bytes) => parse(id, bytes.toString())
const write = (id, deps, ...args) => run(['init', id, '--write', ...args], deps)
const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }

// Each file holds another provider, a default the user chose and a private value.
const existing = {
  'kilo-code': '{\n "provider": {"other": {"key":"' + secret + '"}},\n "model": "keep"\n}',
  'command-code': '{"provider":{"other":{"note":"' + secret + '"}}}',
  crush: '{"providers":{"other":{"api_key":"' + secret + '"}},\n "options":{"debug":true}}',
  'mimo-code': '{"model":"keep", "n":9007199254740993}',
  'kimi-cli': 'default_model = "keep" # keep\n\n[providers.other]\napi_key = "' + secret + '"\n\n[models.other]\nprovider = "other"',
  'grok-build': '[models]\ndefault = "keep"\n\n[model.other]\napi_key = "' + secret + '"\n',
  codewhale: 'provider = "deepseek"\n[providers.deepseek]\napi_key = "' + secret + '"\n',
  'qwen-code': '{"security":{"auth":{"selectedType":"gemini"}},"modelProviders":{"openai":[{"id":"x"}]},"model":{"name":"keep"}}',
  droid: '{"model":"keep","customModels":[{"model":"x","apiKey":"' + secret + '"}]}',
  codebuddy: '{\n  "models": [\n    {"id":"x"}\n  ]\n}\n',
  nanocoder: '{"nanocoder":{"providers":[{"name":"Local","models":["a"]}],"theme":"keep"}}',
  'copilot-byok': '[\n\t{\n\t\t"name": "Mine",\n\t\t"vendor": "customendpoint",\n\t\t"note": "' + secret + '",\n\t\t"models": []\n\t},\n\t{ "vendor": "ollama" }\n]',
  'open-interpreter': 'model = "keep"\n\n[model_providers.other]\nenv_key = "' + secret + '"\n\n[projects."/work"]\ntrust_level = "trusted"\n',
  deepagents: '[models]\ndefault = "openai:keep" # keep\n\n[models.providers.openai]\nmodels = ["a"]\n\n[models.providers.openai.params]\nnote = "' + secret + '"\n',
  jcode: '[provider]\ndefault_provider = "keep"\n\n[providers.other]\napi_key = "' + secret + '"\n\n[[providers.other.models]]\nid = "a"\n\n[[providers.other.models]]\nid = "b"\n',
  'gajae-code': 'providers:\n  other:\n    baseUrl: "https://example.invalid/v1"\n    api: "openai-completions"\n    apiKey: "' + secret + '"\n    models:\n      - id: "a"\n        name: "a"\n',
  'docker-agent': 'providers:\n  other:\n    provider: "openai"\n    base_url: "https://example.invalid/v1"\n    token_key: "' + secret + '"\n',
  octofriend: '{\n  "yourName": "dev",\n  "models": [\n    { "type": "standard", "nickname": "Other", "baseUrl": "https://example.invalid/v1", "note": "' + secret + '", "model": "a", "context": 64000 }\n  ]\n}\n',
  nullclaw: '{\n  "agents": { "defaults": { "model": { "primary": "other/a" } } },\n  "models": { "providers": { "other": { "base_url": "https://example.invalid/v1", "note": "' + secret + '" } } }\n}\n',
}
const parse = (id, text) => formats[id] === 'json' ? JSON.parse(text) : (formats[id] === 'yaml' ? parseYaml : parseToml)(text, id).root

/** Real files, one test per client. The runner splits these between processes. */
export function registerCommunityFiles(test) {
  for (const id of ids) test(id + ' creates one file, repeats as a no-op and passes doctor', () => home(async deps => {
    const { file, directory } = configTarget(id, deps)
    const dry = await write(id, deps, '--dry-run')
    assert.equal(dry.write?.status, 'dry-run', JSON.stringify(dry))
    assert.deepEqual(readdirSync(deps.homedir), [])
    const sizeArgs = takesContextWindow(id) ? ['--context-window=64000'] : []
    const result = await write(id, deps, ...sizeArgs)
    assert.equal(result.write?.status, 'created', JSON.stringify(result))
    assert.deepEqual(readdirSync(directory).sort(), id === 'copilot-byok' ? ['chatLanguageModels.json', 'settings.json'] : [basename(file)])
    assert.match(result.text, id === 'copilot-byok' ? /paste the value of SMART_FLASH_TOKEN/ : /Set SMART_FLASH_TOKEN before starting/)
    const text = readFileSync(file, 'utf8')
    assert.ok(text.endsWith('\n') && !text.includes('\r') && !text.includes('undefined'))
    // Cline, mini-SWE-agent and NullClaw read the variable that their launch command sets. VS Code asks for the token.
    assert.equal(text.includes('SMART_FLASH_TOKEN'), !['cline', 'copilot-byok', 'mini-swe-agent', 'nullclaw'].includes(id))
    assert.equal((await write(id, deps, ...sizeArgs)).write.status, 'unchanged')
    // doctor has no --context-window and must still recognize the exact entry.
    for (const args of [['doctor', id], ['doctor']]) {
      const { ok, checks } = await run([...args, '--offline'], deps)
      assert.ok(ok, JSON.stringify(checks))
      assert.equal(checks.find(item => item.id === id).state, 'pass')
    }
    assert.equal((await run(['doctor', id, '--offline', '--port=1'], deps)).error, 'CONFIG_CONFLICT')
    assert.equal(readFileSync(file, 'utf8'), text)
  }))

  for (const id of ['kilo-code', 'kimi-cli', 'droid']) test(id + ' extends an existing file and keeps an exact backup', () => home(async deps => {
    const { file } = configTarget(id, deps)
    put(file, existing[id])
    const result = await write(id, deps)
    assert.equal(result.write.status, 'updated', JSON.stringify(result))
    assert.deepEqual(result.write.paths, { 'kilo-code': ['provider.smart_flash'], droid: ['customModels'],
      'kimi-cli': ['providers.smart-flash', 'models.smart-flash'] }[id])
    assert.equal(readFileSync(file + '.bak', 'utf8'), existing[id])
    assert.ok(readFileSync(file, 'utf8').includes(secret))
    assert.equal((await run(['doctor', '--offline'], deps)).ok, true)
  }))
}

export function registerCommunityWrite(test) {
  test('thirty-five clients support writes and every added row advertises its rendered wires', () => {
    assert.equal(Object.keys(formats).length, 35)
    assert.equal(ids.length, 24)
    for (const id of ids) {
      assert.deepEqual([...getHarness(id).wires], [...communityWires(id)], id)
      assert.deepEqual([...getHarness(id).writeFormats], [COMMUNITY_FORMATS[id]])
    }
    const rows = listHarnesses(), count = (key, value) => rows.filter(row => row[key] === value).length
    assert.deepEqual([rows.length, count('status', 'fixture'), count('status', 'guide')], [72, 18, 54])
    assert.deepEqual(['http', 'acp', 'bridge-mcp'].map(value => count('transport', value)), [60, 3, 9])
    assert.ok(!isCommunity('opencode') && !isCommunity('iflow') && !isCommunity('toString'))
  })

  test('one insertion on every wire keeps all other bytes, with BOM and CRLF', () => {
    for (const [id, text] of Object.entries(existing)) {
      for (const wire of communityWires(id)) for (const original of [text, '\uFEFF' + text.replaceAll('\n', '\r\n')]) {
        const { status, bytes } = plan(id, original, { wire })
        assert.equal(status, 'updated', id)
        const before = Buffer.from(original)
        let start = 0, end = 0
        while (start < before.length && before[start] === bytes[start]) start++
        while (end < before.length - start && before.at(-1 - end) === bytes.at(-1 - end)) end++
        assert.equal(start + end, before.length, id + ' changed existing bytes')
        if (original.includes('\r\n')) assert.doesNotMatch(bytes.toString(), /(?<!\r)\n/)
        assert.equal(plan(id, bytes, { wire }).status, 'unchanged')
      }
    }
  })

  test('defaults, sign-in choices and other entries are parsed back unchanged', () => {
    for (const [id, text] of Object.entries(existing)) {
      const before = read(id, Buffer.from(text)), after = read(id, plan(id, text).bytes)
      for (const key of ['model', 'default_model', 'provider', 'models', 'security', 'options']) {
        if (Object.hasOwn(before, key) && typeof before[key] !== 'object') assert.equal(after[key], before[key], id + ' ' + key)
      }
      if (id === 'qwen-code') assert.deepEqual([after.security, after.model], [before.security, before.model])
      if (id === 'grok-build') assert.deepEqual(after.models, before.models)
    }
  })

  test('an occupied name, a partial pair or a hidden provider conflicts', () => {
    for (const [id, text] of [
      ['kilo-code', '{"provider":{"smart_flash":{}}}'], ['kilo-code', '{"providers":{}}'], ['kilo-code', '{"enabled_providers":["x"]}'],
      ['mimo-code', '{"disabled_providers":["smart_flash"]}'], ['crush', '{"providers":{"smart-flash":{"disable":true}}}'],
      ['command-code', '{"provider":{"smart-flash":{"disabled":true}}}'], ['command-code', '{"provider":[]}'],
      ['kimi-cli', '[providers.smart-flash]\ntype = "openai"'], ['kimi-cli', 'models = "x"'],
      ['kimi-cli', plan('kimi-cli').bytes.toString().split('\n\n')[0]],
      ['grok-build', '[model.smart-flash]\nmodel = "x"'], ['grok-build', 'model = "x"'], ['codewhale', '[providers.smart-flash.extra]\na = 1'],
      ['open-interpreter', '[model_providers.smart_flash]\nname = "x"'], ['open-interpreter', 'model_providers = "x"'],
      ['deepagents', '[models.providers.smart_flash.params]\na = 1'], ['deepagents', '[models]\nproviders = "x"'],
      ['deepagents', plan('deepagents').bytes.toString().split('\n\n')[0]], ['jcode', '[providers.smart-flash]\ntype = "openai-compatible"'],
      ['copilot-byok', '[{"name":"Smart Flash","vendor":"ollama"}]'], ['cline', '{"version":1,"providers":[]}'],
      ['goose', '{}'], ['junie-cli', '{"id":"x"}'], ['mistral-vibe', ''], ['mistral-vibe', '[[models]]'],
      ['codebuddy', '{"availableModels":["x"]}'], ['nanocoder', '{"providers":[]}'],
    ]) assert.throws(() => plan(id, text), { message: 'CONFIG_CONFLICT' }, id + ' ' + text)
    for (const [id, text] of [['kilo-code', '{ // x\n}'], ['kimi-cli', '[[hooks]\nx = 1'], ['goose', ''],
      ['copilot-byok', '{}'], ['copilot-byok', '[ // x\n]'], ['jcode', 'a = 1\n[[a]]\nb = 1'], ['jcode', '[providers.x]\nmodels = [{ id = "a" ]']]) {
      assert.throws(() => plan(id, text), { message: 'CONFIG_INVALID' }, id)
    }
  })

  test('a supplied recipe cannot change the value, path or operation', () => {
    for (const id of ids) {
      const all = { ...settings, wire: getHarness(id).defaultWire }
      const { patch } = renderHarnessPlan(id, all)
      for (const change of [{ ownedPath: 'model' }, { operation: 'overwrite' }, { targetId: 'pi' }, { value: { apiKey: secret } }]) {
        assert.throws(() => planPatch(undefined, id, { ...patch, ...change }, all), { message: 'CONFIG_INVALID' })
      }
    }
  })

  test('an existing alternative is extended, two candidates or an old file are refused', () => home(async deps => {
    const target = id => configTarget(id, deps), dry = async id => {
      const result = await write(id, deps, '--dry-run')
      return result.error ?? result.write.target
    }
    const kilo = target('kilo-code')
    put(kilo.file + 'c', '{}')
    assert.match(await dry('kilo-code'), /kilo\.jsonc$/)
    put(kilo.file, '{}')
    assert.equal(await dry('kilo-code'), 'CONFIG_CONFLICT')
    rmSync(kilo.file)
    // An old file matters while it is the only one. Later it blocks only a real override.
    const old = join(kilo.directory, 'opencode.json')
    put(old, '{"model":"keep"}')
    assert.match(await dry('kilo-code'), /kilo\.jsonc$/)
    put(old, '{"enabled_providers":["other"]}')
    assert.equal(await dry('kilo-code'), 'CONFIG_CONFLICT')
    put(old, '{}')
    rmSync(kilo.file + 'c')
    assert.equal(await dry('kilo-code'), 'CONFIG_CONFLICT')
    put(join(target('mimo-code').directory, 'config.json'), '{}')
    assert.match(await dry('mimo-code'), /mimocode\/config\.json$/)
    put(join(target('crush').directory, 'crushrc'), '')
    assert.equal(await dry('crush'), 'CONFIG_CONFLICT')
    // The Codewhale folder does not exist yet. Creating it would hide the old settings.
    put(join(deps.homedir, '.deepseek', 'config.toml'), '')
    assert.equal(await dry('codewhale'), 'CONFIG_CONFLICT')
    put(target('codewhale').file, '')
    assert.match(await dry('codewhale'), /\.codewhale\/config\.toml$/)
    for (const name of ['GROK_HOME', 'GROK_CONFIG', 'GROK_CONFIG_PATH']) {
      assert.throws(() => configTarget('grok-build', { ...deps, env: { [name]: 'x' } }), /CONFIG_CONFLICT/)
    }
  }))

  test('other settings files block only a real override, not a saved selection', () => home(async deps => {
    for (const [id, text, hidden] of [
      ['mistral-vibe', 'active_model = "smart-flash"', false], ['mistral-vibe', '[[models]]\nalias = "smart-flash"', true],
      ['crush', '{"models":{"large":{"provider":"smart-flash"}}}', false], ['crush', '{"providers":{"smart-flash":{}}}', true],
      ['droid', '{"model":"custom:smart-flash"}', false], ['droid', '{"customModels":[]}', true],
      ['kilo-code', '{"model":"smart_flash/x"}', false], ['kilo-code', '{"disabled_providers":["smart_flash"]}', true],
      ['kilo-code', '{ // x\n"model":"smart_flash/x"}', false], ['mimo-code', '{ // x\n"provider":{"smart_flash":{}}}', true],
    ]) {
      assert.equal(overridesEntry(id, text), hidden, id + ' ' + text)
      const [guard] = configTarget(id, deps).guards
      put(guard, text)
      const result = await write(id, deps, '--dry-run')
      assert.equal(result.error, hidden ? 'CONFIG_CONFLICT' : undefined, id + ' ' + text)
    }
  }))

  test('--max-output-tokens is written by six clients, repeats as a no-op and passes doctor', () => home(async deps => {
    for (const id of Object.keys(formats)) for (const wire of getHarness(id).wires) {
      const { error } = await write(id, deps, '--dry-run', '--wire', wire, '--max-output-tokens', '32000')
      assert.equal(error, takesOutputLimit(id, wire) ? undefined : 'args', id + ' ' + wire)
    }
    for (const [id, wire, value] of [['kilo-code', 'chat', root => root.provider.smart_flash.models[DEFAULT_MODEL].limit.output],
      ['mimo-code', 'messages', root => root.provider.smart_flash.models[DEFAULT_MODEL].limit.output],
      ['droid', 'responses', root => root.customModels[0].maxOutputTokens],
      ['crush', 'messages', root => root.providers['smart-flash'].models[0].default_max_tokens],
      ['copilot-byok', 'chat', ([group]) => group.models[0].maxOutputTokens],
      ['deepagents', 'messages', root => root.models.providers.smart_flash.params.max_tokens]]) {
      // The panel passes the published 384000. The default context window of 128000 caps it at half.
      const args = ['--wire', wire, '--max-output-tokens', '384000'], { file } = configTarget(id, deps)
      assert.equal((await write(id, deps, ...args)).write?.status, 'created', id)
      assert.equal(value(parse(id, readFileSync(file, 'utf8'))), 64000)
      assert.equal((await write(id, deps, ...args)).write.status, 'unchanged')
      const { ok, checks } = await run(['doctor', id, '--offline', '--wire', wire], deps)
      assert.ok(ok, JSON.stringify(checks))
      assert.equal((await write(id, deps, '--wire', wire, '--max-output-tokens', '16000')).error, 'CONFIG_CONFLICT')
    }
    assert.equal((await run(['doctor', '--offline'], deps)).ok, true)
    assert.deepEqual(outputLimits(Buffer.from('"output": 64000, "default_max_tokens": 8, "max": 9, "outputs": 7')), [64000, 8])
  }))

  test('Grok checks its token and clears both cloud keys before starting in sh and pwsh', () => {
    const { patch, guide } = renderHarnessPlan('grok-build', { ...settings, contextWindow: 64000 })
    assert.deepEqual(patch.value, { 'model.smart-flash': {
      model: DEFAULT_MODEL, base_url: 'http://127.0.0.1:18432/v1', name: 'Smart Flash', env_key: 'SMART_FLASH_TOKEN',
      api_backend: 'chat_completions', context_window: 64000,
    } })
    assert.match(guide.launch, /\$\{SMART_FLASH_TOKEN:\?[\s\S]*GROK_DEFAULT_MODEL='smart-flash'[\s\S]*\bgrok\b/)
    assert.match(guide.text, /XAI_API_KEY and GROK_CODE_XAI_API_KEY/)
    for (const shell of ['sh', 'pwsh']) {
      const { launch } = renderHarnessPlan('grok-build', { ...settings, shell, tokenEnvVar: 'LOCAL_GATEWAY' }).guide
      const lines = launch.split('\n').map(s => s.trim())
      const start = lines.indexOf('grok')
      const check = lines.findIndex(line => line.includes('LOCAL_GATEWAY'))
      assert.ok(check >= 0 && check < start, shell)
      for (const key of ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY']) {
        const clear = lines.indexOf(shell === 'sh' ? 'unset ' + key : '$env:' + key + ' = $null')
        assert.ok(check < clear && clear < start, shell + ' ' + key)
        assert.throws(() => renderHarnessPlan('grok-build', { ...settings, shell, tokenEnvVar: key }), TypeError)
      }
    }
    assert.deepEqual(contextWindows(Buffer.from('context_window = 64000\n"contextWindow": 5, "context": 5, max = 9')), [64000, 5])
  })

  test('doctor finds a Qwen entry on another wire and reports a changed one', () => home(async deps => {
    const { file } = configTarget('qwen-code', deps)
    const { bytes } = plan('qwen-code', existing['qwen-code'], { wire: 'messages' })
    const state = async () => (await run(['doctor', '--offline'], deps)).checks.find(item => item.id === 'qwen-code').state
    put(file, bytes)
    assert.equal(await state(), 'pass')
    put(file, bytes.toString().replace('"envKey": "SMART_FLASH_TOKEN"', '"envKey": "OTHER"'))
    assert.equal(await state(), 'fail')
    assert.equal((await write('nanocoder', deps, '--token-env=lower')).error, 'args')
  }))
}
