import assert from 'node:assert/strict'
import { launch, model, echo } from '../../../0615/t3-harness/gateway-fixtures.mjs'
import { createFullGatewayOptions, parseGatewayTarget } from '../../../../../subscription/harness/index.mjs'

const chat = '/v1/chat/completions'
const messages = [{ role: 'user', content: 'hello' }]
const generate = '/v1beta/models/alias:generateContent'
const stream = '/v1beta/models/alias:streamGenerateContent'

export function registerIngress(test) {
  test('Messages generation and counting preserve public validation codes before starting a turn', async t => {
    const { send, calls } = await launch(t, echo, createFullGatewayOptions())
    for (const [fields, code] of [
      [{ thinking: { type: 'enabled', budget_tokens: 1 } }, 'INVALID_THINKING_BUDGET'],
      [{ tools: [{ name: 'lookup', input_schema: [] }] }, 'INVALID_TOOL_SCHEMA'],
      [{ messages: [{ role: 'system', content: 'private' }] }, 'UNSUPPORTED_SYSTEM_ROLE'],
      [{ temperature: 2 }, 'INVALID_SAMPLING'],
      [{ stream: 'no' }, 'INVALID_STREAM'],
      [{ max_tokens: 0 }, 'INVALID_MAX_TOKENS'],
    ]) {
      for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
        const res = await send(path, { model, messages, max_tokens: 2048, ...fields })
        assert.equal(res.status, 400)
        const { error } = await res.json()
        assert.equal(error.code, code)
        assert.doesNotMatch(JSON.stringify(error), /private/)
      }
    }
    const res = await send('/v1/messages', { model, messages, max_tokens: 2048, betas: ['unapproved'] })
    assert.equal(res.status, 400)
    assert.equal((await res.json()).error.code, 'UNSUPPORTED_BETA')
    assert.equal(calls.length, 0)
  })

  test('literal targets preserve plus signs, decode IDs once and match actions before model names', () => {
    const parse = parseGatewayTarget
    for (const id of ['deepseek/model+v:1214', 'deepseek%2Fmodel+v:1214', 'deepseek%2fmodel%2Bv%3A1214']) {
      assert.deepEqual(parse('GET', '/v1/models/' + id), { kind: 'detail', model: 'deepseek/model+v:1214' })
    }
    // Codex CLI 0.180.0 asks for models in a format of its own.
    assert.deepEqual(parse('GET', '/v1/models?client_version=0.181.0-alpha.34'), { kind: 'codex-list' })
    for (const query of ['', 'client_version=', 'client_version=1&x=2', 'client_version=%31', 'x=1']) {
      assert.throws(() => parse('GET', '/v1/models?' + query), { code: 'INVALID_TARGET' })
    }
    assert.throws(() => parse('POST', chat + '?client_version=1'), { code: 'INVALID_TARGET' })
    assert.equal(parse('GET', chat).kind, 'unknown')
    assert.equal(parse('POST', '/healthz').kind, 'unknown')
    assert.equal(parse('POST', generate + 'Extra').kind, 'unknown')
    assert.equal(parse('POST', generate + ':countTokens').model, 'alias:generateContent')
    assert.equal(parse('POST', stream).framing, 'json-array')
    assert.equal(parse('POST', stream + '?alt=sse').framing, 'sse')
    for (const target of ['/v1/messages', '/v1/messages/count_tokens']) {
      assert.deepEqual(parse('POST', target), parse('POST', target + '?beta=true'))
    }
    for (const suffix of ['', '/', 'm//v', '.', 'm/..', 'm%2f.', 'm/%2E%2e', '%', 'a%252Fb', 'x%3Fkey',
      'a%23b', 'x%20y', 'm%5cv', 'm@v', 'a'.repeat(129)]) {
      assert.throws(() => parse('GET', '/v1/models/' + suffix), { code: 'INVALID_TARGET' })
    }
    for (const path of ['//localhost', '/foo#bar', '/foo\\bar', '/foo\t', '/v1beta/models/a/b:generateContent',
      '/v1beta/models/a%2fb:countTokens', '/v1/messages?beta=true&', '/v1/messages?b%65ta=true',
      stream + '?alt=sse?', stream + '?alt=sse&alt=sse', generate + '?alt=sse', chat + '?beta=true']) {
      assert.throws(() => parse('POST', path), { code: 'INVALID_TARGET', message: 'INVALID_TARGET' })
    }
  })

  test('each credential independently authenticates health, list, detail and all three generation routes', async t => {
    const { token, send, scopes, calls } = await launch(t, echo, createFullGatewayOptions())
    for (const headers of [{ authorization: 'bearer ' + token }, { authorization: null, 'X-API-Key': token },
      { authorization: null, 'x-GOOG-api-KEY': token }, { 'X-API-Key': token }]) {
      for (const path of ['/healthz', '/v1/models', '/v1/models/' + model]) {
        const res = await send(path, undefined, headers)
        assert.equal(res.status, 200)
        assert.ok(!(await res.text()).includes(token))
      }
      for (const [path, input] of [[chat, { messages }], ['/v1/responses', { input: 'hi' }],
        ['/v1/messages?beta=true', { messages, max_tokens: 32 }]]) {
        const res = await send(path, { model, ...input }, headers)
        assert.equal(res.status, 200)
        assert.ok(!(await res.text()).includes(token))
      }
    }
    assert.deepEqual(scopes, Array(20).fill('alpha'))
    assert.equal(calls.length, 12)
    assert.ok(calls.every(turn => turn.session.scope === 'alpha'))
    assert.ok(!JSON.stringify(calls).includes(token))
  })

  test('mixed, duplicate, malformed and missing credentials fail before continue, lookup or upload', async t => {
    const { raw, token, calls, scopes } = await launch(t)
    for (const headers of [{ 'x-api-key': 'A'.repeat(43) }, { 'x-goog-api-key': '' }, { authorization: null },
      { authorization: null, 'x-api-key': token, 'x-goog-api-key': token },
      { authorization: null, 'x-api-key': ['', token] }, { authorization: null, 'x-goog-api-key': [token, token] },
      { authorization: null, 'x-api-key': 'Bearer ' + token }, { authorization: null, 'x-goog-api-key': token + ',' }]) {
      const res = await raw('/v1/messages?beta=true', { ...headers, expect: '100-continue', 'content-length': 100 })
      assert.equal(res.status, 401)
      assert.equal(JSON.parse(res.data).error.code, 'UNAUTHORIZED')
      assert.ok(!res.data.includes(token))
    }
    assert.equal(scopes.length + calls.length, 0)
  })

  test('raw query rejection applies to every route and never reflects a key or starts an upload', async t => {
    const { raw, token, scopes, calls } = await launch(t)
    for (const path of ['/healthz', '/v1/models', '/v1/models/x', chat, '/v1/messages', '/v1/messages/count_tokens',
      '/v1/responses', generate, stream, '/v1beta/models/alias:countTokens', '/unknown']) {
      for (const query of ['?', '?key=' + token, '?beta=true&key=', '?alt=sse&key=']) {
        const get = path === '/healthz' || path.startsWith('/v1/models')
        const res = await raw(path + query, { expect: '100-continue', 'content-length': 500 }, undefined, get ? 'GET' : 'POST')
        assert.equal(res.status, 400, path)
        const body = JSON.parse(res.data)
        if (path.startsWith('/v1beta/')) assert.equal(body.error.status, 'INVALID_ARGUMENT')
        else assert.equal(body.error.code, 'INVALID_TARGET')
        if (path.startsWith('/v1/messages')) assert.equal(body.type, 'error')
        assert.ok(!res.data.includes(token) && !res.data.includes(path))
      }
    }
    assert.equal((await raw('/unknown', { authorization: null }, '')).status, 401)
    assert.equal((await raw('/unknown', {}, '')).status, 404)
    assert.equal(scopes.length + calls.length, 0)
  })

  test('one scoped snapshot projects allowlisted fields, rejects duplicates and respects model wire limits', async t => {
    const id = 'deepseek/model+v:1214', seen = []
    const privateRow = { id, account: 'private', created: 123, contextWindow: 128000, maxOutputTokens: 8192,
      owned_by: 'private', url: 'private',
      capabilities: { wires: ['chat', 'gemini', 'private'], toolWires: ['messages', 'chat', 'private'],
        streaming: true, reasoning: false, json_object: true, json_schema: true, parallel_tool_calls: true, secret: 'private' },
      policy: { chat: { responseFormats: ['json_object'], allowedBetas: ['private'] } } }
    const { send, gateway, calls } = await launch(t, echo, createFullGatewayOptions({ async listModels(client) {
      seen.push(client)
      return [privateRow, 'legacy', { id: 'basic', created: -2, contextWindow: 0, maxOutputTokens: 2 ** 53 }, null,
        'dup', { id: 'dup' }, 'dup', 'bad//id', 'bad/%2F', { id: 2 }, { id: 'invalid', capabilities: { wires: 'chat' } }]
    } }))
    const modelRow = { id, object: 'model', created: 123, owned_by: 'smart-flash',
      context_window: 128000, max_output_tokens: 8192,
      capabilities: { wires: ['chat'], toolWires: ['chat'], streaming: true, reasoning: false,
        json_object: true, json_schema: false, parallel_tool_calls: false } }
    const basic = { object: 'model', owned_by: 'smart-flash', created: 0 }
    const list = await (await send('/v1/models')).json()
    assert.deepEqual(list, { object: 'list', capabilities: gateway.capabilities,
      data: [modelRow, { ...basic, id: 'legacy' }, { ...basic, id: 'basic' }] })
    assert.deepEqual(await (await send('/v1/models/deepseek%2Fmodel+v:1214')).json(), modelRow)
    assert.deepEqual(await (await send('/v1/models/' + id)).json(), modelRow)
    assert.equal((await send('/v1/models/dup')).status, 404)
    assert.equal((await send(chat, { model: 'dup', messages })).status, 403)
    assert.equal((await send(chat, { model: encodeURIComponent(id), messages })).status, 403)
    assert.equal((await send('/v1/messages/count_tokens', { model: id, messages })).status, 403)
    assert.equal((await send(chat, { model: id, messages, max_tokens: 8193 })).status, 400)
    assert.equal((await send(chat, { model: id, messages })).status, 200)
    assert.deepEqual(seen, Array(9).fill('alpha'))
    assert.equal(calls.length, 1)
    assert.doesNotMatch(JSON.stringify([list, calls]), /private/)
  })

  test('only trusted per-model Chat options reach the encoder and error parameters are allowlisted', async t => {
    const bundle = createFullGatewayOptions().codecs
    const received = []
    const codec = {
      decodeChatRequest(body, ctx) {
        if (body.raise) throw Object.assign(new Error('private'), { code: 'INVALID_TOOL_CHOICE', param: body.raise })
        return bundle.chat.decodeChatRequest(body, ctx)
      },
      createChatStreamEncoder(options) {
        received.push(options)
        return bundle.chat.createChatStreamEncoder(options)
      },
    }
    const { send, calls } = await launch(t, echo, { codecs: { chat: codec },
      listModels: () => [{ id: model, policy: { chat: { reasoningField: 'reasoning' } } }, 'legacy'] })
    for (const id of [model, 'legacy']) {
      const res = await send(chat, { model: id, messages, temperature: 0, metadata: { reasoningField: 'private' } })
      assert.equal(res.status, 200)
    }
    assert.deepEqual(received, [{ model, includeUsage: false, framing: 'json', reasoningField: 'reasoning' },
      { model: 'legacy', includeUsage: false, framing: 'json' }])
    for (const raise of ['private', 'tool_choice']) {
      const res = await send(chat, { model, messages, raise })
      assert.equal(res.status, 400)
      const { error } = await res.json()
      assert.equal(error.code, 'INVALID_TOOL_CHOICE')
      assert.equal(error.param, raise === 'private' ? undefined : raise)
      assert.doesNotMatch(JSON.stringify(error), /private/)
    }
    assert.equal(calls.length, 2)
    assert.doesNotMatch(JSON.stringify(calls), /private/)
  })

  test('catalogue failures produce static no-store errors on list, detail and beta paths', async t => {
    const { send, calls } = await launch(t, echo, { async listModels() { throw new Error('private') } })
    for (const path of ['/v1/models', '/v1/models/x', '/v1/messages?beta=true', '/v1/messages/count_tokens?beta=true']) {
      const res = await send(path, path.startsWith('/v1/messages') ? { model, messages } : undefined)
      assert.equal(res.status, 500)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      const body = await res.json()
      assert.equal(body.error.code, 'gateway_error')
      assert.doesNotMatch(JSON.stringify(body), /private|stack/)
      if (path.startsWith('/v1/messages')) assert.equal(body.type, 'error')
    }
    assert.equal(calls.length, 0)
  })
}
