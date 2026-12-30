// Zed 1.33.0 rejects the entire settings file if either OpenAI capability is missing.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { parseJson, planWrite30Patch } from '../../../scripts/cli/write30-patch.mjs'
import { planWrite25Remove } from '../../../scripts/cli/write25-remove.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { entry } from '../../../subscription/gateway-upgrade.ts'
import { renderIdeOrFramework } from '../../../subscription/harness/templates/ides-and-frameworks.mjs'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { home, run, token } from '../0616/harness/e-cli/fixtures.mjs'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const settings = { port: 18432, model, contextWindow: 128000, maxOutputTokens: 8192, tokenEnv: 'SMART_FLASH_TOKEN' }
const provider = root => root.language_models.openai_compatible.smart_flash
const caps = root => provider(root).available_models[0].capabilities
const parse = bytes => parseJson(bytes.toString().replace(/^\uFEFF/, ''), 'zed').root
const old = root => {
  const c = caps(root)
  delete c.parallel_tool_calls
  delete c.prompt_cache_key
  return root
}

test('Zed settings and the manual guide include the two required booleans on OpenAI protocols only', () => {
  for (const wire of ['chat', 'responses', 'messages']) for (const images of [false, true]) {
    const opts = { ...settings, wire, images, id: 'zed' }
    const plan = renderHarnessPlan('zed', opts)
    const guide = JSON.parse(renderIdeOrFramework({ ...opts, base: plan.patch.value.api_url }).snippet)
    const file = parse(planWrite30Patch(undefined, 'zed', opts).bytes)
    const bucket = wire === 'messages' ? 'anthropic_compatible' : 'openai_compatible'
    const expected = wire === 'messages' ? { tools: true, images, prompt_caching: false }
      : { tools: true, images, parallel_tool_calls: false, prompt_cache_key: false, ...(wire === 'responses' && { chat_completions: false }) }
    for (const root of [guide, file, JSON.parse(plan.guide.snippet)]) {
      assert.deepEqual(root.language_models[bucket].smart_flash.available_models[0].capabilities, expected)
    }
  }
})

test('old Zed entries upgrade in place or disconnect directly, leaving comments and user settings intact', () => {
  for (const wire of ['chat', 'responses']) for (const comma of ['', ',']) {
    const opts = { ...settings, wire, images: true }
    const fresh = parse(planWrite30Patch(undefined, 'zed', opts).bytes)
    const cfg = old(structuredClone(fresh))
    cfg.agent = { default_model: { provider: 'smart_flash', model } }
    const text = '\uFEFF' + JSON.stringify(cfg, null, 2)
      .replace('"tools": true,', '"tools": true, /* local note */')
      .replace(wire === 'chat' ? '"images": true' : '"chat_completions": false', '$&' + comma + ' // keep me')
      .replaceAll('\n', '\r\n')
    const original = Buffer.from(text)
    const next = planWrite30Patch(original, 'zed', opts)
    assert.equal(next.status, 'updated')
    assert.equal(next.old, true)
    assert.deepEqual(parse(next.bytes), { ...fresh, agent: cfg.agent })
    assert.ok(next.bytes.toString().startsWith('\uFEFF'))
    assert.match(next.bytes.toString(), /\/\* local note \*\//)
    assert.match(next.bytes.toString(), /\/\/ keep me/)
    assert.doesNotMatch(next.bytes.toString(), /(?<!\r)\n/)
    assert.equal(planWrite30Patch(next.bytes, 'zed', opts).status, 'unchanged')
    for (const data of [original, next.bytes]) {
      const removed = planWrite25Remove(data, 'zed', opts)
      assert.equal(removed.status, 'removed')
      assert.deepEqual(parse(removed.nextBytes).agent, cfg.agent)
    }
    for (const change of [{ tools: false }, { parallel_tool_calls: true }, { prompt_cache_key: false }, { extra: true }]) {
      const mine = structuredClone(cfg)
      Object.assign(caps(mine), change)
      const input = Buffer.from(JSON.stringify(mine))
      for (const op of [planWrite30Patch, planWrite25Remove]) assert.throws(() => op(input, 'zed', opts), /CONFIG_CONFLICT/)
    }
  }
})

test('doctor gives a usable Zed upgrade command for a custom port, model and vision setting', async () => {
  for (const images of [false, true]) await home(async deps => {
    deps.env.MY_LOCAL_TOKEN = token
    const { file } = configTarget('zed', deps)
    const opts = { ...settings, wire: 'responses', port: 19432, model: 'local/flash:1.2', tokenEnv: 'MY_LOCAL_TOKEN', images }
    const flags = ['--port', '19432', '--model', opts.model, '--wire', opts.wire, '--token-env', opts.tokenEnv]
    const doctor = ['doctor', 'zed', '--offline', '--lang', 'en', ...flags]
    const current = parse(planWrite30Patch(undefined, 'zed', opts).bytes)
    const text = JSON.stringify(old(structuredClone(current)))
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, text, { mode: 0o600 })
    const check = (await run(doctor, deps)).checks.at(-1)
    assert.equal(check.code, 'CONFIG_OLD')
    assert.equal(readFileSync(file, 'utf8'), text)
    const command = /init zed --write.*(?=\.$)/.exec(check.action)?.[0]
    assert.ok(command, check.action)
    assert.equal((await run(command.split(' '), deps)).write?.status, 'updated', command)
    assert.deepEqual(parse(readFileSync(file)), current)
    assert.equal(readFileSync(file + '.bak', 'utf8'), text)
    assert.equal((await run(doctor, deps)).checks.at(-1).code, 'OK')
  })
})

