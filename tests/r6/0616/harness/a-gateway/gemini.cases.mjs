import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { launch, model, echo, delta } from '../../../0615/t3-harness/gateway-fixtures.mjs'
import { createFullGatewayOptions, createGateway, gemini, mountCodecs } from '../../../../../subscription/harness/index.mjs'
import * as cli from '../c-gemini/gemini-cli.fixture.mjs'
import { runInference } from '../../../../../subscription/harness/gateway-infer.mjs'

const base = '/v1beta/models/' + model + ':'
const generate = base + 'generateContent'
const stream = base + 'streamGenerateContent'
const count = base + 'countTokens'
const input = { contents: [{ role: 'user', parts: [{ text: 'abcd' }] }] }
const row = { id: model, capabilities: { wires: ['chat', 'gemini'], toolWires: ['gemini'] } }
const google = token => ({ authorization: null, 'x-goog-api-key': token })

// Exercise the HTTP contract in isolation. The real codec is tested below.
function transportFixture(decoded = [], encoded = []) {
  return {
    decodeGeminiRequest(body, ctx) {
      decoded.push({ body, ctx })
      const text = body.contents?.[0]?.parts?.[0]?.text
      if (typeof text !== 'string') throw Object.assign(new Error('private'), { code: 'private' })
      return { wire: 'gemini', model: body.model, controls: { stream: body.stream }, tools: [],
        messages: [{ role: 'user', blocks: [{ kind: 'text', value: text }] }] }
    },
    createGeminiStreamEncoder(options) {
      encoded.push(options)
      let chunks = 0, text = '', finalResponse, finished = false
      return {
        push(event) {
          let value
          if (event.kind === 'delta') {
            text += event.data
            value = { text: event.data }
          } else if (event.kind === 'finish') {
            finished = true
            finalResponse = { text }
            value = { finishReason: 'STOP' }
          } else if (event.kind === 'error') {
            finished = true
            value = { error: { code: 502, status: 'INTERNAL', message: event.code } }
          } else return []
          const frame = JSON.stringify(value)
          if (options.framing === 'sse') return ['data: ' + frame + '\n\n']
          return [(chunks++ ? ',' : '[') + frame + (finished ? ']' : '')]
        },
        get finished() { return finished },
        get finalResponse() { return finalResponse },
      }
    },
  }
}

function options(codec = transportFixture(), listModels = () => [row]) {
  return createFullGatewayOptions({ ...createFullGatewayOptions().codecs, gemini: codec }, { listModels })
}

function readFrames(text, sse) {
  if (!sse) return JSON.parse(text)
  assert.doesNotMatch(text, /event:|\[DONE\]/)
  return text.trimEnd().split('\n\n').map(line => {
    assert.ok(line.startsWith('data: '))
    return JSON.parse(line.slice(6))
  })
}

