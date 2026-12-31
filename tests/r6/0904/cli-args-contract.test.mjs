import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../../../scripts/smart-flash-cli.mjs', import.meta.url))
const syntheticHome = join(tmpdir(), 'smart-flash-cli-args-fixture')
const env = {
  ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot }),
  HOME: syntheticHome, USERPROFILE: syntheticHome, DSH_HOME: join(syntheticHome, 'host'),
  APPDATA: join(syntheticHome, 'roaming'), LOCALAPPDATA: join(syntheticHome, 'local'),
  XDG_CONFIG_HOME: join(syntheticHome, 'config'),
  TEMP: syntheticHome, TMP: syntheticHome, TMPDIR: syntheticHome, PATH: '',
}

function run(args) {
  const child = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 5000 })
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  assert.equal(child.stderr, '')
  return { exit: child.status, json: JSON.parse(child.stdout), stdout: child.stdout }
}

const syntheticPrivateArg = 'fixture-private@example.invalid'
const argumentFailures = [
  ['unknown flag after prefixed globals', ['--json', '--lang', 'zh', 'status', '--unexpected'], 'status', 'zh'],
  ['unknown flag before the command', ['--json', '--unexpected', 'status'], 'status', 'en'],
  ['unknown flag before the global options', ['status', '--unexpected', '--json', '--lang', 'zh'], 'status', 'zh'],
  ['missing value', ['--json', 'status', '--port'], 'status', 'en'],
  ['missing value before another option', ['--json', '--lang', '--port', '1', 'status'], 'status', 'en'],
  ['missing value before a command-shaped option value', ['--json', '--lang', '--port', 'status'], 'help', 'en'],
  ['empty inline value', ['--json', '--lang=', 'status'], 'status', 'en'],
  ['invalid locale with a command', ['--json', '--lang', 'xx', 'status'], 'status', 'en'],
  ['invalid locale whose value is a command', ['--json', '--lang', 'status'], 'help', 'en'],
  ['invalid port', ['--json', '--lang=zh', 'status', '--port', '0'], 'status', 'zh'],
  ['command-specific flag before the command', ['--json', '--port', '1', 'status', '--unexpected'], 'status', 'en'],
  ['named help target', ['--json', 'help', 'status', '--unexpected'], 'status', 'en'],
  ['unknown help target', ['--json', 'help', syntheticPrivateArg], 'help', 'en'],
  ['unknown command and later known command', ['--json', syntheticPrivateArg, 'status', '--unexpected'], 'help', 'en'],
  ['inline option value preceding an unknown command', ['--json', '--port=status', syntheticPrivateArg], 'help', 'en'],
  ['invalid terminator preceding a known command', ['--json', '--', 'status'], 'help', 'en'],
  ['invalid terminator following a known command', ['--json', 'status', '--'], 'status', 'en'],
]

for (const [name, args, command, lang] of argumentFailures) {
  test('arguments: ' + name, () => {
    const { exit, json, stdout } = run(args)
    assert.equal(exit, 1)
    assert.deepEqual(Object.keys(json).sort(), ['command', 'error', 'lang', 'ok', 'text'])
    assert.deepEqual([json.command, json.lang, json.ok, json.error], [command, lang, false, 'args'])
    assert.match(json.text, lang === 'zh' ? /参数/ : /arguments/)
    assert.ok(!stdout.includes(syntheticPrivateArg))
  })
}

test('help: prefixed globals and targeted help keep the same status reply', () => {
  const prefixed = run(['--json', '--lang', 'zh', 'help', 'status'])
  const suffixed = run(['status', '--help', '--lang', 'zh', '--json'])
  assert.equal(prefixed.exit, 0)
  assert.equal(prefixed.json.command, 'status')
  assert.deepEqual(prefixed.json, suffixed.json)
  assert.ok(!('checks' in prefixed.json))
})

test('init v1: HTTP selects a wire and ACP and Bridge MCP keep null', () => {
  const listing = run(['init', '--list', '--json'])
  assert.equal(listing.exit, 0)
  for (const [id, transport, wire, wires] of [
    ['codex-cli', 'http', 'responses', ['responses']],
    ['toad', 'acp', null, []],
    ['amp', 'bridge-mcp', null, []],
  ]) {
    const info = listing.json.harnesses.find(row => row.id === id)
    assert.deepEqual([info.transport, info.defaultWire, info.wires], [transport, wire, wires])
    const guide = run(['init', id, '--json'])
    assert.equal(guide.exit, 0)
    assert.deepEqual([guide.json.clientId, guide.json.transport, guide.json.wire], [id, transport, wire])
  }
})
