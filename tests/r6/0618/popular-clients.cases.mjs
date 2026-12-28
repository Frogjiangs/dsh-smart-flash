import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { keepSecret, planPatch } from '../../../scripts/cli/config-patch.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { getHarness, listHarnesses, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch } from '../../../subscription/harness/templates/launchers.mjs'

const settings = { lang: 'en', port: 18432, model: 'deepseek-v4.1-flash-1214', tokenEnvVar: 'SMART_FLASH_TOKEN' }
const all = id => ({ ...settings, wire: getHarness(id).defaultWire })
const plan = (id, text) => planPatch(text === undefined ? undefined : Buffer.from(text), id, renderHarnessPlan(id, all(id)).patch, all(id))
const removal = (id, text) => {
  const parts = [], result = planRemoval({ id }, Buffer.from(text), (path, body) => parts.push([path, body]))
  return { ...result, parts }
}
export const launcher = (id, windows, env = 'SMART_FLASH_X_TOKEN') =>
  panelLaunch(id, renderHarnessPlan(id, { ...all(id), tokenEnvVar: env }).guide, settings.model, env, windows)
const secret = 'Z'.repeat(43), saved = '${input:chat.lm.secret.-5d8adf3a}'

/** Run a panel launcher with stand-ins for the client and the clipboard. Neither the real clipboard nor an editor is used. */
export function start(script, stubs, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-launch-')), windows = process.platform === 'win32'
  try {
    const file = join(dir, windows ? 'sf.cmd' : 'sf')
    writeFileSync(file, script)
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(dir, windows ? name + '.cmd' : name), body)
      if (!windows) chmodSync(join(dir, name), 0o700)
    }
    const system = windows ? join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin'
    const vars = { ...(windows && { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec }),
      PATH: dir + (windows ? ';' : ':') + system, HOME: dir, USERPROFILE: dir, SMART_FLASH_X_TOKEN: secret, ...env }
    if (!windows) chmodSync(file, 0o700)
    const { stdout, stderr, status } = windows ? spawnSync(process.env.ComSpec, ['/d', '/c', file, 'one two'], { env: vars, encoding: 'utf8' })
      : spawnSync(file, ['one two'], { env: vars, encoding: 'utf8' })
    return { stdout, stderr, status, dir, read: name => readFileSync(join(dir, name), 'utf8') }
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
}

