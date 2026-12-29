// What a picture must not do: be sent twice for nothing, spoil another chat, lead a provider into a private network or fill the memory.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Server } from 'node:http'
import { Readable } from 'node:stream'
import test from 'node:test'
import { decodeGeminiRequest } from '../../../subscription/harness/gemini-generate.mjs'
import { decodeMessagesRequest } from '../../../subscription/harness/anthropic-messages.mjs'
import { createRoom } from '../../../subscription/harness/gateway-body.mjs'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { createPictures } from '../../../subscription/gateway-images.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { refusal } from '../../../subscription/gateway-refusal.ts'
import { toChatRequest } from '../../../subscription/gateway-request.ts'
import { createGatewayTransport, encodeRequest } from '../../../subscription/gateway-transport.ts'
import { echo, launch } from '../0615/t3-harness/gateway-fixtures.mjs'
import { done, frame, model, ownerFixture } from '../0617/owner/fixture.ts'

const A = 'iVBORw0KGgoA', B = 'iVBORw0KGgoB', png = data => 'data:image/png;base64,' + data, text = text => ({ type: 'text', text })
const shown = data => ({ type: 'image_url', image_url: { url: png(data) } }), chat = (words, ...data) => ({ messages: [{ role: 'user', content: [text(words), ...data.map(shown)] }] })
const images = request => JSON.stringify(request.messages).match(/iVBORw0KGgo\w/g) ?? []
const refused = status => Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: 400, code: status === 413 ? 'CONTEXT_TOO_LONG' : 'UNSUPPORTED_PARAMETER', ...(status === 413 && { bytes: true }) })
async function gateway(t, refuse, answer = frame({ content: 'fine' }) + done) {
  const seen = []
  const f = await ownerFixture({ sees: new Set(['nanoPlan']), async *transport(request, row, admit) {
    if (!admit()) throw Object.assign(Error('denied'), { status: 503 })
    seen.push({ images: images(request), text: JSON.stringify(request.messages) })
    const status = refuse(request)
    if (status === 'late') { yield Buffer.from(frame({ content: 'half ' })); throw refused(400) }
    if (status) throw refused(status)
    yield Buffer.from(answer)
  } })
  t.after(() => f.close())
  const { token } = await f.issue('cline', 'openai-chat')
  const ask = async (body, headers = {}) => {
    const res = await fetch(f.baseUrl + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ model, ...body }),
    })
    return [res.status, await res.text()]
  }
  return { ...f, seen, token, ask }
}

test('only a picture is taken for one, not every part with an address', async t => {
  const g = await gateway(t, () => 400), { token } = await g.issue('gemini-cli', 'gemini-generate')
  // The answer of a Gemini tool is JSON of any shape.
  const contents = [{ role: 'user', parts: [{ text: 'search' }] }, { role: 'model', parts: [{ functionCall: { id: 'a', name: 'find', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'a', name: 'find', response: { content: [{ url: 'https://example.com/a.png' }] } } }] }]
  assert.equal((await g.post(token, { model: undefined, messages: undefined, contents }, `/v1beta/models/${model}:generateContent`)).status, 400)
  assert.equal(g.seen.length, 1)
  assert.equal(decodeGeminiRequest({ contents }, { pathModel: model }).messages.length, 3)
  const cited = { max_tokens: 9, model, messages: [{ role: 'user', content: 'look' }, { role: 'assistant', content: [{ type: 'tool_use', name: 'find', id: 'a', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ ...text('words'), url: 'https://example.com/a.png' }] }] }] }
  let turn; try { turn = decodeMessagesRequest(cited) } catch { return }
  assert.deepEqual(toChatRequest({ ...turn, model, wire: 'messages' }, { target: { model }, sees: true }).messages.at(-1), { role: 'tool', tool_call_id: 'a', content: 'words' })
})

test('an answer that has begun is never asked for again', async t => {
  const g = await gateway(t, () => 'late')
  assert.match((await g.ask({ ...chat('look', A), stream: true }))[1], /half/)
  assert.equal(g.seen.length, 1)
})

