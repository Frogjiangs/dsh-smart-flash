import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { createConnections } from '../../../subscription/gateway-connect.ts'
import { tokenVariable } from '../../../subscription/gateway-contract.ts'
import { openGrants, parseGatewayCommand } from '../../../subscription/gateway-grants.ts'
import { written } from '../../../subscription/gateway-launch.ts'
import { entry } from '../../../subscription/gateway-upgrade.ts'
import { getHarness, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch, powerShellLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'

const id = 'docker-agent', model = 'flash-1214', port = 18432, windows = process.platform === 'win32'
const scope = { harnessId: id, model, wire: 'gemini-generate' }
const seed = 'providers:\n  other:\n    provider: "openai"\n    token_key: "OTHER_KEY"\n'
const old = '  smart_flash:\n    provider: "google"\n    base_url: "http://127.0.0.1:18432"\n' +
  '    token_key: "SMART_FLASH_DOCKER_AGENT_TOKEN"\n    max_tokens: 32768\n    provider_opts:\n      replay_reasoning: false\n'

test('Gajae-Code refuses all config and agent directory overrides before CLI or panel writes', () => home(async ({ homedir }) => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const root = platform === 'win32' ? 'C:/Temp/gjc' : '/tmp/gjc'
    const active = platform === 'win32' ? 'USERPROFILE' : 'HOME'
    const deps = { platform, homedir: root, env: { HOME: root, USERPROFILE: root } }
    assert.equal(configTarget('gajae-code', deps).display, '~/.gjc/agent/models.yml')
    deps.env[active] += '/elsewhere'
    assert.throws(() => configTarget('gajae-code', deps), /CONFIG_CONFLICT/)
  }
  for (const key of ['GJC_HOME', 'GJC_CONFIG_DIR', 'GJC_AGENT_DIR', 'GJC_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) {
    const env = { [key]: join(homedir, 'elsewhere') }, deps = { homedir, env, pathEntries: [] }
    assert.throws(() => configTarget('gajae-code', deps), /CONFIG_CONFLICT/)
    assert.equal((await run(['init', 'gjc', '--write'], deps)).error, 'CONFIG_CONFLICT', key)
    const panel = createConnections(homedir, { ...deps, windows: false })
    const result = await panel.preview({ ...scope, harnessId: 'gajae-code' }, port, [{ id: model, wires: [scope.wire] }], openGrants(homedir))
    assert.equal(result.error, 'CONFIG_CONFLICT', key)
    assert.ok(!existsSync(join(homedir, '.gjc')) && !existsSync(env[key]))
  }
}))

