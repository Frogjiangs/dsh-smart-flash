import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { DEFAULT_MODEL as MODEL } from '../../../scripts/cli/usage.mjs'
import { planVscodeByokDisable, planVscodeByokEnable } from '../../../scripts/cli/vscode-settings.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { getHarness, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { model as fixtureModel, ownerFixture } from '../0617/owner/fixture.ts'

const TOKEN_ENV = 'SMART_FLASH_TOKEN'
const FAKE_SECRET = 'sf_0123456789abcdefABCDEF0123456789abcdefAB'

const plan = (id, extra = {}) => {
  const row = getHarness(id)
  return renderHarnessPlan(id, {
    port: 18432, model: MODEL, tokenEnv: TOKEN_ENV,
    ...(row.defaultWire && { wire: row.defaultWire }), ...extra,
  })
}

async function withHome(fn, extraEnv = {}, extraDeps = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-0902-rev-'))
  const home = join(dir, 'home')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const env = {
    HOME: home, USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    [TOKEN_ENV]: FAKE_SECRET,
    ...extraEnv,
  }
  const deps = { homedir: home, env, pathEntries: [], ...extraDeps }
  const cli = (...args) => runCli(args, deps)
  try { return await fn({ dir, home, env, deps, cli }) }
  finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) }
}

test('P1-1: CLI remove copilot-byok preserves pre-existing BYOK setting and never deletes settings.json', async () => {
  for (const [label, seed] of [
    ['solo key', '{\n  "chat.agentHost.byokModels.enabled": true\n}\n'],
    ['with siblings', '// mine\n{\n  "editor.fontSize": 14,\n  "chat.agentHost.byokModels.enabled": true\n}\n'],
  ]) {
    await withHome(async ({ deps, cli }) => {
      const target = configTarget('copilot-byok', deps)
      const settingsFile = join(target.directory, 'settings.json')
      mkdirSync(target.directory, { recursive: true })
      writeFileSync(settingsFile, seed, 'utf8')
      assert.equal((await cli('init', 'copilot-byok', '--write')).ok, true, label)
      const remEn = await cli('remove', 'copilot-byok')
      assert.equal(remEn.ok, true, label + ': ' + remEn.text)
      assert.equal(existsSync(settingsFile), true, label + ' deleted settings.json')
      assert.equal(readFileSync(settingsFile, 'utf8'), seed, label + ' modified settings.json')
      assert.equal(existsSync(settingsFile + '.remove.bak'), false, label + ' touched settings.json backup')
      assert.match(remEn.text, /chat\.agentHost\.byokModels\.enabled/)
    })
  }
  // When init --write previously created settings.json.bak, remove reminds the user to move it too.
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    const settingsFile = join(target.directory, 'settings.json')
    mkdirSync(target.directory, { recursive: true })
    writeFileSync(settingsFile, '{\n  "editor.fontSize": 14\n}\n', 'utf8')
    assert.equal((await cli('init', 'copilot-byok', '--write')).ok, true)
    const remZh = await cli('remove', 'copilot-byok', '--lang', 'zh')
    assert.equal(remZh.ok, true, remZh.text)
    assert.match(remZh.text, /settings\.json\.bak/)
    assert.match(remZh.text, /保留.*chat\.agentHost\.byokModels\.enabled/)
  })
})

