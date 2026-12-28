// People already use these tools with a service of their own. A start from the panel must still reach the local gateway, and nothing else.
// Every case failed with the real program first. See the round check of the release: connect, open, change something, open again, update, disconnect.
import test from 'node:test'
import assert from 'node:assert/strict'
import { sep } from 'node:path'
import { parseToml } from '../../../scripts/cli/config-blocks.mjs'
import { planPatch } from '../../../scripts/cli/config-patch.mjs'
import { planRemoval } from '../../../scripts/cli/config-remove.mjs'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { launcher, start } from '../0618/popular-clients.cases.mjs'

const windows = sep === '\\', secret = 'Z'.repeat(43), model = 'deepseek-v4.1-flash-1214'
const run = (id, program, ...names) => {
  const stub = windows ? ['@echo off', ...names.map(n => 'echo ' + n + '=%' + n + '%'), ''].join('\r\n') : ['#!/bin/sh', ...names.map(n => 'echo "' + n + '=$' + n + '"'), ''].join('\n')
  const { stdout, stderr, status } = start(launcher(id, windows).script, { [program]: stub })
  assert.equal(status, 0, stderr)
  return Object.fromEntries(stdout.trim().split(/\r?\n/).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replaceAll('\\', '/')]))
}

// Claude Code 2.1.358 puts the "env" of settings.json above the environment, so the chat went to the address written there.
test('Claude Code ignores another address and key in the settings of the user', () => {
  assert.equal(run('claude-code', 'claude', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST').CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, '1')
})

// Aider 0.86.2 reads its own variables before .aider.conf.yml and OPENAI_API_KEY after it.
test('Aider uses the gateway key although .aider.conf.yml has one', () => {
  const values = run('aider', 'aider', 'AIDER_OPENAI_API_KEY', 'AIDER_OPENAI_API_BASE')
  assert.equal(values.AIDER_OPENAI_API_KEY, secret)
  assert.match(values.AIDER_OPENAI_API_BASE, /^http:\/\/127\.0\.0\.1:\d+\/v1$/)
})

// Cline 3.0.77 hands the chat to a background process that keeps the provider and the key it was started with.
test('Cline runs without the background process of the user but with the same MCP servers and choices', () => {
  const values = run('cline', 'cline', 'CLINE_SANDBOX', 'CLINE_SANDBOX_DATA_DIR', 'CLINE_MCP_SETTINGS_PATH', 'CLINE_GLOBAL_SETTINGS_PATH', 'OPENAI_API_KEY')
  assert.equal(values.CLINE_SANDBOX, '1')
  assert.match(values.CLINE_SANDBOX_DATA_DIR, /\/\.cline\/data-smart-flash$/)
  assert.match(values.CLINE_MCP_SETTINGS_PATH, /\/\.cline\/data\/settings\/cline_mcp_settings\.json$/)
  assert.match(values.CLINE_GLOBAL_SETTINGS_PATH, /\/\.cline\/data\/settings\/global-settings\.json$/)
  assert.equal(values.OPENAI_API_KEY, secret)
  assert.match(launcher('cline', windows).script, new RegExp('cline --provider openai-compatible --model ' + model + ' '))
})

// Codex 0.180 writes a model picked with /model into the profile it was started with.
test('Codex starts with Flash although another model was picked last time', () => {
  // In 0.180, a second profile after "exec" replaces the first one, including the provider.
  assert.equal(launcher('codex-cli', windows).command, 'codex -p smart-flash -m ' + model +
    ' -c model_provider=smart_flash -c shell_environment_policy.set.SMART_FLASH_X_TOKEN=')
})

test('Cline ignores alternate provider paths inherited from the terminal', () => {
  const vars = ['CLINE_DIR', 'CLINE_DATA_DIR', 'CLINE_PROVIDER_SETTINGS_PATH']
  const stub = windows ? '@echo off\r\n' + vars.map(name => 'if defined ' + name + ' exit /b 1').join('\r\n') + '\r\nexit /b 0\r\n'
    : '#!/bin/sh\n' + vars.map(name => 'test -z "$' + name + '" || exit 1').join('\n') + '\n'
  const { status } = start(launcher('cline', windows).script, { cline: stub }, Object.fromEntries(vars.map(name => [name, 'mine'])))
  assert.equal(status, 0)
})

// jcode 1.12.0 shares one server per user. It keeps the provider and the keys of whoever started it.
test('jcode gets a server of its own for each run', () => {
  assert.match(launcher('jcode', true).script, /call jcode --socket "%%TEMP%%\\sf-jcode-%%RANDOM%%%%RANDOM%%\.sock" --provider-profile smart-flash %%_sfArgs%%/)
  assert.match(launcher('jcode', false).script, /exec jcode --socket "\$\{TMPDIR:-\/tmp\}\/sf-jcode-\$\$\.sock" --provider-profile smart-flash "\$@"/)
})

const settings = { port: 18432, model, tokenEnvVar: 'SMART_FLASH_X_TOKEN', wire: 'chat', contextWindow: 128000 }
const plan = (id, text) => planPatch(text && Buffer.from(text), id, renderHarnessPlan(id, settings).patch, settings)
const removal = (id, bytes) => { const parts = [], r = planRemoval({ id }, Buffer.from(bytes), (path, text) => parts.push([path, text])); return { ...r, parts } }

// What Deep Agents Code 0.2.30 leaves behind: no comments, arrays over several lines, its own tables around ours.
const rewritten = `[models]
default = "mine:mine-model"
recent = "smart_flash:${model}"

[models.providers.mine]
models = [
    "mine-model",
]

[models.providers.smart_flash]
class_path = "langchain_openai:ChatOpenAI"
base_url = "http://127.0.0.1:18432/v1"
api_key_env = "SMART_FLASH_X_TOKEN"
models = [
    "${model}",
]

[models.providers.smart_flash.params]
use_responses_api = false

[models.providers.smart_flash.profile]
tool_calling = true
max_input_tokens = 128000

[agents]
recent = "agent"
`
test('a file that the tool has written anew still holds our entry, and only that goes', () => {
  assert.equal(plan('deepagents', rewritten).status, 'unchanged')
  const { nextBytes, parts } = removal('deepagents', rewritten)
  assert.deepEqual(parts, removal('deepagents', plan('deepagents').bytes).parts)
  assert.equal(nextBytes.toString(), rewritten.replace(/\[models\.providers\.smart_flash\][^]*(?=\n\[agents\])/, ''))
  assert.equal(plan('deepagents', nextBytes.toString()).status, 'updated')
  assert.notDeepEqual(removal('deepagents', rewritten.replace('128000', '64000')).parts, parts)
})

test('settings of the user in any TOML form do not stop a connection', () => {
  const mine = `# mine\u3000own
notify = ["python3", 'C:\\notify.py'] # when done
tools.web_search = true
since = 1979-05-27T07:32:00Z

[mcp_servers.docs]
command = "npx"
args = [
  "-y", # yes
  "[not a table]",
  ["nested", 1_000],
]
env = { KEY = "a # b", "x.y" = { on = true } }

[[skills.config]]
path = """
[model_providers.smart_flash]
"""
enabled = false

[[skills.config]]
enabled = true

[projects.'C:\\work\\a [b]']
trust_level = "trusted"
`
  for (const id of ['codex-cli', 'open-interpreter', 'jcode', 'deepagents', 'grok-build']) {
    const wire = id === 'codex-cli' || id === 'open-interpreter' ? 'responses' : 'chat', s = { ...settings, wire }
    const { status, bytes } = planPatch(Buffer.from(mine), id, renderHarnessPlan(id, s).patch, s)
    assert.equal(status, 'updated', id)
    assert.ok(bytes.toString().startsWith(mine), id)
    assert.equal(planRemoval({ id }, bytes).nextBytes.toString(), mine, id)
  }
  const { root } = parseToml(mine)
  assert.deepEqual(root.mcp_servers.docs.args, ['-y', '[not a table]', ['nested', '1_000']])
  assert.deepEqual(root.mcp_servers.docs.env, { KEY: 'a # b', 'x.y': { on: true } })
  assert.equal(root.tools.web_search, true)
  assert.equal(root.skills.config.length, 2)
  // A table in braces cannot be added to, and neither can a half-finished one.
  for (const bad of ['model = { a = 1 }\n', 'a = [1\n', 'a = "x\n', 'a = 1 2\n', 'a = {b = 1\n', '[a\n', 'a = 1\na = 2\n', 'a = 1]\n'])
    assert.throws(() => plan('grok-build', bad), /CONFIG_/, bad)
})
