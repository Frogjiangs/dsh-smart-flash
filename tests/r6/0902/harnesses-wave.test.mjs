import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { parseToml, parseYaml } from '../../../scripts/cli/config-blocks.mjs'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { DEFAULT_MODEL as MODEL, formats } from '../../../scripts/cli/usage.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { getHarness, listHarnesses, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch, previousLaunch, renderCodexLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { model as fixtureModel, ownerFixture } from '../0617/owner/fixture.ts'

const TOKEN_ENV = 'SMART_FLASH_TOKEN'
const FAKE_SECRET = 'sf_0123456789abcdefABCDEF0123456789abcdefAB'
const NEW_WRITE = ['gajae-code', 'docker-agent', 'octofriend', 'mini-swe-agent', 'nullclaw']
const NEW_LAUNCH = ['openclaude', 'ironclaw']
const NEW_STEPS = ['zoo-code', 'qwenpaw', 'workbuddy']
const NEW_ACP = ['toad']
const ALL_NEW = [...NEW_WRITE, ...NEW_LAUNCH, ...NEW_STEPS, ...NEW_ACP]
const TESTED_CLIENTS = new Set(['gajae-code', 'docker-agent', 'octofriend', 'mini-swe-agent', 'nullclaw', 'openclaude'])

const plan = (id, extra = {}) => {
  const row = getHarness(id)
  assert.ok(row, 'missing harness: ' + id)
  return renderHarnessPlan(id, {
    port: 18432, model: MODEL, tokenEnv: TOKEN_ENV,
    ...(row.defaultWire && { wire: row.defaultWire }),
    ...extra,
  })
}

async function withHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-0902-'))
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const env = {
    HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    [TOKEN_ENV]: FAKE_SECRET,
  }
  const deps = { homedir: home, env, pathEntries: [] }
  const cli = (...args) => runCli(args, deps)
  try { return await fn({ dir, home, env, deps, cli }) }
  finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) }
}

test('all 11 new harnesses exist in catalog with localized guides, zero plaintext and valid aliases', () => {
  for (const id of ALL_NEW) {
    const en = getHarness(id, 'en'), zh = getHarness(id, 'zh')
    assert.ok(en && zh, id)
    assert.equal(en.realClientTested, TESTED_CLIENTS.has(id), id)
    assert.equal(zh.realClientTested, en.realClientTested, id)
    for (const lang of ['en', 'zh']) {
      const wires = en.wires.length ? en.wires : [undefined]
      for (const wire of wires) {
        const res = plan(id, { lang, wire, token: FAKE_SECRET })
        assert.ok(!JSON.stringify(res).includes(FAKE_SECRET), id + ' leaked secret')
        assert.equal(res.guide.clientId, id)
        if (wire) {
          assert.match(res.guide.text, /127\.0\.0\.1:18432/)
          assert.match(res.guide.text, /SMART_FLASH_TOKEN/)
          assert.doesNotMatch(res.guide.text, /localhost|0\.0\.0\.0|v1\/v1/)
        } else {
          assert.equal(en.transport, 'acp')
          assert.match(res.guide.snippet, /Harness Bridge MCP/)
        }
      }
    }
  }
  assert.equal(getHarness('gjc')?.id, 'gajae-code')
  assert.equal(getHarness('cagent')?.id, 'docker-agent')
  assert.equal(getHarness('octo')?.id, 'octofriend')
  assert.equal(getHarness('mini')?.id, 'mini-swe-agent')
  assert.equal(getHarness('copaw')?.id, 'qwenpaw')
  assert.equal(getHarness('zoo')?.id, 'zoo-code')
  assert.match(getHarness('roo-code', 'en').note, /zoo-code|Zoo Code/i)
  assert.match(getHarness('roo-code', 'zh').note, /zoo-code|Zoo Code/i)
})

test('Octofriend can open a fresh file and an upgraded Smart Flash-only file on all three protocols', async () => {
  for (const wire of ['chat', 'responses', 'messages']) {
    await withHome(async ({ deps, cli }) => {
      const { file } = configTarget('octofriend', deps)
      const connect = () => cli('init', 'octofriend', '--write', '--wire', wire)
      assert.equal((await connect()).write.status, 'created')
      const fresh = JSON.parse(readFileSync(file, 'utf8'))
      assert.equal(fresh.yourName, 'unknown')
      assert.equal(JSON.parse(plan('octofriend', { wire }).guide.snippet).yourName, 'unknown')
      const old = '\uFEFF' + JSON.stringify({ models: fresh.models }, null, 2).replaceAll('\n', '\r\n') + '\r\n'
      writeFileSync(file, old)
      assert.equal((await connect()).write.status, 'updated')
      const updated = readFileSync(file, 'utf8')
      assert.equal(updated.charCodeAt(0), 0xfeff)
      assert.doesNotMatch(updated, /(?<!\r)\n/)
      assert.deepEqual(JSON.parse(updated.slice(1)), fresh)
      assert.equal((await connect()).write.status, 'unchanged')
      assert.equal((await cli('remove', 'octofriend')).ok, true)
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), { yourName: 'unknown', models: [] })
    })
  }
})