test('P1-2: nullclaw remove, scan and doctor never claim user local Anthropic proxies', async () => {
  const userProxies = [
    '{"models":{"providers":{"anthropic":{"base_url":"http://127.0.0.1:8080","api_key":"sk-user-owned"}}}}',
    '{"models":{"providers":{"anthropic":{"base_url":"http://localhost:4000"}}}}',
    '{"models":{"providers":{"anthropic":{"base_url":"http://127.0.0.1:18432","api_key":"sk-user-owned"}}}}',
    '{"models":{"providers":{"anthropic":{"base_url":"http://127.0.0.1:19999"}}}}',
  ]
  for (const content of userProxies) {
    assert.throws(() => planRemoval({ id: 'nullclaw' }, Buffer.from(content)), { message: 'CONFIG_CONFLICT' }, content)
    await withHome(async ({ deps, cli }) => {
      const target = configTarget('nullclaw', deps)
      mkdirSync(target.directory, { recursive: true })
      writeFileSync(target.file, content, 'utf8')
      const rem = await cli('remove', 'nullclaw')
      assert.equal(rem.ok, false, content)
      assert.equal(rem.error, 'CONFIG_CONFLICT', content)
      assert.equal(readFileSync(target.file, 'utf8'), content, 'must not alter user file')
      const scan = runScan({ home: deps.homedir, env: deps.env, pathEntries: [], json: true })
      const row = scan.harnesses.find(h => h.id === 'nullclaw')
      if (!content.includes(':19999')) {
        assert.equal(row?.status, 'detected-unconfigured', 'scan false positive for ' + content)
      }
      const docAll = await cli('doctor', '--offline')
      const ncCheck = docAll.checks.find(c => c.id === 'nullclaw')
      assert.equal(ncCheck?.state, 'skip', 'global doctor false alarm for ' + content)
      assert.equal(ncCheck?.code, 'CONFIG_MISSING')
    })
  }
  // Passing matching --port removes an exact base_url-only Smart Flash entry cleanly.
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('nullclaw', deps)
    assert.equal((await cli('init', 'nullclaw', '--write', '--port', '19999')).ok, true)
    assert.equal((await cli('remove', 'nullclaw')).error, 'CONFIG_CONFLICT')
    const rem = await cli('remove', 'nullclaw', '--port', '19999')
    assert.equal(rem.ok, true, rem.text)
    assert.equal(readFileSync(target.file, 'utf8'), '{}\n')
  })
})

