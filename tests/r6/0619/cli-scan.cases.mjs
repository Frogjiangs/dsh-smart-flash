import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { HARNESS_IDS } from '../../../subscription/harness/templates/catalog.mjs'
import {
  EOL_IDS, SCAN_INTEGRATION_MODES, WRITE30_PROMOTED, buildScanCatalog, getScanProbe, resolveScanHome,
} from '../../../scripts/cli/scan-catalog.mjs'
import { formatScanTable, runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { afterTest } from './cleanup.mjs'

const root = new URL('../../../', import.meta.url)

const CJK = /[\u2e80-\u9fff\uff00-\uffef]/
const colWidth = text => [...text].reduce((sum, ch) => sum + (ch > '\u2e80' ? 2 : 1), 0)
const put = (file, body) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body, 'utf8') }
function makeBin(dir, name, platform = process.platform) {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, platform === 'win32' ? name + '.cmd' : name)
  writeFileSync(target, platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8')
  if (platform !== 'win32') chmodSync(target, 0o755)
  return target
}
function snapshotTree(dir) {
  const out = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    out.push(ent.name + ':' + (ent.isSymbolicLink() ? 'L' : ent.isDirectory() ? 'D' : 'F'))
    if (ent.isDirectory() && !ent.isSymbolicLink()) out.push(...snapshotTree(full).map(x => ent.name + '/' + x))
  }
  return out.sort()
}