test('Octofriend keeps an existing name and empty model list and rejects invalid names without writing', async () => {
  await withHome(async ({ deps, cli }) => {
    const { file } = configTarget('octofriend', deps)
    mkdirSync(dirname(file), { recursive: true })
    const existing = { yourName: '小林', models: [], vimEmulation: { enabled: true } }
    writeFileSync(file, JSON.stringify(existing))
    assert.equal((await cli('init', 'octofriend', '--write')).ok, true)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).yourName, '小林')
    assert.equal((await cli('remove', 'octofriend')).ok, true)
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), existing)
    const malformed = '{"yourName":23,"models":[]}'
    writeFileSync(file, malformed)
    assert.equal((await cli('init', 'octofriend', '--write')).ok, false)
    assert.equal(readFileSync(file, 'utf8'), malformed)
  })
})

test('Octofriend 0.0.60 can rewrite its file as JSON5 before doctor, reconnect and disconnect', async () => {
  await withHome(async ({ deps, cli }) => {
    const { file } = configTarget('octofriend', deps)
    const connect = () => cli('init', 'octofriend', '--write', '--context-window', '128000')
    assert.equal((await connect()).ok, true)
    const entry = JSON.parse(readFileSync(file, 'utf8')).models[0]
    const body = JSON.stringify(entry, null, 2).replace(/"(\w+)":/g, '$1:').replaceAll('"', "'")
      .replace(/(\]|'|\d|false)\n(\s*})/g, '$1,\n$2')
    const prefix = "{\n  configVersion: 2,\n  // a user's note\n  yourName: 'Sam',\n  models: ["
    const after = prefix + '\n' + body + ',\n  ],\n}'
    writeFileSync(file, after)
    assert.equal((await connect()).write.status, 'unchanged')
    assert.equal(readFileSync(file, 'utf8'), after)
    assert.equal((await cli('doctor', 'octofriend', '--offline')).ok, true)
    assert.equal((await cli('remove', 'octofriend')).ok, true)
    const cleared = readFileSync(file, 'utf8')
    assert.match(cleared, /models:\s*\[\s*\]/)
    assert.ok(cleared.startsWith(prefix))
    assert.equal((await connect()).write.status, 'updated')
  })
})

test('Octofriend preserves JSON5 comments and other models, and rejects duplicate or malformed fields', async () => {
  await withHome(async ({ deps, cli }) => {
    const { file } = configTarget('octofriend', deps)
    mkdirSync(dirname(file), { recursive: true })
    const seed = "\uFEFF{yourName: 'A\\'B', /* keep */ models: [\r\n  {nickname: 'Mine', model: 'other'} , // still mine\r\n],}\r\n"
    writeFileSync(file, seed)
    assert.equal((await cli('init','octofriend','--write')).ok, true)
    assert.equal((await cli('remove','octofriend')).ok, true)
    assert.equal(readFileSync(file,'utf8'), seed)
    for (const bad of ["{yourName: 'Sam', models: [], 'models': []}", "{yourName: 'Sam', models: [,,]}",
      "{yourName: 'Sam', models: [], /*", "{yourName: 'Sam', models: [], a: NaN}", "{models: [], yourName: 'cut}"]) {
      writeFileSync(file, bad)
      assert.equal((await cli('init', 'octofriend','--write')).ok, false)
      assert.equal(readFileSync(file,'utf8'), bad)
    }
  })
})

test('OpenClaude and IronClaw render zero-disk launch files for sh, pwsh, and panel', () => {
  for (const wire of ['messages', 'chat', 'responses']) {
    for (const shell of ['sh', 'pwsh']) {
      const { guide } = plan('openclaude', { wire, shell, contextWindow: 200000, maxOutputTokens: 16384 })
      assert.match(guide.snippet, /OPENCLAUDE_DISABLE_TERMINAL_TITLE/)
      assert.match(guide.snippet, /ENABLE_TOOL_SEARCH/)
      if (wire === 'chat' || wire === 'responses') {
        assert.match(guide.snippet, /OPENCLAUDE_USE_OPENAI/)
        assert.match(guide.snippet, /OPENCLAUDE_OPENAI_CONTEXT_WINDOWS/)
        assert.match(guide.snippet, /OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS/)
      }
      if (wire === 'responses') assert.match(guide.snippet, /OPENAI_API_FORMAT/)
      if (wire === 'messages') assert.match(guide.snippet, /OPENCLAUDE_MAX_CONTEXT_TOKENS/)
    }
    for (const windows of [false, true]) {
      const { script } = panelLaunch('openclaude', plan('openclaude', { wire, shell: 'sh', contextWindow: 200000, maxOutputTokens: 16384 }).guide, MODEL, TOKEN_ENV, windows)
      assert.ok(script && script.includes('openclaude'))
      assert.ok(!script.includes(FAKE_SECRET))
    }
  }
  for (const wire of ['chat', 'messages']) {
    for (const shell of ['sh', 'pwsh']) {
      const { guide } = plan('ironclaw', { wire, shell })
      assert.match(guide.snippet, wire === 'chat' ? /LLM_BACKEND.*openai_compatible/s : /LLM_BACKEND.*anthropic/s)
      assert.match(guide.snippet, /\bironclaw\b/)
    }
    for (const windows of [false, true]) {
      const { script } = panelLaunch('ironclaw', plan('ironclaw', { wire, shell: 'sh' }).guide, MODEL, TOKEN_ENV, windows)
      assert.ok(script && script.includes('ironclaw'))
    }
  }
})

test('all 5 new writable harnesses support write, idempotency, existing merge, doctor, scan, and clean remove with zero plaintext', async () => {
  const seeds = {
    'gajae-code': 'providers:\n  other:\n    baseUrl: "https://example.invalid/v1"\n    api: "openai-completions"\n    apiKey: "OTHER_KEY"\n    models:\n      - id: "other"\n        name: "other"\n',
    'docker-agent': 'providers:\n  other:\n    provider: "openai"\n    base_url: "https://example.invalid/v1"\n    token_key: "OTHER_KEY"\n',
    octofriend: '{\n  "yourName": "dev",\n  "models": [\n    {\n      "type": "standard",\n      "nickname": "Other",\n      "baseUrl": "https://example.invalid/v1",\n      "model": "other",\n      "context": 64000\n    }\n  ]\n}\n',
    nullclaw: '{\n  "agents": {\n    "defaults": {\n      "model": {\n        "primary": "other/model"\n      }\n    }\n  }\n}\n',
  }
  for (const id of NEW_WRITE) {
    assert.ok(Object.hasOwn(formats, id), id + ' missing from formats')
    await withHome(async ({ deps, cli }) => {
      const target = configTarget(id, deps)
      const res1 = await cli('init', id, '--write')
      assert.equal(res1.ok, true, id + ': ' + res1.text)
      assert.equal(res1.write.status, 'created', id)
      const created = readFileSync(target.file, 'utf8')
      assert.ok(!created.includes(FAKE_SECRET), id + ' wrote secret')
      const res2 = await cli('init', id, '--write')
      assert.equal(res2.write.status, 'unchanged', id)
      const doc = await cli('doctor', id, '--offline')
      assert.equal(doc.ok, true, id + ' doctor: ' + doc.text)
      const scan = runScan({ home: deps.homedir, env: deps.env, pathEntries: [], json: true })
      assert.equal(scan.harnesses.find(h => h.id === id)?.status, 'configured', id + ' scan')
      const rem = await cli('remove', id)
      assert.equal(rem.ok, true, id + ' remove: ' + rem.text)
      assert.equal((await cli('remove', id)).write.status, 'absent', id)

      // Existing user config merge + backup + non-destructive remove
      if (seeds[id]) {
        rmSync(target.file + '.remove.bak', { force: true })
        mkdirSync(dirname(target.file), { recursive: true })
        writeFileSync(target.file, seeds[id], 'utf8')
        const merged = await cli('init', id, '--write')
        assert.equal(merged.ok, true, id + ' merge: ' + merged.text)
        assert.equal(merged.write.status, 'updated', id)
        assert.equal(readFileSync(target.file + '.bak', 'utf8'), seeds[id], id + ' backup')
        const afterRemove = await cli('remove', id)
        assert.equal(afterRemove.ok, true, id + ' remove merged: ' + afterRemove.text)
        assert.equal(readFileSync(target.file, 'utf8'), seeds[id], id + ' exact restore')
      }
    })
  }
})

test('panel backup rotation (keep 3) and disconnect clean up all 5 new writable harnesses', async () => {
  for (const id of NEW_WRITE) {
    const f = await ownerFixture()
    try {
      const wireMap = { chat: 'openai-chat', responses: 'openai-responses', messages: 'anthropic-messages', gemini: 'gemini-generate' }
      const wire = wireMap[getHarness(id).defaultWire]
      const preview = await f.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: id, wire })
      assert.equal(preview.ok, true, id + ' preview: ' + JSON.stringify(preview))
      const connected = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
      assert.equal(connected.ok, true, id + ' connect: ' + JSON.stringify(connected))
      const check = await f.command({ kind: 'gatewayCheck', clientId: connected.clientId })
      assert.equal(check.ok, true, id + ' check: ' + JSON.stringify(check))
      const disc = await f.command({ kind: 'gatewayDisconnect', clientId: connected.clientId })
      assert.equal(disc.ok, true, id + ' disconnect: ' + JSON.stringify(disc))
      assert.equal(existsSync(join(f.root, preview.target.slice(2))), false, id + ' pristine file left behind')
    } finally { await f.close() }
  }
  // Verify panel backup rotation caps at 3 .smart-flash-*.bak files across repeated updates
  const f = await ownerFixture()
  try {
    const preview0 = await f.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'gajae-code', wire: 'openai-chat' })
    const file = join(f.root, preview0.target.slice(2))
    const seed = 'providers:\n  other:\n    baseUrl: "https://example.invalid/v1"\n    api: "openai-completions"\n    apiKey: "OTHER_KEY"\n'
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, seed, 'utf8')
    for (let i = 0; i < 3; i++) {
      const p = await f.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'gajae-code', wire: 'openai-chat' })
      const c = await f.command({ kind: 'gatewayConnect', ticket: p.ticket })
      assert.equal(c.ok, true)
      const d = await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })
      assert.equal(d.ok, true)
    }
    const backups = readdirSync(dirname(file)).filter(n => /^models\.yml\.smart-flash-.*\.bak$/.test(n))
    assert.equal(backups.length, 3, 'expected exactly 3 rotated backups, got ' + backups.length)
    assert.equal(readFileSync(file, 'utf8'), seed)
  } finally { await f.close() }
})

