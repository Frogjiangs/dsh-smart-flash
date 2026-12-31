import assert from 'node:assert/strict'
import { buildDiagBundle } from '../../../scripts/cli/diag-bundle.mjs'
import { assertDiagClean, redactDiagText } from '../../../scripts/cli/diag-redact.mjs'

const windows = String.raw`C:\Users\alice\.dsh\config`
const linux = '/home/bob/.dsh'
const mac = '/Users/casey/.config'
const gateway = 'GT_-' + 'x'.repeat(39)
const vendors = ['sk-proj-', 'tp-', 'ak-', 'gsk_', 'xai-', 'AIza', 'ghp_', 'github_pat_'].map(p => p + 'dummy_123')
const email = 'dev@example.org', remote = '203.0.113.17', v6 = '2001:db8::a'
const prompt = 'never_publish_this_prompt'
const traps = [windows, linux, mac, ...vendors, gateway, email, remote, v6, prompt, 'alice', 'bob', 'casey', '私人提示']
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u
const env = { version: '0.6.19', platform: 'win32', arch: 'x64', nodeVersion: 'v24.12.0', home: 'C:\\Users\\alice', username: 'alice' }

function sample() {
  return {
    ...env,
    scanResult: {
      summary: { detected: 4, total: 58, configured: 1, unconfigured: 2, unsafeLinks: 1, eol: 0, bridgeCoexistence: 1 },
      harnesses: [
        { id: 'codex', status: 'configured', bridgeDetected: true, configDisplay: windows, nextCommand: vendors[0] },
        { id: 'claude-code', status: 'detected-unconfigured', label: '私人提示', configDisplay: linux },
        { id: 'aider', status: 'unsafe-link', configDisplay: mac },
        { id: prompt, status: 'detected-unconfigured', nextCommand: email },
      ], text: traps.join('\n'),
    },
    statusResult: {
      ok: false, error: 'TOKEN_INVALID', baseUrl: `http://${remote}:8080`, token: gateway,
      checks: [{ id: 'listener', state: 'pass', code: 'OK' },
        { id: 'auth', state: 'fail', code: 'TOKEN_INVALID', action: 'Bearer ' + gateway, command: email }],
      models: [{ id: prompt, wires: ['chat', 'responses', vendors[2]] }], text: '私人提示',
    },
    telemetrySnapshot: {
      totalActive: 2, capturedAt: 10,
      clients: [{ clientId: email, wire: 'openai-chat', okCount: 5, errCount: 2 },
        { clientId: 'alice', wire: 'anthropic-messages', okCount: 3, errCount: 1, prompt }],
      recentErrors: [{ clientId: v6, errorCode: 'RATE_LIMITED', headers: { authorization: gateway } }],
    },
  }
}

function clean(text) {
  assertDiagClean(text)
  for (const trap of traps) assert.equal(text.includes(trap), false, `leaked fixture ${trap}`)
  assert.ok(Buffer.byteLength(text) <= 8192)
}