export function registerGemini(test) {
  test('Gemini requires explicit mounting and leaves the three core codec defaults intact', async t => {
    const defaults = createFullGatewayOptions()
    assert.ok(Object.isFrozen(defaults.codecs))
    assert.deepEqual(Object.keys(defaults.codecs), ['chat', 'responses', 'messages'])
    const { gateway, raw, scopes, calls } = await launch(t, echo, defaults)
    assert.deepEqual(gateway.capabilities, { toolsSupported: true, toolWires: ['chat', 'responses', 'messages'] })
    for (const path of [generate, stream, stream + '?alt=sse', count]) {
      const headers = { expect: '100-continue', 'content-length': 500 }
      const denied = await raw(path, { ...headers, authorization: null })
      assert.equal(denied.status, 401)
      assert.equal(JSON.parse(denied.data).error.status, 'UNAUTHENTICATED')
      const res = await raw(path, headers)
      assert.equal(res.status, 404)
      assert.equal(JSON.parse(res.data).error.status, 'NOT_FOUND')
    }
    assert.equal(scopes.length + calls.length, 0)
    const only = { gemini: transportFixture() }
    assert.throws(() => createFullGatewayOptions(only), /chat/)
    assert.throws(() => createFullGatewayOptions({ ...defaults.codecs, gemini: {} }), /gemini/)
    await assert.rejects(createGateway({}, { codecs: only, mode: 'text-only' }), /Text-only/)
    assert.deepEqual(mountCodecs(only).capabilities, { toolsSupported: false, toolWires: ['gemini'] })
  })

  test('Gemini requires an eligible alias and rejects path/body conflicts before decoding', async t => {
    const decoded = []
    const { raw, send, calls } = await launch(t, echo, options(transportFixture(decoded), () => [row, 'legacy']))
    for (const id of ['legacy', 'unknown']) {
      const res = await raw('/v1beta/models/' + id + ':generateContent', { expect: '100-continue', 'content-length': 30 })
      assert.equal(res.status, 403)
      assert.equal(JSON.parse(res.data).error.status, 'PERMISSION_DENIED')
    }
    for (const bad of [{ model }, { stream: false }, { account: 'private' }, { apiKey: 'private' }]) {
      const res = await send(generate, { ...input, ...bad })
      assert.equal(res.status, 400)
      assert.equal((await res.json()).error.status, 'INVALID_ARGUMENT')
    }
    assert.equal(decoded.length + calls.length, 0)
    const bad = await send(generate, { contents: [] })
    assert.equal(bad.status, 400)
    assert.doesNotMatch(await bad.text(), /private|stack/)
  })

  test('path selects Gemini unary, incremental array or SSE and each request runs once', async t => {
    const decoded = [], encoded = [], scopes = []
    const { gateway, calls, token, send } = await launch(t, echo, options(transportFixture(decoded, encoded), scope => {
      scopes.push(scope)
      return [row]
    }))
    assert.deepEqual(gateway.capabilities, { toolsSupported: true, toolWires: ['chat', 'responses', 'messages', 'gemini'] })
    const list = await (await send('/v1/models')).json()
    assert.deepEqual(list.data[0].capabilities, row.capabilities)
    for (const [path, framing] of [[generate, 'json'], [stream, 'json-array'], [stream + '?alt=sse', 'sse']]) {
      const res = await send(path, input, google(token))
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('cache-control'), 'no-store')
      assert.match(res.headers.get('content-type'), framing === 'sse' ? /^text\/event-stream/ : /^application\/json/)
      if (framing === 'json') assert.deepEqual(await res.json(), { text: delta.data })
      else assert.deepEqual(readFrames(await res.text(), framing === 'sse'), [{ text: delta.data }, { finishReason: 'STOP' }])
      assert.deepEqual(encoded.at(-1), { model, includeUsage: false, framing })
      assert.deepEqual(decoded.at(-1).body, { ...input, model, stream: framing !== 'json' })
      assert.equal(calls.at(-1).wire, 'gemini')
      assert.equal(calls.at(-1).session.scope, 'alpha')
      assert.equal(calls.at(-1).model, model)
    }
    assert.equal(calls.length, 3)
    assert.deepEqual(scopes, Array(4).fill('alpha'))
    assert.ok(!JSON.stringify([decoded, encoded, calls]).includes(token))
  })

  test('Gemini count accepts only one input, rechecks nested fields and skips sessions, encoders and leases', async t => {
    const decoded = [], encoded = []
    const { send, calls, token } = await launch(t, echo, options(transportFixture(decoded, encoded)))
    for (const body of [input, { generateContentRequest: input }, { generateContentRequest: { ...input, model } },
      { generateContentRequest: { ...input, model: 'models/' + model } }]) {
      const res = await send(count, body, google(token))
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('x-smart-flash-token-count'), 'estimate-v1')
      assert.deepEqual(await res.json(), { totalTokens: 9 })
      assert.deepEqual(decoded.at(-1), { body: { ...input, model, stream: false }, ctx: { counting: true } })
    }
    for (const body of [{}, { ...input, generateContentRequest: input }, { ...input, model },
      ...[{ account: 'private' }, { session: 'private' }, { model: 'other' }, { stream: true }]
        .map(extra => ({ generateContentRequest: { ...input, ...extra } }))]) {
      assert.equal((await send(count, body)).status, 400)
    }
    assert.equal(decoded.length, 4)
    assert.equal(encoded.length + calls.length, 0)
  })

  test('Google errors stay static on failed lookup, before commit and after the first streamed chunk', async t => {
    const broken = await launch(t, echo, options(transportFixture(), () => { throw new Error('private') }))
    const failure = await broken.send(stream + '?alt=sse', input)
    assert.equal(failure.status, 500)
    assert.deepEqual(await failure.json(), { error: { code: 500, status: 'INTERNAL', message: 'gateway error' } })
    const { send } = await launch(t, async function* (turn) {
      if (turn.controls.stream) yield delta
      yield { kind: 'error', code: 'private', status: 429 }
    }, options())
    const res = await send(generate, input)
    assert.equal(res.status, 429)
    assert.deepEqual(await res.json(), { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'upstream error' } })
    for (const sse of [false, true]) {
      const reply = await send(stream + (sse ? '?alt=sse' : ''), input)
      assert.equal(reply.status, 200)
      const frames = readFrames(await reply.text(), sse)
      assert.equal(frames.length, 2)
      assert.equal(frames[1].error.message, 'upstream_error')
      assert.doesNotMatch(JSON.stringify(frames), /private|STOP/)
    }
  })

  test('disconnect during a Gemini array stream aborts the request', async t => {
    const released = Promise.withResolvers()
    const { send } = await launch(t, async function* (_, signal) {
      yield delta
      await once(signal, 'abort')
      released.resolve(signal.aborted)
    }, options())
    const res = await send(stream, input)
    await res.body.cancel()
    assert.equal(await released.promise, true)
  })

  test('an array stream pauses the engine until the HTTP writer drains', async () => {
    const blocked = Promise.withResolvers()
    let resumed = false, data = ''
    const engine = { async *run() {
      yield delta
      resumed = true
      yield { kind: 'finish', reason: 'stop' }
    } }
    const res = Object.assign(new EventEmitter(), {
      writeHead() { this.headersSent = true },
      write(chunk) { data += chunk; blocked.resolve(); return resumed },
      end() { this.finished = true },
    })
    const codec = mountCodecs({ gemini: transportFixture() }).protocols.gemini
    const done = runInference(engine, { codec, row, wire: 'gemini', framing: 'json-array', incoming: {},
      body: { ...input, model, stream: true }, scope: { clientId: 'alpha' }, affinity: { resolve() { return {} } } },
    res, new AbortController().signal)
    await blocked.promise
    assert.equal(resumed, false)
    res.emit('drain')
    await done
    assert.equal(res.finished, true)
    assert.deepEqual(JSON.parse(data), [{ text: delta.data }, { finishReason: 'STOP' }])
  })

  test('Gemini CLI authenticates with x-goog-api-key for SSE, a unary follow-up and local countTokens', async t => {
    const modelRow = { ...row, id: cli.model }
    const { send, calls, token } = await launch(t, async function* (turn) {
      yield* (turn.messages.some(m => m.role === 'tool') ? cli.second : cli.first).events
    }, options(gemini, () => [modelRow]))
    const headers = google(token)
    const first = await send(cli.path, cli.first.body, headers)
    assert.equal(first.status, 200)
    assert.deepEqual(readFrames(await first.text(), true), cli.first.chunks)
    const prefix = '/v1beta/models/' + cli.model + ':'
    const second = await send(prefix + 'generateContent', cli.second.body, headers)
    assert.equal(second.status, 200)
    const reply = await second.json()
    assert.equal(reply.candidates[0].content.parts.map(p => p.text).join(''), 'On main.')
    assert.deepEqual(reply.usageMetadata, cli.second.chunks.at(-1).usageMetadata)
    const result = await send(prefix + 'countTokens', { generateContentRequest: cli.second.body }, headers)
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('x-smart-flash-token-count'), 'estimate-v1')
    assert.ok((await result.json()).totalTokens > 0)
    assert.deepEqual(calls.map(turn => turn.model), [cli.model, cli.model])
    assert.equal(calls[1].messages.at(-1).blocks[0].id, 'call_branch_1')
  })

  test('packaged Gemini codec reconstructs the same text across all three HTTP framings', async t => {
    const { send, calls } = await launch(t, echo, options(gemini))
    const text = response => response.candidates?.[0].content?.parts.map(part => part.text).join('') ?? ''
    const unary = await (await send(generate, input)).json()
    assert.equal(text(unary), delta.data)
    for (const sse of [false, true]) {
      const res = await send(stream + (sse ? '?alt=sse' : ''), input)
      const frames = readFrames(await res.text(), sse)
      assert.equal(frames.map(text).join(''), text(unary))
      assert.equal(frames.at(-1).candidates[0].finishReason, 'STOP')
    }
    assert.deepEqual(await (await send(count, input)).json(), { totalTokens: 9 })
    assert.equal(calls.length, 3)
  })

  test('packaged Gemini codec keeps two calls ordered and consumes their results on the next request', async t => {
    const tools = [{ functionDeclarations: [{ name: 'get', parameters: { type: 'OBJECT', properties: {} } }] }]
    const { send, calls } = await launch(t, async function* (turn) {
      if (turn.messages.length > 1) {
        yield* echo()
        return
      }
      yield { kind: 'start', id: 'reply' }
      for (const index of [0, 1]) yield { kind: 'open', index, block: { kind: 'call', id: 'id' + index, name: 'get', value: {} } }
      yield { kind: 'close', index: 1 }
      yield { kind: 'close', index: 0 }
      yield { kind: 'usage', usage: { input: 0 } }
      yield { kind: 'usage', usage: { output: 0 } }
      yield { kind: 'finish', reason: 'tool' }
    }, options(gemini))
    const response = await send(stream, { ...input, tools })
    assert.equal(response.status, 200)
    const chunks = await response.json()
    const parts = chunks.flatMap(chunk => chunk.candidates[0].content?.parts ?? [])
    assert.deepEqual(parts.map(p => p.functionCall.id), ['id0', 'id1'])
    assert.deepEqual(parts.map(p => p.functionCall.args), [{}, {}])
    assert.equal(chunks.at(-1).usageMetadata.totalTokenCount, 0)
    assert.equal(calls.length, 1)
    const results = parts.map(({ functionCall: { name, id } }) => ({ functionResponse: { id, name, response: { ok: true } } }))
    const follow = await send(generate, { tools, contents: [...input.contents, { role: 'model', parts },
      { role: 'user', parts: results }] })
    assert.equal(follow.status, 200)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1].messages.flatMap(m => m.blocks.filter(b => b.kind === 'result').map(b => b.id)), ['id0', 'id1'])
  })

  test('packaged Gemini codec switches malformed call handling at the first HTTP write', async t => {
    for (const committed of [false, true]) {
      const { send } = await launch(t, async function* () {
        if (committed) yield { kind: 'open', index: 0, block: { kind: 'text', value: 'public' } }
        yield { kind: 'open', index: 1, block: { kind: 'call', id: 'id', name: 'get', value: '{private' } }
        yield { kind: 'close', index: 1 }
        yield { kind: 'finish', reason: 'tool' }
      }, options(gemini))
      const res = await send(stream, input)
      assert.equal(res.status, committed ? 200 : 502)
      const value = await res.json()
      assert.doesNotMatch(JSON.stringify(value), /private|finishReason/)
      if (committed) assert.equal(value.filter(frame => frame.error).length, 1)
      else assert.equal(value.error.code, 502)
    }
  })
}
