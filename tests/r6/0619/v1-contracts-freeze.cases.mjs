import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { assertDiagClean } from '../../../scripts/cli/diag-redact.mjs'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { openClientCapsStore } from '../../../subscription/gateway-client-caps-store.mjs'
import * as chat from '../../../subscription/harness/openai-chat.mjs'
import * as responses from '../../../subscription/harness/openai-responses.mjs'
import * as messages from '../../../subscription/harness/anthropic-messages.mjs'
import * as gemini from '../../../subscription/harness/gemini-generate.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'

const ROOT = resolve(import.meta.dirname, '../../..')
const CLI = join(ROOT, 'scripts/smart-flash-cli.mjs')
const MODEL = 'deepseek-v4.1-flash-1214'
const WIRES = ['chat', 'responses', 'messages', 'gemini']
const FAKE_SK = 'sk-proj-' + 'fakeContractSentinel1234567890'
const keys = obj => Object.keys(obj).sort()


function execCli(args, env) {
  return new Promise((done, reject) => {
    execFile(process.execPath, ['--import', new URL('./cli-home.mjs', import.meta.url).href, CLI, ...args], { env, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') return reject(err)
      done({ status: err ? err.code : 0, stdout, stderr, json: JSON.parse(stdout) })
    })
  })
}