test('images boolean toggle works cleanly across new and upgraded tools without regressing vision', () => {
  // Gajae-Code: input: [text] vs [text, image]
  assert.deepEqual(plan('gajae-code').patch.value.models[0].input, ['text'])
  assert.deepEqual(plan('gajae-code', { images: true }).patch.value.models[0].input, ['text', 'image'])
  // Octofriend: modalities.image.enabled false vs true
  assert.equal(plan('octofriend').patch.value.modalities.image.enabled, false)
  assert.equal(plan('octofriend', { images: true }).patch.value.modalities.image.enabled, true)
  // OpenCode 2.x: capabilities input ["text"] vs ["text", "image"]
  for (const wire of ['chat', 'responses', 'messages']) {
    assert.deepEqual(plan('opencode', { wire }).patch.value.models[MODEL].capabilities, { input: ['text'], output: ['text'] })
    assert.deepEqual(plan('opencode', { wire, images: true }).patch.value.models[MODEL].capabilities, { input: ['text', 'image'], output: ['text'] })
  }
  // Codex CLI: features.view_image=false vs true in launch and profile
  assert.match(renderCodexLaunch({ model: MODEL }), /features\.view_image=false/)
  assert.match(renderCodexLaunch({ model: MODEL, images: true }), /features\.view_image=true/)
  // Zoo Code & WorkBuddy: image toggle in guide
  assert.match(plan('zoo-code', { images: false }).guide.text, /Image Support = off/)
  assert.match(plan('zoo-code', { images: true }).guide.text, /Image Support = on/)
  assert.equal(JSON.parse(plan('workbuddy').guide.snippet).models[0].supportsImages, false)
  assert.equal(JSON.parse(plan('workbuddy', { images: true }).guide.snippet).models[0].supportsImages, true)
})

