import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCli } from '../../../../scripts/smart-flash-cli.mjs'
import { expectedIds } from '../harness/e-cli/catalog.mjs'
import { renderHarnessConfig, renderCodexLaunch } from '../../../../subscription/harness/client-templates.mjs'

const script = name => fileURLToPath(new URL('../../../../scripts/' + name + '.mjs', import.meta.url))
const run = (name, args, env) => spawnSync(process.execPath, [script(name), ...args], {
  windowsHide: true, encoding: 'utf8', env: { ...process.env, ...env },
})
const settings = { model: 'test/flash:1', port: 19001, tokenEnvVar: 'LOCAL_TOKEN' }

export function registerCli(test) {
  for (const shell of ['sh', 'pwsh']) {
    for (const id of ['claude-code', 'aider', 'codex-cli', 'generic']) {
      test(id + ' emits a scoped ' + shell + ' setup in both languages', async () => {
        const env = { LOCAL_TOKEN: 'do-not-print-this-value' }
        for (const lang of ['en', 'zh']) {
          const result = await runCli(['init', id, '--shell', shell, '--lang', lang, '--model', settings.model,
            '--port=19001', '--token-env=LOCAL_TOKEN', '--json'], { env })
          assert.equal(result.ok, true)
          assert.equal(result.snippet, renderHarnessConfig(id, { ...settings, shell, lang }))
          assert.ok(result.text.includes(lang === 'zh' ? '配置片段' : 'Configuration snippet'))
          assert.ok(result.text.includes('http://127.0.0.1:19001' + (id === 'claude-code' ? '' : '/v1')))
          assert.doesNotMatch(JSON.stringify(result), /do-not-print-this-value|0\.0\.0\.0/)
          const launch = result.launch ?? result.snippet
          if (shell === 'pwsh') {
            assert.match(launch, /pwsh -NoProfile -Command[\s\S]*if \(-not \$env:LOCAL_TOKEN\)/)
            assert.match(launch, /exit \$LASTEXITCODE/)
            assert.doesNotMatch(launch, /export /)
          } else {
            assert.match(launch, /\(\n  export .+?="\$\{LOCAL_TOKEN:\?(?:Missing gateway token|缺少网关令牌)\}"/)
            assert.doesNotMatch(launch, /\$env:/)
          }
          if (id === 'codex-cli') {
            assert.match(result.snippet, /env_key = "LOCAL_TOKEN"\nwire_api = "responses"\nsupports_standalone_web_search = false\ncapabilities\.remote_compaction = "unsupported"\ncapabilities\.external_web_access = false\nsupports_websockets = false/)
            assert.doesNotMatch(result.snippet, /(?:request|stream)_max_retries/)
            assert.doesNotMatch(result.snippet, /\$env:|export /)
            assert.match(result.launch, /\bcodex\b/)
            assert.ok(result.text.includes(lang === 'zh' ? '启动命令' : 'Launch command'))
          } else if (id === 'claude-code') {
            assert.equal(launch.match(/ANTHROPIC_\w*MODEL\b/g).length, 7)
            assert.match(launch, /ANTHROPIC_AUTH_TOKEN/)
          } else if (id === 'aider') {
            assert.match(launch, /OPENAI_API_BASE/)
            assert.ok(launch.includes('aider --model openai/test/flash:1 --weak-model openai/test/flash:1'))
          } else assert.match(launch, /Bearer .*LOCAL_TOKEN/)
        }
        assert.deepEqual(env, { LOCAL_TOKEN: 'do-not-print-this-value' })
      })
    }
  }

  test('init preserves the complete catalogue, defaults to sh and rejects invalid shell and variable arguments', async () => {
    const { harnesses } = await runCli(['init', '--list'])
    assert.deepEqual(harnesses.map(row => row.id).sort(), [...expectedIds].sort())
    for (const { id, transport, defaultWire } of harnesses) {
      const preview = await runCli(['init', id])
      assert.equal(preview.ok, true, id)
      assert.equal(preview.transport, transport)
      assert.equal(preview.wire, defaultWire)
      assert.ok(preview.steps.length)
      if (transport !== 'http') assert.doesNotMatch(preview.steps[0], /start the local loopback gateway/i)
    }
    assert.equal(renderHarnessConfig('aider', settings), renderHarnessConfig('aider', { ...settings, shell: 'sh' }))
    for (const shell of ['', 'bash', 'sh;id']) {
      assert.throws(() => renderHarnessConfig('aider', { ...settings, shell }))
      assert.equal((await runCli(['init', 'aider', '--shell=' + shell])).error, 'args')
    }
    for (const args of [['serve', '--dry-run'], ['paths'], ['probe', '--format-sample'], ['init', 'openclaw']]) {
      assert.equal((await runCli([...args, '--shell', 'pwsh'])).error, 'args')
    }
    for (const tokenEnvVar of ['', 'X'.repeat(43), 'TOKEN;bad', 'bad-name']) {
      assert.throws(() => renderCodexLaunch({ tokenEnvVar }))
      assert.throws(() => renderHarnessConfig('aider', { ...settings, shell: 'pwsh', tokenEnvVar }))
      assert.equal((await runCli(['init', 'claude-code', '--token-env=' + tokenEnvVar])).ok, false)
    }
  })

  test('CLI entry point prints sh and PowerShell snippets without reading token values', () => {
    for (const [id, shell] of [['claude-code', 'pwsh'], ['claude-code', 'sh'], ['aider', 'pwsh']]) {
      const r = run('smart-flash-cli', ['init', id, '--shell', shell, '--json'], { SMART_FLASH_TOKEN: 'inert-fixture' })
      assert.equal(r.status, 0, r.stderr)
      const { snippet, launch = snippet } = JSON.parse(r.stdout)
      assert.match(launch, shell === 'pwsh' ? /\$env:SMART_FLASH_TOKEN/ : /export ANTHROPIC_AUTH_TOKEN=/)
      assert.doesNotMatch(r.stdout, /inert-fixture/)
    }
  })

  const posix = process.platform === 'win32' ? test.skip : test
  posix('sh command scopes preserve the parent, reject a missing token and return the client exit code', async () => {
    for (const [id, command, key] of [['claude-code', 'claude', 'ANTHROPIC_AUTH_TOKEN'],
      ['aider', 'aider', 'AIDER_OPENAI_API_KEY'], ['codex-cli', 'codex', 'LOCAL_TOKEN']]) {
      const guide = await runCli(['init', id, '--shell=sh', '--token-env=LOCAL_TOKEN'])
      const script = [
        command + '() { [ "$' + key + '" = "token with spaces" ] || exit 9; echo stub; return 17; }',
        guide.launch ?? guide.snippet,
        'result=$?',
        '[ "$ANTHROPIC_AUTH_TOKEN" = outer ] && [ "$OPENAI_API_KEY" = outer ] || exit 8',
        'exit "$result"',
      ].join('\n')
      for (const present of [true, false]) {
        const env = { PATH: '', ANTHROPIC_AUTH_TOKEN: 'outer', OPENAI_API_KEY: 'outer' }
        if (present) env.LOCAL_TOKEN = 'token with spaces'
        const run = spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', env })
        if (present) assert.deepEqual([run.status, run.stdout], [17, 'stub\n'])
        else {
          assert.notEqual(run.status, 0)
          assert.equal(run.stdout, '')
          assert.match(run.stderr, /Missing gateway token/)
        }
      }
    }
  })

  test('paths is read-only, log auto resolves DSH_HOME and host discovery cannot trigger a check', () => {
    const home = mkdtempSync(join(tmpdir(), 'smart flash home '))
    try {
      const env = { DSH_HOME: home }
      const result = run('smart-flash-cli', ['paths', '--json'], env)
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(readdirSync(home), [])
      const { logsDir } = JSON.parse(result.stdout)
      assert.equal(logsDir, join(home, 'state', 'smart-flash-subscriptions', 'logs'))
      mkdirSync(logsDir, { recursive: true })
      const row = JSON.stringify({ t: new Date().toISOString(), k: 'start', v: '0.6.16' })
      writeFileSync(join(logsDir, 'run-2026-12-26.jsonl'), row + '\n')
      const auto = run('log-summary', ['--auto', '--json'], env)
      assert.equal(auto.status, 0, auto.stderr)
      assert.equal(JSON.parse(auto.stdout).rows, 1)
      assert.equal(run('log-summary', ['--auto', logsDir], env).status, 2)
      assert.equal(run('log-summary', [], env).status, 2)
      const check = run('check-subscription', [home, 'opencode-go', 'capability', '--lang=en'], env)
      assert.equal(check.status, 1)
      const report = JSON.parse(check.stdout)
      assert.deepEqual([report.attempts, report.error], [0, 'DSH_HOST_UNAVAILABLE'])
    } finally { rmSync(home, { recursive: true, force: true }) }
  })
}
