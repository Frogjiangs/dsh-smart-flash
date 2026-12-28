import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  WRITE30_IDS, WRITE30_WIRES, renderWrite30Recipe,
} from '../../../subscription/harness/templates/write30-recipes.mjs'
import {
  Write30Error, extractWrite30Sizes, parseJson, parseToml, parseYamlSeq,
  planWrite30Patch, snapshotWrite30, write30Target,
} from '../../../scripts/cli/write30-targets.mjs'
import { planWrite25Remove } from '../../../scripts/cli/write25-remove.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'

const FAKE_TOKEN = 'sf_0123456789abcdefABCDEF0123456789abcdefAB' // 43-char gateway token sentinel
const BASE_OPTS = { port: 18432, model: 'deepseek-v4.1-flash-1214', tokenEnv: 'SMART_FLASH_TOKEN' }
const assertCode = (fn, code) => assert.throws(fn, err => err?.code === code)

const EXISTING = {
  zed: JSON.stringify({
    theme: 'One Dark',
    context_servers: { 'dsh-bridge': { command: { path: 'node', args: ['dsh-bridge.mjs'] } } },
    language_models: { anthropic: { api_url: 'https://api.anthropic.com' } },
  }, null, 2) + '\n',
  openclaw: JSON.stringify({
    mcp: { servers: { 'dsh-bridge': { command: 'node', args: ['dsh-bridge.mjs'] } } },
    models: { mode: 'merge', providers: { other: { api: 'openai-completions', baseUrl: 'https://example.invalid/v1' } } },
  }, null, 2) + '\n',
  nanobot: JSON.stringify({
    providers: { custom: { apiBase: 'https://example.invalid/v1', apiKey: '${OTHER_KEY}' } },
    modelPresets: { default_cloud: { provider: 'custom', model: 'cloud-1' } },
    agents: { defaults: { modelPreset: 'default_cloud' } },
    tools: { mcpServers: { 'dsh-bridge': { command: 'node', args: ['dsh-bridge.mjs'] } } },
  }, null, 2) + '\n',
  zeroclaw: [
    '# User ZeroClaw config (F-07: unrelated model_providers key must not trigger codex guard)',
    'schema_version = 4',
    'model_providers = "user_custom_value"',
    '[mcp]', 'enabled = true',
    '[[mcp.servers]]', 'name = "dsh-bridge"', 'command = "node"',
  ].join('\n') + '\n',
  aider: [
    '# Existing Aider models (F-06 apostrophes & F-07 unrelated models: [] allowed)',
    '- name: "anthropic/claude-3-7-sonnet"',
    "  description: user's config",
    "  note: Bob's #1 friend's app",
    '  models: []',
  ].join('\n') + '\n',
}