const row = (route, sees = true) => ({ sees, ep: { route }, target: { model } })
const turnOf = (branch, ...data) => ({ requestId: branch, wire: 'chat', affinity: { kind: 'session-hint', branch }, messages: [{ role: 'user', blocks: data.map(d => ({ kind: 'image', value: { url: png(d) } })) }] })
const softTurnOf = (requestId, branch, ...data) => ({ requestId, wire: 'chat', affinity: { kind: 'soft-prefix', branch }, messages: [{ role: 'user', blocks: data.map(d => ({ kind: 'image', value: { url: png(d) } })) }] })
/** Sends the pictures of a turn once over this row and says which went out. */
const over = (images, turn, r) => { images.to(r); return turn.messages[0].blocks.filter(b => images.note(b.value) === undefined).map(b => b.value.url.at(-1)).join('') }

test('the third time no picture is left, however many accounts were asked', () => {
  const pictures = createPictures(), C = 'iVBORw0KGgoC', turn = turnOf('x', A, B, C)
  for (const [route, data] of [['one', A], ['two', B], ['three', C]]) { const t = turnOf(route, data), p = pictures(t); over(p, t, row(route)); p.answered() }
  const p = pictures(turn)
  assert.equal(over(p, turn, row('one')), 'ABC')
  assert.equal(p.without(refused(400), false), true)
  assert.equal(over(p, turn, row('two')), 'A')
  assert.equal(p.without(refused(400), true), true)
  assert.equal(over(p, turn, row('three')), '')
  assert.equal(p.without(refused(400), true), false)
})

test('P2-2: the third try on another route never resends a picture historically refused on the first route', () => {
  const pictures = createPictures(), C = 'iVBORw0KGgoC'
  // Route X refused A alone and accepted B.
  const badA = turnOf('seed-a', A), pA = pictures(badA)
  assert.equal(over(pA, badA, row('X')), 'A')
  assert.equal(pA.without(refused(400), false), true)
  assert.equal(over(pA, badA, row('X')), '')
  pA.answered()
  const okB = turnOf('seed-b', B), pB = pictures(okB)
  assert.equal(over(pB, okB, row('X')), 'B')
  pB.answered()

  // New chat sends A, B, C: X refuses twice, third try moves to Y with zero pictures left.
  const turn = turnOf('chat-1', A, B, C), p = pictures(turn)
  assert.equal(over(p, turn, row('X')), 'BC')
  assert.equal(p.without(refused(400), false), true)
  assert.equal(over(p, turn, row('X')), 'B')
  assert.equal(p.without(refused(400), true), true)
  assert.equal(over(p, turn, row('Y')), '')
  assert.equal(p.without(refused(400), true), false)
})

test('P2-2: engine route switch on the third attempt sends zero pictures despite historical refusal on route X', async () => {
  const C = 'iVBORw0KGgoC', sent = []
  let pick = 'X'
  const product = getCatalogProfile('nanogpt-subscription')
  const makeRow = id => ({ sees: true, ep: { id, route: id }, product, target: { model }, ref: 'KEY', key: id })
  const rowsById = { X: makeRow('X'), Y: makeRow('Y') }
  const seatFor = id => ({ endpointId: id, provider: id, model, finish() {} })
  const lease = { sent: true, admit: () => true, alive() {}, finish() {} }
  const deps = {
    lines: { tryGatewaySeat: () => seatFor(pick), onLinesChanged: () => () => {} },
    resolveCredential: async () => ({ value: 'offline-key' }),
    transport: async function* (request, r, admit) {
      if (!admit()) return
      const pics = images(request).map(d => d.at(-1)).join('')
      sent.push([r.ep.route, pics])
      if (r.ep.route === 'X' && pics.includes('A')) throw refused(400)
      if (r.ep.route === 'X' && sent.length >= 4) {
        if (sent.length === 5) pick = 'Y'
        throw refused(400)
      }
      yield Buffer.from(frame({ content: 'ok' }) + done)
    },
  }
  const routes = { valid: () => true, matchesCredential: (_row, token) => token === 'offline-key', candidates: () => [rowsById[pick]], recheck: () => true, renewing: () => false }
  const { engine } = createGatewayEngine(deps, routes, { cooling: () => false, reserve: () => lease },
    new AbortController().signal, () => true, () => {})
  const ask = async (branch, ...data) => {
    const turn = { ...turnOf(branch, ...data), model, session: { scope: 'client' }, deadline: Date.now() + 60_000, tools: [] }
    for await (const _ of engine.run(turn, new AbortController().signal)) { /* drain */ }
  }
  await ask('seed-a', A) // X refuses A, retries '' -> known[X+A]=false
  await ask('seed-b', B) // X accepts B -> known[X+B]=true
  await ask('chat-abc', A, B, C) // X gets BC (400), then B (400), then Y gets '' (200)
  assert.deepEqual(sent, [['X', 'A'], ['X', ''], ['X', 'B'], ['X', 'BC'], ['X', 'B'], ['Y', '']])
})