test('P1-3: mini-swe-agent overlays built-in mini.yaml, uses litellm_response, and skips wizard via MSWEA_CONFIGURED', () => {
  assert.equal(plan('mini-swe-agent', { wire: 'responses' }).patch.value.model.model_class, 'litellm_response')
  for (const wire of ['chat', 'responses', 'messages', 'gemini']) {
    for (const shell of ['sh', 'pwsh']) {
      const { guide } = plan('mini-swe-agent', { wire, shell })
      assert.match(guide.launch, /MSWEA_CONFIGURED/)
      assert.match(guide.launch, shell === 'sh'
        ? /mini -c mini\.yaml -c "\$HOME\/\.config\/mini-swe-agent\/smart-flash\.yaml"/
        : /mini -c mini\.yaml -c \(Join-Path \$HOME '\.config\/mini-swe-agent\/smart-flash\.yaml'\)/)
      assert.doesNotMatch(guide.launch, /~\/\.config\/mini-swe-agent/)
      assert.match(guide.launch, shell === 'sh' ? /unset MSWEA_MINI_CONFIG_PATH/ : /\$env:MSWEA_MINI_CONFIG_PATH = \$null/)
      assert.doesNotMatch(guide.launch, /export MSWEA_MINI_CONFIG_PATH|\$env:MSWEA_MINI_CONFIG_PATH = Join-Path/)
      if (shell === 'pwsh') assert.doesNotMatch(guide.launch, /"/)
    }
    const { script: winCmd } = panelLaunch('mini-swe-agent', plan('mini-swe-agent', { wire, shell: 'sh' }).guide, MODEL, TOKEN_ENV, true)
    assert.match(winCmd, /set "MSWEA_CONFIGURED=true"/)
    assert.match(winCmd, /set "MSWEA_MINI_CONFIG_PATH="/)
    assert.match(winCmd, /call mini -c mini\.yaml -c "%%USERPROFILE%%\\\.config\\mini-swe-agent\\smart-flash\.yaml"/)
    const { script: shScript } = panelLaunch('mini-swe-agent', plan('mini-swe-agent', { wire, shell: 'sh' }).guide, MODEL, TOKEN_ENV, false)
    assert.match(shScript, /export MSWEA_CONFIGURED='true'/)
    assert.match(shScript, /exec mini -c mini\.yaml -c "\$HOME\/\.config\/mini-swe-agent\/smart-flash\.yaml" "\$@"/)
  }
})

test('P1-4: docker-agent always uses ~/.config/cagent/config.yaml and refuses override env vars', async () => {
  for (const [platform, home, env] of [
    ['win32', 'C:\\Users\\alice', { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' }],
    ['linux', '/home/alice', { XDG_CONFIG_HOME: '/home/alice/.alt-config' }],
    ['darwin', '/Users/alice', { XDG_CONFIG_HOME: '/Users/alice/.alt-config' }],
  ]) {
    const t = configTarget('docker-agent', { homedir: home, platform, env })
    assert.equal(t.display, '~/.config/cagent/config.yaml', platform)
    assert.ok(t.file.replaceAll('\\', '/').endsWith('/.config/cagent/config.yaml'), platform + ': ' + t.file)
    for (const bad of ['DOCKER_AGENT_CONFIG_DIR', 'CAGENT_CONFIG_DIR']) {
      assert.throws(() => configTarget('docker-agent', { homedir: home, platform, env: { ...env, [bad]: home } }), { message: 'CONFIG_CONFLICT' })
    }
  }
  await withHome(async ({ home, env }) => {
    const file = join(home, '.config', 'cagent', 'config.yaml')
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'providers:\n  smart_flash:\n    provider: "openai"\n', 'utf8')
    const scan = runScan({ home, env: { ...env, XDG_CONFIG_HOME: join(home, 'custom-xdg') }, pathEntries: [], json: true })
    assert.equal(scan.harnesses.find(h => h.id === 'docker-agent')?.status, 'configured')
  })
})

test('P1-5: OpenCode 2.x uses capabilities.{input,output} instead of modalities, while 1.x keeps modalities', () => {
  for (const wire of ['chat', 'responses', 'messages']) {
    const off = plan('opencode', { wire }).patch.value.models[MODEL]
    const on = plan('opencode', { wire, images: true }).patch.value.models[MODEL]
    assert.deepEqual(off.capabilities, { input: ['text'], output: ['text'] })
    assert.deepEqual(on.capabilities, { input: ['text', 'image'], output: ['text'] })
    assert.equal('modalities' in off, false)
    assert.equal('modalities' in on, false)
  }
  const v1 = plan('opencode', { wire: 'chat', opencodeVersion: 1, images: true }).patch.value.models[MODEL]
  assert.deepEqual(v1.modalities, { input: ['text', 'image'], output: ['text'] })
})

test('P1-6: 0.9.1 CLI entries for Codex, Hermes, OpenCode v2 and Copilot BYOK upgrade cleanly and pass doctor with CONFIG_OLD', async () => {
  // 1. Codex 0.9.1 pure 5-row table
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('codex-cli', deps)
    mkdirSync(target.directory, { recursive: true })
    const oldCodex = [
      '# mine', 'model = "x"', '',
      '[model_providers.smart_flash]',
      'name = "Smart Flash"',
      'base_url = "http://127.0.0.1:18432/v1"',
      'env_key = "SMART_FLASH_TOKEN"',
      'wire_api = "responses"',
      'supports_websockets = false', '',
    ].join('\r\n')
    writeFileSync(target.file, oldCodex, 'utf8')
    const doc = await cli('doctor', 'codex-cli', '--offline')
    assert.equal(doc.ok, true, doc.text)
    assert.equal(doc.checks.find(c => c.id === 'codex-cli').code, 'CONFIG_OLD')
    const up = await cli('init', 'codex-cli', '--write')
    assert.equal(up.ok, true, up.text)
    assert.equal(up.write.status, 'updated')
    assert.match(readFileSync(target.file, 'utf8'), /capabilities\.remote_compaction = "unsupported"/)
    assert.equal((await cli('init', 'codex-cli', '--write')).write.status, 'unchanged')
  })

  // 2. Hermes 0.9.1 transport: "chat_completions" alongside another provider with transport
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('hermes', deps)
    mkdirSync(target.directory, { recursive: true })
    const oldHermes = [
      '# keep',
      'providers:',
      '  other:',
      '    base_url: "https://example.invalid/v1"',
      '    transport: "chat_completions"',
      '  smart_flash:',
      '    base_url: "http://127.0.0.1:18432/v1"',
      '    key_env: "SMART_FLASH_TOKEN"',
      '    transport: "chat_completions"',
      '    models:',
      '      "' + MODEL + '": {}',
      '',
    ].join('\n')
    writeFileSync(target.file, oldHermes, 'utf8')
    const doc = await cli('doctor', 'hermes', '--offline')
    assert.equal(doc.ok, true, doc.text)
    const check = doc.checks.find(c => c.id === 'hermes')
    assert.equal(check.code, 'CONFIG_OLD')
    assert.match(check.action, /init hermes --write/)
    const up = await cli('init', 'hermes', '--write')
    assert.equal(up.ok, true, up.text)
    assert.equal(up.write.status, 'updated')
    const text = readFileSync(target.file, 'utf8')
    assert.match(text, /other:\n    base_url: "https:\/\/example\.invalid\/v1"\n    transport: "chat_completions"/)
    assert.match(text, /smart_flash:[\s\S]*api_mode: "chat_completions"/)
    assert.equal((await cli('init', 'hermes', '--write')).write.status, 'unchanged')
    // User-edited entry still conflicts
    writeFileSync(target.file, oldHermes.replace('transport: "chat_completions"\n    models:', 'transport: "chat_completions" # mine\n    models:'), 'utf8')
    rmSync(target.file + '.bak', { force: true })
    assert.equal((await cli('init', 'hermes', '--write')).error, 'CONFIG_CONFLICT')
  })

  // 3. OpenCode v2 0.9.1 without capabilities (with BOM + CRLF + sibling provider)
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('opencode', deps)
    mkdirSync(target.directory, { recursive: true })
    const oldOc = '\uFEFF' + JSON.stringify({
      providers: {
        other: { name: 'Other' },
        smart_flash: {
          name: 'Smart Flash (OpenCode v2)',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:18432/v1' },
          env: [TOKEN_ENV],
          models: { [MODEL]: { name: MODEL } },
        },
      },
    }, null, 2).replaceAll('\n', '\r\n') + '\r\n'
    writeFileSync(target.file, oldOc, 'utf8')
    const doc = await cli('doctor', 'opencode', '--offline')
    assert.equal(doc.ok, true, doc.text)
    assert.equal(doc.checks.find(c => c.id === 'opencode').code, 'CONFIG_OLD')
    const up = await cli('init', 'opencode', '--write')
    assert.equal(up.ok, true, up.text)
    assert.equal(up.write.status, 'updated')
    const parsed = JSON.parse(readFileSync(target.file, 'utf8').replace(/^\uFEFF/, ''))
    assert.deepEqual(parsed.providers.smart_flash.models[MODEL].capabilities, { input: ['text'], output: ['text'] })
    assert.deepEqual(parsed.providers.other, { name: 'Other' })
    assert.equal((await cli('init', 'opencode', '--write')).write.status, 'unchanged')
    // User-edited entry still conflicts
    writeFileSync(target.file, oldOc.replace('"name": "Smart Flash (OpenCode v2)"', '"name": "Edited"'), 'utf8')
    rmSync(target.file + '.bak', { force: true })
    assert.equal((await cli('init', 'opencode', '--write')).error, 'CONFIG_CONFLICT')
  })

  // 4. Copilot BYOK 0.9.1 without contextWindow, preserving VS Code saved secret reference
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    mkdirSync(target.directory, { recursive: true })
    const savedSecret = '${input:chat.lm.secret.keepme99}'
    const { contextWindow: wantCtx, ...legacyModel } = plan('copilot-byok').patch.value.models[0]
    const oldCp = JSON.stringify([
      { name: 'Other', vendor: 'customendpoint', models: [] },
      { ...plan('copilot-byok').patch.value, apiKey: savedSecret, models: [legacyModel] },
    ], null, 2) + '\n'
    writeFileSync(target.file, oldCp, 'utf8')
    const doc = await cli('doctor', 'copilot-byok', '--offline')
    assert.equal(doc.ok, true, doc.text)
    assert.equal(doc.checks.find(c => c.id === 'copilot-byok').code, 'CONFIG_OLD')
    const up = await cli('init', 'copilot-byok', '--write')
    assert.equal(up.ok, true, up.text)
    assert.equal(up.write.status, 'updated')
    const parsed = JSON.parse(readFileSync(target.file, 'utf8'))
    assert.equal(parsed[1].apiKey, savedSecret, 'must keep VS Code saved secret reference')
    assert.equal(parsed[1].models[0].contextWindow, wantCtx)
    assert.equal((await cli('init', 'copilot-byok', '--write')).write.status, 'unchanged')
    // User-edited entry still conflicts
    writeFileSync(target.file, oldCp.replace('"streaming": true', '"streaming": false'), 'utf8')
    rmSync(target.file + '.bak', { force: true })
    assert.equal((await cli('init', 'copilot-byok', '--write')).error, 'CONFIG_CONFLICT')
  })
})