test('Docker Agent scan ignores plain Docker and relative paths, detects both standalone names without running them', () => home(async ({ homedir }) => {
  const put = name => writeFileSync(join(homedir, name + (windows ? '.exe' : '')), '', { mode: 0o700 })
  const scan = dir => runScan({ home: homedir, pathEntries: [dir], json: true }).harnesses.find(c => c.id === id)
  put('docker')
  assert.equal(scan(homedir), undefined)
  put('docker-agent')
  // The runner can check out on D: and use C: for TEMP. On different drives
  // path.relative returns an absolute path. Use a real relative lookup instead.
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { runScan } from ${JSON.stringify(import.meta.resolve('../../../scripts/cli/scan-cmd.mjs'))}
    const home = process.cwd()
    const find = dir => runScan({ home, pathEntries: [dir], json: true }).harnesses.find(c => c.id === 'docker-agent')
    assert.equal(find('.'), undefined)
    assert.equal(find(home).status, 'detected-unconfigured')
  `], { cwd: homedir, encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  assert.ifError(probe.error)
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(scan(homedir).status, 'detected-unconfigured')
  const panel = createConnections(homedir, { homedir, env: { PATH: homedir } })
  assert.ok(panel.tools().installed.includes(id))
  const other = join(homedir, 'legacy')
  mkdirSync(other)
  writeFileSync(join(other, windows ? 'cagent.cmd' : 'cagent'), '', { mode: 0o700 })
  assert.deepEqual(scan(other).detectedBy, ['path'])
}))

test('Docker Agent rejects new Gemini plans, writes and grants, and CLI remove still preserves other providers', () => home(async deps => {
  const { homedir } = deps, { file } = configTarget(id, deps)
  assert.deepEqual(getHarness('cagent').wires, ['chat', 'responses', 'messages'])
  assert.ok(getHarness('gajae-code').wires.includes('gemini'))
  assert.throws(() => renderHarnessPlan(id, { model, port, wire: 'gemini' }), { code: 'UNSUPPORTED_WIRE' })
  for (const kind of ['gatewayCreateClient', 'gatewayPreview']) assert.throws(() => parseGatewayCommand({ kind, ...scope }), /INVALID_GATEWAY_COMMAND/)
  for (const args of [[], ['--write']]) {
    assert.equal((await run(['init', 'cagent', '--wire', 'gemini', ...args], { ...deps, pathEntries: [] })).error, 'UNSUPPORTED_WIRE')
  }
  assert.ok(!existsSync(file))
  const grants = openGrants(homedir)
  assert.throws(() => grants.create(scope, grants.issuer.issue), /INVALID_CLIENT/)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, seed + old)
  assert.equal((await run(['remove', id], deps)).write.status, 'removed')
  assert.equal(readFileSync(file, 'utf8'), seed)
}))

test('a persisted Docker Agent Gemini receipt remains removable without upgrade, rotation or damage to another grant', () => home(async deps => {
  const { homedir } = deps, target = configTarget(id, deps), tokenEnvVar = tokenVariable(id)
  const dir = join(homedir, 'panel')
  mkdirSync(dir)
  mkdirSync(target.directory, { recursive: true })
  const grants = openGrants(dir), db = join(dir, 'clients.json')
  const keep = grants.create({ ...scope, harnessId: 'gajae-code' }, grants.issuer.issue)
  const { clientId, token } = grants.create({ ...scope, wire: 'openai-chat' }, grants.issuer.issue)
  const saved = JSON.parse(readFileSync(db, 'utf8'))
  saved.clients.find(c => c.clientId === clientId).wire = scope.wire
  writeFileSync(db, JSON.stringify(saved))
  const bytes = Buffer.from(seed + old), body = '#!/bin/sh\nexec docker agent run --model smart_flash/' + model + ' "$@"\n'
  const extra = 'sf-docker-agent', start = join(dir, extra)
  writeFileSync(target.file, bytes)
  writeFileSync(start, body, { mode: 0o700 })
  const settings = { model, port, tokenEnvVar, wire: 'gemini', lang: 'en' }
  const receipt = { port, owned: true, created: false, target: target.display, extra, ...written({ body }),
    mainDigest: entry(id, settings, bytes).digest }
  writeFileSync(join(dir, 'connection-' + clientId + '.json'), JSON.stringify(receipt))
  const restored = openGrants(dir), panel = createConnections(dir, { ...deps, windows: false })
  panel.restore(restored)
  await panel.refresh(restored, () => true, () => true)
  const stale = panel.list(restored).find(c => c.clientId === clientId)
  assert.ok(stale.removalOnly && !stale.connection)
  assert.equal(restored.issuer.verify('Bearer ' + token), undefined)
  assert.throws(() => restored.issuer.issue(clientId), /INVALID_CLIENT/)
  assert.deepEqual(readFileSync(target.file), bytes)
  assert.equal(readFileSync(start, 'utf8'), body)
  const result = await panel.disconnect(restored.get(clientId), restored.issuer.revoke, true)
  assert.ok(result.ok && result.revoked)
  assert.equal(readFileSync(target.file, 'utf8'), seed)
  assert.ok(!existsSync(start))
  const reopened = openGrants(dir)
  assert.equal(reopened.issuer.verify('Bearer ' + keep.token), keep.clientId)
  assert.equal(reopened.list().length, 1)
}))

test('Docker Agent shell guides and panel pass the model and arguments once, ignoring the working directory', () => home(async deps => {
  const { homedir } = deps, shell = windows ? 'pwsh' : 'sh'
  const bin = join(homedir, 'bin & tools!'), cwd = join(homedir, 'project')
  mkdirSync(bin)
  mkdirSync(cwd)
  const shim = (folder, name, label, status) => writeFileSync(join(folder, name + (windows ? '.cmd' : '')), windows
    ? '@echo off\r\necho ' + label + ' %*\r\nexit /b ' + status + '\r\n'
    : '#!/bin/sh\nprintf "%s" "' + label + '"\nprintf " %s" "$@"\nprintf "\\n"\nexit ' + status + '\n', { mode: 0o700 })
  const env = { ...deps.env, HOME: homedir, USERPROFILE: homedir, PATH: ['.', '', windows ? '"' + bin + '"' : bin].join(delimiter) }
  const { guide } = renderHarnessPlan(id, { port, model, shell })
  const cli = await run(['init', id, '--model', model, '--shell', shell], { ...deps, pathEntries: [bin] })
  assert.equal(cli.launch, windows ? powerShellLaunch(guide.launch) : guide.launch)
  const pwsh = renderHarnessPlan(id, { port, model, shell: 'pwsh' }).guide.launch
  assert.match(pwsh, /-NoProfile -Command @'[\s\S]*\$PSModuleAutoLoadingPreference = 'None'[\s\S]*GetCommand\('docker-agent'/)
  const { script } = panelLaunch(id, guide, model, 'SMART_FLASH_TOKEN', windows)
  const file = join(homedir, windows ? 'sf-docker-agent.cmd' : 'sf-docker-agent')
  writeFileSync(file, script, { mode: 0o700 })
  assert.ok(!script.includes(homedir) && !cli.launch.includes(homedir))
  if (windows) Object.assign(env, { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: '.COM;.EXE;.BAT;.CMD',
    TEMP: homedir, TMP: homedir, LOCALAPPDATA: homedir, PSModuleAnalysisCachePath: join(homedir, 'cache') })
  const options = { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15_000 }
  shim(cwd, 'docker-agent', 'wrong', 99)
  if (windows) writeFileSync(join(bin, 'docker-agent.ps1'), "throw 'script shim'")
  for (const [name, prefix, status] of [['docker', 'docker agent', 0], ['cagent', 'cagent', 0], ['docker-agent', 'docker-agent', 7]]) {
    shim(bin, name, name, status)
    const panel = windows ? spawnSync(env.ComSpec, ['/d', '/s', '/c', '""' + file + '" --exec "two words""'],
      { ...options, windowsVerbatimArguments: true })
      : spawnSync(file, ['--exec', 'two words'], options)
    const expected = prefix + ' run --model smart_flash/' + model
    assert.ifError(panel.error)
    assert.equal(panel.status, status, panel.stderr + panel.stdout)
    assert.equal(panel.stdout.trim(), expected + (windows ? ' --exec "two words"' : ' --exec two words'))
    // The guide starts a second PowerShell. Leave room for both cold starts on Windows runners.
    const manual = windows ? spawnSync(join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', cli.launch + '\nexit $LASTEXITCODE'], { ...options, timeout: 90_000 })
      : spawnSync('/bin/sh', ['-c', cli.launch], options)
    assert.ifError(manual.error)
    assert.equal(manual.status, status, manual.stderr + manual.stdout)
    assert.equal(manual.stdout.trim(), expected)
  }
}))
