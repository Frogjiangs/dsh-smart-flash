import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { buildScanCatalog, resolveScanHome } from '../../../scripts/cli/scan-catalog.mjs'
import { runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { validateTokenName } from '../../../subscription/harness/templates/providers.mjs'
import { afterTest } from './cleanup.mjs'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'sf-parity-'))
  afterTest(t, () => rmSync(home, { recursive: true, force: true }))
  return home
}
function put(path, body = '{"smart_flash":{}}') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}
function scan(id, home, env = {}) {
  const data = runScan({ home, env, pathEntries: [], all: true, json: true })
  assert.ok(!JSON.stringify(data).includes(home.split(/[\\/]/).at(-1)))
  return data.harnesses.find(row => row.id === id)
}

export function registerDarwinParityFix(test) {
  test('redirected HOME cannot move any of the 35 writable probes off the account root', () => {
    const account = userInfo().homedir, env = { HOME: join(account, 'redirected') }
    for (const platform of ['darwin', 'linux', 'win32']) {
      assert.equal(resolveScanHome({ platform, env }), account)
    }
    const files = opts => buildScanCatalog(opts).filter(r => r.mode === 'write-25').map(r => [r.id, r.files[0]])
    const expected = files({ home: account, env: {} })
    assert.equal(expected.length, 35)
    assert.deepEqual(files({ env }), expected)
  })

  test('an explicit Darwin home still supports Unicode and in-home XDG overrides', () => {
    const home = "/Users/Alice O'Neil 中文", env = { HOME: home, XDG_CONFIG_HOME: home + '/Configs' }
    const opts = { home, platform: 'darwin', env }
    assert.equal(resolveScanHome(opts), home)
    assert.equal(resolveScanHome({ ...opts, env: { HOME: '/Users/other' } }), home)
    const probes = buildScanCatalog(opts)
    assert.equal(probes.find(r => r.id === 'codex-cli').files[0], home + '/.codex/config.toml')
    assert.equal(probes.find(r => r.id === 'mimo-code').files[0], env.XDG_CONFIG_HOME + '/mimocode/mimocode.jsonc')
    assert.equal(probes.find(r => r.id === 'nanocoder').files[0], home + '/Library/Preferences/nanocoder/agents.config.json')
  })

  for (const [id, folder, name] of [
    ['kilo-code', 'kilo', 'kilo.jsonc'],
    ['mimo-code', 'mimocode', 'mimocode.json'],
    ['mimo-code', 'mimocode', 'config.json'],
  ]) test('scan and the writer select ' + name + ' with default and custom XDG roots', t => {
    const home = fixture(t)
    for (const env of [{}, { XDG_CONFIG_HOME: join(home, 'Configs') }]) {
      const path = join(env.XDG_CONFIG_HOME || join(home, '.config'), folder, name)
      put(path)
      const target = configTarget(id, { homedir: home, env })
      assert.equal(target.file, path)
      const row = scan(id, home, env)
      assert.equal(row.status, 'configured')
      assert.equal(row.configDisplay, target.display)
    }
  })

  test('scan labels the first marker, then falls back to the first existing or default file', t => {
    const home = fixture(t), read = () => scan('mimo-code', home).configDisplay
    assert.equal(read(), '~/.config/mimocode/mimocode.jsonc')
    put(join(home, '.mimocode', 'mimocode.json'), '{}')
    assert.equal(read(), '~/.mimocode/mimocode.json')
    put(join(home, '.config', 'mimocode', 'mimocode.jsonc'), '{}')
    put(join(home, '.config', 'mimocode', 'config.json'))
    assert.equal(read(), '~/.config/mimocode/config.json')
    put(join(home, '.config', 'mimocode', 'mimocode.jsonc'))
    assert.equal(read(), '~/.config/mimocode/mimocode.jsonc')
  })

  test('promoted clients label their secondary files without exposing the home path', t => {
    const home = fixture(t)
    put(join(home, '.aider.conf.yml'), 'api_base: http://127.0.0.1:18432/v1')
    assert.equal(scan('aider', home).configDisplay, '~/.aider.conf.yml')
    const zed = process.platform === 'win32' ? '%APPDATA%/Zed/' : '~/.config/zed/'
    const probe = buildScanCatalog({ home }).find(r => r.id === 'zed')
    put(join(dirname(probe.files[0]), 'global_settings.json'))
    assert.equal(scan('zed', home).configDisplay, zed + 'global_settings.json')
  })

  for (const lang of ['en', 'zh']) test('readonly token names fail before Codex launch in ' + lang, async () => {
    const message = lang === 'zh' ? /可写.*环境变量名/ : /writable environment variable name/
    for (const name of ['status', 'ARGC', 'HISTCMD', 'LINENO', 'PPID', 'TTYIDLE', 'zsh_eval_context',
      'ZSH_EVAL_CONTEXT', 'ZSH_SUBSHELL', 'UID', 'EUID', 'SHELLOPTS', 'BASHOPTS', 'BASH_VERSINFO']) {
      assert.throws(() => validateTokenName(name, lang), { name: 'TypeError', message })
    }
    const init = name => runCli(['init', 'codex-cli', '--shell', 'sh', '--token-env', name, '--lang', lang])
    const rejected = await init('status')
    assert.equal(rejected.ok, false)
    assert.doesNotMatch(JSON.stringify(rejected), /export status=/)
    for (const name of ['STATUS', 'status_token']) {
      const allowed = await init(name)
      assert.equal(allowed.ok, true)
      assert.ok(allowed.launch.includes('export ' + name + '='))
    }
  })
}