test('P2-1: OpenClaude pwsh script contains zero double quotes and delivers valid JSON in Windows PowerShell 5.1', () => {
  for (const wire of ['chat', 'responses']) {
    const { guide } = plan('openclaude', { wire, shell: 'pwsh', contextWindow: 200000, maxOutputTokens: 16384 })
    assert.doesNotMatch(guide.snippet, /"/, wire + ' pwsh must not contain double quotes')
    if (process.platform === 'win32') {
      const probed = guide.snippet.replace(
        '\nopenclaude\n',
        "\n& $env:NODE_EXE -e 'console.log(JSON.stringify([process.env.OPENCLAUDE_OPENAI_CONTEXT_WINDOWS,process.env.OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS]))'\n",
      )
      const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(probed, 'utf16le').toString('base64')], {
        encoding: 'utf8',
        env: { ...process.env, NODE_EXE: process.execPath, [TOKEN_ENV]: FAKE_SECRET },
      })
      assert.equal(res.status, 0, res.stderr)
      const [ctxRaw, outRaw] = JSON.parse(res.stdout.trim())
      assert.deepEqual(JSON.parse(ctxRaw), { [MODEL]: 200000 })
      assert.deepEqual(JSON.parse(outRaw), { [MODEL]: 16384 })
    }
  }
})