test('a Zed panel connection upgrades the old model on restart and refuses to adopt edits', async () => {
  for (const mode of ['receipt', 'pre-digest', 'vision', 'edited', 'stale-scope']) {
    const mustKeep = mode === 'edited' || mode === 'stale-scope'
    const sees = new Set(), f = await ownerFixture({ sees, readSight: async () => {} })
    try {
      const power = enabled => f.command({ kind: 'setGatewayEnabled', enabled })
      const options = { harnessId: 'zed', model, wire: 'openai-responses' }
      const { ticket, error } = await f.command({ kind: 'gatewayPreview', ...options })
      assert.ok(ticket, error)
      const { clientId } = await f.command({ kind: 'gatewayConnect', ticket })
      const file = configTarget('zed', f.deps.connection).file, receipt = join(f.root, 'gateway/connection-' + clientId + '.json')
      f.deps.port = f.initial.port
      await power(false)
      const r = JSON.parse(readFileSync(receipt))
      // The old releases never recorded JSON ownership. Keep the new scope only for the
      // contradictory case: even a matching main digest must not override a stale scope.
      if (mode !== 'stale-scope') delete r.jsonScope
      const original = old(JSON.parse(readFileSync(file)))
      const bytes = Buffer.from(JSON.stringify(original, null, 2) + '\n')
      const opts = { ...settings, port: r.port, wire: 'responses' }
      if (mode === 'pre-digest' || mode === 'vision') {
        delete r.mainDigest
        delete r.createdDigest
      } else {
        r.mainDigest = entry('zed', opts, bytes).digest
        r.createdDigest = contentDigest(bytes)
      }
      writeFileSync(receipt, JSON.stringify(r))
      original.theme = 'My Theme'
      if (mode === 'edited') caps(original).tools = false
      const mine = JSON.stringify(original, null, 2).replace('"tools": true', '"tools": true /* my note */')
      writeFileSync(file, mine)
      if (mode === 'vision') sees.add('nanoPlan')
      const [{ connection }] = (await power(true)).clients
      assert.deepEqual([connection.changed, connection.updateFailed], [mustKeep, false], mode)
      const after = readFileSync(file, 'utf8')
      if (mustKeep) assert.equal(after, mine, mode)
      else {
        assert.match(after, /\/\* my note \*\//)
        assert.deepEqual(caps(parse(after)), { tools: true, images: mode === 'vision', chat_completions: false, parallel_tool_calls: false, prompt_cache_key: false })
        assert.equal((await f.command({ kind: 'gatewayCheck', clientId })).ok, true)
      }
      const gone = await f.command({ kind: 'gatewayDisconnect', clientId })
      assert.deepEqual([gone.revoked, gone.configLeft], [true, mustKeep], mode)
      assert.ok(existsSync(file))
      assert.equal(parse(readFileSync(file)).theme, 'My Theme')
      if (mustKeep) assert.equal(readFileSync(file, 'utf8'), mine, mode)
      assert.equal(f.sent.length, 0)
    } finally { await f.close() }
  }
})

test('a verified Zed image upgrade changes one boolean in place, even with comments and unrelated image flags', async () => {
  for (const [wire, bucket] of [['openai-chat', 'openai_compatible'], ['openai-responses', 'openai_compatible'], ['anthropic-messages', 'anthropic_compatible']]) {
    const sees = new Set(), f = await ownerFixture({ sees, readSight: async () => {} })
    try {
      const power = enabled => f.command({ kind: 'setGatewayEnabled', enabled })
      const { ticket, error } = await f.command({ kind: 'gatewayPreview', harnessId: 'zed', model, wire })
      assert.ok(ticket, error)
      const { clientId } = await f.command({ kind: 'gatewayConnect', ticket })
      const file = configTarget('zed', f.deps.connection).file
      f.deps.port = f.initial.port
      await power(false)
      const root = JSON.parse(readFileSync(file))
      root.my_settings = { images: false, info: '"images": false' }
      const marker = '"im\\u0061ges" /* 我自己的说明 🎨 */ : false'
      const source = '\uFEFF' + JSON.stringify(root, null, 2)
        .replace('"tools": true', '/* "images": false */ "tools": true')
        .replace(/(^\s*)"images": false/m, '$1' + marker)
        .replace('"my_settings": {', '"my_settings": { // local images only')
        .replaceAll('\n', '\r\n') + '\r\n'
      assert.ok(source.includes(marker) && !parse(source).language_models[bucket].smart_flash.available_models[0].capabilities.images)
      writeFileSync(file, source)
      sees.add('nanoPlan')
      const [{ connection }] = (await power(true)).clients
      assert.deepEqual([connection.changed, connection.updateFailed], [false, false], wire)
      const after = readFileSync(file, 'utf8')
      assert.equal(after, source.replace(marker, marker.replace('false', 'true')), wire)
      assert.equal((await f.command({ kind: 'gatewayCheck', clientId })).ok, true)
      await power(false)
      await power(true)
      assert.equal(readFileSync(file, 'utf8'), after, wire)
      const removed = await f.command({ kind: 'gatewayDisconnect', clientId })
      assert.equal(removed.configLeft, false)
      assert.deepEqual(parse(readFileSync(file)).my_settings, root.my_settings)
      assert.equal(f.sent.length, 0)
    } finally { await f.close() }
  }
})