export function registerWrite30(test) {
  test('fresh creation and byte-identical idempotency across all 5 targets x 9 wires', () => {
    for (const id of WRITE30_IDS) {
      for (const wire of WRITE30_WIRES[id]) {
        const opts = { ...BASE_OPTS, wire, contextWindow: 65536, maxOutputTokens: 16384 }
        const first = planWrite30Patch(undefined, id, opts)
        assert.equal(first.status, 'created')
        const second = planWrite30Patch(first.bytes, id, opts)
        assert.equal(second.status, 'unchanged')
        assert.ok(second.bytes.equals(first.bytes), `${id}/${wire} 2nd write must be byte-identical`)
      }
    }
  })

  test('non-destructive existing merge, Bridge MCP coexistence, and multi-wire Zed', () => {
    const zChat = planWrite30Patch(Buffer.from(EXISTING.zed), 'zed', { ...BASE_OPTS, wire: 'chat' })
    assert.equal(zChat.status, 'updated')
    const zBoth = planWrite30Patch(zChat.bytes, 'zed', { ...BASE_OPTS, wire: 'messages' })
    assert.equal(zBoth.status, 'updated')
    const zRoot = parseJson(zBoth.bytes.toString('utf8')).root
    assert.equal(zRoot.language_models.anthropic.api_url, 'https://api.anthropic.com')
    assert.ok(zRoot.context_servers['dsh-bridge'])
    assert.ok(zRoot.language_models.openai_compatible.smart_flash)
    assert.ok(zRoot.language_models.anthropic_compatible.smart_flash)
    assert.equal(planWrite30Patch(zBoth.bytes, 'zed', { ...BASE_OPTS, wire: 'messages' }).status, 'unchanged')

    const oc = planWrite30Patch(Buffer.from(EXISTING.openclaw), 'openclaw', { ...BASE_OPTS, wire: 'gemini' })
    const ocRoot = parseJson(oc.bytes.toString('utf8')).root
    assert.equal(ocRoot.models.providers['smart-flash'].baseUrl, 'http://127.0.0.1:18432/v1beta')
    assert.deepEqual(ocRoot.models.providers['smart-flash'].apiKey, { source: 'env', provider: 'default', id: 'SMART_FLASH_TOKEN' })
    assert.ok(ocRoot.mcp.servers['dsh-bridge'] && ocRoot.models.providers.other)
    assertCode(() => planWrite30Patch(Buffer.from('{"models":{"mode":"replace"}}'), 'openclaw', BASE_OPTS), 'CONFIG_CONFLICT')
    assertCode(() => planWrite30Patch(Buffer.from('{"$include":"./other.json"}'), 'openclaw', BASE_OPTS), 'CONFIG_CONFLICT')

    const nb = planWrite30Patch(Buffer.from(EXISTING.nanobot), 'nanobot', BASE_OPTS)
    const nbRoot = parseJson(nb.bytes.toString('utf8')).root
    assert.equal(nbRoot.providers.custom.apiKey, '${OTHER_KEY}')
    assert.equal(nbRoot.agents.defaults.modelPreset, 'default_cloud')
    assert.ok(nbRoot.tools.mcpServers['dsh-bridge'])
    assert.equal(nbRoot.providers.smart_flash.apiKey, '${SMART_FLASH_TOKEN}')
    assert.equal(nbRoot.modelPresets.smart_flash.provider, 'smart_flash')
    assert.equal(planWrite30Patch(nb.bytes, 'nanobot', BASE_OPTS).status, 'unchanged')

    const zc = planWrite30Patch(Buffer.from(EXISTING.zeroclaw), 'zeroclaw', BASE_OPTS)
    const zcText = zc.bytes.toString('utf8')
    const zcRoot = parseToml(zcText).root
    assert.equal(zcRoot.model_providers, 'user_custom_value')
    assert.equal(zcRoot.mcp.servers[0].name, 'dsh-bridge')
    assert.equal(zcRoot.providers.models.custom.smart_flash.api_key, undefined)
    assert.ok(zcText.includes('# User ZeroClaw config'))
    assertCode(() => planWrite30Patch(Buffer.from('schema_version = 3\n'), 'zeroclaw', BASE_OPTS), 'CONFIG_CONFLICT')

    const ad = planWrite30Patch(Buffer.from(EXISTING.aider), 'aider', BASE_OPTS)
    const adRoot = parseYamlSeq(ad.bytes.toString('utf8')).root
    assert.equal(adRoot.length, 2)
    assert.equal(adRoot[0].description, "user's config")
    assert.equal(adRoot[0].note, "Bob's")
    assert.deepEqual(adRoot[0].models, [])
    assert.equal(adRoot[1].name, 'openai/deepseek-v4.1-flash-1214')
    assert.equal(planWrite30Patch(ad.bytes, 'aider', BASE_OPTS).status, 'unchanged')
  })

  test('UTF-8 BOM and CRLF preservation across JSON, TOML, and YAML', () => {
    for (const id of WRITE30_IDS) {
      const bomCrlf = Buffer.from('\uFEFF' + EXISTING[id].replaceAll('\n', '\r\n'), 'utf8')
      const res = planWrite30Patch(bomCrlf, id, BASE_OPTS)
      assert.equal(res.status, 'updated')
      assert.ok(res.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${id} must preserve BOM`)
      const text = res.bytes.subarray(3).toString('utf8')
      assert.ok(text.includes('\r\n') && !/(?<!\r)\n/.test(text), `${id} must preserve pure CRLF`)
      const again = planWrite30Patch(res.bytes, id, BASE_OPTS)
      assert.equal(again.status, 'unchanged')
      assert.ok(again.bytes.equals(res.bytes))
    }
  })

  test('zero plaintext token on disk and reject 43-char secret passed as env/model', () => {
    for (const id of WRITE30_IDS) {
      const recipe = renderWrite30Recipe(id, BASE_OPTS)
      const { bytes } = planWrite30Patch(undefined, id, BASE_OPTS)
      for (const text of [bytes.toString('utf8'), recipe.snippet, recipe.launch ?? '']) {
        assert.ok(!text.includes(FAKE_TOKEN))
        assert.ok(!/\bapi_?key\s*[:=]\s*["']sk-/i.test(text))
      }
      assertCode(() => renderWrite30Recipe(id, { ...BASE_OPTS, tokenEnv: FAKE_TOKEN }), 'args')
      assertCode(() => renderWrite30Recipe(id, { ...BASE_OPTS, model: FAKE_TOKEN }), 'args')
    }
  })

  test('$HOME containment, OS paths, F-09 Windows HOME="", and F-01 guard junction/symlink defense', () => {
    const winHome = 'C:\\Users\\alice', posixHome = '/home/alice'
    assert.equal(write30Target('zed', { platform: 'linux', homedir: posixHome, env: {} }).file, '/home/alice/.config/zed/settings.json')
    assert.equal(write30Target('zed', { platform: 'darwin', homedir: posixHome, env: { XDG_CONFIG_HOME: '/home/alice/.xdg' } }).file, '/home/alice/.config/zed/settings.json')
    assert.equal(write30Target('zed', { platform: 'win32', homedir: winHome, env: {} }).file, 'C:\\Users\\alice\\AppData\\Roaming\\Zed\\settings.json')
    assertCode(() => write30Target('zed', { platform: 'linux', homedir: posixHome, env: { FLATPAK_XDG_CONFIG_HOME: '/home/alice/.var' } }), 'CONFIG_CONFLICT')
    assertCode(() => write30Target('zed', { platform: 'linux', homedir: posixHome, env: { XDG_CONFIG_HOME: '/etc' } }), 'CONFIG_UNSAFE')
    assertCode(() => write30Target('zed', { platform: 'win32', homedir: winHome, env: { APPDATA: 'C:\\Outside' } }), 'CONFIG_UNSAFE')
    assertCode(() => write30Target('zed', { platform: 'linux', homedir: posixHome, env: { XDG_CONFIG_HOME: '/home/alice/../bob' } }), 'CONFIG_UNSAFE')
    assertCode(() => write30Target('zed', { platform: 'linux', homedir: posixHome, env: { DSH_HOME: '/home/alice/.config' } }), 'CONFIG_UNSAFE')
    assertCode(() => write30Target('openclaw', { platform: 'win32', homedir: 'C:\\', env: {} }), 'CONFIG_UNSAFE')
    assertCode(() => write30Target('zed', { platform: 'linux', homedir: posixHome, env: {}, extraGuards: ['/etc/passwd'] }), 'CONFIG_UNSAFE')
    // F-09: empty HOME="" on Windows falls back cleanly to USERPROFILE via `||`.
    for (const id of ['openclaw', 'nanobot', 'zeroclaw', 'aider']) {
      const t = write30Target(id, { platform: 'win32', homedir: winHome, env: { HOME: '', USERPROFILE: winHome } })
      assert.ok(t.file.startsWith(winHome))
    }
    assertCode(() => write30Target('openclaw', { platform: 'linux', homedir: posixHome, env: { OPENCLAW_CONFIG_READONLY: '1' } }), 'CONFIG_CONFLICT')
    // F-01: real filesystem guard check rejects NTFS junction/symlink outside $HOME and blocks in-home override.
    const base = mkdtempSync(join(tmpdir(), 'sf-w30-'))
    try {
      const home = join(base, 'home'), outside = join(base, 'outside')
      mkdirSync(home, { recursive: true }); mkdirSync(outside, { recursive: true })
      writeFileSync(join(outside, 'global_settings.json'), '{"language_models":{"openai_compatible":{"smart_flash":{}}}}')
      const linkDir = join(home, 'linked')
      symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
      const zedEnv = process.platform === 'win32' ? { APPDATA: join(home, 'AppData', 'Roaming') } : { XDG_CONFIG_HOME: join(home, '.config') }
      const targetWithLink = write30Target('zed', { homedir: home, env: zedEnv, extraGuards: [join(linkDir, 'global_settings.json')] })
      assertCode(() => snapshotWrite30(targetWithLink), 'CONFIG_UNSAFE')

      const cleanTarget = write30Target('zed', { homedir: home, env: zedEnv })
      mkdirSync(cleanTarget.directory, { recursive: true })
      writeFileSync(join(cleanTarget.directory, 'global_settings.json'), '{"language_models":{"openai_compatible":{"smart_flash":{}}}}')
      assertCode(() => snapshotWrite30(cleanTarget), 'CONFIG_CONFLICT')
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  test('reserved keys, F-02/F-03/F-04/F-05/F-08/F-10 security and parser invariants', () => {
    // F-05: reserved prototype & YAML keyword model IDs rejected cleanly at validation time.
    for (const bad of ['__proto__', 'prototype', 'constructor', 'true', 'false', 'null', '<<']) {
      assertCode(() => renderWrite30Recipe('zed', { ...BASE_OPTS, model: bad }), 'args')
    }
    assertCode(() => planWrite30Patch(Buffer.from('{"__proto__":{"polluted":true}}'), 'zed', BASE_OPTS), 'CONFIG_INVALID')
    assertCode(() => planWrite30Patch(Buffer.from('{"a":1,"\\u0061":2}'), 'zed', BASE_OPTS), 'CONFIG_INVALID')
    assert.equal(({}).polluted, undefined)
    // F-10: non-finite numbers in TOML arrays rejected cleanly.
    assertCode(() => parseToml('schema_version = 4\narr = [1e999]\n'), 'CONFIG_INVALID')
    // F-08: OpenClaw SecretRef lowercase env var throws typed INVALID_TOKEN_ENV (never CONFIG_INVALID).
    assertCode(() => planWrite30Patch(undefined, 'openclaw', { ...BASE_OPTS, tokenEnv: 'lower_env' }), 'INVALID_TOKEN_ENV')
    // F-03: maxOutputTokens always clamped to <= ceil(contextWindow / 2).
    for (const id of WRITE30_IDS) {
      const { bytes } = planWrite30Patch(undefined, id, { ...BASE_OPTS, contextWindow: 4096, maxOutputTokens: 8192 })
      const sizes = extractWrite30Sizes(id, 'chat', bytes, BASE_OPTS.model)
      assert.equal(sizes.maxOutputTokens, 2048)
      if (id !== 'aider') assert.equal(sizes.contextWindow, 4096)
    }
    // F-02 & F-04: O(1) owned-entry size extraction supports 16-digit safe integers despite many distractors.
    const huge = 1000000000000000
    const distractors = Object.fromEntries(Array.from({ length: 50 }, (_, i) => ['m' + i, { max_tokens: 10000 + i, max_output_tokens: 2000 + i }]))
    const seeded = Buffer.from(JSON.stringify({ language_models: { openai_compatible: { other: distractors } } }, null, 2) + '\n')
    const patched = planWrite30Patch(seeded, 'zed', { ...BASE_OPTS, contextWindow: huge, maxOutputTokens: huge })
    assert.deepEqual(extractWrite30Sizes('zed', 'chat', patched.bytes), { contextWindow: huge, maxOutputTokens: huge / 2 })
    assert.ok(new Write30Error('CONFIG_CONFLICT') instanceof Error)
  })

  test('edge conflicts, partial nanobot merge, 0-byte files, and env overrides', () => {
    const partialNb = Buffer.from(JSON.stringify({ providers: { smart_flash: { apiBase: 'http://127.0.0.1:18432/v1', apiKey: '${SMART_FLASH_TOKEN}' } } }) + '\n')
    const mergedNb = planWrite30Patch(partialNb, 'nanobot', BASE_OPTS)
    assert.equal(mergedNb.status, 'updated')
    assert.ok(parseJson(mergedNb.bytes.toString('utf8')).root.modelPresets.smart_flash)
    assertCode(() => planWrite30Patch(Buffer.from('{"providers":{"smart_flash":{"apiBase":"http://other","apiKey":"${SMART_FLASH_TOKEN}"}}}'), 'nanobot', BASE_OPTS), 'CONFIG_CONFLICT')
    assertCode(() => planWrite30Patch(Buffer.alloc(0), 'zed', BASE_OPTS), 'CONFIG_INVALID')
    assert.equal(planWrite30Patch(Buffer.alloc(0), 'zeroclaw', BASE_OPTS).status, 'updated')
    assert.equal(planWrite30Patch(Buffer.alloc(0), 'aider', BASE_OPTS).status, 'updated')
    assert.equal(parseYamlSeq('- name: "other"\n  "true": "ok"\n').root[0].true, 'ok')
    assertCode(() => parseYamlSeq('- name: "other"\n  true: "bad"\n'), 'CONFIG_INVALID')
    assertCode(() => write30Target('nanobot', { platform: 'linux', homedir: '/home/a', env: { NANOBOT_HOME: '/home/a/.n' } }), 'CONFIG_CONFLICT')
    assertCode(() => write30Target('zeroclaw', { platform: 'linux', homedir: '/home/a', env: { ZEROCLAW_CONFIG_DIR: '/home/a/.z' } }), 'CONFIG_CONFLICT')
    assertCode(() => write30Target('aider', { platform: 'linux', homedir: '/home/a', env: { AIDER_OPENAI_API_BASE: 'http://127.0.0.1:1' } }), 'CONFIG_CONFLICT')
  })

  test('zed JSONC init/idempotency/doctor/remove preserves comments, URLs, Bridge MCP, and unrelated keys', async () => {
    const zedJsonc = [
      '// Zed user settings (JSONC) { "fake": "not a key" }',
      '/* Multi-line block comment with "quotes" and { braces } */',
      '{',
      '  "theme": "One Dark", // inline comment with // and /* literal */',
      '  "note": "keep http://127.0.0.1:9999/v1 and /* not a comment */ intact",',
      '  "features": ["edit_prediction",],',
      '  "context_servers": {',
      '    // Bridge MCP entry must survive init and remove',
      '    "dsh-bridge": { "command": { "path": "node", "args": ["dsh-bridge.mjs",], }, },',
      '  },',
      '  "language_models": {',
      '    /* User provider comment */',
      '    "anthropic": { "api_url": "https://api.anthropic.com/v1", },',
      '    "openai_compatible": {',
      '      // User custom provider (note: trailing comma in comment: a, b,)',
      '      "other": { "api_url": "http://127.0.0.1:9000/v1" } // comment without trailing comma',
      '    },',
      '  },',
      '} // trailing EOF comment',
      '',
    ].join('\n')
    const home = mkdtempSync(join(tmpdir(), 'sf-zed-jsonc-'))
    const env = { HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: join(home, '.config'), SMART_FLASH_TOKEN: FAKE_TOKEN }
    const deps = { homedir: home, env, pathEntries: [] }
    const cli = (...args) => runCli(args, deps)
    const flags = ['--port', '19432', '--context-window', '65536', '--max-output-tokens', '16384']
    try {
      const target = write30Target('zed', deps)
      mkdirSync(target.directory, { recursive: true })
      writeFileSync(target.file, zedJsonc, 'utf8')

      const first = await cli('init', 'zed', '--write', ...flags)
      assert.equal(first.ok, true, first.text)
      assert.equal(first.write.status, 'updated')
      const afterInit = readFileSync(target.file)
      const afterText = afterInit.toString('utf8')
      assert.ok(!afterText.includes(FAKE_TOKEN))
      for (const keep of ['// Zed user settings (JSONC)', '/* Multi-line block comment', '// inline comment with //',
        'http://127.0.0.1:9999/v1 and /* not a comment */', '// Bridge MCP entry must survive',
        '/* User provider comment */', '// comment without trailing comma', '} // trailing EOF comment']) {
        assert.ok(afterText.includes(keep), 'init dropped: ' + keep)
      }
      const parsed = parseJson(afterText, 'zed').root
      assert.equal(parsed.theme, 'One Dark')
      assert.equal(parsed.note, 'keep http://127.0.0.1:9999/v1 and /* not a comment */ intact')
      assert.ok(parsed.context_servers['dsh-bridge'])
      assert.equal(parsed.language_models.openai_compatible.other.api_url, 'http://127.0.0.1:9000/v1')
      assert.equal(parsed.language_models.openai_compatible.smart_flash.api_url, 'http://127.0.0.1:19432/v1')

      // Idempotent double-write
      const second = await cli('init', 'zed', '--write', ...flags)
      assert.equal(second.ok, true, second.text)
      assert.equal(second.write.status, 'unchanged')
      assert.ok(readFileSync(target.file).equals(afterInit))

      // extractWrite30Sizes + doctor zed --offline
      assert.deepEqual(extractWrite30Sizes('zed', 'chat', afterInit), { contextWindow: 65536, maxOutputTokens: 16384 })
      const doc = await cli('doctor', 'zed', '--offline', '--port', '19432')
      assert.equal(doc.ok, true, doc.text)
      assert.equal(doc.checks.find(c => c.id === 'zed')?.state, 'pass')

      // Add second wire (messages) onto the same JSONC file after preserving/clearing the first .bak
      assert.equal(readFileSync(target.file + '.bak', 'utf8'), zedJsonc)
      rmSync(target.file + '.bak')
      const msgInit = await cli('init', 'zed', '--write', '--wire', 'messages', ...flags)
      assert.equal(msgInit.ok, true, msgInit.text)
      assert.equal(msgInit.write.status, 'updated')
      assert.deepEqual(extractWrite30Sizes('zed', 'messages', readFileSync(target.file)), { contextWindow: 65536, maxOutputTokens: 16384 })
      rmSync(target.file + '.bak')

      // Remove chat wire: preserves comments, unrelated keys, Bridge MCP, and messages wire
      const remChat = await cli('remove', 'zed', ...flags)
      assert.equal(remChat.ok, true, remChat.text)
      assert.equal(remChat.write.status, 'removed')
      const afterRem = readFileSync(target.file, 'utf8')
      for (const keep of ['// Zed user settings (JSONC)', '/* Multi-line block comment', '// Bridge MCP entry must survive',
        '// comment without trailing comma', '} // trailing EOF comment']) {
        assert.ok(afterRem.includes(keep), 'remove dropped: ' + keep)
      }
      const afterRoot = parseJson(afterRem, 'zed').root
      assert.equal(afterRoot.language_models.openai_compatible.smart_flash, undefined)
      assert.equal(afterRoot.language_models.openai_compatible.other.api_url, 'http://127.0.0.1:9000/v1')
      assert.ok(afterRoot.language_models.anthropic_compatible.smart_flash)
      assert.ok(afterRoot.context_servers['dsh-bridge'])
      assert.equal((await cli('remove', 'zed', ...flags)).write.status, 'absent')
      rmSync(target.file + '.remove.bak')
      const remMsg = await cli('remove', 'zed', '--wire', 'messages', ...flags)
      assert.equal(remMsg.ok, true, remMsg.text)
      assert.equal(remMsg.write.status, 'removed')
      assert.equal((await cli('remove', 'zed', '--wire', 'messages', ...flags)).write.status, 'absent')
    } finally { rmSync(home, { recursive: true, force: true }) }
  })

  test('zed JSONC comment/comma placement matrix, BOM+CRLF, and global_settings guard', () => {
    const shapes = [
      '{// keep\n}',
      '{/* keep */}',
      '{\n  "theme": "One Dark" // inline\n}',
      '{\n  "theme": "One Dark"\n  // standalone\n}',
      '{\n  "theme": "One Dark", // trailing comma + inline\n}',
      '{\n  "theme": "One Dark",\n  // trailing comma + standalone\n}',
      '{"theme": "One Dark" /* block */}',
      '{"theme": "One Dark", /* comma + block */}',
      '{\n  "language_models": {\n    // empty language_models comment\n  },\n}',
      '\uFEFF{\r\n  // CRLF JSONC\r\n  "theme": "One Dark",\r\n}\r\n',
    ]
    for (const src of shapes) {
      const patched = planWrite30Patch(Buffer.from(src, 'utf8'), 'zed', BASE_OPTS)
      assert.equal(patched.status, 'updated', src)
      assert.equal(planWrite30Patch(patched.bytes, 'zed', BASE_OPTS).status, 'unchanged', src)
      assert.equal(extractWrite30Sizes('zed', 'chat', patched.bytes).contextWindow, 128000, src)
      const removed = planWrite25Remove(patched.bytes, 'zed', BASE_OPTS)
      assert.equal(removed.status, 'removed', src)
      assert.equal(planWrite25Remove(removed.nextBytes, 'zed', BASE_OPTS).status, 'absent', src)
      if (src.startsWith('\uFEFF')) {
        assert.ok(removed.nextBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])))
        assert.ok(!/(?<!\r)\n/.test(removed.nextBytes.subarray(3).toString('utf8')))
      }
    }
    // Remove edge cases: comment ending with comma, comment before comma, closing brace right after smart_flash
    const sf = JSON.stringify(renderWrite30Recipe('zed', BASE_OPTS).value)
    const removeShapes = [
      `{\n  "language_models": {\n    "openai_compatible": {\n      // note: a, b,\n      "smart_flash": ${sf}\n    }\n  }\n}\n`,
      `{\n  "language_models": {\n    "openai_compatible": {\n      "other": 1,\n      // note: a, b,\n      "smart_flash": ${sf}\n    }\n  }\n}\n`,
      `{\n  "language_models": {\n    "openai_compatible": {\n      "smart_flash": ${sf} /* keep */,\n      "after": 2\n    }\n  }\n}\n`,
      `{\n  "language_models": {\n    "openai_compatible": {\n      "smart_flash": ${sf} /* keep */,\n    }\n  }\n}\n`,
      `{\n  "language_models": {\n    "openai_compatible": {\n      // keep\n      "smart_flash": ${sf}}\n  }\n}\n`,
    ]
    for (const src of removeShapes) {
      const res = planWrite25Remove(Buffer.from(src, 'utf8'), 'zed', BASE_OPTS)
      assert.equal(res.status, 'removed', src)
      const text = res.nextBytes.toString('utf8')
      assert.ok(text.includes('keep') || text.includes('note: a, b,'), 'comment lost in: ' + text)
      assert.equal(parseJson(text, 'zed').root.language_models.openai_compatible.smart_flash, undefined)
    }
    // Guard file global_settings.json supports JSONC: commented-out smart_flash allowed, active JSONC smart_flash blocked
    const base = mkdtempSync(join(tmpdir(), 'sf-zed-guard-'))
    try {
      const env = process.platform === 'win32' ? { APPDATA: join(base, 'AppData', 'Roaming') } : { XDG_CONFIG_HOME: join(base, '.config') }
      const target = write30Target('zed', { homedir: base, env })
      mkdirSync(target.directory, { recursive: true })
      writeFileSync(join(target.directory, 'global_settings.json'), '{\n  // "smart_flash": {}\n  "theme": "One Dark",\n}\n')
      assert.deepEqual(snapshotWrite30(target), {})
      writeFileSync(join(target.directory, 'global_settings.json'), '{\n  /* active override */\n  "language_models": { "openai_compatible": { "smart_flash": {}, }, },\n}\n')
      assertCode(() => snapshotWrite30(target), 'CONFIG_CONFLICT')
    } finally { rmSync(base, { recursive: true, force: true }) }
  })

  test('zed JSONC fails closed on malformed JSONC, duplicate/conflicting smart_flash, raw secrets, and keeps other JSON targets strict', () => {
    const badJsonc = [
      '{ /* unclosed block comment',
      '{"a": "unterminated}',
      '{"a": 1} */',
      '{"a": 1 /}',
      '{"a": 1,,}',
      '{"a": 1, /* c */ ,}',
      '{,}',
      '{ /* c */ , }',
      '{"a": [,]}',
      '{"a":,}',
      '{"a": 1},',
      '// comment only\n',
      '{"language_models":{"openai_compatible":{"smart_flash":{},"smart_\\u0066lash":{}}}}',
      '{ /* c */ "__proto__": { "polluted": true }, }',
    ]
    for (const src of badJsonc) {
      assertCode(() => planWrite30Patch(Buffer.from(src, 'utf8'), 'zed', BASE_OPTS), 'CONFIG_INVALID')
      assertCode(() => planWrite25Remove(Buffer.from(src, 'utf8'), 'zed', BASE_OPTS), 'CONFIG_INVALID')
    }
    assert.equal(({}).polluted, undefined)
    // Conflicting smart_flash (e.g. contains raw api_key) fails closed with CONFIG_CONFLICT
    const withRawKey = '{\n  // user entry with secret\n  "language_models": { "openai_compatible": { "smart_flash": { "api_url": "http://127.0.0.1:18432/v1", "api_key": "sk-proj-' + 'fake12345678901234567890", }, }, },\n}\n'
    assertCode(() => planWrite30Patch(Buffer.from(withRawKey, 'utf8'), 'zed', BASE_OPTS), 'CONFIG_CONFLICT')
    assertCode(() => planWrite25Remove(Buffer.from(withRawKey, 'utf8'), 'zed', BASE_OPTS), 'CONFIG_CONFLICT')
    // Raw secret prefixes rejected as model / tokenEnv
    for (const rawSecret of ['sk-proj-' + 'fake12345678901234567890', 'ghp_fake' + 'A'.repeat(20), 'AIzaFake' + 'B'.repeat(31)]) {
      assertCode(() => renderWrite30Recipe('zed', { ...BASE_OPTS, model: rawSecret }), 'args')
      assertCode(() => renderWrite30Recipe('zed', { ...BASE_OPTS, tokenEnv: rawSecret }), 'args')
    }
    // Non-Zed JSON targets stay strict JSON (reject comments and trailing commas)
    for (const id of ['openclaw', 'nanobot']) {
      for (const jsonc of ['{// keep\n}', '{/* keep */"a":1}', '{"a":1,}']) {
        assertCode(() => planWrite30Patch(Buffer.from(jsonc, 'utf8'), id, BASE_OPTS), 'CONFIG_INVALID')
        assertCode(() => planWrite25Remove(Buffer.from(jsonc, 'utf8'), id, BASE_OPTS), 'CONFIG_INVALID')
      }
    }
  })
}
