import assert from 'node:assert/strict'
import { previousLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { launcher, start } from './popular-clients.cases.mjs'

const windows = process.platform === 'win32', model = 'deepseek-v4.1-flash-1214'
// Prints the named variables and the arguments, one per line. PowerShell is not involved: the start file is a batch file.
const show = (...names) => windows
  ? ['@echo off', ...names.map(n => 'set ' + n), 'echo ARGS %*', ''].join('\r\n')
  : ['#!/bin/sh', ...names.map(n => 'env | grep "^' + n + '"'), 'echo "ARGS $*"', ''].join('\n')
const run = (id, program, names, env) => {
  const { stdout, stderr, status } = start(launcher(id, windows).script, { [program]: show(...names) }, env)
  assert.equal(status, 0, stderr)
  const lines = stdout.trim().split(/\r?\n/), values = Object.fromEntries(lines.slice(0, -1).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  return { args: lines.at(-1).replaceAll('"', ''), values }
}

// Every expectation below was checked with the real program in a terminal. See the start-command check of the release.
export function registerStartCommands(test) {
  // OpenCode 2.6.7 refuses --model outside "run", and by default joins a background service that keeps the settings and keys it started with.
  test('OpenCode starts its own server with Flash and keeps settings the user passes the same way', () => {
    const name = 'OPENCODE_CONFIG_CONTENT', want = 'smart_flash/' + model
    const check = mine => {
      const { args, values } = run('opencode', 'opencode', [name], mine === undefined ? {} : { [name]: mine })
      assert.equal(args, 'ARGS --standalone one two')
      const { agents, policies, ...rest } = JSON.parse(values[name])
      return rest
    }
    assert.deepEqual(check(), { model: want })
    assert.deepEqual(check('{}'), { model: want })
    assert.deepEqual(check('{"model":"openai/other","share":"a & b! %x% <c>"}'), { model: want, share: 'a & b! %x% <c>' })
    assert.deepEqual(check('{"share":"disabled",}'), { share: 'disabled', model: want })
  })

  // Without a known key Hermes 0.19 asks for its setup and quits, although the start command names our provider.
  test('Hermes starts on a new computer and keeps a key the user already has', () => {
    const first = run('hermes', 'hermes', ['LM_API_KEY'])
    assert.equal(first.args, 'ARGS chat --provider custom:smart_flash --model ' + model + ' one two')
    assert.equal(first.values.LM_API_KEY, 'unused')
    assert.equal(run('hermes', 'hermes', ['LM_API_KEY'], { LM_API_KEY: 'mine' }).values.LM_API_KEY, 'mine')
  })

  // Vibe 3.2.9 checks the key of its default model before it reads --model.
  test('Vibe selects Flash before its first-run sign-in', () => {
    assert.equal(run('mistral-vibe', 'vibe', ['VIBE_ACTIVE_MODEL'], { VIBE_ACTIVE_MODEL: 'mine' }).values.VIBE_ACTIVE_MODEL, 'smart-flash')
  })

  // nanobot 0.5.1 has no model option and otherwise starts with its own Claude default.
  test('nanobot starts with the Smart Flash preset', () => {
    const { args, values } = run('nanobot', 'nanobot', ['NANOBOT_AGENTS'])
    assert.equal(args, 'ARGS agent one two')
    assert.deepEqual(values, { NANOBOT_AGENTS__DEFAULTS__MODEL_PRESET: 'smart_flash' })
  })

  test('Nanocoder names its provider and model', () => {
    assert.equal(launcher('nanocoder', windows).command, 'nanocoder --provider "Smart Flash" --model ' + model)
  })

  // ZeroClaw 0.9.1 needs an agent. This one exists only for the process and leaves config.toml alone.
  test('ZeroClaw brings an agent for this run', () => {
    const { args, values } = run('zeroclaw', 'zeroclaw', ['ZEROCLAW_'])
    assert.equal(args.replaceAll("'", ''), 'ARGS agent -a smart_flash -p custom.smart_flash --model ' + model + ' one two')
    const { ZEROCLAW_providers__models__custom__smart_flash__api_key: key, ...agent } = values
    assert.match(key, /^Z{43}$/)
    assert.deepEqual(agent, { ZEROCLAW_agents__smart_flash__model_provider: 'custom.smart_flash',
      ZEROCLAW_agents__smart_flash__risk_profile: 'smart_flash', ZEROCLAW_risk_profiles__smart_flash__level: 'supervised' })
  })

  // An update must recognize the start files that 0.8 wrote, or a broken one stays until the user reconnects.
  test('the start files of the last release can be rebuilt exactly', () => {
    for (const win of [false, true]) {
      const nl = win ? '\r\n' : '\n', q = win ? '"' : "'", tail = win ? ' %*' : ' "$@"', head = win ? '' : 'exec '
      // Up to 0.9.0-rc.2 the Windows files opened the program without CALL.
      const script = id => launcher(id, win).script.replace(/set _sfArgs=%\*\r\ncall (.*) %%_sfArgs%%/, '$1 %*')
      const file = lines => [...script('pi').split(nl).slice(0, -2), ...lines.slice(0, -1), head + lines.at(-1) + tail, ''].join(nl)
      const key = 'ZEROCLAW_providers__models__custom__smart_flash__api_key', env = 'SMART_FLASH_X_TOKEN'
      const old = {
        opencode: ['opencode --model smart_flash/' + model],
        hermes: ['hermes chat --provider custom:smart_flash --model ' + model],
        'mistral-vibe': ['vibe --model smart-flash'],
        'kilo-code': ['kilo --model smart_flash/' + model],
        'mimo-code': ['mimo --model smart_flash/' + model],
        'qwen-code': ['qwen --auth-type openai --model ' + model],
        'oh-my-pi': ['omp --model smart-flash/' + model],
        zeroclaw: [win ? 'set "' + key + '=%' + env + '%"' : 'export ' + key + '="${' + env + ':?Missing gateway token}"',
          'zeroclaw agent -a assistant -p custom.smart_flash --model ' + q + model + q],
      }
      for (const [id, lines] of Object.entries(old)) assert.equal(previousLaunch(launcher(id, win).script), file(lines), id)
      for (const id of ['pi', 'crush', 'cline', 'goose']) assert.equal(previousLaunch(launcher(id, win).script), script(id))
      for (const id of ['claude-code', 'aider']) assert.equal(previousLaunch(launcher(id, win).script),
        script(id).replace(/.*(?:CLAUDE_CODE_(?:PROVIDER|(?:SUBAGENT|AUTO_MODE|WEB_SEARCH)_MODEL|DISABLE_1M_CONTEXT|DISABLE_MODEL_ACCESS_FALLBACK|DISABLE_AGENT_PROGRESS_SUMMARIES|SUBPROCESS_ENV_SCRUB)|ANTHROPIC_DEFAULT_(?:FABLE_)?MODEL).*\r?\n/g, '').replaceAll('AIDER_OPENAI', 'OPENAI').replace(/ --editor-model.*?\/v1/, ''))
      for (const id of ['grok-build', 'codewhale']) assert.doesNotMatch(previousLaunch(launcher(id, win).script), /GROK_\w+_MODEL|(?:CODEWHALE|DEEPSEEK)_(?:BASE_URL|MODEL)/)
      assert.ok(previousLaunch(launcher('grok-build', win).script).endsWith(head + 'grok --model smart-flash' + tail + nl))
    }
  })
}

if (import.meta.main) registerStartCommands((await import('node:test')).test)
