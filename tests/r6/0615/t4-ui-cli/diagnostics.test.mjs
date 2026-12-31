import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatGatewayStatusSummary, formatQuotaProbeResult, PROBE_I18N,
} from '../../../../subscription/probe-format-i18n.mjs'
import { runCli } from '../../../../scripts/smart-flash-cli.mjs'
import { LEGACY_IDS } from '../../../../scripts/cli/usage.mjs'

const cjk = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/u
const accountName = '上海（备用账号）'
const secret = 'sk-fixture-do-not-print'
const reading = {
  ok: true, billingGuard: 'subscription-only', httpStatus: 200, latencyMs: 27.6,
  windows: [{ key: 'daily', status: 'ok', percent: 25, resetsAt: ' ' },
    { key: 'period', status: 'ok', unit: 'credits', remaining: 70, limit: 100, percent: 30 }],
  redactedEndpoint: 'https://info:password@example.invalid/usage?token=' + secret + '#fragment',
  rawSummary: secret, error: secret,
}

test('bilingual dictionary is complete, with no untranslated labels', () => {
  const { en, zh } = PROBE_I18N
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort())
  assert.ok(Object.keys(en).length >= 54)
  for (const key of Object.keys(en)) {
    assert.doesNotMatch(en[key], cjk)
    const label = key === 'overagePostpaid' ? zh[key].replace('Agent Plan', '')
      : key === 'arkCodingUnconfirmed' ? zh[key].replace('Coding Plan', '') : zh[key]
    assert.doesNotMatch(label.replace(/MiniMax M Plan|Kimi Code|Extra Usage|Use balance|Flash 1214|Smart Flash|chutes\.ai\/account\/access\//g, ''), /[a-z]/i)
  }
})
test('the shared formatter preserves names but strips unsafe endpoints and empty reset labels', () => {
  const en = formatQuotaProbeResult({ ...reading, accountName }, 'en-US')
  const zh = formatQuotaProbeResult({ ...reading, accountName }, 'zh-CN')
  assert.match(en.text, /Account: 上海（备用账号）/)
  assert.match(en.text, /75% remaining/)
  assert.match(en.text, /70 \/ 100 credits/)
  assert.match(zh.text, /剩余 75%/)
  assert.match(zh.text, /70 \/ 100 积分/)
  assert.equal(en.endpoint, 'https://example.invalid/usage')
  assert.equal(en.diagnosticLine, 'HTTP 200 · 28 ms')
  assert.equal('resetsAt' in en.windows[0], false)
  assert.doesNotMatch(JSON.stringify(en).replaceAll(accountName, ''), cjk)
  assert.doesNotMatch(JSON.stringify(en), /sk-fixture|password|fragment|Resets/)
  assert.doesNotMatch(zh.text, /重置时间/)
  assert.ok(formatGatewayStatusSummary({ running: true, accounts: [{ name: accountName, usable: true }] }).text.includes(accountName))
})
test('the CLI and card formatter keep the MiMo model with its credits in both languages', async () => {
  const model = 'mimo-v2.6-pro'
  const runQuotaReadProbe = async () => ({ ...reading, adapterId: 'mimo-cn-personal', model })
  const en = await runCli(['probe', 'mimo', '--model', model], { env: { SMART_FLASH_API_KEY: secret }, runQuotaReadProbe })
  assert.equal(en.model, model)
  assert.match(en.text, /Model: mimo-v2\.6-pro/)
  assert.match(en.text, /70 \/ 100 credits/)
  const zh = formatQuotaProbeResult(await runQuotaReadProbe(), 'zh')
  assert.equal(zh.model, model)
  assert.match(zh.text, /模型：mimo-v2\.6-pro/)
  assert.match(zh.text, /70 \/ 100 积分/)
})
test('unmetered plans still display paid-pack risk in either language', () => {
  const plan = { ok: false, adapterId: 'qwen-token-plan', reasonCode: 'UNSUPPORTED_QUOTA_KIND', billingGuard: 'warn-hybrid' }
  assert.match(formatQuotaProbeResult(plan).text, /paid add-on packs/)
  assert.match(formatQuotaProbeResult({ ...plan, adapterId: 'bailian-coding-cn' }, 'zh').text, /付费附加包/)
  assert.equal(formatQuotaProbeResult(reading).warning, undefined)
})
test('init preserves the renderer injection, original clients and bilingual selection guidance', async () => {
  const calls = []
  const renderHarnessConfig = (id, config) => { calls.push([id, config]); return 'exact\nsnippet' }
  const { harnesses } = await runCli(['init', '--list', '--json'])
  for (const id of LEGACY_IDS) assert.ok(harnesses.some(row => row.id === id))
  for (const { id, transport } of harnesses) {
    const args = ['init', id, '--lang=zh']
    const expected = { model: 'deepseek-v4.1-flash-1214', port: 18432, tokenEnvVar: 'SMART_FLASH_TOKEN' }
    if (transport === 'http') {
      args.push('--model', 'flash', '--port', '19001', '--token-env', 'LOCAL_TOKEN')
      Object.assign(expected, { model: 'flash', port: 19001, tokenEnvVar: 'LOCAL_TOKEN' })
    }
    if (id === 'zed') { args.push('--context-window', '4096'); expected.contextWindow = 4096 }
    if (id === 'opencode') { args.push('--opencode-version', '1'); expected.opencodeVersion = 1 }
    const r = await runCli(args, { renderHarnessConfig })
    assert.equal(r.snippet, 'exact\nsnippet')
    assert.equal(r.transport, transport)
    assert.equal(r.mode, transport === 'bridge-mcp' ? 'bridge-mcp' : 'direct')
    assert.deepEqual(calls.at(-1), [id, expected])
  }
  for (const lang of ['en', 'zh']) {
    const error = await runCli(['init', 'invalid', '--lang=' + lang])
    assert.equal(error.error, 'harness')
    for (const { id } of harnesses) assert.ok(error.text.includes(id))
  }
})
test('probe reads only a named environment value and never echoes raw diagnostics', async () => {
  const args = ['probe', 'nanogpt', '--key-env', 'TEST_KEY', '--model', 'flash', '--timeout-ms', '700', '--json']
  const env = { TEST_KEY: secret }
  let seen
  const r = await runCli(args, { env, runQuotaReadProbe: async opts => { seen = opts; return reading } })
  assert.equal(seen.apiKey, secret)
  assert.equal(seen.timeoutMs, 700)
  assert.equal(seen.adapterId, 'nanogpt')
  assert.deepEqual(seen.config, { model: 'flash' })
  assert.equal(r.ok, true)
  assert.doesNotMatch(JSON.stringify(r), /sk-fixture|password|rawSummary/)
  const failed = await runCli(args, { env, runQuotaReadProbe() { throw Error(secret) } })
  assert.equal(failed.ok, false)
  assert.doesNotMatch(JSON.stringify(failed), /sk-fixture/)
  assert.equal((await runCli(['probe', 'go', '--api-key', secret])).ok, false)
})
test('offline probes, help and dry runs require no provider, listener or database', async () => {
  const forbidden = () => assert.fail('unexpected service or environment access')
  const deps = { runQuotaReadProbe: forbidden, get env() { return forbidden() }, get owner() { return forbidden() } }
  for (const lang of ['zh', 'en']) {
    for (const action of ['probe', 'init', 'serve']) assert.equal((await runCli([action, '--help', '--lang', lang], deps)).ok, true)
    const r = await runCli(['probe', '--format-sample', '--lang', lang], deps)
    assert.equal(r.sample, true)
    assert.ok(r.text.includes(PROBE_I18N[lang].probeTitle))
    const dry = await runCli(['serve', '--dry-run', '--pool-db', 'absent.db', '--lang', lang], deps)
    assert.equal(dry.running, false)
    assert.equal(dry.host, '127.0.0.1')
    assert.equal(dry.poolDb, 'absent.db')
  }
  for (const args of [['serve', '--host', '0.0.0.0'], ['serve', '--port=0'], ['init', 'zed', '--context-window=-1']]) {
    assert.equal((await runCli(args)).error, 'args')
  }
})