test('an account that never refused a picture does not lose it', () => {
  const pictures = createPictures(), one = turnOf('x', A), p = pictures(one)
  over(p, one, row('strict')); p.without(refused(400), false); assert.equal(over(p, one, row('kind')), ''); p.answered()
  for (const route of ['kind', 'strict']) { const next = turnOf('y' + route, A); assert.equal(over(pictures(next), next, row(route)), 'A', route) }
  // In the chat itself the sentence stays, whoever answers.
  const again = turnOf('x', A)
  for (const route of ['kind', 'strict']) assert.equal(over(pictures(again), again, row(route)), '', route)
})

test('P1-2: without an explicit session ID, separate chats with the same opening do not share local omissions', async t => {
  // Unit check: soft-prefix must isolate per requestId even when branch matches.
  const pictures = createPictures()
  const first = softTurnOf('req-1', 'shared-soft', A, B), p1 = pictures(first)
  assert.equal(over(p1, first, row('X')), 'AB')
  assert.equal(p1.without(refused(413), false), true)
  assert.equal(over(p1, first, row('X')), '')
  p1.answered()
  const second = softTurnOf('req-2', 'shared-soft', A), p2 = pictures(second)
  assert.equal(over(p2, second, row('Y')), 'A')

  // End-to-end check through gateway without session headers.
  const g = await gateway(t, request => images(request).length > 1 && 413), last = () => g.seen.at(-1)
  assert.equal((await g.ask(chat('same opening', A, B)))[0], 200)
  assert.deepEqual(last().images, [])
  assert.equal((await g.ask(chat('same opening', A)))[0], 200)
  assert.deepEqual(last().images, [A])
})

test('pictures that were left out together, or for their size, still work in other chats', async t => {
  const g = await gateway(t, request => images(request).includes(B) ? 400 : images(request).length > 2 && 413), last = () => g.seen.at(-1)
  const ses = id => ({ 'x-smart-flash-session': id })
  // One bad picture beside a good one: nobody knows which it was.
  assert.equal((await g.ask(chat('first', A, B), ses('s-first')))[0], 200)
  assert.deepEqual(last().images, [])
  await g.ask(chat('second', A), ses('s-second'))
  assert.deepEqual(last().images, [A])
  // Too many at once.
  const [C, D] = ['iVBORw0KGgoC', 'iVBORw0KGgoD']
  await g.ask(chat('third', A, C), ses('s-third'))
  assert.equal((await g.ask(chat('third', A, C, D), ses('s-third')))[0], 200)
  assert.deepEqual(last().images, [D])
  await g.ask(chat('second', A), ses('s-second'))
  assert.deepEqual(last().images, [A])
  const count = g.seen.length
  await g.ask(chat('third', A, C, D), ses('s-third'))
  assert.deepEqual([g.seen.length, last().images], [count + 1, [D]])
})

test('P1-3a: a picture refused all by itself is not tried again in another chat', async t => {
  const g = await gateway(t, request => images(request).includes(B) && 400)
  await g.ask(chat('first', B))
  assert.equal(g.seen.length, 2)
  await g.ask(chat('second', B))
  assert.deepEqual([g.seen.length, g.seen.at(-1).images], [3, []])
})

test('P1-3b: a multi-image limit or duplicate picture refusal does not spoil another chat', async t => {
  const g = await gateway(t, request => images(request).length > 1 && 400), last = () => g.seen.at(-1)
  assert.equal((await g.ask(chat('first', A)))[0], 200)
  assert.equal((await g.ask(chat('first', A, B)))[0], 200)
  assert.deepEqual(last().images, [A])
  assert.equal((await g.ask(chat('second', B)))[0], 200)
  assert.deepEqual(last().images, [B])
  // Duplicate image sends two copies: rejecting 2 > 1 must not mark B bad when sent alone.
  assert.equal((await g.ask(chat('third', B, B)))[0], 200)
  assert.deepEqual(last().images, [])
  assert.equal((await g.ask(chat('fourth', B)))[0], 200)
  assert.deepEqual(last().images, [B])
})

