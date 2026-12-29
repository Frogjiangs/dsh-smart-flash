import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listHarnesses, renderHarnessPlan } from '../../../../subscription/harness/templates/index.mjs'

const models = ['deepseek-v4.1-flash-1214', 'flash:1214']
const pairs = listHarnesses().filter(row => row.shells.includes('pwsh'))
  .flatMap(row => row.wires.map(wire => [row.id, wire]))
const pwshHome = process.platform === 'win32' ? homedir() : (process.env.HOME || homedir())

function expectedArgs(id, wire, model) {
  const openai = 'from openai import OpenAI; client = OpenAI()'
  const [init, method] = {
    chat: [openai, 'chat.completions.create'],
    responses: [openai, 'responses.create'],
    messages: ['from anthropic import Anthropic; client = Anthropic()', 'messages.create'],
    gemini: ["from google import genai; client = genai.Client(http_options={'api_version':'v1beta'})", 'models.generate_content'],
  }[wire]
  return {
    'claude-code': ['claude'],
    'codex-cli': ['codex', '-c', "model_provider='smart_flash'", '-m', model, '-c', "web_search='disabled'",
      '-c', 'model_providers.smart_flash.model_catalog_url=http://127.0.0.1:18432/v1/models',
      '-c', 'shell_environment_policy.set.SMART_FLASH_TOKEN=',
      '-c', 'features.view_image=false', '-c', "agents.default_subagent_model='" + model + "'"],
    'gemini-cli': ['gemini', '--model', model],
    hermes: ['hermes', 'chat', '--provider', 'custom:smart_flash', '--model', model],
    codebuddy: ['codebuddy', '--model', model],
    codewhale: ['codewhale', '--provider', 'smart-flash', 'exec', 'task'],
    aider: ['aider', '--model', 'openai/' + model, '--weak-model', 'openai/' + model, '--editor-model', 'openai/' + model, '--set-env', 'OPENAI_BASE_URL=http://127.0.0.1:18432/v1'],
    zed: ['zed'],
    zeroclaw: ['zeroclaw', 'agent', '-a', 'smart_flash', '-p', 'custom.smart_flash', '--model', model],
    'kimi-cli': ['kimi'],
    'grok-build': ['grok'],
    'copilot-cli': ['copilot'],
    cline: ['cline', '--provider', 'openai-compatible', '--model', model],
    openhands: ['openhands', '--override-with-envs'],
    openclaude: ['openclaude'],
    'docker-agent': ['docker', 'agent', 'run', '--model', 'smart_flash/' + model],
    'mini-swe-agent': ['mini', '-c', 'mini.yaml', '-c', join(pwshHome, '.config', 'mini-swe-agent', 'smart-flash.yaml')],
    ironclaw: ['ironclaw'],
    nullclaw: ['nullclaw', 'agent'],
    generic: ['python', '-i', '-c', `${init}; model = '${model}'; generate = client.${method}`],
  }[id]
}

function launch(id, wire, model, shell) {
  const { guide } = renderHarnessPlan(id, { port: 18432, model, wire, shell })
  return guide.launch ?? guide.snippet
}

test('PowerShell doubles literal apostrophes and sh keeps its original double quotes', () => {
  assert.equal(pairs.length, 38)
  for (const model of models) for (const [id, wire] of pairs) {
    const pwsh = launch(id, wire, model, 'pwsh')
    const sh = launch(id, wire, model, 'sh').split('\n').at(-2).trim()
    assert.doesNotMatch(pwsh, /"/)
    if (id === 'docker-agent') {
      assert.equal(pwsh.split('\n').at(-3), '& $agent @prefix run --model smart_flash/' + model)
      assert.equal(sh, 'exec docker agent run --model smart_flash/' + model)
    } else if (id === 'mini-swe-agent') {
      assert.equal(pwsh.split('\n').at(-3), "mini -c mini.yaml -c (Join-Path $HOME '.config/mini-swe-agent/smart-flash.yaml')")
      assert.equal(sh, 'mini -c mini.yaml -c "$HOME/.config/mini-swe-agent/smart-flash.yaml"')
      assert.doesNotMatch(expectedArgs(id, wire, model)[4], /~/)
    } else {
      assert.equal(pwsh.split('\n').at(-3).replaceAll("''", '"'), sh)
    }
    if (id === 'generic') assert.equal(sh, "python -i -c '" + expectedArgs(id, wire, model)[3].replaceAll("'", '"') + "'")
    if (id === 'codex-cli') {
      assert.ok(sh.includes(`-c 'model_provider="smart_flash"' -m '${model}' -c 'web_search="disabled"'`))
    }
  }
})

// Compare the shell's arguments to a native Node probe at both boundaries.
// The executable name is the first probe argument, so no client runs.
const capture = String.raw`
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion -ge [version]'7.3') { $PSNativeCommandArgumentPassing = 'Standard' }
function Check-Parse($source) {
  $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$null, [ref]$errors)
  if ($errors) { throw ($errors -join [Environment]::NewLine) }
}
function Show-Arguments { ConvertTo-Json -Compress -InputObject $args }
$probe = '& $env:NODE_EXE -p ''JSON.stringify(process.argv.slice(1))'' -- '
foreach ($wrapper in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) {
  Check-Parse $wrapper
  & ([scriptblock]::Create('Show-Arguments ' + $wrapper))
  $outer = & ([scriptblock]::Create($probe + $wrapper))
  $outer
  $body = ($outer | ConvertFrom-Json)[3]
  Check-Parse $body
  $command = ($body -split '\n')[-2]
  if ($command.StartsWith('& $agent @prefix ')) {
    $agent = 'docker'
    $prefix = @('agent')
    $command = $command.Substring(2)
  }
  & ([scriptblock]::Create('Show-Arguments ' + $command))
  & ([scriptblock]::Create($probe + $command))
}
`

function verifyNativeArgs(executable, t) {
  const wrappers = []
  const expected = []
  for (const model of models) for (const [id, wire] of pairs) {
    const text = launch(id, wire, model, 'pwsh')
    const wrapper = text.slice(text.indexOf('pwsh -NoProfile'))
    const body = wrapper.split('\n').slice(1, -1).join('\n')
    wrappers.push(wrapper)
    const outer = ['pwsh', '-NoProfile', '-Command', body]
    const inner = expectedArgs(id, wire, model)
    expected.push(outer, outer, inner, inner)
  }
  const result = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(capture, 'utf16le').toString('base64')], {
    input: JSON.stringify(wrappers), encoding: 'utf8',
    env: { ...process.env, NODE_EXE: process.execPath, POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off' },
  })
  if (executable === 'pwsh' && result.error?.code === 'ENOENT') return t.skip('pwsh is not installed')
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  const actual = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(actual.length, expected.length)
  expected.forEach((args, i) => assert.deepEqual(actual[i], args))
}

if (process.platform === 'win32') {
  test('Windows PowerShell preserves -Command and native argv', t => verifyNativeArgs('powershell.exe', t))
}
test('pwsh preserves -Command and native argv', t => verifyNativeArgs('pwsh', t))