export function registerPopularClients(test) {
  // Letta Code 0.34.127 prints its usage for a bare "letta connect". The key it saves is plain text.
  test('Letta Code gets steps with a warning instead of a start command that does nothing', () => {
    assert.deepEqual(getHarness('letta-code').shells, [])
    const { guide } = renderHarnessPlan('letta-code', settings)
    assert.match(guide.snippet, /letta connect openai-compatible .*--base-url http:\/\/127\.0\.0\.1:18432\/v1/)
    assert.match(guide.text, /plain text/)
  })

  // OpenHands 1.16.0 always asks for 128000 output tokens over Messages, which the gateway refuses.
  test('OpenHands is offered over Chat only', () => {
    assert.deepEqual(getHarness('openhands').wires, ['chat'])
    assert.throws(() => renderHarnessPlan('openhands', { ...settings, wire: 'messages' }), { code: 'UNSUPPORTED_WIRE' })
  })

  test('retired clients keep a guide and are never offered for automatic setup', () => {
    const retired = listHarnesses().filter(row => row.retired)
    assert.equal(retired.length, 4)
    for (const row of retired) assert.ok(!row.patch && !row.shells.length && renderHarnessPlan(row.id, settings).guide.text.includes(row.note))
  })

  test('Cline dates its own file and keeps the last model there without making the entry foreign', () => {
    const ours = plan('cline').bytes.toString(), root = JSON.parse(ours)
    Object.assign(root.providers['openai-compatible'], { updatedAt: '2026-12-28T10:23:19.745Z' })
    // The start command names the model. Cline writes these two when the user picks another one.
    Object.assign(root.providers['openai-compatible'].settings, { model: 'mine', reasoning: { enabled: false } })
    const dated = JSON.stringify(root)
    assert.equal(plan('cline', dated).status, 'unchanged')
    const [before, after] = [ours, dated].map(text => removal('cline', text))
    assert.equal(after.status, 'would-delete-whole-file')
    assert.deepEqual(after.parts, before.parts)
    root.providers['openai-compatible'].settings.contextWindow = 1000
    assert.notDeepEqual(removal('cline', JSON.stringify(root)).parts, before.parts)
    assert.throws(() => plan('cline', JSON.stringify(root)), { message: 'CONFIG_CONFLICT' })
  })

  test('another sign-in in the Cline file stays when ours goes, and ours can come back beside it', () => {
    const ours = plan('cline').bytes, root = JSON.parse(ours), anthropic = { settings: { provider: 'anthropic', apiKey: 'mine' } }
    Object.assign(root, { lastUsedProvider: 'anthropic' }).providers.anthropic = anthropic
    const both = removal('cline', JSON.stringify(root, null, 2))
    assert.equal(both.status, 'removed')
    assert.deepEqual(both.parts, removal('cline', ours).parts)
    assert.deepEqual(JSON.parse(both.nextBytes).providers, { anthropic })
    const again = plan('cline', both.nextBytes)
    assert.deepEqual(JSON.parse(again.bytes).providers, { anthropic, 'openai-compatible': JSON.parse(ours).providers['openai-compatible'] })
    assert.deepEqual(removal('cline', again.bytes).parts, both.parts)
    // A key saved in our own entry belongs to the user.
    root.providers['openai-compatible'].settings.apiKey = 'mine'
    assert.throws(() => removal('cline', JSON.stringify(root)), { message: 'CONFIG_CONFLICT' })
  })

  test('VS Code names the saved key itself without making the entry foreign, and an update keeps that name', () => {
    const mine = { name: 'Mine', vendor: 'customendpoint', models: [] }
    const ours = plan('copilot-byok', JSON.stringify([mine])).bytes, groups = JSON.parse(ours)
    groups[1].apiKey = saved
    const rekeyed = JSON.stringify(groups, null, '\t')
    assert.equal(plan('copilot-byok', rekeyed).status, 'unchanged')
    assert.deepEqual(removal('copilot-byok', rekeyed).parts, removal('copilot-byok', ours).parts)
    assert.deepEqual(JSON.parse(removal('copilot-byok', rekeyed).nextBytes), [mine])
    assert.equal(JSON.parse(keepSecret('copilot-byok', Buffer.from(rekeyed), ours))[1].apiKey, saved)
    // A key typed into the file is an edit by the user.
    groups[1].apiKey = 'plain'
    assert.throws(() => plan('copilot-byok', JSON.stringify(groups)), { message: 'CONFIG_CONFLICT' })
    assert.equal(keepSecret('copilot-byok', Buffer.from(JSON.stringify(groups)), ours), ours)
    assert.equal(keepSecret('jcode', undefined, ours), ours)
  })

  test('the new launch commands never contain the token and keep it out of files the client writes', () => {
    const interpreter = renderHarnessPlan('open-interpreter', all('open-interpreter')).guide.launch
    assert.match(interpreter, / -c harness= .*-c features\.shell_snapshot=false /)
    assert.doesNotMatch(interpreter, /["']/)
    for (const id of ['cline', 'copilot-byok', 'copilot-cli', 'deepagents', 'jcode', 'open-interpreter']) for (const windows of [true, false]) {
      const { script } = launcher(id, windows)
      assert.ok(script.includes('Missing gateway token'), id)
      assert.equal(script.includes('\r\n'), windows)
    }
  })

  for (const [id, name] of [['CLINE_PROVIDER_SETTINGS_PATH', 'cline'], ['VSCODE_PORTABLE', 'copilot-byok'], ['INTERPRETER_HOME', 'open-interpreter'],
    ['DEEPAGENTS_HOME', 'deepagents'], ['JCODE_HOME', 'jcode']]) test(name + ' refuses to write while ' + id + ' points elsewhere', () => {
    assert.throws(() => configTarget(name, { homedir: tmpdir(), env: { [id]: 'x' } }), /CONFIG_CONFLICT/)
  })

  test('the VS Code launcher passes the token through the environment to the clipboard and opens the editor without it', () => {
    const windows = process.platform === 'win32', { script } = launcher('copilot-byok', windows)
    const stubs = windows ? { powershell: '@echo CLIP %*\r\n', code: '@echo CODE %*\r\n' }
      : { pbcopy: '#!/bin/sh\ncat > "$HOME/clip"\n', code: '#!/bin/sh\necho "CODE $1 [$SMART_FLASH_X_TOKEN] $(cat "$HOME/clip")"\n' }
    const { stdout, stderr, status } = start(script, stubs)
    assert.equal(status, 0, stderr)
    if (windows) {
      assert.match(stdout, /CLIP .*Set-Clipboard -Value \$env:SMART_FLASH_X_TOKEN/)
      assert.match(stdout, /CODE "one two"/)
      assert.ok(!stdout.includes(secret))
    } else assert.equal(stdout, 'CODE one two [] ' + secret + '\n')
    const failed = start(script, windows ? { powershell: '@exit /b 1\r\n', code: '@echo CODE\r\n' }
      : { pbcopy: '#!/bin/sh\nexit 1\n', 'wl-copy': '#!/bin/sh\nexit 1\n', xclip: '#!/bin/sh\nexit 1\n', code: '#!/bin/sh\necho CODE\n' })
    assert.match(failed.stderr, /Paste the value of SMART_FLASH_X_TOKEN/)
    assert.match(failed.stdout, /CODE/)
  })

  test('the Cline launcher points only this run at its own data folder', () => {
    const windows = process.platform === 'win32', { script } = launcher('cline', windows)
    const { stdout, stderr, status } = start(script, { cline: windows ? '@echo %CLINE_SANDBOX_DATA_DIR% %OPENAI_API_KEY% %*\r\n'
      : '#!/bin/sh\necho "$CLINE_SANDBOX_DATA_DIR $OPENAI_API_KEY $1"\n' })
    assert.equal(status, 0, stderr)
    assert.match(stdout.replaceAll('\\', '/'), /\/\.cline\/data-smart-flash Z{43} (?:--provider|--provider openai-compatible .* "one two")\s/)
  })

  if (process.platform !== 'win32') test('the POSIX launchers are valid shell', () => {
    for (const id of ['cline', 'copilot-byok', 'copilot-cli', 'deepagents', 'jcode', 'open-interpreter']) {
      execFileSync('/bin/sh', ['-n'], { input: launcher(id, false).script })
    }
  })
}

if (import.meta.main) registerPopularClients((await import('node:test')).test)
