// Found with the real programs: mini-SWE-agent 3.1.0 quits before its first request without a context window, ignores the
// Chat name of the output limit over Responses and cannot continue over Gemini. Hermes 0.19 asks for its setup first.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { parseYaml } from '../../../scripts/cli/config-blocks.mjs'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { configTarget } from '../../../scripts/cli/config-targets.mjs'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { openGrants } from '../../../subscription/gateway-grants.ts'
import { getHarness, renderHarnessPlan, takesContextWindow } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch, shPath } from '../../../subscription/harness/templates/launchers.mjs'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

const id = 'mini-swe-agent', wires = ['chat', 'responses', 'messages'], base = { port: 18432, model, tokenEnv: 'SMART_FLASH_TOKEN' }
const plan = (name, extra) => renderHarnessPlan(name, { ...base, wire: 'chat', ...extra })
const read = file => readFileSync(file, 'utf8')

/** The exact file of 0.9.2. */
function old(wire, limit, port = 18432) {
  const [provider, kind, path] = { chat: ['openai', 'litellm', '/v1'], responses: ['openai', 'litellm_response', '/v1'],
    messages: ['anthropic', 'litellm', ''], gemini: ['gemini', 'litellm', ''] }[wire]
  return ['model:', '  model_name: "' + provider + '/' + model + '"', '  model_class: "' + kind + '"', '  cost_tracking: "ignore_errors"',
    '  model_kwargs:', '    api_base: "http://127.0.0.1:' + port + path + '"', '    custom_llm_provider: "' + provider + '"',
    ...(limit ? ['    max_tokens: ' + limit] : []), ''].join('\n')
}

test('mini-SWE-agent is always told a window, and each protocol gets the name of the limit it reads', () => {
  assert.ok(takesContextWindow(id))
  for (const wire of wires) for (const [sizes, window, limit] of [
    [{}, 128000], [{ contextWindow: 64000, maxOutputTokens: 16384 }, 64000, 16384], [{ contextWindow: 20000, maxOutputTokens: 16384 }, 20000, 10000],
  ]) {
    const { guide, patch } = plan(id, { wire, ...sizes }), { model: value } = patch.value
    assert.equal(value.context_window, window)
    const [name, other] = wire === 'responses' ? ['max_output_tokens', 'max_tokens'] : ['max_tokens', 'max_output_tokens']
    assert.equal(value.model_kwargs[name], limit, wire)
    assert.ok(!(other in value.model_kwargs), wire)
    assert.deepEqual(parseYaml(guide.snippet).root, patch.value)
  }
})

test('the file of mini-SWE-agent is written, repeated, checked and removed on every protocol', async () => {
  for (const wire of wires) for (const sizes of [[], ['--context-window', '64000', '--max-output-tokens', '16384'], ['--context-window', '20000', '--max-output-tokens', '16384']]) {
    await home(async deps => {
      const args = ['init', id, '--write', '--wire', wire, ...sizes], { file } = configTarget(id, deps)
      assert.equal((await run(args, deps)).write?.status, 'created')
      const text = read(file)
      assert.equal((await run(args, deps)).write.status, 'unchanged')
      for (const check of [['doctor', id, '--wire', wire], ['doctor']]) {
        const row = (await run([...check, '--offline'], deps)).checks.find(c => c.id === id)
        assert.deepEqual([row.state, row.code], ['pass', 'OK'], wire)
      }
      assert.equal(read(file), text)
      assert.equal((await run(['remove', id], deps)).write.status, 'deleted')
    })
  }
})

