// People have other services: keys and addresses in the terminal, models of their own for titles, summaries and agents. While a tool runs
// with the start command of the panel, nothing may go there. Every case below did, with the real program.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launcher, start } from '../0618/popular-clients.cases.mjs'

const windows = process.platform === 'win32', model = 'deepseek-v4.1-flash-1214', mine = 'http://mine.example/v1'
const dir = mkdtempSync(join(tmpdir(), 'sf-dump-')), dump = join(dir, 'dump.cjs')
writeFileSync(dump, `const { readFileSync } = require('fs'), files = {}
for (const [k, v] of Object.entries(process.env)) if (v.endsWith('.json')) try { files[k] = JSON.parse(readFileSync(v.split(process.platform === 'win32' ? ';' : ':').at(-1), 'utf8')) } catch {}
console.log(JSON.stringify({ env: process.env, files, args: process.argv.slice(2) }))`)
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

// npm puts a batch file like this one on the PATH. Its last line ends every setlocal of the start file that opened it.
const npm = file => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  `SET "_prog=${process.execPath}"`, '', 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "' + file + '" %*', ''].join('\r\n')
const stub = windows ? npm(dump) : `#!/bin/sh\nexec '${process.execPath}' '${dump}'\n`
function run(id, program, env) {
  const { stdout, stderr, status } = start(launcher(id, windows).script, { [program]: stub }, env)
  assert.equal(status, 0, id + ' ' + stderr)
  return JSON.parse(stdout)
}

// What decides in each tool where a request goes and which model it asks for. Taken from the terminal it would be another service.
const decides = {
  'claude-code': ['claude', 'ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_MODEL ANTHROPIC_SMALL_FAST_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'ANTHROPIC_API_KEY ANTHROPIC_CUSTOM_HEADERS'],
  'gemini-cli': ['gemini', 'GEMINI_API_KEY GOOGLE_GEMINI_BASE_URL', 'GOOGLE_API_KEY GOOGLE_GENAI_USE_VERTEXAI GEMINI_API_BASE_URL'],
  aider: ['aider', 'AIDER_OPENAI_API_KEY AIDER_OPENAI_API_BASE OPENAI_BASE_URL'],
  'kimi-cli': ['kimi', 'KIMI_MODEL_API_KEY KIMI_MODEL_BASE_URL KIMI_MODEL_NAME KIMI_MODEL_PROVIDER_TYPE'],
  'copilot-cli': ['copilot', 'COPILOT_PROVIDER_BASE_URL COPILOT_MODEL'],
  openhands: ['openhands', 'LLM_API_KEY LLM_BASE_URL LLM_MODEL'],
  codewhale: ['codewhale', '', 'DEEPSEEK_BASE_URL DEEPSEEK_MODEL CODEWHALE_BASE_URL CODEWHALE_MODEL'],
  'grok-build': ['grok', 'GROK_DEFAULT_MODEL GROK_SESSION_SUMMARY_MODEL GROK_IMAGE_DESCRIPTION_MODEL GROK_WEB_SEARCH_MODEL GROK_PROMPT_SUGGESTIONS_MODEL GROK_SUGGESTIONS_AI_MODEL', 'XAI_API_KEY XAI_API_BASE'],
  'oh-my-pi': ['omp', 'PI_SMOL_MODEL PI_SLOW_MODEL PI_PLAN_MODEL'],
  cline: ['cline', 'CLINE_SANDBOX CLINE_SANDBOX_DATA_DIR'],
  'mistral-vibe': ['vibe', 'VIBE_ACTIVE_MODEL'],
}
for (const [id, [program, sets, clears = '']] of Object.entries(decides)) {
  test(id + ' takes neither an address nor a key nor a model from the terminal', () => {
    const [ours, away] = [sets, clears].map(names => names.split(' ').filter(Boolean)), clean = run(id, program).env
    const { env } = run(id, program, Object.fromEntries([...ours, ...away].map(name => [name, mine])))
    // The home folder is another one in each run.
    const plain = vars => ours.map(name => vars[name]?.replace(/.*(?=[\\/]\.cline)/, ''))
    assert.deepEqual(plain(env), plain(clean))
    for (const name of ours) assert.ok(clean[name], name)
    assert.deepEqual(away.filter(name => env[name]), [])
  })
}

test('OpenCode, Kilo and MiMo use our model for every agent and no other provider', () => {
  for (const [id, program, name] of [['opencode', 'opencode', 'OPENCODE'], ['kilo-code', 'kilo', 'KILO'], ['mimo-code', 'mimo', 'MIMOCODE']]) {
    const theirs = { model: 'mine/a', small_model: 'mine/b', share: 'disabled', agent: { build: { model: 'mine/c' } }, agents: { build: { model: 'mine/c' } } }
    const { env } = run(id, program, { [name + '_CONFIG_CONTENT']: JSON.stringify(theirs) })
    const { model: main, small_model, agent, agents, policies, enabled_providers, share } = JSON.parse(env[name + '_CONFIG_CONTENT']), want = 'smart_flash/' + model
    assert.deepEqual([main, share], [want, 'disabled'], id)
    const each = id === 'opencode' ? agents : agent
    for (const task of ['build', 'plan', 'general', 'explore', 'title', 'summary', 'compaction']) assert.deepEqual(each[task], { model: want }, id + ' ' + task)
    if (id === 'opencode') assert.deepEqual(policies.map(p => [p.action, p.resource, p.effect]), [['provider.use', '*', 'deny'], ['provider.use', 'smart_flash', 'allow']])
    else assert.deepEqual([small_model, enabled_providers], [want, ['smart_flash']], id)
  }
})

test('Qwen Code and Oh My Pi keep titles, summaries and fallbacks with our model', () => {
  const name = 'QWEN_CODE_SYSTEM_SETTINGS_PATH', other = join(dir, 'organization.json')
  assert.deepEqual(run('qwen-code', 'qwen').files[name], { fastModel: '', compactionModel: '', advisorModel: '', visionModel: '', modelFallbacks: '' })
  // The settings of an organization are not ours to replace.
  assert.equal(run('qwen-code', 'qwen', { [name]: other }).env[name], other)
  const { env, files } = run('oh-my-pi', 'omp', { PI_CONFIG_FILES: other })
  assert.ok(env.PI_CONFIG_FILES.startsWith(other + (windows ? ';' : ':')))
  const { modelRoles, retry } = files.PI_CONFIG_FILES
  assert.deepEqual([...new Set(Object.values(modelRoles))], ['smart-flash/' + model])
  assert.ok(['smol', 'tiny', 'plan', 'task'].every(role => modelRoles[role]))
  assert.deepEqual(retry.fallbackChains.default, [])
})

test('arguments reach a program from npm unchanged through the start file', { skip: !windows }, () => {
  const file = join(dir, 'sf-gemini.cmd'), env = { ...process.env, SMART_FLASH_X_TOKEN: 'fixture', PATH: dir + ';' + process.env.PATH }
  writeFileSync(file, launcher('gemini-cli', true).script); writeFileSync(join(dir, 'gemini.cmd'), stub)
  for (const [typed, want = typed.slice(1, -1)] of [['"50% sure"'], ['"a^b & c | d"'], ['"x!y /? (z)"'], ['--flag=a=b', '--flag=a=b'], ['/?', '/?'], ['"say \\"hi\\" now"', 'say "hi" now'], ['', undefined]]) {
    const r = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${file}" ${typed}"`], { env, cwd: dir, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true })
    assert.deepEqual(JSON.parse(r.stdout).args, ['--model', model, ...want ? [want] : []], typed + r.stderr)
  }
})
