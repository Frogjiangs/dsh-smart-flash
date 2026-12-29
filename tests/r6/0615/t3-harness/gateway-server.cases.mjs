import assert from 'node:assert/strict'
import { request } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { createGateway, createFullGatewayOptions } from '../../../../subscription/harness/gateway-server.mjs'
import { createTextEncoder } from '../../../../subscription/harness/text-codecs.mjs'
import { stopwatch } from '../../stopwatch.ts'
import { toolCodecs, lookup, launch, model, echo, delta } from './gateway-fixtures.mjs'
import { renderHarnessConfig, renderHarnessPlan } from '../../../../subscription/harness/client-templates.mjs'

export function registerGateway(test) {
  const chat = '/v1/chat/completions'
  const messages = [{ role: 'user', content: 'hello' }]
  const cases = [
    ['chat', chat, { messages }, obj => obj.choices[0].message.content, 'chat.completion.chunk', 'data: [DONE]'],
    ['responses', '/v1/responses', { input: 'hello' }, obj => obj.output[0].content[0].text,
      'event: response.output_text.delta', 'event: response.completed'],
    ['messages', '/v1/messages', { messages, max_tokens: 8 }, obj => obj.content[0].text,
      'event: content_block_delta', 'event: message_stop'],
  ]

  test('the health check is loopback-only, authenticated and contains no account data', async t => {
    const { gateway, send, calls, scopes } = await launch(t)
    assert.equal(gateway.baseUrl, 'http://127.0.0.1:' + gateway.port)
    const res = await send('/healthz')
    assert.deepEqual(await res.json(), { ok: true, mode: 'loopback', capabilities: gateway.capabilities })
    assert.deepEqual(gateway.capabilities, { toolsSupported: false, toolWires: [] })
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal((await send('/healthz', undefined, { authorization: '' })).status, 401)
    assert.equal(calls.length + scopes.length, 0)
  })

  test('rejects host, origin, proxy, upgrade, duplicate auth and loops before upload or model lookup', async t => {
    const { raw, calls, scopes, token } = await launch(t)
    const denials = [
      [{ host: 'evil.com' }, 403], [{ origin: 'https://evil.com' }, 403],
      [{ forwarded: 'for=127.0.0.1' }, 403], [{ 'x-forwarded-for': 'evil.com' }, 403],
      [{ connection: 'Upgrade', upgrade: 'websocket' }, 403],
      [{ authorization: ['Bearer ' + token, 'Bearer ' + token] }, 401],
      [{ authorization: 'Bearer bogus', expect: '100-continue' }, 401],
      [{ 'x-smart-flash-hop': '1' }, 409], [{ 'x-smart-flash-hop': ['0', '0'] }, 400],
    ]
    await Promise.all(denials.map(async ([headers, status]) => {
      const res = await raw(chat, { ...headers, 'content-length': 100 })
      assert.equal(res.status, status, Object.keys(headers).join(','))
      if (status === 409) assert.equal(JSON.parse(res.data).error.code, 'BRIDGE_LOOP')
    }))
    assert.equal((await raw('http://evil.com/v1/messages', {}, '')).status, 400)
    assert.equal((await raw(chat, {}, '', 'OPTIONS')).status, 403)
    assert.equal(calls.length + scopes.length, 0)
  })

  test('token rotation and revocation are per client and models are scoped', async t => {
    const { gateway, scopes, calls, send } = await launch(t)
    const beta = { authorization: 'Bearer ' + gateway.issueToken('beta') }
    const models = async headers => (await send('/v1/models', undefined, headers)).json()
    const modelRow = { id: model, object: 'model', created: 0, owned_by: 'smart-flash' }
    assert.deepEqual(await models(), {
      object: 'list', capabilities: gateway.capabilities, data: [modelRow],
    })
    assert.deepEqual((await models(beta)).data, [{ ...modelRow, id: 'other' }])
    assert.deepEqual(await (await send('/v1/models/' + model)).json(), modelRow)
    assert.equal((await send('/v1/models/' + model, undefined, beta)).status, 404)
    assert.deepEqual(scopes, ['alpha', 'beta', 'alpha', 'beta'])
    assert.equal((await send(chat, { model, messages }, beta)).status, 403)
    const rotated = { authorization: 'Bearer ' + gateway.issueToken('alpha') }
    assert.equal((await send('/v1/models')).status, 401)
    assert.equal((await send('/healthz', undefined, rotated)).status, 200)
    assert.equal(gateway.revokeToken('alpha'), true)
    assert.equal((await send(chat, { model, messages }, rotated)).status, 401)
    assert.equal((await send('/healthz', undefined, beta)).status, 200)
    assert.equal(calls.length, 0)
  })

  test('count_tokens validates model scope once and accepts input without a generation limit', async t => {
    const { send, calls, scopes } = await launch(t)
    const res = await send('/v1/messages/count_tokens?beta=true', { model, messages })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { input_tokens: 10 })
    assert.equal(res.headers.get('x-smart-flash-token-count'), 'estimate-v1')
    assert.deepEqual(scopes, ['alpha'])
    assert.equal(calls.length, 0)
  })

  test('aborting a partial count upload releases the handler without starting inference', async t => {
    const { gateway, token, scopes, calls } = await launch(t)
    const req = request(gateway.baseUrl + '/v1/messages/count_tokens', {
      method: 'POST', agent: false, headers: { 'x-api-key': token, expect: '100-continue', 'content-length': 512 },
    })
    req.on('error', () => {})
    const continued = once(req, 'continue')
    req.flushHeaders()
    await continued
    req.write('{')
    const closed = new Promise(resolve => req.once('close', resolve))
    req.destroy()
    await closed
    assert.equal((await gateway.close()).settled, true)
    assert.deepEqual(scopes, ['alpha'])
    assert.equal(calls.length, 0)
  })

  test('limits declared and chunked bytes, rejects broken JSON and disallows unknown routes', async t => {
    const { raw, calls } = await launch(t, echo, { maxBodyBytes: 32 })
    const results = await Promise.all([
      raw(chat, { 'content-length': 33 }, 'a'.repeat(33)),
      raw(chat, { 'transfer-encoding': 'chunked' }, '🌍'.repeat(9)),
      raw(chat, {}, '{'),
      raw('/v1/unknown', {}, ''),
    ])
    assert.deepEqual(results.map(res => res.status), [413, 413, 400, 404])
    assert.equal(calls.length, 0)
  })

  for (const [wire, path, input, read, fragment, terminal] of cases) {
    test(wire + ' JSON and SSE share a canonical subscription-only turn per request', async t => {
      const { send, calls } = await launch(t)
      const headers = { 'x-smart-flash-session': 'hint-123', 'x-smart-flash-hop': '0' }
      const body = { model, ...input }
      const [json, stream] = await Promise.all([
        send(path, body, headers), send(path, { ...body, stream: true }, headers),
      ])
      assert.equal(json.status, 200)
      assert.equal(read(await json.json()), delta.data)
      assert.match(stream.headers.get('content-type'), /^text\/event-stream/)
      const data = await stream.text()
      assert.ok(data.includes(fragment) && data.includes(delta.data) && data.includes(terminal))
      assert.equal(data.includes('[DONE]'), wire === 'chat')
      assert.equal(calls.length, 2)
      assert.equal(calls[0].wire, wire)
      assert.equal(calls[0].session.scope, 'alpha')
      assert.equal(calls[0].session.source, 'gateway')
      assert.equal(calls[0].session.subscriptionOnly, true)
      assert.equal(calls[0].messages[0].blocks[0].value, 'hello')
      assert.equal(calls[0].affinity.kind, 'session-hint')
      assert.equal(calls[0].affinity.key, calls[1].affinity.key)
      assert.notEqual(calls[0].session.id, calls[1].session.id)
      assert.notEqual(calls[0].requestId, calls[1].requestId)
      assert.doesNotMatch(JSON.stringify(calls), /hint-123|Bearer/)
    })
  }

  test('partial assembly reports just the installed wire and explicit modes reject mismatches', async t => {
    const codecs = { chat: toolCodecs.chat }
    const { gateway, send, calls } = await launch(t, lookup, { codecs })
    assert.deepEqual(gateway.capabilities, { toolsSupported: false, toolWires: ['chat'] })
    assert.deepEqual((await (await send('/healthz')).json()).capabilities, gateway.capabilities)
    assert.equal((await send('/v1/responses', { model, input: 'hi', tools: [] })).status, 400)
    assert.equal(calls.length, 0)
    await assert.rejects(createGateway({}, { mode: 'text-only', codecs }), /Text-only/)
    await assert.rejects(createGateway({}, { mode: 'full', codecs }), /responses/)
  })

  test('Responses rejects unresolved conversation IDs and objects before inference', async t => {
    const { send, calls } = await launch(t, echo, createFullGatewayOptions())
    for (const conversation of ['conv_demo', { id: 'conv_demo' }]) {
      const res = await send('/v1/responses', { model, input: 'continue', conversation })
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error.code, 'UNSUPPORTED_CONVERSATION')
    }
    assert.equal(calls.length, 0)
  })

  test('full codecs receive trusted context and tools on all three wires', async t => {
    assert.throws(() => createFullGatewayOptions({ chat: toolCodecs.chat }), /responses/)
    const { gateway, calls, send } = await launch(t, lookup, createFullGatewayOptions(toolCodecs))
    assert.deepEqual(gateway.capabilities, { toolsSupported: true, toolWires: cases.map(([wire]) => wire) })
    for (const path of ['/healthz', '/v1/models']) {
      assert.deepEqual((await (await send(path)).json()).capabilities, gateway.capabilities)
    }
    const headers = { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'example', 'x-private': 'secret' }
    const fn = { name: 'lookup', parameters: { type: 'object' } }
    for (const [wire, path, input] of cases) {
      const tool = wire === 'chat' ? { type: 'function', function: fn } : wire === 'responses' ?
        { type: 'function', ...fn } : { name: 'lookup', input_schema: fn.parameters }
      const body = { model, ...input, tools: [tool], metadata: { user_id: 'user_device_account_a_session_xyz' } }
      assert.equal((await send(path, { ...body, paidApproved: true })).status, 400)
      for (const stream of [false, true]) {
        const res = await send(path, { ...body, stream }, headers)
        assert.equal(res.status, 200)
        const output = stream ? JSON.parse((await res.text()).slice(6)) : await res.json()
        assert.match(JSON.stringify(output), /NYC/)
        assert.equal(calls.at(-1).affinity.kind, 'session-hint')
        assert.equal(calls.at(-1).headers, undefined)
      }
    }
    assert.equal(calls.length, 6)
  })

  test('text usage merges known counters, including zero, and preserves unknown totals', () => {
    for (const [wire] of cases) {
      const encoder = createTextEncoder(wire, { model, includeUsage: true })
      encoder.push({ kind: 'open', index: 0, block: { kind: 'text', value: '' } })
      encoder.push({ kind: 'usage', usage: { input: 10, cacheRead: 40, output: 4 } })
      const start = encoder.push(delta).join('')
      encoder.push({ kind: 'usage', usage: { input: undefined, output: 0 } })
      const end = encoder.push({ kind: 'finish', reason: 'stop' }).join('')
      const { usage } = encoder.finalResponse
      if (wire === 'messages') {
        assert.match(start, /"cache_read_input_tokens":40/)
        assert.deepEqual(usage, { input_tokens: 10, cache_read_input_tokens: 40, output_tokens: 0 })
        continue
      }
      assert.equal(usage.total_tokens, 50)
      assert.match(end, /"cached_tokens":40/)
      for (const partial of [{ cacheRead: 40, output: 3 }, { cacheRead: 40, input: 10 }]) {
        const e = createTextEncoder(wire, { model, includeUsage: true })
        e.push({ kind: 'usage', usage: partial })
        assert.doesNotMatch(e.push({ kind: 'finish', reason: 'stop' }).join(''), /total_tokens/)
        const key = wire === 'chat' ? 'prompt_tokens' : 'input_tokens'
        if (partial.input === undefined) assert.equal(key in e.finalResponse.usage, false)
      }
    }
  })

  test('Messages preserves only native headers and the actually matched stop sequence', async t => {
    const { send, calls } = await launch(t, async function* () {
      yield delta
      yield { kind: 'finish', reason: 'stop', stopSequence: 'END' }
    })
    const headers = { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'example', 'x-private': 'secret' }
    for (const stream of [false, true]) {
      const res = await send('/v1/messages', { model, messages, max_tokens: 8, stream, stop_sequences: ['other', 'END'] }, headers)
      assert.match(await res.text(), /"stop_reason":"stop_sequence","stop_sequence":"END"/)
      assert.equal(calls.at(-1).controls.anthropicVersion, '2023-06-01')
      assert.equal(calls.at(-1).controls.anthropicBeta, 'example')
      assert.doesNotMatch(JSON.stringify(calls), /secret|Bearer/)
    }
  })

  test('beta=true does not authorize active thinking on an unapproved model', async t => {
    const { send, calls } = await launch(t, echo, createFullGatewayOptions())
    const res = await send('/v1/messages?beta=true', { model, messages, max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 1024 } }, { 'anthropic-beta': 'unapproved' })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).type, 'error')
    assert.equal(calls.length, 0)
  })

  test('text-only Messages rejects cache hints and does not infer a match from stop candidates', async t => {
    const { calls, send } = await launch(t, echo, { mode: 'text-only' })
    const content = [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }]
    const body = { model, messages, stop_sequences: ['END'], max_tokens: 8 }
    assert.equal((await send('/v1/messages', { ...body, messages: [{ role: 'user', content }] })).status, 400)
    assert.equal(calls.length, 0)
    const response = await (await send('/v1/messages', body)).json()
    assert.equal(response.stop_reason, 'end_turn')
    assert.equal(response.stop_sequence, null)
  })

  test('disconnect before response headers aborts a pending non-streaming request', { timeout: 30_000 }, async t => {
    const started = Promise.withResolvers(), released = Promise.withResolvers()
    const { send } = await launch(t, async function* (_, signal) {
      started.resolve()
      await once(signal, 'abort')
      released.resolve(signal.aborted)
    })
    const client = new AbortController()
    const response = send(chat, { model, messages }, {}, client.signal)
    await started.promise
    client.abort()
    await assert.rejects(response, { name: 'AbortError' })
    assert.equal(await released.promise, true)
  })

  test('an early upstream failure stays HTTP JSON, with neither shell frames nor error details', async t => {
    const { send } = await launch(t, async function* (turn) {
      yield { kind: 'start', id: 'private' }
      yield { kind: 'usage', usage: { input: 1 } }
      if (turn.wire === 'messages') throw new Error('private credential')
      yield { kind: 'error', code: 'private', status: 429 }
    })
    await Promise.all(cases.map(async ([wire, path, input]) => {
      const res = await send(path, { model, ...input, stream: true })
      assert.equal(res.status, wire === 'messages' ? 502 : 429)
      assert.match(res.headers.get('content-type'), /^application\/json/)
      const body = await res.json()
      assert.equal(body.error.code, 'upstream_error')
      if (wire === 'messages') assert.equal(body.type, 'error')
      assert.doesNotMatch(JSON.stringify(body), /private|stack|Error:/)
    }))
  })

  test('late errors terminate SSE without a success marker', async t => {
    const { send } = await launch(t, async function* () { yield delta; throw new Error('private') })
    await Promise.all(cases.map(async ([, path, input, , , terminal]) => {
      const res = await send(path, { model, ...input, stream: true })
      const text = await res.text()
      assert.match(text, /upstream_error/)
      assert.ok(!text.includes(terminal) && !text.includes('private'))
    }))
  })

  for (const action of ['disconnect', 'revoke', 'close']) {
    test(action + ' cancels upstream and releases the seat', { timeout: 30_000 }, async t => {
      const done = Promise.withResolvers()
      let released = false
      const { gateway, send } = await launch(t, async function* (_, signal) {
        try {
          yield delta
          await once(signal, 'abort')
        } finally {
          if (action === 'close') await delay(70)
          released = signal.aborted
          done.resolve()
        }
      })
      const client = new AbortController()
      const res = await send(chat, { model, messages, stream: true }, {}, client.signal)
      assert.equal(res.status, 200)
      if (action === 'disconnect') client.abort()
      if (action === 'revoke') gateway.revokeToken('alpha')
      if (action === 'close') {
        // The next test is about the time limit. A machine that stalls right here must not reach it.
        const took = stopwatch(), later = globalThis.setTimeout
        globalThis.setTimeout = (run, ms, ...args) => later(run, ms + 20_000, ...args)
        let closing
        try { closing = gateway.close() } finally { globalThis.setTimeout = later }
        const report = await closing
        assert.equal(released, true)
        assert.equal(report.settled, true)
        assert.deepEqual(report.unsettledIds, [])
        assert.ok(took() < 1000)
        assert.throws(() => gateway.issueToken('new'), /ISSUER_CLOSED/)
      }
      await done.promise
      assert.equal(released, true)
    })
  }

  test('close reports a disconnected handler still releasing its lease at the deadline', { timeout: 30_000 }, async t => {
    const release = Promise.withResolvers(), aborted = Promise.withResolvers(), reports = []
    const { gateway, send, calls } = await launch(t, async function* (_, signal) {
      yield delta
      await once(signal, 'abort')
      aborted.resolve()
      await release.promise
      throw new Error('late failure')
    }, { onShutdownUnsettled: ids => reports.push(ids) })
    const res = await send(chat, { model, messages, stream: true })
    await res.body.cancel()
    await aborted.promise
    try {
      const took = stopwatch(), closing = gateway.close({ timeoutMs: 25 })
      assert.equal(gateway.close(), closing)
      const report = await closing
      assert.equal(report.settled, false)
      assert.deepEqual(report.unsettledIds, [calls[0].requestId])
      assert.deepEqual(reports, [report.unsettledIds])
      assert.ok(took() < 1000)
      assert.ok(report.elapsedMs >= 20)
    } finally { release.resolve() }
  })

  test('legacy client templates use scoped credentials or local dispatch', async t => {
    const { token, gateway } = await launch(t)
    const options = { port: gateway.port, model, tokenEnvVar: 'TEST_TOKEN', token }
    for (const id of ['claude-code', 'codex-cli', 'opencode', 'cline', 'aider', 'continue', 'zed', 'roo-code', 'generic']) {
      const text = ['aider', 'cline'].includes(id) ? renderHarnessPlan(id, options).guide.text : renderHarnessConfig(id, options)
      assert.ok(text.includes(gateway.baseUrl + (id === 'claude-code' ? '' : '/v1')), id)
      assert.ok(text.includes('TEST_TOKEN') && text.includes(model) && !text.includes(token), id)
      assert.doesNotMatch(text, /0\.0\.0\.0|localhost|https:\/\//)
    }
    const provider = JSON.parse(renderHarnessConfig('opencode', options)).providers.smart_flash
    assert.equal(provider.package, '@opencode/ai/providers/openai-compatible')
    assert.deepEqual(provider.env, ['TEST_TOKEN'])
    assert.equal(provider.settings.baseURL, gateway.baseUrl + '/v1')
    assert.match(renderHarnessConfig('opencode', { ...options, opencodeVersion: 1 }), /@ai-sdk/)
    assert.match(renderHarnessConfig('zed', { ...options, contextWindow: 64000 }), /"max_tokens": 64000/)
    assert.match(renderHarnessConfig('zed', { ...options, maxContextTokens: 32768 }), /"max_tokens": 32768/)
    assert.match(renderHarnessConfig('zed', options), /"max_tokens": 128000/)
    assert.throws(() => renderHarnessConfig('zed', { ...options, contextWindow: 0 }))
    assert.match(renderHarnessConfig('generic', options), /Chat.*chat\/completions[\s\S]*Bearer.*TEST_TOKEN/)
    assert.match(renderHarnessConfig('t3-code'), /ACP/)
    for (const id of ['cursor', 'windsurf', 't3-code']) {
      const text = renderHarnessConfig(id, options)
      assert.match(text, /Bridge MCP/)
      assert.doesNotMatch(text, /https?:\/\/|TEST_TOKEN/)
      assert.ok(!text.includes(token))
    }
    assert.match(renderHarnessConfig('codex-cli', { port: 1, model }), /env_key = "SMART_FLASH_TOKEN"/)
    assert.throws(() => renderHarnessConfig('aider', { ...options, tokenEnvVar: token }))
    assert.throws(() => renderHarnessConfig('zed', { ...options, port: 0 }))
    assert.throws(() => renderHarnessConfig('aider', { ...options, model: 'x\nbad' }))
  })

  test('bundled codecs reject malformed output before HTTP commit and terminate exactly once afterwards', async t => {
    const { send } = await launch(t, async function* (turn) {
      yield { kind: 'start', id: 'candidate' }
      if (turn.controls.stream && turn.controls.temperature === 1) {
        yield { kind: 'open', index: 0, block: { kind: 'text', value: 'committed' } }
      }
      yield { kind: 'delta', index: 99, field: 'text', data: 'invalid' }
      yield { kind: 'finish', reason: 'stop' }
    }, createFullGatewayOptions())
    for (const [wire, path, input, , , terminal] of cases) {
      for (const stream of [false, true]) {
        const res = await send(path, { model, ...input, stream })
        assert.equal(res.status, 502)
        assert.match(res.headers.get('content-type'), /^application\/json/)
        assert.doesNotMatch(await res.text(), /candidate|UNKNOWN_BLOCK/)
      }
      const committed = await send(path, { model, ...input, stream: true, temperature: 1 })
      assert.equal(committed.status, 200)
      const body = await committed.text()
      assert.match(body, /committed/)
      assert.ok(!body.includes(terminal))
      const errors = body.split('\n').filter(line => line.startsWith('data: ') && line.includes('UNKNOWN_BLOCK'))
      assert.equal(errors.length, 1, wire)
    }
  })

  test('precommit caps also apply to data buffered inside a full encoder before visible output', async t => {
    const { send } = await launch(t, async function* () {
      yield { kind: 'start', id: 'not-public' }
      for (let i = 0; i < 256; i++) yield { kind: 'usage', usage: { input: 0 } }
      yield { kind: 'finish', reason: 'stop' }
    }, createFullGatewayOptions())
    const res = await send(chat, { model, messages, stream: true })
    assert.equal(res.status, 502)
    assert.doesNotMatch(await res.text(), /not-public|DONE/)
  })
}