test('init adds the window to an exact 0.9.2 file and keeps comments, line ends and a backup', async () => {
  const dress = {
    plain: text => text,
    windows: text => '\uFEFF' + text.replaceAll('\n', '\r\n'),
    notes: text => '# mine\n' + text.replace('  model_kwargs:', '  # the server\n  model_kwargs: # here').replace(/(max_tokens: \d+)/, '$1 # enough') + '# end\n',
    indented: text => text.replace(/^ +/gm, '$&$&'),
  }
  for (const wire of wires) for (const [name, wear] of Object.entries(dress)) for (const [args, was, limit] of [
    [[], undefined], [['--max-output-tokens', '16384'], 16384, 16384],
    // 0.9.2 knew no window and took half of 128000 at most.
    [['--context-window', '1000000', '--max-output-tokens', '384000'], 64000, 384000], [['--context-window', '32000', '--max-output-tokens', '65536'], 64000, 16000],
  ]) {
    const before = wear(old(wire, was)), size = flag => args.includes(flag) ? Number(args[args.indexOf(flag) + 1]) : undefined
    const settings = { lang: 'en', port: 18432, model, tokenEnvVar: 'SMART_FLASH_TOKEN', wire, contextWindow: size('--context-window'), maxOutputTokens: size('--max-output-tokens') }
    const turn = bytes => planPatch(bytes, id, plan(id, settings).patch, settings)
    const result = turn(Buffer.from(before))
    assert.deepEqual([result.status, result.old], ['updated', true], [wire, name, args].join(' '))
    const after = result.bytes.toString(), value = parseYaml(after.replace('\uFEFF', '')).root.model
    assert.equal(value.context_window, size('--context-window') ?? 128000)
    assert.equal(value.model_kwargs[wire === 'responses' ? 'max_output_tokens' : 'max_tokens'], limit)
    // Only the new row and the row of the limit differ.
    const rows = text => text.split('\n').filter(row => !/context_window|max_(?:output_)?tokens/.test(row))
    assert.deepEqual(rows(after), rows(before))
    if (name === 'notes' && limit) assert.match(after, / # enough$/m)
    assert.equal(turn(result.bytes).status, 'unchanged')
  }
  // The same on disk, with exactly the command that doctor prints.
  for (const [wire, was] of [['chat', undefined], ['responses', 16384], ['messages', 64000]]) await home(async deps => {
    const { file } = configTarget(id, deps), before = dress.notes(old(wire, was)), doctor = ['doctor', id, '--offline', '--wire', wire]
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, before, { mode: 0o600 })
    const stale = await run(doctor, deps), { code, action } = stale.checks.at(-1)
    assert.deepEqual([stale.ok, code, read(file)], [true, 'CONFIG_OLD', before], wire)
    const command = /init mini-swe-agent --write[^.]*/.exec(action)[0]
    assert.equal(command, 'init mini-swe-agent --write' + (wire === 'chat' ? '' : ' --wire ' + wire) + (was ? ' --max-output-tokens ' + was : ''))
    assert.equal((await run(command.split(' '), deps)).write?.status, 'updated')
    assert.equal(read(file + '.bak'), before)
    assert.equal((await run(doctor, deps)).checks.at(-1).code, 'OK')
  })
})

test('a 0.9.2 file with a setting of the user is refused and left alone', async () => {
  for (const edit of [t => t + '    temperature: 0\n', t => t.replace('ignore_errors', 'default'), t => t.replace('max_tokens: 16384', 'max_tokens: 9000'),
    t => t.replace('  model_kwargs:', '  context_window: 5000\n  model_kwargs:')]) await home(async deps => {
    const { file } = configTarget(id, deps), text = edit(old('responses', 16384))
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, text, { mode: 0o600 })
    assert.equal((await run(['init', id, '--write', '--wire', 'responses', '--max-output-tokens', '16384'], deps)).error, 'CONFIG_CONFLICT')
    assert.equal(read(file), text)
    assert.deepEqual(readdirSync(dirname(file)), ['smart-flash.yaml'])
  })
})

test('Gemini is no longer offered for mini-SWE-agent, and an old file can be removed', async () => {
  assert.deepEqual([...getHarness(id).wires], wires)
  assert.throws(() => plan(id, { wire: 'gemini' }), { code: 'UNSUPPORTED_WIRE' })
  await home(async deps => {
    const { file } = configTarget(id, deps), text = old('gemini', 16384)
    for (const args of [['--write'], []]) assert.equal((await run(['init', id, '--wire', 'gemini', ...args], deps)).error, 'UNSUPPORTED_WIRE')
    assert.ok(!existsSync(file))
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, text, { mode: 0o600 })
    assert.equal((await run(['init', id, '--write'], deps)).error, 'CONFIG_CONFLICT')
    assert.equal((await run(['doctor', id, '--offline'], deps)).ok, false)
    assert.equal(read(file), text)
    assert.equal((await run(['remove', id], deps)).write.status, 'deleted')
    assert.ok(!existsSync(file))
    assert.equal(read(file + '.remove.bak'), text)
  })
})

const select = (harnessId, wire) => ({ harnessId, wire, model })
async function connect(f, harnessId, wire) {
  assert.equal(f.initial.phase, 'running', 'gateway startup on ' + f.initial.port + ': ' + f.initial.errorCode)
  const { ticket, target } = await f.command({ kind: 'gatewayPreview', ...select(harnessId, wire) })
  const { clientId } = await f.command({ kind: 'gatewayConnect', ticket })
  return { clientId, file: join(f.root, target.slice(2)), receipt: join(f.root, 'gateway/connection-' + clientId + '.json') }
}
const power = (f, enabled) => { f.deps.port = f.initial.port; return f.command({ kind: 'setGatewayEnabled', enabled }) }
const digest = text => contentDigest(JSON.stringify([[id, JSON.stringify(sort(parseYaml(text).root))]]))
const sort = v => v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort(v[k])])) : v