test('P2-2: copilot-byok rolls back main file if settings.json write fails, and panel disconnect rolls back settings.json on failure', async () => {
  // Fresh chatLanguageModels.json rolled back when settings.json publish throws
  let calls = 0
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    const res = await cli('init', 'copilot-byok', '--write')
    assert.equal(res.ok, false)
    assert.equal(res.write.published, false)
    assert.equal(existsSync(target.file), false, 'fresh chatLanguageModels.json must be rolled back')
  }, {}, { beforePublish() { if (++calls === 2) throw Object.assign(new Error('fail'), { code: 'EIO' }) } })

  // Existing chatLanguageModels.json restored to exact bytes when settings.json publish throws
  calls = 0
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    const seed = '[\n  {\n    "name": "Existing"\n  }\n]\n'
    mkdirSync(target.directory, { recursive: true })
    writeFileSync(target.file, seed, 'utf8')
    const res = await cli('init', 'copilot-byok', '--write')
    assert.equal(res.ok, false)
    assert.equal(res.write.published, false)
    assert.equal(readFileSync(target.file, 'utf8'), seed, 'existing file must be restored')
    assert.equal(existsSync(target.file + '.bak'), false, 'rolled-back backup must be removed')
  }, {}, { beforePublish() { if (++calls === 2) throw Object.assign(new Error('fail'), { code: 'EIO' }) } })

  // Panel disconnect: if chatLanguageModels.json fails first, settings.json stays untouched; if settings.json is malformed or read-only, main entry is still removed and settings.json is reported
  let failFirst = false
  const f1 = await ownerFixture({ connection: { beforePublish() { if (failFirst) throw Error('CONFIG_CHANGED') } } })
  try {
    const preview = await f1.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'copilot-byok', wire: 'openai-chat' })
    const settingsFile = join(dirname(join(f1.root, preview.target.slice(2))), 'settings.json')
    mkdirSync(dirname(settingsFile), { recursive: true })
    writeFileSync(settingsFile, '{\n  "editor.tabSize": 2\n}\n', 'utf8')
    const connected = await f1.command({ kind: 'gatewayConnect', ticket: preview.ticket })
    assert.equal(connected.ok, true)
    const connectedSettings = readFileSync(settingsFile, 'utf8')
    failFirst = true
    const disc = await f1.command({ kind: 'gatewayDisconnect', clientId: connected.clientId })
    assert.equal(disc.ok, false)
    assert.equal(readFileSync(settingsFile, 'utf8'), connectedSettings, 'settings.json must stay untouched when main removal fails')
  } finally { await f1.close() }

  for (const mode of ['malformed', 'readonly']) {
    const f2 = await ownerFixture()
    let settingsFile
    try {
      const preview = await f2.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'copilot-byok', wire: 'openai-chat' })
      const chatFile = join(f2.root, preview.target.slice(2))
      settingsFile = join(dirname(chatFile), 'settings.json')
      mkdirSync(dirname(settingsFile), { recursive: true })
      writeFileSync(settingsFile, '{\n  "editor.tabSize": 2\n}\n', 'utf8')
      const connected = await f2.command({ kind: 'gatewayConnect', ticket: preview.ticket })
      assert.equal(connected.ok, true)
      if (mode === 'malformed') writeFileSync(settingsFile, '{ broken jsonc', 'utf8')
      else chmodSync(settingsFile, 0o444)
      const disc = await f2.command({ kind: 'gatewayDisconnect', clientId: connected.clientId })
      assert.equal(existsSync(chatFile), false, mode + ': chatLanguageModels.json entry must still be removed')
      assert.equal(disc.ok, false, mode)
      assert.equal(disc.configLeft, true, mode)
      assert.match(disc.target, /settings\.json$/, mode + ' must report settings.json as leftover')
    } finally {
      if (settingsFile && existsSync(settingsFile)) try { chmodSync(settingsFile, 0o600) } catch {}
      await f2.close()
    }
  }
})