test('P2-3: 413 with explicit context_length_exceeded is not treated as image bytes overflow', async t => {
  for (const body of ['{"error":{"code":"context_length_exceeded"}}', '{"error":{"type":"context_length_exceeded"}}']) {
    const err = refusal(413, body)
    assert.equal(err.code, 'CONTEXT_TOO_LONG')
    assert.equal(err.bytes, undefined)
  }
  assert.equal(refusal(413, 'Request Entity Too Large').bytes, true)

  let sends = 0
  const transport = createGatewayTransport({
    resolve: async () => [{ family: 4, address: '93.184.216.34' }],
    send: async () => {
      sends++
      return Object.assign(Readable.from([Buffer.from('{"error":{"code":"context_length_exceeded"}}')]),
        { statusCode: 413, headers: { 'content-type': 'application/json' } })
    },
  })
  const f = await ownerFixture({ sees: new Set(['nanoPlan']), transport })
  t.after(() => f.close())
  const { token } = await f.issue('cline', 'openai-chat')
  const res = await f.post(token, chat('too long', A))
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error.code, 'context_length_exceeded')
  assert.equal(sends, 1)
})

test('P1-1: queued large requests closed before resuming from room do not permanently leak quota', async t => {
  const MiB = 1024 * 1024
  let httpServer
  const origListen = Server.prototype.listen
  Server.prototype.listen = function (...args) { httpServer = this; return origListen.apply(this, args) }
  let launched
  try {
    launched = await launch(t, echo, { maxBodyBytes: 4 * MiB, maxHeldBytes: 8 * MiB, heldWaitMs: 60 })
  } finally {
    Server.prototype.listen = origListen
  }
  const { gateway, token, send } = launched
  const makePair = () => {
    const ended = Promise.withResolvers()
    const req = Object.assign(new EventEmitter(), {
      method: 'POST', url: '/v1/chat/completions', complete: false,
      socket: { remoteAddress: '127.0.0.1', localPort: gateway.port },
      headers: { host: '127.0.0.1:' + gateway.port, authorization: 'Bearer ' + token, 'content-length': String(4 * MiB) },
      rawHeaders: ['Host', '127.0.0.1:' + gateway.port, 'Authorization', 'Bearer ' + token, 'Content-Length', String(4 * MiB)],
      rawTrailers: [],
      iterator: () => ({ [Symbol.asyncIterator]() { return { next: () => ended.promise.then(() => ({ done: true, value: undefined })) } } }),
    })
    const res = Object.assign(new EventEmitter(), {
      destroyed: false, writableFinished: false, writableEnded: false, headersSent: false,
      setHeader() {}, writeHead() {}, end() {}, destroy() { this.destroyed = true; ended.resolve() },
    })
    return { req, res, finish() { res.destroyed = true; ended.resolve(); res.emit('close') } }
  }
  const pairs = Array.from({ length: 4 }, makePair)
  for (const { req, res } of pairs) httpServer.emit('request', req, res)
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  // Close all four in one turn: 1 & 2 hand room to 3 & 4 before 3 & 4 resume from await room(...).
  for (const pair of pairs) pair.finish()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(gateway.busy, false)
  const probe = await send('/v1/chat/completions', { model: 'flash-1214', messages: [{ role: 'user', content: 'a'.repeat(2 * MiB) }] })
  assert.equal(probe.status, 200)
})

test('P2-1: aborting or timing out the head waiter wakes a smaller follower that now fits', async () => {
  const MiB = 1024 * 1024
  // Abort head waiter.
  {
    const room = createRoom(128 * MiB, 80)
    const free110 = await room(110 * MiB, new AbortController().signal)
    assert.equal(typeof free110, 'function')
    const head = new AbortController(), next = new AbortController()
    const pHead = room(40 * MiB, head.signal)
    const pNext = room(10 * MiB, next.signal)
    head.abort()
    assert.equal(await pHead, undefined)
    const free10 = await pNext
    assert.equal(typeof free10, 'function')
    free10(); free110()
  }
  // Timeout head waiter while follower still has budget.
  {
    const room = createRoom(128 * MiB, 60)
    const free110 = await room(110 * MiB, new AbortController().signal)
    const pHead = room(40 * MiB, new AbortController().signal)
    await new Promise(resolve => setTimeout(resolve, 25))
    const pNext = room(10 * MiB, new AbortController().signal)
    assert.equal(await pHead, undefined)
    const free10 = await pNext
    assert.equal(typeof free10, 'function')
    free10(); free110()
  }
})