/** Put back what 0.9.2 left on disk for the same connection. */
function rewind({ file, receipt }, text) {
  const r = JSON.parse(read(receipt))
  assert.equal(r.mainDigest, digest(read(file)), 'the digest of the test follows the product')
  writeFileSync(file, text)
  writeFileSync(receipt, JSON.stringify({ ...r, mainDigest: digest(text), createdDigest: contentDigest(text) }))
  return r
}

test('a panel connection of 0.9.2 gets the window at the next start, with the notes of the user', async () => {
  await Promise.all([['openai-chat', 'chat'], ['openai-responses', 'responses'], ['anthropic-messages', 'messages']].map(async ([name, wire]) => { for (const edit of ['none', 'comment', 'setting', 'window']) {
    const f = await ownerFixture()
    try {
      const c = await connect(f, id, name), current = read(c.file)
      assert.match(current, /context_window: 128000/)
      const limit = /max_(?:output_)?tokens: (\d+)/.exec(current)?.[1]
      await power(f, false)
      const text = old(wire, limit, f.initial.port)
      rewind(c, text)
      const mine = { none: text, comment: '# mine\n' + text, setting: text + '    temperature: 0\n', window: text.replace('  model_kwargs:', '  context_window: 5000\n  model_kwargs:') }[edit]
      writeFileSync(c.file, mine)
      const [{ connection }] = (await power(f, true)).clients, kept = edit === 'none' || edit === 'comment'
      assert.deepEqual([connection.changed, connection.updateFailed], [!kept, false], wire + ' ' + edit)
      assert.equal(read(c.file), kept ? (edit === 'comment' ? '# mine\n' : '') + current : mine)
      assert.equal((await f.command({ kind: 'gatewayCheck', clientId: c.clientId })).ok, kept)
      const gone = await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })
      assert.deepEqual([gone.ok, gone.configLeft, existsSync(c.file)], [kept, !kept, !kept])
      assert.equal(f.sent.length, 0)
    } finally { await f.close() }
  } }))
})

test('an old Gemini connection of mini-SWE-agent never locks the gateway and disconnects cleanly', async () => {
  for (const edited of [false, true]) {
    const f = await ownerFixture()
    try {
      const c = await connect(f, id, 'openai-chat'), other = await connect(f, 'pi', 'openai-chat')
      const start = join(f.root, 'gateway/sf-mini-swe-agent'), grants = join(f.root, 'gateway/clients.json')
      await power(f, false)
      const text = old('gemini', 8192, f.initial.port), r = rewind(c, text), token = '"$' + '{SMART_FLASH_MINI_SWE_AGENT_TOKEN:?Missing gateway token}"'
      const script = ['#!/bin/sh', 'set -e', shPath, ': ' + token, 'export GEMINI_API_KEY=' + token, 'unset GOOGLE_API_KEY', 'unset MSWEA_MINI_CONFIG_PATH',
        "export MSWEA_CONFIGURED='true'", "export MSWEA_COST_TRACKING='ignore_errors'", 'exec mini -c mini.yaml -c "$HOME/.config/mini-swe-agent/smart-flash.yaml" "$@"', ''].join('\n')
      writeFileSync(start, script)
      writeFileSync(c.receipt, JSON.stringify({ ...JSON.parse(read(c.receipt)), extraDigest: contentDigest(script), extraBytes: Buffer.byteLength(script) }))
      const saved = JSON.parse(read(grants))
      const before = openGrants(dirname(grants))
      const previous = before.issuer.issue(c.clientId)
      const renewed = JSON.parse(read(grants))
      assert.equal(renewed.clients.length, saved.clients.length)
      renewed.clients.find(row => row.clientId === c.clientId).wire = 'gemini-generate'
      writeFileSync(grants, JSON.stringify(renewed))
      const restored = openGrants(dirname(grants))
      assert.equal(restored.issuer.verify('Bearer ' + previous), undefined)
      assert.throws(() => restored.issuer.issue(c.clientId), /INVALID_CLIENT/)
      if (edited) writeFileSync(c.file, text + '    temperature: 0\n')
      const status = await power(f, true)
      assert.equal(status.phase, 'running')
      assert.deepEqual(status.clients.map(row => [row.harnessId, row.wire, !!row.connection]).sort(), [[id, 'gemini-generate', false], ['pi', 'openai-chat', true]])
      assert.equal(status.clients.find(row => row.harnessId === id).removalOnly, true)
      // Nothing is rewritten to another protocol behind the back of the user.
      assert.equal(read(start), script)
      assert.equal(read(c.file), edited ? text + '    temperature: 0\n' : text)
      assert.equal((await f.command({ kind: 'gatewayCheck', clientId: c.clientId })).ok, false)
      await assert.rejects(f.command({ kind: 'gatewayPreview', ...select(id, 'gemini-generate') }))
      const gone = await f.command({ kind: 'gatewayDisconnect', clientId: c.clientId })
      assert.deepEqual([gone.ok, gone.revoked, gone.configLeft, gone.extraLeft, existsSync(c.file), existsSync(start)], [!edited, true, edited, undefined, edited, false])
      assert.equal((await f.command({ kind: 'gatewayCheck', clientId: other.clientId })).ok, true)
      if (!edited) assert.match(read((await connect(f, id, 'openai-chat')).file), /context_window/)
      assert.ok(r.extraDigest)
    } finally { await f.close() }
  }
})