export function registerDiagBundle(test) {
  for (const lang of ['en', 'zh']) for (const format of ['markdown', 'json']) {
    test(`multi-harness ${lang} ${format} is deterministic and redacted`, () => {
      const input = { ...sample(), lang, format }, before = structuredClone(input)
      const text = buildDiagBundle(input)
      clean(text)
      assert.equal(buildDiagBundle(input), text)
      assert.deepEqual(input, before)
      if (lang === 'en') assert.doesNotMatch(text, cjk)
      if (format === 'json') {
        const report = JSON.parse(text)
        assert.equal(report.version, env.version)
        assert.equal(report.lang, lang)
        assert.equal(report.scan.summary.total, 58)
        assert.deepEqual(report.scan.harnesses.map(r => r.id), ['codex', 'claude-code', 'aider', 'other'])
        assert.equal(report.status.checks[1].code, 'TOKEN_INVALID')
        assert.deepEqual(report.status.wires, ['chat', 'responses'])
        assert.deepEqual(report.telemetry, { totalActive: 2, clientCount: 2, okCount: 8, errCount: 3,
          wires: ['openai-chat', 'anthropic-messages'], recentErrors: ['RATE_LIMITED'] })
      } else {
        assert.match(text, lang === 'zh' ? /诊断摘要/ : /Diagnostics/)
        for (const part of ['4/58', 'codex', 'Bridge', 'TOKEN_INVALID', 'RATE_LIMITED']) assert.ok(text.includes(part))
      }
    })
  }

  test('profiles, quoted JSON paths, metacharacters in logins and alternate roots', () => {
    assert.equal(redactDiagText(windows), String.raw`~\.dsh\config`)
    assert.equal(redactDiagText(linux), '~/.dsh')
    assert.equal(redactDiagText(mac), '~/.config')
    for (const name of ["O'Neil", 'Alice (work)', 'Joe[1]', 'first.last@example.org', '李 明']) {
      assert.equal(redactDiagText(`C:/Users/${name}/AppData`), '~/AppData')
    }
    assert.equal(JSON.parse(redactDiagText(JSON.stringify(windows))), String.raw`~\.dsh\config`)
    const user = { home: 'D:\\Profiles\\a.b+1', username: 'a.b+1' }
    assert.equal(redactDiagText('D:/Profiles/a.b+1/config A.B+1 axb1', user), '~/config [redacted] axb1')
  })

  test('every raw credential, address and profile fails closed on its own', () => {
    assert.equal(gateway.length, 43)
    for (const leak of [windows, linux, mac, gateway, ...vendors, email, remote, v6, '::ffff:192.0.2.3',
      'fe80::42%eth0', '2001:0db8:0000:0000:0000:0000:1234:5678', 'Bearer dummy-abc',
      'AUTHORIZATION: Basic dummy=', 'x-api-key: short', 'X-Goog-Api-Key = "value with spaces"']) {
      assert.throws(() => assertDiagClean(leak), { message: 'DIAG_REDACTION_FAILED' })
      const masked = redactDiagText(leak)
      assert.ok(!masked.includes(leak))
      assert.equal(redactDiagText(masked), masked)
    }
    assert.throws(() => assertDiagClean(null), { message: 'DIAG_REDACTION_FAILED' })
  })

  test('header values disappear in logs and JSON, and loopback endpoints remain', () => {
    const values = { authorization: 'Basic fake,second', 'x-api-key': 'third', 'x-goog-api-key': 'fourth' }
    const masked = JSON.parse(redactDiagText(JSON.stringify(values)))
    assert.deepEqual(Object.values(masked), Array(3).fill('[redacted]'))
    const log = redactDiagText('Bearer "short"\nAuthorization: "fake" extra\nX-API-KEY: third\nX-Goog-Api-Key=fourth')
    assert.doesNotMatch(log, /short|fake|extra|third|fourth/)
    const local = '127.0.0.1:8787 127.0.0.2 [::1]:80 0:0:0:0:0:0:0:1'
    assert.equal(redactDiagText(local), local)
    assert.equal(redactDiagText(`[${v6}]:443 ${remote}:80`).includes(v6), false)
  })

  test('uncollected, empty and offline results are distinguishable', () => {
    const empty = buildDiagBundle()
    assert.match(empty, /Not collected/)
    assert.doesNotMatch(empty, cjk)
    const offline = { ...env, scanResult: { harnesses: [] }, statusResult: { ok: false, error: 'GATEWAY_OFF' } }
    assert.match(buildDiagBundle(offline), /offline · GATEWAY_OFF/)
    assert.match(buildDiagBundle({ ...offline, lang: 'zh' }), /离线/)
    const output = JSON.parse(buildDiagBundle({ ...offline, format: 'json' }))
    assert.equal(output.scan.summary.detected, 0)
    assert.equal(output.status.ok, false)
    assert.equal(output.telemetry, null)
  })

  test('healthy local gateway retains public check names and scan platform', () => {
    const ids = ['listener', 'auth', 'models', 'count-tokens', 'x-api-key', 'wrong-token']
    const checks = ids.map(id => ({ id, state: 'pass', code: 'OK' }))
    for (const platform of ['win32', 'linux', 'darwin']) {
      const input = {
        scanResult: { platform, harnesses: [{ id: 'aider', status: 'not-detected' }, { id: 'codex', status: 'configured' }] },
        statusResult: { ok: true, checks, models: [{ id: gateway, wires: ['responses', 'messages'] }] },
      }
      const report = JSON.parse(buildDiagBundle({ ...input, format: 'json' }))
      assert.equal(report.platform, platform)
      assert.equal(report.scan.summary.detected, 1)
      assert.deepEqual(report.status.checks, checks)
      const markdown = buildDiagBundle(input)
      assert.match(markdown, /x-api-key · pass · OK/)
      clean(markdown)
    }
  })

  test('untrusted strings in projected fields never pass through', () => {
    const input = { version: prompt, platform: '私人提示', arch: email, nodeVersion: gateway,
      scanResult: { harnesses: [{ id: 'alice', status: prompt, detected: true }] },
      statusResult: { error: prompt, checks: [{ id: gateway, state: linux, code: vendors[0] }] },
      telemetrySnapshot: { clients: [{ wire: v6 }], recentErrors: [{ errorCode: '私人提示' }] } }
    Object.defineProperty(input, 'prompt', { get() { throw new Error('read prompt') } })
    for (const format of ['markdown', 'json']) {
      const output = buildDiagBundle(Object.assign(Object.create(input), { format }))
      clean(output)
      assert.doesNotMatch(output, cjk)
    }
  })

  test('JSON preserves public language and scan vocabulary when the login matches', () => {
    const input = { ...sample(), format: 'json' }
    input.scanResult.harnesses[0].id = 'codex-cli'
    for (const lang of ['en', 'zh']) {
      const expected = JSON.parse(buildDiagBundle({ ...input, lang }))
      assert.equal(expected.lang, lang)
      assert.equal(expected.scan.harnesses[0].id, 'codex-cli')
      for (const username of ['en', 'zh', 'codex-cli', 'configured', 'other']) {
        input.scanResult.text = `private profile: ${username} ${prompt}`
        const output = buildDiagBundle({ ...input, lang, username })
        clean(output)
        assert.deepEqual(JSON.parse(output), expected, username + ' / ' + lang)
      }
    }
  })

  test('JSON preserves keys, counts and platform, gateway and telemetry vocabulary', () => {
    const input = { ...sample(), format: 'json' }
    const expected = JSON.parse(buildDiagBundle(input))
    for (const username of ['status', '1', 'win32', 'x64', 'listener', 'pass', 'OK', 'TOKEN_INVALID',
      'responses', 'openai-chat', 'chat', 'RATE_LIMITED']) {
      assert.deepEqual(JSON.parse(buildDiagBundle({ ...input, username })), expected, username)
    }
  })

  test('JSON fallback values are public and release-shaped inputs still redact a matching login', () => {
    const input = { format: 'json', version: '24.12.0', nodeVersion: 'v24.12.0', username: '12' }
    const report = JSON.parse(buildDiagBundle(input))
    assert.equal(report.version, '24.[redacted].0')
    assert.equal(report.nodeVersion, 'v24.[redacted].0')
    const fallback = JSON.parse(buildDiagBundle({ format: 'json', username: 'unknown' }))
    for (const field of ['version', 'nodeVersion', 'platform', 'arch']) assert.equal(fallback[field], 'unknown')
    assert.equal(redactDiagText('Codex-CLI config', { username: 'codex-cli' }), '[redacted] config')
  })

  test('bounded output with many harnesses, checks, clients and errors', () => {
    const row = { id: 'claude-code', status: 'detected-unconfigured', code: 'NO_SUBSCRIPTION_ROUTE',
      errorCode: 'UPSTREAM_UNAVAILABLE', okCount: 1, prompt: prompt.repeat(5000) }
    const many = Array(10000).fill(row)
    const input = { ...env, scanResult: { harnesses: many }, statusResult: { checks: many, models: many },
      telemetrySnapshot: { clients: many, recentErrors: many } }
    for (const lang of ['zh', 'en']) for (const format of ['markdown', 'json']) {
      const text = buildDiagBundle({ ...input, lang, format })
      clean(text)
      if (format === 'json') {
        const result = JSON.parse(text)
        assert.equal(result.scan.omitted, 9980)
        assert.equal(result.telemetry.okCount, 10000)
      }
    }
  })
}