test('VS Code Copilot BYOK 2027-02 migration merges chat.agentHost.byokModels.enabled safely and cleans up without touching user settings', async () => {
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    const settingsFile = join(target.directory, 'settings.json')
    const userJsonc = [
      '// My VS Code settings',
      '{',
      '  "editor.fontSize": 14, // keep me',
      '  "terminal.integrated.fontFamily": "monospace",',
      '}',
      '',
    ].join('\n')
    mkdirSync(target.directory, { recursive: true })
    writeFileSync(settingsFile, userJsonc, 'utf8')

    // Dry-run must not touch settings.json or chatLanguageModels.json
    const dry = await cli('init', 'copilot-byok', '--write', '--dry-run')
    assert.equal(dry.ok, true, dry.text)
    assert.equal(readFileSync(settingsFile, 'utf8'), userJsonc)
    assert.equal(existsSync(target.file), false)

    // Write merges only chat.agentHost.byokModels.enabled: true and backs up settings.json
    const written = await cli('init', 'copilot-byok', '--write')
    assert.equal(written.ok, true, written.text)
    const afterWrite = readFileSync(settingsFile, 'utf8')
    assert.ok(afterWrite.includes('// My VS Code settings'))
    assert.ok(afterWrite.includes('"editor.fontSize": 14, // keep me'))
    assert.ok(afterWrite.includes('"chat.agentHost.byokModels.enabled": true'))
    assert.equal(readFileSync(settingsFile + '.bak', 'utf8'), userJsonc)

    // Repeat write is idempotent
    const repeat = await cli('init', 'copilot-byok', '--write')
    assert.equal(repeat.ok, true, repeat.text)
    assert.equal(repeat.write.status, 'unchanged')

    // CLI remove removes Smart Flash from chatLanguageModels.json and leaves settings.json untouched with a note
    const removed = await cli('remove', 'copilot-byok')
    assert.equal(removed.ok, true, removed.text)
    assert.equal(readFileSync(settingsFile, 'utf8'), afterWrite)
    assert.match(removed.text, /chat\.agentHost\.byokModels\.enabled/)
    assert.equal(existsSync(settingsFile + '.remove.bak'), false)
  })

  // Explicit false in settings.json must refuse with CONFIG_CONFLICT rather than silently overwriting
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    const settingsFile = join(target.directory, 'settings.json')
    mkdirSync(target.directory, { recursive: true })
    const denied = '{\n  "chat.agentHost.byokModels.enabled": false\n}\n'
    writeFileSync(settingsFile, denied, 'utf8')
    const res = await cli('init', 'copilot-byok', '--write')
    assert.equal(res.ok, false)
    assert.equal(res.error, 'CONFIG_CONFLICT')
    assert.equal(readFileSync(settingsFile, 'utf8'), denied)
    assert.equal(existsSync(target.file), false)
  })

  // Panel connect/disconnect preserves pre-existing chat.agentHost.byokModels.enabled: true and rotates up to 3 backups
  const f = await ownerFixture()
  try {
    const preview = await f.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'copilot-byok', wire: 'openai-chat' })
    const settingsFile = join(dirname(join(f.root, preview.target.slice(2))), 'settings.json')
    mkdirSync(dirname(settingsFile), { recursive: true })
    const preset = '{\n  "editor.tabSize": 2,\n  "chat.agentHost.byokModels.enabled": true\n}\n'
    writeFileSync(settingsFile, preset, 'utf8')
    const connected = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
    assert.equal(connected.ok, true)
    assert.equal(readFileSync(settingsFile, 'utf8'), preset)
    const disc = await f.command({ kind: 'gatewayDisconnect', clientId: connected.clientId })
    assert.equal(disc.ok, true)
    // User already had byokModels.enabled: true before connecting, so disconnect must keep it!
    assert.equal(readFileSync(settingsFile, 'utf8'), preset)
    // When Smart Flash adds the key itself across repeated connects/disconnects, settings.json backups rotate at 3 and restore cleanly
    const plain = '{\n  "editor.tabSize": 2\n}\n'
    writeFileSync(settingsFile, plain, 'utf8')
    for (let i = 0; i < 3; i++) {
      const p = await f.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'copilot-byok', wire: 'openai-chat' })
      const c = await f.command({ kind: 'gatewayConnect', ticket: p.ticket })
      assert.equal(c.ok, true)
      assert.match(readFileSync(settingsFile, 'utf8'), /"chat\.agentHost\.byokModels\.enabled": true/)
      const d = await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })
      assert.equal(d.ok, true)
      assert.equal(readFileSync(settingsFile, 'utf8'), plain)
    }
    const vsBackups = readdirSync(dirname(settingsFile)).filter(n => /^settings\.json\.smart-flash-.*\.bak$/.test(n))
    assert.equal(vsBackups.length, 3, 'expected 3 rotated settings.json backups, got ' + vsBackups.length)
  } finally { await f.close() }

  // Guides no longer instruct switching Copilot to Local
  for (const lang of ['en', 'zh']) {
    const { guide } = plan('copilot-byok', { lang })
    assert.doesNotMatch(guide.text, /change Copilot to Local|把 Copilot 改为 Local/i)
    assert.match(guide.text, /chat\.agentHost\.byokModels\.enabled/)
  }
})