export function registerV1ContractsFreeze(test) {
  test('v1 freeze: all 7 CLI commands --json keys, exit codes, and zero-secret/PII invariants', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sf-v1-cli-'))
    const engine = { async *run() { yield { kind: 'start', id: 'noop' }; yield { kind: 'finish', reason: 'stop' } } }
    const gw = await createGateway(engine, createFullGatewayOptions({ chat, responses, messages, gemini },
      { listModels: () => [{ id: MODEL, capabilities: { wires: WIRES, toolWires: WIRES, streaming: true } }] }))
    try {
      const tok = gw.issueToken('v1-freeze')
      const env = {
        ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'),
        SMART_FLASH_TOKEN: tok, OPENAI_API_KEY: FAKE_SK,
      }
      const clean = (res, label) => {
        for (const s of [tok, FAKE_SK, home]) {
          assert.equal(res.stdout.includes(s), false, `${label} stdout leaked sensitive data`)
          assert.equal(res.stderr.includes(s), false, `${label} stderr leaked sensitive data`)
        }
      }

      // 1. scan --json
      const scan = await execCli(['scan', '--json'], env)
      assert.equal(scan.status, 0); clean(scan, 'scan')
      assert.deepEqual(keys(scan.json), ['all', 'command', 'harnesses', 'lang', 'ok', 'platform', 'readOnly', 'summary'])
      assert.deepEqual([scan.json.ok, scan.json.readOnly, scan.json.summary.total], [true, true, 61])
      assert.deepEqual(keys(scan.json.summary), ['bridgeCoexistence', 'configured', 'detected', 'eol', 'total', 'unconfigured', 'unsafeLinks'])
      // 2. init (--list, --write, error exit 1)
      const list = await execCli(['init', '--list', '--json'], env)
      assert.equal(list.status, 0); clean(list, 'init --list')
      assert.deepEqual([list.json.ok, list.json.harnesses.length], [true, 61])
      const initOk = await execCli(['init', 'zed', '--write', '--port', String(gw.port), '--json'], env)
      assert.equal(initOk.status, 0); clean(initOk, 'init --write')
      assert.deepEqual([initOk.json.ok, initOk.json.clientId, initOk.json.write.status], [true, 'zed', 'created'])
      const initErr = await execCli(['init', 'unknown-client-v1', '--json'], env)
      assert.equal(initErr.status, 1); clean(initErr, 'init err')
      assert.deepEqual([initErr.json.ok, initErr.json.error], [false, 'harness'])
      // 3. doctor (pass + fail exit 1)
      const docOk = await execCli(['doctor', 'zed', '--offline', '--port', String(gw.port), '--json'], env)
      assert.equal(docOk.status, 0); clean(docOk, 'doctor ok')
      assert.deepEqual([docOk.json.ok, docOk.json.checks.find(c => c.id === 'zed')?.state], [true, 'pass'])
      const docErr = await execCli(['doctor', 'zed', '--offline', '--token-env', 'UNSET_V1_TOK', '--json'], env)
      assert.equal(docErr.status, 1); clean(docErr, 'doctor err')
      assert.deepEqual([docErr.json.ok, docErr.json.error], [false, 'TOKEN_MISSING'])
      // 4. remove (pass + fail exit 1)
      const remOk = await execCli(['remove', 'zed', '--port', String(gw.port), '--json'], env)
      assert.equal(remOk.status, 0); clean(remOk, 'remove ok')
      assert.deepEqual([remOk.json.ok, remOk.json.write.status], [true, 'removed'])
      const remErr = await execCli(['remove', 'warp', '--json'], env)
      assert.equal(remErr.status, 1); clean(remErr, 'remove err')
      assert.deepEqual([remErr.json.ok, remErr.json.error], [false, 'WRITE_UNSUPPORTED'])
      // 5. status (--probe-wires pass + fail exit 1)
      const stOk = await execCli(['status', '--port', String(gw.port), '--probe-wires', '--json'], env)
      assert.equal(stOk.status, 0); clean(stOk, 'status ok')
      assert.deepEqual(keys(stOk.json), ['baseUrl', 'checks', 'command', 'lang', 'models', 'ok'])
      assert.deepEqual(stOk.json.checks.map(c => c.id), ['listener', 'auth', 'models', 'count-tokens', 'x-api-key', 'wrong-token'])
      assert.ok(stOk.json.checks.every(c => c.state === 'pass'))
      const stErr = await execCli(['status', '--port', String(gw.port), '--token-env', 'UNSET_V1_TOK', '--json'], env)
      assert.equal(stErr.status, 1); clean(stErr, 'status err')
      assert.deepEqual([stErr.json.ok, stErr.json.error], [false, 'TOKEN_MISSING'])
      // 6. caps (set, list, clear, error exit 1)
      const capSet = await execCli(['caps', 'set', 'claude', '--max-concurrent', '2', '--max-per-window', '60', '--json'], env)
      assert.equal(capSet.status, 0); clean(capSet, 'caps set')
      assert.deepEqual([capSet.json.action, capSet.json.client, capSet.json.aliasNormalized], ['set', 'claude-code', true])
      assert.deepEqual(capSet.json.cap, { maxConcurrent: 2, maxPerWindow: 60 })
      const capList = await execCli(['caps', 'list', '--json'], env)
      assert.equal(capList.status, 0); clean(capList, 'caps list')
      assert.deepEqual(keys(capList.json), ['action', 'caps', 'command', 'defaultPolicy', 'lang', 'ok', 'readOnly', 'unreadable'])
      assert.deepEqual(capList.json.caps, [{ client: 'claude-code', maxConcurrent: 2, maxPerWindow: 60 }])
      const capClear = await execCli(['caps', 'clear', 'claude', '--json'], env)
      assert.equal(capClear.status, 0); clean(capClear, 'caps clear')
      assert.deepEqual([capClear.json.action, capClear.json.changed, capClear.json.cleared], ['clear', true, ['claude-code']])
      const capErr = await execCli(['caps', 'set', 'claude', '--max-concurrent', '999', '--json'], env)
      assert.equal(capErr.status, 1); clean(capErr, 'caps err')
      assert.deepEqual([capErr.json.ok, capErr.json.error], [false, 'INVALID_BOUNDS'])
      // 7. diag --json (standalone fail-closed envelope <= 8 KiB)
      const diag = await execCli(['diag', '--json'], env)
      assert.equal(diag.status, 0); clean(diag, 'diag'); assertDiagClean(diag.stdout)
      assert.ok(Buffer.byteLength(diag.stdout, 'utf8') <= 8192)
      assert.deepEqual(keys(diag.json), ['arch', 'lang', 'nodeVersion', 'platform', 'scan', 'status', 'telemetry', 'version'])
    } finally {
      await gw.close({ timeoutMs: 250 })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('v1 freeze: endpoint_config_v2 and gateway/client-caps.v1.json schema round-trip & rollback safety', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-v1-store-'))
    try {
      const dbPath = join(dir, 'endpoints.sqlite'), capsPath = join(dir, 'gateway', 'client-caps.v1.json')
      const defs = [['east', 'go', 3], ['west', 'go', 5], ['cloud', 'ollama', 4], ['legacy', 'official', 1],
        ['ark', 'volcengine-ark-coding', 6], ['bail', 'bailian-coding-plan', 7], ['cmd', 'command-code', 2], ['api', 'deepseek-api', 9]]
      const groups = defs.map(([id, route, limit]) => ({ id, route, label: id, limit, limitSource: 'user' }))
      const endpoints = groups.map(g => ({ ...g, group: g.id, enabled: g.id !== 'legacy', ...(g.id !== 'legacy' && { providerRef: g.id }), ...(g.route === 'deepseek-api' && { paidApproved: true }) }))
      const v2Plan = { revision: 13, groups, endpoints }, v1Plan = { revision: 13, groups: groups.slice(0, 4), endpoints: endpoints.slice(0, 4) }
      const db = new DatabaseSync(dbPath)
      try {
        for (const [tbl, plan] of [['endpoint_config', v1Plan], ['endpoint_config_v2', v2Plan]]) {
          db.exec(`CREATE TABLE ${tbl} (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL CHECK(rev>=0), body TEXT NOT NULL) STRICT`)
          db.prepare(`INSERT INTO ${tbl} VALUES(1,13,?)`).run(JSON.stringify(plan, (k, v) => plan === v1Plan && k === 'limitSource' ? undefined : v))
        }
      } finally { db.close() }
      const snapV2 = () => {
        const r = new DatabaseSync(dbPath, { readOnly: true })
        try { return [r.prepare('SELECT rev, body FROM endpoint_config_v2 WHERE singleton=1').get(), r.prepare('PRAGMA integrity_check').get().integrity_check] }
        finally { r.close() }
      }
      const before = snapV2()
      const s1 = new LocalEndpointStore(dbPath)
      try { assert.deepEqual([s1.unreadable, s1.read().endpoints.length], [false, 8]) } finally { s1.close() }
      openClientCapsStore(dir).setClientCap('opencode', { maxConcurrent: 2, maxPerWindow: 60 })
      assert.deepEqual(JSON.parse(readFileSync(capsPath, 'utf8')), { schemaVersion: 1, clients: { opencode: { maxConcurrent: 2, maxPerWindow: 60 } } })
      mkdirSync(join(dir, 'gateway'), { recursive: true })
      writeFileSync(capsPath, JSON.stringify({ schemaVersion: 2, futureTop: true, clients: { opencode: { maxConcurrent: 2, futureFlag: 9 }, futureOnly: { maxPerDay: 50 } } }))
      openClientCapsStore(dir).setClientCap('opencode', { maxPerWindow: 120 })
      const saved = JSON.parse(readFileSync(capsPath, 'utf8'))
      assert.deepEqual([saved.schemaVersion, saved.futureTop, saved.clients.opencode.futureFlag, saved.clients.futureOnly.maxPerDay], [2, true, 9, 50])
      assert.deepEqual(snapV2(), before)
      rmSync(capsPath)
      assert.deepEqual(Object.keys(openClientCapsStore(dir).snapshot()), [])
      writeFileSync(capsPath, '{corrupt')
      const bad = openClientCapsStore(dir)
      assert.equal(bad.unreadable, true); assert.throws(() => bad.setClientCap('zed', { maxConcurrent: 1 }))
      const s2 = new LocalEndpointStore(dbPath)
      try { assert.deepEqual([s2.unreadable, s2.read().endpoints.length], [false, 8]) } finally { s2.close() }
      assert.deepEqual(snapV2(), before)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('v1 freeze: 4-wire codec parity (usage details, tool calls) and INV-04 error mapping', async () => {
    let mode = 'tool'
    const seenSubOnly = []
    const engine = { async *run(turn) {
      seenSubOnly.push(turn.session.subscriptionOnly)
      if (mode === 'rate') throw Object.assign(Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAfterSec: 7 })
      if (mode === 'unavail') throw Object.assign(Error('UNAVAILABLE'), { status: 503 })
      yield { kind: 'start', id: 'v1_' + turn.wire }
      yield { kind: 'open', index: 0, block: { kind: 'text', value: 'hi' } }; yield { kind: 'close', index: 0 }
      yield { kind: 'open', index: 1, block: { kind: 'call', id: 'call_1', name: 'get_weather', value: '' } }
      yield { kind: 'delta', index: 1, field: 'args', data: '{"city":"Tokyo"}' }; yield { kind: 'close', index: 1 }
      yield { kind: 'usage', usage: { input: 30, cacheRead: 10, output: 12, reasoning: 4 } }
      yield { kind: 'finish', reason: 'tool' }
    } }
    const gw = await createGateway(engine, createFullGatewayOptions({ chat, responses, messages, gemini },
      { listModels: () => [{ id: MODEL, capabilities: { wires: WIRES, toolWires: WIRES, streaming: true } }] }))
    try {
      const tok = gw.issueToken('v1-codec')
      const params = { type: 'object', properties: { city: { type: 'string' } } }
      const bodies = {
        chat: { model: MODEL, messages: [{ role: 'user', content: 'weather' }], tools: [{ type: 'function', function: { name: 'get_weather', parameters: params } }] },
        responses: { model: MODEL, input: 'weather', tools: [{ type: 'function', name: 'get_weather', parameters: params }] },
        messages: { model: MODEL, max_tokens: 128, messages: [{ role: 'user', content: 'weather' }], tools: [{ name: 'get_weather', input_schema: params }] },
        gemini: { contents: [{ role: 'user', parts: [{ text: 'weather' }] }], tools: [{ functionDeclarations: [{ name: 'get_weather', parameters: params }] }] },
      }
      const req = (wire, body, token = tok) => fetch(gw.baseUrl + ({
        chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages',
        gemini: `/v1beta/models/${body.model ?? MODEL}:generateContent`,
      })[wire], {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01',
          ...(token ? { [wire === 'gemini' ? 'x-goog-api-key' : 'authorization']: (wire === 'gemini' ? '' : 'Bearer ') + token } : {}) },
      })
      const c = await (await req('chat', bodies.chat)).json()
      assert.equal(c.choices[0].finish_reason, 'tool_calls')
      assert.deepEqual(c.choices[0].message.tool_calls[0].function, { name: 'get_weather', arguments: '{"city":"Tokyo"}' })
      assert.deepEqual(c.usage, { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 4 } })

      const r = await (await req('responses', bodies.responses)).json()
      assert.equal(r.status, 'completed'); assert.deepEqual(r.tools, [])
      assert.ok(r.output.some(o => o.type === 'function_call' && o.call_id === 'call_1' && o.name === 'get_weather' && o.arguments === '{"city":"Tokyo"}'))
      assert.deepEqual(r.usage, { input_tokens: 40, input_tokens_details: { cached_tokens: 10 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 52 })

      const m = await (await req('messages', bodies.messages)).json()
      assert.equal(m.stop_reason, 'tool_use')
      assert.ok(m.content.some(b => b.type === 'tool_use' && b.id === 'call_1' && b.name === 'get_weather' && b.input?.city === 'Tokyo'))
      assert.deepEqual(m.usage, { input_tokens: 30, cache_read_input_tokens: 10, output_tokens: 12 })

      const g = await (await req('gemini', bodies.gemini)).json()
      assert.equal(g.candidates[0].finishReason, 'STOP')
      assert.ok(g.candidates[0].content.parts.some(p => p.functionCall?.name === 'get_weather' && p.functionCall?.args?.city === 'Tokyo'))
      assert.deepEqual(g.usageMetadata, { promptTokenCount: 40, cachedContentTokenCount: 10, thoughtsTokenCount: 4, candidatesTokenCount: 8, totalTokenCount: 52 })
      assert.deepEqual(seenSubOnly, [true, true, true, true])

      for (const wire of WIRES) {
        const u401 = await req(wire, bodies[wire], ''), b401 = await u401.json()
        assert.equal(u401.status, 401); if (wire === 'messages') assert.equal(b401.type, 'error')
        assert.equal(wire === 'gemini' ? b401.error.status : b401.error.code, wire === 'gemini' ? 'UNAUTHENTICATED' : 'UNAUTHORIZED')
        const u403 = await req(wire, { ...bodies[wire], model: 'denied-model' }), b403 = await u403.json()
        assert.equal(u403.status, 403)
        assert.equal(wire === 'gemini' ? b403.error.status : b403.error.code, wire === 'gemini' ? 'PERMISSION_DENIED' : 'model_denied')
        mode = 'rate'
        const u429 = await req(wire, bodies[wire]), b429 = await u429.json()
        assert.deepEqual([u429.status, u429.headers.get('retry-after')], [429, '7'])
        assert.equal(wire === 'gemini' ? b429.error.status : b429.error.code, wire === 'gemini' ? 'RESOURCE_EXHAUSTED' : 'RATE_LIMITED')
        mode = 'unavail'
        const u503 = await req(wire, bodies[wire]), b503 = await u503.json()
        assert.equal(u503.status, 503)
        assert.equal(wire === 'gemini' ? b503.error.status : b503.error.type, wire === 'gemini' ? 'UNAVAILABLE' : wire === 'messages' ? 'api_error' : 'server_error')
      }
    } finally { await gw.close({ timeoutMs: 250 }) }
  })
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) registerV1ContractsFreeze((await import('node:test')).test)