test('P2-3: empty/BOM/mixed-EOL settings.json work, and 0.9.1 panel Copilot upgrade tolerates false, missing, readonly or locked settings.json', async () => {
  for (const input of ['', '   \n', '\uFEFF', '{\r\n  "editor.fontSize": 14\n}\r\n']) {
    const enabled = planVscodeByokEnable(Buffer.from(input, 'utf8'))
    assert.equal(enabled.status, 'updated')
    assert.match(enabled.bytes.toString('utf8'), /"chat\.agentHost\.byokModels\.enabled": true/)
  }
  for (const empty of ['', '  \n', '\uFEFF']) {
    assert.equal(planVscodeByokDisable(Buffer.from(empty, 'utf8')).status, 'absent')
  }

  for (const kind of ['false', 'missing', 'readonly', 'locked']) {
    const f = await ownerFixture()
    let settingsFile
    try {
      const preview = await f.command({ kind: 'gatewayPreview', model: fixtureModel, harnessId: 'copilot-byok', wire: 'openai-chat' })
      const chatFile = join(f.root, preview.target.slice(2))
      settingsFile = join(dirname(chatFile), 'settings.json')
      const connected = await f.command({ kind: 'gatewayConnect', ticket: preview.ticket })
      assert.equal(connected.ok, true)
      const receiptFile = join(f.root, 'gateway', 'connection-' + connected.clientId + '.json')
      const r = JSON.parse(readFileSync(receiptFile, 'utf8'))
      delete r.byokSetting
      writeFileSync(receiptFile, JSON.stringify(r))
      if (kind === 'missing') rmSync(settingsFile, { force: true })
      else if (kind === 'false') writeFileSync(settingsFile, '{\n  "chat.agentHost.byokModels.enabled": false\n}\n', 'utf8')
      else {
        writeFileSync(settingsFile, '{\n  "editor.tabSize": 2\n}\n', 'utf8')
        if (kind === 'readonly') chmodSync(settingsFile, 0o444)
        else writeFileSync(settingsFile + '.lock', '', 'utf8')
      }
      f.deps.port = f.initial.port
      await f.command({ kind: 'setGatewayEnabled', enabled: false })
      const { clients } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
      assert.equal(clients[0].connection.changed, false, kind)
      assert.equal(clients[0].connection.updateFailed, false, kind)
      if (kind === 'missing') assert.match(readFileSync(settingsFile, 'utf8'), /"chat\.agentHost\.byokModels\.enabled": true/)
    } finally {
      if (settingsFile && existsSync(settingsFile)) try { chmodSync(settingsFile, 0o600) } catch {}
      await f.close()
    }
  }
})

test('P2-4: settings.json BACKUP_EXISTS names settings.json and dual backups are reported', async () => {
  await withHome(async ({ deps, cli }) => {
    const target = configTarget('copilot-byok', deps)
    const settingsFile = join(target.directory, 'settings.json')
    mkdirSync(target.directory, { recursive: true })
    writeFileSync(target.file, '[]\n', 'utf8')
    writeFileSync(settingsFile, '{\n  "editor.fontSize": 14\n}\n', 'utf8')
    writeFileSync(settingsFile + '.bak', '{}', 'utf8')
    const blocked = await cli('init', 'copilot-byok', '--write')
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error, 'BACKUP_EXISTS')
    assert.match(blocked.write.target, /settings\.json$/)
    rmSync(settingsFile + '.bak')
    const ok = await cli('init', 'copilot-byok', '--write')
    assert.equal(ok.ok, true, ok.text)
    assert.match(ok.write.backup, /chatLanguageModels\.json\.bak$/)
    assert.match(ok.write.extraBackup, /settings\.json\.bak$/)
    assert.match(ok.text, /chatLanguageModels\.json\.bak/)
    assert.match(ok.text, /settings\.json\.bak/)
  })
})

test('Bridge 0.7.2 alias alignment resolves antigravity-ide/cli/app and zoo/zoocode cleanly', () => {
  for (const alias of ['agy', 'antigravity-ide', 'antigravity-cli', 'antigravity-app']) {
    assert.equal(getHarness(alias)?.id, 'antigravity', alias)
  }
  for (const alias of ['zoo', 'zoocode']) assert.equal(getHarness(alias)?.id, 'zoo-code', alias)
  assert.equal(getHarness('codex')?.id, 'codex-cli')
})