test('only public https addresses go to the provider', () => {
  const send = url => toChatRequest({ wire: 'chat', model, controls: {}, tools: [], messages: [{ role: 'user', blocks: [{ kind: 'image', value: { url } }] }] }, { target: { model }, sees: true }).messages[0].content
  for (const url of ['https://example.com/a.png', 'https://8.8.8.8/a.png', 'https://example.com:8443/a.png?x=1']) assert.deepEqual(send(url), [{ type: 'image_url', image_url: { url } }])
  for (const url of ['http://example.com/a.png', 'https://me:secret@example.com/a.png', 'https://me@example.com/a.png', 'https://localhost/a.png', 'https://a.localhost/a.png', 'https://127.0.0.1/a.png',
    'https://2130706433/a.png', 'https://0x7f.1/a.png', 'https://169.254.169.254/latest', 'https://10.1.2.3/a.png', 'https://172.16.0.9/a', 'https://192.168.1.2/a', 'https://100.64.1.1/a', 'https://[::1]/a.png',
    'https://[fd00::1]/a.png', 'https://[::ffff:127.0.0.1]/a.png', 'https://nas/a.png', 'https://nas.local/a.png', 'https://nas.local./a.png', 'https://box.internal/a.png', 'https://box.lan/a.png', 'https://box.home.arpa/a.png', 'ftp://example.com/a.png', 'https://']) {
    const said = send(url)
    assert.match(said, /only public https addresses/, url)
    assert.ok(!/secret|nas|box|\d+\.\d+/.test(said), url)
  }
})

test('large requests wait for their turn, the usual ones do not, and one that waited too long may ask again', async t => {
  const big = 3_000_000, gates = []
  const { send } = await launch(t, async function* (turn) {
    if (turn.messages[0].blocks[0].value.length > 1000) await new Promise(open => gates.push(open))
    yield* echo()
  }, { maxBodyBytes: 4_000_000, maxHeldBytes: 4_000_000, heldWaitMs: 400, explain: (id, m, status, error) => status + ' ' + error?.reason })
  const ask = content => send('/v1/chat/completions', { model: 'flash-1214', messages: [{ role: 'user', content }] }), until = async n => { while (gates.length < n) await new Promise(r => setTimeout(r, 5)) }
  const first = ask('a'.repeat(big))
  await until(1)
  const second = ask('b'.repeat(big))
  assert.equal((await ask('small')).status, 200)
  assert.equal(gates.length, 1)
  gates[0]()
  assert.equal((await first).status, 200)
  await until(2)
  const third = await ask('c'.repeat(big))
  assert.equal(third.status, 429)
  assert.ok(Number(third.headers.get('retry-after')) >= 1)
  assert.equal((await third.json()).error.message, '429 crowded')
  gates[1]()
  assert.equal((await second).status, 200)
})

test('a request that does not say its size counts only with the size it had', async t => {
  let inside = 0, most = 0
  const { gateway, token } = await launch(t, async function* () { most = Math.max(most, ++inside); await new Promise(r => setTimeout(r, 150)); inside--; yield* echo() }, { maxHeldBytes: 64 * 1024 * 1024, heldWaitMs: 60 })
  const send = () => fetch(gateway.baseUrl + '/v1/chat/completions', { method: 'POST', duplex: 'half', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: new Blob([JSON.stringify({ model: 'flash-1214', messages: [{ role: 'user', content: 'hi' }] })]).stream() })
  assert.deepEqual((await Promise.all(Array.from({ length: 4 }, send))).map(res => res.status), [200, 200, 200, 200])
  assert.ok(most > 1, String(most))
})

test('what goes to the provider is the same text as before, with large pictures on their own', () => {
  const long = 'A'.repeat(3_000_000), request = { model, tools: [{ type: 'function', function: { name: 'x', parameters: { type: 'object', properties: {}, required: [] } } }], stream: true, stop: undefined, empty: [], none: {},
    messages: [{ role: 'system', content: '规则 "a"\n\u2028' }, { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'x', arguments: '{"a":[1]}' } }] },
      { role: 'user', content: [text('看图'), shown(long), text('和'), shown(long), text('完')] }] }
  const parts = encodeRequest(request)
  assert.equal(Buffer.concat(parts).toString(), JSON.stringify(request))
  assert.ok(parts.length > 3 && parts.every(part => part.length < 3_200_000))
  assert.equal(encodeRequest({ model, messages: [{ role: 'user', content: 'hi' }] }).length, 1)
})