test('the Hermes start command passes the first-run check in both shells and keeps a key the user has', () => {
  for (const maxOutputTokens of [undefined, 8192]) {
    const sh = plan('hermes', { shell: 'sh', maxOutputTokens }).guide.launch, pwsh = plan('hermes', { shell: 'pwsh', maxOutputTokens }).guide.launch
    assert.match(sh, /^ {2}export LM_API_KEY="\$\{LM_API_KEY:-unused\}"$/m)
    assert.match(pwsh, /^if \(-not \$env:LM_API_KEY\) \{ \$env:LM_API_KEY = 'unused' \}$/m)
    // The start file of the panel was right already and stays byte for byte, so no connection is rewritten.
    const limit = maxOutputTokens ? ["export HERMES_MAX_TOKENS='8192'"] : []
    assert.equal(panelLaunch('hermes', plan('hermes', { shell: 'sh', maxOutputTokens }).guide, model, 'SMART_FLASH_TOKEN', false).script, ['#!/bin/sh', 'set -e', shPath,
      ': "$' + '{SMART_FLASH_TOKEN:?Missing gateway token}"', 'export LM_API_KEY="$' + '{LM_API_KEY:-unused}"', ...limit,
      'exec hermes chat --provider custom:smart_flash --model ' + model + ' "$@"', ''].join('\n'))
    const batch = panelLaunch('hermes', plan('hermes', { shell: 'sh', maxOutputTokens }).guide, model, 'SMART_FLASH_TOKEN', true).script
    assert.ok(batch.includes('exit /b 1)\r\nif not defined LM_API_KEY set "LM_API_KEY=unused"\r\n' + (maxOutputTokens ? 'set "HERMES_MAX_TOKENS=8192"\r\n' : '') + 'set _sfArgs=%*'))
  }
})

test('the terminal keeps its own variables after the Hermes command', () => {
  const windows = process.platform === 'win32', dir = mkdtempSync(join(tmpdir(), 'sf-hermes-start-'))
  try {
    writeFileSync(join(dir, windows ? 'hermes.cmd' : 'hermes'), windows ? '@echo INSIDE=[%LM_API_KEY%]\r\n' : '#!/bin/sh\necho "INSIDE=[$LM_API_KEY]"\n', { mode: 0o700 })
    const { launch } = plan('hermes', { shell: windows ? 'pwsh' : 'sh' }).guide
    for (const mine of [undefined, 'mine']) {
      const env = { ...process.env, PATH: dir + delimiter + (process.env.PATH ?? process.env.Path), SMART_FLASH_TOKEN: 'Z'.repeat(43) }
      delete env.Path; delete env.LM_API_KEY
      if (mine) env.LM_API_KEY = mine
      const [program, args] = windows
        ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$ProgressPreference = 'SilentlyContinue'\n" + launch + "\n'OUTSIDE=[' + $env:LM_API_KEY + ']'\n", 'utf16le').toString('base64')]]
        : ['/bin/sh', ['-c', launch + '\necho "OUTSIDE=[$LM_API_KEY]"\n']]
      const { stdout, stderr } = spawnSync(program, args, { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 })
      assert.match(stdout, new RegExp('INSIDE=\\[' + (mine ?? 'unused') + '\\]'), stderr)
      assert.match(stdout, new RegExp('OUTSIDE=\\[' + (mine ?? '') + '\\]'), stderr)
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
