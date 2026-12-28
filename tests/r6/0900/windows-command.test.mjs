import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { launcher } from '../../../subscription/gateway-launch.ts'
import { getHarness, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { powerShellLaunch } from '../../../subscription/harness/templates/launchers.mjs'

const model = 'small-model'
const commands = {
  'codex-cli': 'codex -p smart-flash -m ' + model + ' -c model_provider=smart_flash -c shell_environment_policy.set.SMART_FLASH_TOKEN=',
  nanocoder: 'nanocoder --provider "Smart Flash" --model ' + model,
  droid: 'droid exec --model custom:smart-flash', 'junie-cli': 'junie --model custom:smart-flash',
}
const windows = { skip: sep !== '\\' }
function fixture(t) {
  const homedir = mkdtempSync(join(tmpdir(), 'sf launch-'))
  t.after(() => rmSync(homedir, { recursive: true, force: true }))
  const system = join(process.env.SystemRoot, 'System32'), shell = join(system, 'WindowsPowerShell', 'v1.0')
  const env = { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, OS: 'Windows_NT', PATHEXT: '.COM;.EXE;.BAT;.CMD',
    USERPROFILE: homedir, TEMP: homedir, TMP: homedir, PATH: [homedir, system, shell].join(';'), SMART_FLASH_TOKEN: 'fixture' }
  // Do not inherit the terminal's PSExecutionPolicyPreference.
  const ps = line => spawnSync(join(shell, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Restricted',
    '-Command', "$ErrorActionPreference='Stop'; " + line], { env, cwd: homedir, windowsHide: true, encoding: 'utf8', timeout: 15000 })
  const panel = (id, path = env.PATH, win = true) => {
    const row = getHarness(id)
    return launcher(homedir, { homedir, env: { PATH: path } }, win, row,
      { model, lang: 'en', port: 18432, wire: row.defaultWire, tokenEnvVar: 'SMART_FLASH_TOKEN' }).launch
  }
  const shim = name => {
    writeFileSync(join(homedir, name + '.ps1'), "throw 'wrong shim'")
    writeFileSync(join(homedir, name + '.cmd'), '@echo ' + name + ' %*\r\n')
  }
  return { homedir, env, ps, panel, shim }
}

test('all direct panel commands run with PowerShell Restricted and npm sibling shims', windows, t => {
  const { ps, panel, shim } = fixture(t)
  for (const [id, command] of Object.entries(commands)) {
    const [name] = command.split(' ')
    shim(name)
    assert.equal(panel(id, '/usr/bin', false), command)
    assert.equal(panel(id), command.replace(name, name + '.cmd'))
  }
  assert.notEqual(ps('codex -p smart-flash').status, 0)
  const result = ps(Object.keys(commands).map(id => panel(id)).join('; '))
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), Object.values(commands))
})

test('the first application on an absolute PATH wins, and a plain exe keeps its short name', windows, t => {
  const { homedir, env, panel, shim } = fixture(t)
  const first = join(homedir, 'first')
  mkdirSync(first)
  writeFileSync(join(first, 'codex.exe'), '')
  shim('codex')
  assert.equal(panel('codex-cli', first + ';' + env.PATH), commands['codex-cli'])
  assert.match(panel('codex-cli', '.;first;' + env.PATH), /codex\.cmd -p smart-flash/)
  assert.equal(panel('codex-cli', first), commands['codex-cli'])
})

test('CLI PowerShell instructions and standalone commands also select the application', windows, async t => {
  const { homedir, env, ps, shim } = fixture(t)
  for (const [id, bin, args] of [['codex-cli', 'codex', ['--shell', 'pwsh']], ['junie-cli', 'junie', []], ['droid', 'droid', []]]) {
    shim(bin)
    const result = await runCli(['init', id, '--model', model, ...args], { homedir, pathEntries: env.PATH.split(';') })
    assert.ok(result.text.includes(result.launch))
    const child = ps(result.launch)
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, new RegExp('^' + bin + ' '))
  }
})

test('PowerShell resolves manual commands without access to the host PATH at render time', windows, t => {
  const { ps, shim } = fixture(t)
  for (const [id, bin] of [['codex-cli', 'codex'], ['junie-cli', 'junie']]) {
    shim(bin)
    const { guide } = renderHarnessPlan(id, { model, port: 18432, ...(id === 'codex-cli' && { shell: 'pwsh' }) })
    const result = ps(powerShellLaunch(guide.launch))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, new RegExp('^' + bin + ' '))
  }
})

test('manual launchers protect CodeBuddy snapshots and apply small output limits in PowerShell', windows, t => {
  const { homedir, ps, shim } = fixture(t)
  for (const [id, variable, value] of [['codebuddy', 'CODEBUDDY_DISABLE_SHELL_SNAPSHOT', '1'],
    ['hermes', 'HERMES_MAX_TOKENS', '8192'], ['codewhale', 'CODEWHALE_MAX_OUTPUT_TOKENS', '8192']]) {
    shim(id)
    writeFileSync(join(homedir, id + '.cmd'), '@echo ' + id + ' %' + variable + '%\r\n')
    const { guide } = renderHarnessPlan(id, { model, port: 18432, shell: 'pwsh', maxOutputTokens: 8192 })
    const result = ps(powerShellLaunch(guide.launch))
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout.trim(), id + ' ' + value)
  }
})