test('2027 compatibility hardening for Claude Code, Codex CLI, Hermes, Zed, and NanoClaw v2', () => {
  // Claude Code: context window + 1M disable + fallback/summary/env-scrub + previousLaunch compatibility
  for (const windows of [false, true]) {
    const guide = plan('claude-code', { shell: 'sh', contextWindow: 200000, maxOutputTokens: 16384 }).guide
    const { script } = panelLaunch('claude-code', guide, MODEL, TOKEN_ENV, windows)
    for (const key of [
      'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_DISABLE_1M_CONTEXT',
      'CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK', 'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES',
      'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
    ]) assert.ok(script.includes(key), 'claude-code missing ' + key)
    const stripped = previousLaunch(script)
    for (const key of [
      'CLAUDE_CODE_DISABLE_1M_CONTEXT', 'CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK',
      'CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
    ]) assert.ok(!stripped.includes(key), 'previousLaunch kept ' + key)
  }

  // Codex CLI: capabilities.remote_compaction, external_web_access, supports_standalone_web_search, default_subagent_model
  const codex = plan('codex-cli', { contextWindow: 200000 })
  assert.equal(codex.patch.value.supports_standalone_web_search, false)
  assert.deepEqual(codex.patch.value.capabilities, { remote_compaction: 'unsupported', external_web_access: false })
  assert.match(codex.guide.launch, /agents\.default_subagent_model/)
  const codexBytes = planPatch(undefined, 'codex-cli', codex.patch, { port: 18432, model: MODEL, tokenEnvVar: TOKEN_ENV, wire: 'responses', lang: 'en' }).bytes
  assert.deepEqual(parseToml(codexBytes.toString('utf8'), 'codex-cli').root.model_providers.smart_flash, codex.patch.value)
  assert.equal(planRemoval({ id: 'codex-cli' }, codexBytes).nextBytes.toString('utf8'), '')

  // Hermes: api_mode across chat, responses, messages
  for (const [wire, mode] of [['chat', 'chat_completions'], ['responses', 'codex_responses'], ['messages', 'anthropic_messages']]) {
    const h = plan('hermes', { wire })
    assert.equal(h.patch.value.api_mode, mode)
    assert.equal('transport' in h.patch.value, false)
    const bytes = planPatch(undefined, 'hermes', h.patch, { port: 18432, model: MODEL, tokenEnvVar: TOKEN_ENV, wire, lang: 'en' }).bytes
    assert.equal(parseYaml(bytes.toString('utf8'), 'hermes').root.providers.smart_flash.api_mode, mode)
  }

  // Zed: Responses wire uses openai_compatible with capabilities.chat_completions: false
  const zedResp = plan('zed', { wire: 'responses' })
  assert.equal(zedResp.patch.ownedPath, 'language_models.openai_compatible.smart_flash')
  assert.deepEqual(zedResp.patch.value.available_models[0].capabilities, { tools: true, images: false, parallel_tool_calls: false, prompt_cache_key: false, chat_completions: false })
  const zedRespImg = plan('zed', { wire: 'responses', images: true })
  assert.deepEqual(zedRespImg.patch.value.available_models[0].capabilities, { tools: true, images: true, parallel_tool_calls: false, prompt_cache_key: false, chat_completions: false })

  // NanoClaw v2: nanocoai/nanoclaw with chat (opencode backend) and messages (claude backend)
  const ncChat = plan('nanoclaw', { wire: 'chat' })
  assert.match(ncChat.guide.snippet, /OPENCODE_MODEL_INPUT_MODALITIES=text/)
  assert.match(ncChat.guide.text, /nanocoai\/nanoclaw|Iron Vault|OneCLI/i)
  const ncChatImg = plan('nanoclaw', { wire: 'chat', images: true })
  assert.match(ncChatImg.guide.snippet, /OPENCODE_MODEL_INPUT_MODALITIES=image/)
  const ncMsg = plan('nanoclaw', { wire: 'messages' })
  assert.match(ncMsg.guide.snippet, /ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:18432/)
})