export function registerCliScan(test) {
  test('scan and diag skip EACCES on PATH and still find later executables', t => {
    const home = mkdtempSync(join(tmpdir(), 'sf-path-'))
    afterTest(t, () => rmSync(home, { recursive: true, force: true }))
    makeBin(home, 'nanocoder')
    // Keep the injected filesystem failure in a child so it cannot affect other suites.
    const probe = `
      import fs from 'node:fs'
      import { syncBuiltinESMExports } from 'node:module'
      import { dirname, join } from 'node:path'
      const [cli, homedir] = process.argv.slice(1)
      const blocked = join(homedir, 'blocked'), stat = fs.statSync
      let denials = 0
      fs.statSync = (file, ...args) => {
        if (typeof file === 'string' && dirname(file) === blocked) {
          denials++
          throw Object.assign(Error('denied'), { code: 'EACCES' })
        }
        return stat(file, ...args)
      }
      syncBuiltinESMExports()
      const { runCli } = await import(cli)
      for (const command of ['scan', 'diag']) {
        denials = 0
        const result = await runCli([command, '--json'], { homedir, env: {}, pathEntries: [blocked, homedir] })
        if (!denials || !result.ok) throw Error(command)
        if (command === 'scan' && !result.harnesses.some(h => h.id === 'nanocoder')) throw Error('later PATH entry missed')
      }`
    const args = ['--input-type=module', '-e', probe, new URL('scripts/smart-flash-cli.mjs', root).href, home]
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
  })

  test('aider requires an openai/ model and loopback API base on the same entry', t => {
    const home = mkdtempSync(join(tmpdir(), 'sf-aider-'))
    afterTest(t, () => rmSync(home, { recursive: true, force: true }))
    const config = join(home, '.aider.model.settings.yml')
    const row = (name, base) => '- name: ' + name + '\n  extra_params:\n    api_base: "' + base + '"\n'
    put(config, row('ollama/local', 'http://127.0.0.1:11434') + row('openai/cloud', 'https://example.invalid/v1'))
    const scan = runScan({ home, env: {}, pathEntries: [], json: true })
    assert.equal(scan.harnesses.find(h => h.id === 'aider').status, 'detected-unconfigured')
  })

  test('catalog covers all 72 canonical harnesses with 0 missing or orphan IDs', () => {
    const catalog = buildScanCatalog({ home: '/home/tester', platform: 'linux', env: {} })
    assert.equal(HARNESS_IDS.length, 72)
    assert.deepEqual(catalog.map(item => item.id), [...HARNESS_IDS])
    assert.equal(new Set(catalog.map(item => item.id)).size, 72)
    const byMode = mode => catalog.filter(item => item.mode === mode)
    assert.equal(byMode('write-25').length, 35)
    assert.equal(byMode('bridge-mcp').length, 9)
    assert.equal(byMode('acp').length, 3)
    assert.equal(byMode('eol-legacy').length, 4)
    assert.equal(byMode('env-launcher').length, 21)
    for (const id of WRITE30_PROMOTED) assert.equal(getScanProbe(id, { home: '/home/tester', platform: 'linux' })?.mode, 'write-25')
    for (const id of EOL_IDS) assert.equal(getScanProbe(id, { home: '/home/tester', platform: 'linux' })?.mode, 'eol-legacy')
    for (const item of catalog) {
      assert.ok(SCAN_INTEGRATION_MODES.includes(item.mode))
      const expected = item.mode === 'write-25' ? `smart-flash init ${item.id} --write`
        : item.mode === 'bridge-mcp' ? `dsh-bridge init ${item.id}` : `smart-flash init ${item.id}`
      assert.equal(item.nextCommand, expected)
    }
    assert.equal(getScanProbe('nonexistent-harness', { home: '/home/tester', platform: 'linux' }), undefined)
  })

  test('cross-OS path resolution (linux, darwin, win32) and empty HOME="" fallback', () => {
    const probe = (id, opts) => getScanProbe(id, opts)
    const lin = { home: '/home/alice', platform: 'linux', env: {} }
    const mac = { home: '/Users/alice', platform: 'darwin', env: {} }
    const win = { home: 'C:\\Users\\alice', platform: 'win32', env: {} }

    assert.equal(probe('zed', lin).files[0], '/home/alice/.config/zed/settings.json')
    assert.equal(probe('nanocoder', lin).files[0], '/home/alice/.config/nanocoder/agents.config.json')
    assert.equal(probe('hermes', lin).files[0], '/home/alice/.hermes/config.yaml')
    assert.equal(probe('goose', lin).files[0], '/home/alice/.config/goose/custom_providers/smart_flash.json')
    assert.equal(probe('claude-desktop', lin).files[0], '/home/alice/.config/Claude/claude_desktop_config.json')

    assert.equal(probe('zed', mac).files[0], '/Users/alice/.config/zed/settings.json')
    assert.equal(probe('nanocoder', mac).files[0], '/Users/alice/Library/Preferences/nanocoder/agents.config.json')
    assert.equal(probe('claude-desktop', mac).files[0], '/Users/alice/Library/Application Support/Claude/claude_desktop_config.json')

    assert.equal(probe('zed', win).files[0], 'C:\\Users\\alice\\AppData\\Roaming\\Zed\\settings.json')
    assert.equal(probe('zed', win).configDisplay, '%APPDATA%/Zed/settings.json')
    assert.equal(probe('nanocoder', win).files[0], 'C:\\Users\\alice\\AppData\\Roaming\\nanocoder\\agents.config.json')
    assert.equal(probe('hermes', win).files[0], 'C:\\Users\\alice\\AppData\\Local\\hermes\\config.yaml')
    assert.equal(probe('goose', win).files[0], 'C:\\Users\\alice\\AppData\\Roaming\\Block\\goose\\config\\custom_providers\\smart_flash.json')
    assert.equal(probe('copilot-byok', win).files[0], 'C:\\Users\\alice\\AppData\\Roaming\\Code\\User\\chatLanguageModels.json')
    assert.equal(probe('copilot-byok', mac).files[0], '/Users/alice/Library/Application Support/Code/User/chatLanguageModels.json')
    assert.equal(probe('claude-desktop', win).files[0], 'C:\\Users\\alice\\AppData\\Roaming\\Claude\\claude_desktop_config.json')

    // F-09 empty HOME="" fallback to USERPROFILE on Windows and userInfo on POSIX
    assert.equal(resolveScanHome({ env: { HOME: '', USERPROFILE: 'C:\\Users\\alice' }, platform: 'win32' }), 'C:\\Users\\alice')
    assert.equal(resolveScanHome({ home: '', env: { HOME: '', USERPROFILE: 'C:\\Users\\alice' }, platform: 'win32' }), 'C:\\Users\\alice')
    assert.equal(resolveScanHome({ env: { HOME: '' }, platform: 'linux' }), userInfo().homedir)
    const fallbackProbe = probe('openclaw', { env: { HOME: '', USERPROFILE: 'C:\\Users\\alice' }, platform: 'win32' })
    assert.equal(fallbackProbe.files[0], 'C:\\Users\\alice\\.openclaw\\openclaw.json')
    assert.equal(fallbackProbe.unsafeEnv, false)
  })

  test('synthetic $HOME + $PATH scan: statuses, Bridge MCP, EOL, unsafe-link refusal, 0 secret echo', t => {
    const tmp = mkdtempSync(join(tmpdir(), 'sf-scan-'))
    afterTest(t, () => rmSync(tmp, { recursive: true, force: true }))
    const home = join(tmp, 'home'), bin = join(tmp, 'bin'), outside = join(tmp, 'outside')
    mkdirSync(home, { recursive: true }); mkdirSync(outside, { recursive: true })
    const secrets = ['sk-proj-TOPSECRET-9876543210abcdef', 'sk-zed-SECRET-111111', 'sk-outside-FORBIDDEN-LEAK-7777']

    // 1. codex-cli: configured + Bridge MCP + dummy secret
    put(join(home, '.codex', 'config.toml'), `[model_providers.smart_flash]\nbase_url = "http://127.0.0.1:18432/v1"\napi_key = "${secrets[0]}"\n\n[mcp_servers.dsh-bridge]\ncommand = "node"\n`)
    // 2. zed: detected-unconfigured + dummy secret
    const zedFile = process.platform === 'win32' ? join(home, 'AppData', 'Roaming', 'Zed', 'settings.json') : join(home, '.config', 'zed', 'settings.json')
    put(zedFile, JSON.stringify({ theme: 'One Dark', token: secrets[1] }))
    // 3. nanocoder: detected via $PATH binary only
    makeBin(bin, 'nanocoder')
    // 4. iflow: EOL legacy installed
    put(join(home, '.iflow', 'settings.json'), JSON.stringify({ baseUrl: 'https://example.invalid' }))
    // 5. aider: configured via loopback api_base marker
    put(join(home, '.aider.model.settings.yml'), '- name: "openai/deepseek-v4.1-flash-1214"\n  extra_params:\n    api_base: "http://127.0.0.1:18432/v1"\n')
    // 6. cursor: outside-$HOME symlink/junction with SF+Bridge+secret inside target (MUST NOT follow/read!)
    put(join(outside, 'mcp.json'), JSON.stringify({ mcpServers: { 'dsh-bridge': { env: { KEY: secrets[2] } } }, smart_flash: true }))
    symlinkSync(outside, join(home, '.cursor'), process.platform === 'win32' ? 'junction' : 'dir')
    // 7. windsurf: bridge-mcp configured via dsh-bridge
    put(join(home, '.codeium', 'windsurf', 'mcp_config.json'), JSON.stringify({ mcpServers: { 'dsh-bridge': { command: 'node' } } }))
    // 8. opencode: hardlink from outside-$HOME file (MUST be refused as unsafe-link!)
    const outFile = join(outside, 'outside-opencode.json')
    put(outFile, JSON.stringify({ providers: { smart_flash: { key: secrets[2] } } }))
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true })
    linkSync(outFile, join(home, '.config', 'opencode', 'opencode.json'))

    const beforeTree = snapshotTree(home)
    const data = runScan({ home, pathEntries: [bin], json: true })
    const en = runScan({ home, pathEntries: [bin], lang: 'en' })
    const zh = runScan({ home, pathEntries: [bin], lang: 'zh' })
    const full = runScan({ home, pathEntries: [bin], all: true, lang: 'en' })
    assert.deepEqual(snapshotTree(home), beforeTree) // 100% read-only guarantee

    assert.equal('text' in data, false)
    const { text: enText, ...enRest } = en
    assert.deepEqual(enRest, data)
    assert.deepEqual(JSON.parse(JSON.stringify(data)), data)
    assert.equal(data.ok, true)
    assert.equal(data.readOnly, true)
    assert.equal(data.summary.total, 72)
    assert.equal(data.summary.detected, 8)
    assert.equal(data.summary.configured, 3)
    assert.equal(data.summary.unconfigured, 2)
    assert.equal(data.summary.unsafeLinks, 2)
    assert.equal(data.summary.eol, 1)
    assert.equal(data.summary.bridgeCoexistence, 2)
    assert.equal(data.harnesses.length, 8)
    assert.equal(full.harnesses.length, 72)

    const byId = Object.fromEntries(data.harnesses.map(h => [h.id, h]))
    assert.deepEqual([byId['codex-cli'].status, byId['codex-cli'].bridgeDetected, byId['codex-cli'].nextCommand], ['configured', true, 'smart-flash doctor codex-cli --offline'])
    assert.deepEqual([byId.zed.status, byId.zed.bridgeDetected, byId.zed.nextCommand], ['detected-unconfigured', false, 'smart-flash init zed --write'])
    assert.deepEqual([byId.nanocoder.status, byId.nanocoder.detectedBy, byId.nanocoder.nextCommand], ['detected-unconfigured', ['path'], 'smart-flash init nanocoder --write'])
    assert.deepEqual([byId.iflow.status, byId.iflow.eol, byId.iflow.nextCommand], ['eol', true, 'smart-flash init iflow'])
    assert.equal(byId.aider.status, 'configured')
    assert.deepEqual([byId.windsurf.status, byId.windsurf.bridgeDetected, byId.windsurf.nextCommand], ['configured', true, null])
    assert.deepEqual([byId.cursor.status, byId.cursor.bridgeDetected, byId.cursor.nextCommand], ['unsafe-link', false, null])
    assert.deepEqual([byId.opencode.status, byId.opencode.bridgeDetected, byId.opencode.nextCommand], ['unsafe-link', false, null])

    // Env pointing outside $HOME is skipped as outside-home (not counted as detected or unsafe-link) without reading target
    put(join(outside, 'config.toml'), '[model_providers.smart_flash]\n[mcp_servers.dsh-bridge]\n')
    const envEsc = runScan({ home, env: { CODEX_HOME: outside }, pathEntries: [], json: true })
    assert.equal(envEsc.harnesses.find(h => h.id === 'codex-cli'), undefined)
    const envEscAll = runScan({ home, env: { CODEX_HOME: outside }, pathEntries: [], all: true, json: true })
    const codexEsc = envEscAll.harnesses.find(h => h.id === 'codex-cli')
    assert.deepEqual([codexEsc.status, codexEsc.detected, codexEsc.bridgeDetected, codexEsc.nextCommand], ['outside-home', false, false, null])

    // Zero secret echo & zero raw home path leak across JSON, EN, ZH
    const blob = JSON.stringify([data, enText, zh.text, full.text])
    for (const s of [...secrets, home, outside]) assert.equal(blob.includes(s), false, 'leaked: ' + s)
    assert.doesNotMatch(enText, CJK)
    assert.doesNotMatch(JSON.stringify(data), CJK)
    assert.match(zh.text, /只读/)
    assert.match(zh.text, /已配置/)
    assert.match(zh.text, /不安全链接/)
    assert.match(zh.text, /已停用/)
    for (const line of [...enText.split('\n'), ...zh.text.split('\n'), ...formatScanTable(full, 'en').split('\n')]) {
      assert.ok(colWidth(line) <= 104, 'line overflow: ' + line)
    }
  })

  test('empty $HOME and static read-only / zero-network source audit', t => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'sf-scan-empty-'))
    afterTest(t, () => rmSync(emptyHome, { recursive: true, force: true }))
    const en = runScan({ home: emptyHome, pathEntries: [], lang: 'en' })
    const zh = runScan({ home: emptyHome, pathEntries: [], lang: 'zh' })
    assert.deepEqual([en.ok, en.summary.detected, en.harnesses.length], [true, 0, 0])
    assert.match(en.text, /smart-flash scan --all/)
    assert.doesNotMatch(en.text, CJK)
    assert.match(zh.text, /smart-flash scan --all/)

    for (const rel of ['scripts/cli/scan-catalog.mjs', 'scripts/cli/scan-cmd.mjs']) {
      const src = readFileSync(new URL(rel, root), 'utf8')
      assert.doesNotMatch(src, /node:(?:child_process|http|https|net|tls|dns)/)
      assert.doesNotMatch(src, /\b(?:writeFile|mkdir|unlink|rename|fetch|spawn|exec)\w*\s*\(/)
    }
  })
}
