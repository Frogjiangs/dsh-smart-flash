// Runs the shipped gateway modules. Only seats, leases and the upstream host are stand-ins.
// SF_ROOT=<dir>[;<dir>] tests other trees. The first one that has a file wins.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer, request as httpRequest } from 'node:http'
import { registerHooks } from 'node:module'
import { delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const inRepo = !process.env.SF_ROOT && existsSync(join(here, 'subscription/harness/gateway-server.mjs'))
const roots = process.env.SF_ROOT ? process.env.SF_ROOT.split(delimiter).map(r => resolve(r))
  : [here, resolve(here, '../../repo/base/dsh-smart-flash')]
const locate = rel => roots.map(r => join(r, rel)).find(existsSync)
if (!inRepo) registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith('file:')) {
      const parent = fileURLToPath(context.parentURL)
      const root = roots.find(r => parent.toLowerCase().startsWith((r + sep).toLowerCase()))
      const hit = root && locate(join(relative(root, dirname(parent)), specifier))
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const load = name => import(pathToFileURL(locate('subscription/' + name)).href)
const [{ createGatewayEngine }, { chatEvents }, { createGatewayHistory }, { DEFAULT_AVOIDANCE_TTL_MS, isAvoidableStatus },
  { createGatewayTransport }, { createGateway, createFullGatewayOptions }, { getCatalogProfile }, { Lines }, { createChannelRegistry }] = inRepo ? await Promise.all([
  import('../../../subscription/gateway-engine.ts'), import('../../../subscription/gateway-events.ts'),
  import('../../../subscription/gateway-history.ts'), import('../../../subscription/gateway-avoidance.mjs'),
  import('../../../subscription/gateway-transport.ts'), import('../../../subscription/harness/gateway-server.mjs'),
  import('../../../subscription/profiles/catalog-0615.mjs'), import('../../../subscription/lines.ts'),
  import('../../../subscription/channels.ts'),
]) : await Promise.all(['gateway-engine.ts', 'gateway-events.ts', 'gateway-history.ts', 'gateway-avoidance.mjs',
  'gateway-transport.ts', 'harness/gateway-server.mjs', 'profiles/catalog-0615.mjs', 'lines.ts', 'channels.ts'].map(load))

const MODEL = 'deepseek-v4.1-flash-1214', OPAQUE = /^[\w-]{43}$/, usage = { prompt_tokens: 10, completion_tokens: 5 }
const sse = data => `data: ${JSON.stringify(data)}\n\n`, END = 'data: [DONE]\n\n'
const frame = (delta, finish_reason = null) => sse({ choices: [{ index: 0, delta, finish_reason }] })
const failed = { message: 'UPSTREAM_ERROR' }, busy = { message: 'BUSY', status: 429 }

/** Two accounts, `a` before `b`, with one seat each. The upstream is a real socket that `mode` can break. */
async function withRig(fn) {
  const product = getCatalogProfile('go'), ids = ['a', 'b'], sent = [], sessions = [], outcomes = []
  const s = { sent, sessions, outcomes, mode: {}, full: new Set(), cooling: new Set(), generation: 1, dns: undefined, credential: undefined }
  const upstream = createServer((req, res) => req.resume().once('end', () => {
    const id = req.headers.authorization.slice('Bearer key-'.length), mode = s.mode[id] ?? 'ok'
    sent.push(id)
    sessions.push(req.headers[product.sessionHeader])
    upstream.emit('sent')
    if (typeof mode === 'number') return res.writeHead(mode).end()
    if (mode === 'reset') return req.socket.resetAndDestroy()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (mode === 'ok') return res.end(frame({ content: 'ok' }) + frame({}, 'stop') + END)
    res.write(mode === 'after-text' ? frame({ content: 'partial' }) : ': waiting\n\n', () => { if (mode !== 'hang') req.socket.destroy() })
  }))
  await once(upstream.listen(0, '127.0.0.1'), 'listening')
  const transport = createGatewayTransport({
    resolve: async () => { if (s.dns) throw s.dns; return [{ address: '93.184.216.34', family: 4 }] },
    send: ({ servername, ...options }, body) => new Promise((done, reject) => {
      const to = s.mode[options.headers.authorization.slice(-1)] === 'refuse' ? 1 : upstream.address().port
      httpRequest({ ...options, hostname: '127.0.0.1', port: to }, done).once('error', reject).end(Buffer.concat(body))
    }),
  })
  const target = { route: 'go', ref: product.id, model: product.supportedModelIds[0], baseURL: product.exactBases[0] }
  const rows = () => ids.map(id => ({ ep: { id }, product, target, ref: 'key-' + id, key: s.generation + ':' + id, id: MODEL }))
  const leases = { cooling: id => s.cooling.has(id), reserve: (seat, row) => ({
    sent: false, alive() {}, admit() { return this.sent = true },
    finish(outcome, _, cooldown) { if (cooldown) s.cooling.add(row.ep.id); outcomes[this.slot ??= outcomes.length] ??= outcome },
  }) }
  const gateway = createGatewayEngine({
    transport, resolveCredential: async ref => { if (s.credential) throw s.credential; return { value: ref } },
    lines: {
      tryGatewaySeat: q => ids.filter(id => q.ids.has(id) && !s.full.has(id)).map(endpointId => ({ endpointId, finish() {} }))[0],
      onLinesChanged(wake) { const now = Date.now; Date.now = () => now() + 30_000; wake(); return () => {} },
    },
  }, { renewing: () => false, candidates: rows, valid: (_, __, key) => rows().some(r => r.key === key), recheck: () => true }, leases,
  new AbortController().signal, () => true, () => {})
  const ask = async ({ scope = 'client-a', signal = new AbortController().signal, controls, onEvent } = {}) => {
    const turn = { requestId: 'r1', deadline: Date.now() + 30 * 60_000, model: MODEL, wire: 'chat', affinity: { kind: 'none' },
      session: { scope }, tools: [], controls, messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'question' }] }] }
    for await (const event of gateway.engine.run(turn, signal)) onEvent?.(event)
    return sent.at(-1)
  }
  try { await fn(Object.assign(s, { ask, gateway, nextSend: () => once(upstream, 'sent') })) }
  finally { upstream.close(); upstream.closeAllConnections() }
}

/** Every event of the stream, then the message of the error that ended it. */
async function events(raw, out = []) {
  try { for await (const e of chatEvents([Buffer.from(raw)], 'chat', 'r1')) out.push(e) } catch (error) { out.push(error.message) }
  return out
}

export function registerResilienceRealModules(test) {
  test('N7: a Responses session survives new instructions, an explicit hint wins, other clients and bindings get 400', () => withRig(async rig => {
    const { history, engine } = rig.gateway, row = { id: MODEL, capabilities: { wires: ['responses'], toolWires: ['responses'] } }
    const server = await createGateway(engine, createFullGatewayOptions({ listModels: () => [row], history }))
    const tokens = { a: server.issueToken('client-a'), b: server.issueToken('client-b') }
    const post = async (instructions, previous_response_id, { client = 'a', headers } = {}) => {
      const res = await fetch(server.baseUrl + '/v1/responses', { method: 'POST',
        headers: { authorization: 'Bearer ' + tokens[client], 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ model: MODEL, input: 'question', instructions, previous_response_id }) })
      const { id, error } = await res.json()
      return { status: res.status, id, code: error?.code, session: rig.sessions.at(-1) }
    }
    try {
      const first = await post('v1'), unlinked = await post('v2'), second = await post('v2', first.id), third = await post('v3', second.id)
      assert.deepEqual([first, unlinked, second, third].map(r => r.status), [200, 200, 200, 200])
      assert.ok(OPAQUE.test(first.session) && unlinked.session !== first.session, 'new instructions alone start a new session')
      assert.deepEqual([second.session, third.session], [first.session, first.session])
      const hinted = await post('v4', third.id, { headers: { 'x-smart-flash-session': 'raw-hint-9' } })
      assert.ok(OPAQUE.test(hinted.session) && hinted.session !== first.session)
      const denied = { status: 400, code: 'UNSUPPORTED_PREVIOUS_RESPONSE_ID' }, count = rig.sent.length
      assert.partialDeepStrictEqual(await post('v2', first.id, { client: 'b' }), denied)
      const resume = scope => rig.ask({ scope, controls: { previousResponseId: first.id } })
      await assert.rejects(resume('client-b'), denied)
      rig.generation++ // The same client, but its account binding has changed.
      await assert.rejects(resume('client-a'), denied)
      assert.partialDeepStrictEqual(await post('v2', first.id), denied)
      assert.equal(rig.sent.length, count, 'a refused continuation is never sent')
    } finally { await server.close() }

    const keys = ['old', 'new'], own = createGatewayHistory((_, __, key) => key === keys[0])
    const turn = { session: { scope: 'client-a' }, model: MODEL, messages: [] }
    own.bind(turn, 'old', 'raw session')
    own.remember(turn, { id: 'resp_1', status: 'completed', output: [] })
    assert.deepEqual(own.previous(turn, 'resp_1'), { key: 'old', session: undefined })
    keys.shift()
    assert.equal(own.previous(turn, 'resp_1'), undefined)
  }))

  test('after a finish only usage may follow: late text, tools, a second finish or a refusal fail the stream', async () => {
    const start = frame({ content: 'ok' }) + frame({}, 'stop'), late = (delta, more) => ({ choices: [{ index: 0, delta, finish_reason: null, ...more }], usage })
    for (const ok of [{ usage }, { choices: [], usage }, late({}), late({ content: '', refusal: null }), late({ refusal: '' }, { finish_reason: '' })]) {
      const out = await events(start + sse(ok) + END)
      assert.deepEqual(out.slice(-2), [{ kind: 'usage', usage: { input: 10, output: 5 } }, { kind: 'finish', reason: 'stop' }], JSON.stringify(ok))
    }
    const call = { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"a":' } }] }
    for (const bad of [late({ content: 'late' }), late({ reasoning_content: 'late' }), late(call), late({ tool_calls: [] }), late({}, { finish_reason: 'stop' }),
      late({ refusal: 'I cannot help' }), late({ refusal: ['no'] }), { ...late({ refusal: 'no' }), usage: undefined }, late({}, { index: 1 })]) {
      const out = await events(start + sse(bad) + END)
      assert.deepEqual([out.at(-1), out.some(e => e.kind === 'finish')], ['INVALID_UPSTREAM_STREAM', false], JSON.stringify(bad))
    }
    // Kept from sse-drain-fix: a call cut off by the length limit is not an error. Any other finish still is.
    assert.deepEqual((await events(frame(call, 'length') + END)).at(-1), { kind: 'finish', reason: 'length' })
    assert.equal((await events(frame(call, 'tool_calls') + END)).at(-1), 'INVALID_UPSTREAM_STREAM')
  })

  test('N5: 401, 403 and 5xx move the next requests to the other account until the time is up', async () => {
    for (const status of [401, 403, 500, 502, 503]) await withRig(async rig => {
      assert.ok(isAvoidableStatus(status))
      rig.mode.a = status
      await assert.rejects(rig.ask(), failed)
      assert.deepEqual([await rig.ask(), await rig.ask()], ['b', 'b'])
      rig.mode.a = 'ok'
      const { now } = Date
      Date.now = () => now() + DEFAULT_AVOIDANCE_TTL_MS
      try { assert.equal(await rig.ask(), 'a') } finally { Date.now = now }
      assert.deepEqual(rig.sent, ['a', 'b', 'b', 'a'])
    })
  })

  test('N5: with the healthy account full, a free seat on the avoided one is used instead of 429', () => withRig(async rig => {
    rig.mode.a = 502
    await assert.rejects(rig.ask(), failed)
    rig.mode.a = 'ok'
    rig.full.add('b')
    rig.cooling.add('a')
    const now = Date.now
    try {
      await assert.rejects(rig.ask(), busy, 'the fallback never uses a cooling account')
      rig.cooling.clear()
      rig.full.add('a')
      await assert.rejects(rig.ask(), busy)
    } finally { Date.now = now }
    assert.deepEqual(rig.sent, ['a'])
    assert.ok(rig.full.delete('a'))
    assert.equal(await rig.ask(), 'a')
  }))

  test('N5: a connection that fails before any output moves the next request to the other account', async () => {
    for (const mode of ['reset', 'after-headers', 'refuse', 'dns']) await withRig(async rig => {
      rig.mode.a = mode
      if (mode === 'dns') rig.dns = Object.assign(Error('lookup'), { code: 'ENOTFOUND' })
      await assert.rejects(rig.ask(), mode === 'dns' ? { status: 503 } : failed, mode)
      rig.dns = undefined
      assert.equal(await rig.ask(), 'b', mode)
      assert.deepEqual(rig.sent, mode === 'refuse' || mode === 'dns' ? ['b'] : ['a', 'b'], mode + ': one send per request')
    })
  })

  test('N5: a client abort, a preemption, a 4xx or a local fault does not mark the account', () => withRig(async rig => {
    for (const stop of ['abort', 'preempt']) {
      const client = new AbortController(), sent = rig.nextSend()
      rig.mode.a = 'hang'
      const pending = assert.rejects(rig.ask({ signal: client.signal }), { status: 503 }, stop)
      await sent
      stop === 'abort' ? client.abort() : rig.gateway.interrupt()
      await pending
      rig.mode.a = 'ok'
      assert.equal(await rig.ask(), 'a', stop)
    }
    for (const status of [400, 402, 413, 422, 429]) {
      rig.mode.a = status
      await assert.rejects(rig.ask())
      assert.equal(rig.cooling.delete('a'), status === 402 || status === 429)
      rig.mode.a = 'ok'
      assert.equal(await rig.ask(), 'a', String(status))
    }
    rig.credential = Object.assign(Error('key store'), { code: 'ECONNREFUSED' })
    await assert.rejects(rig.ask(), { status: 503 })
    assert.equal(await rig.ask(rig.credential = undefined), 'a')
  }))

  test('INV-04: after committed output a broken stream fails once and is never sent again', () => withRig(async rig => {
    const seen = []
    rig.mode.a = 'after-text'
    await assert.rejects(rig.ask({ onEvent: e => { if (e.kind === 'delta') seen.push(e.data) } }), failed)
    assert.deepEqual([seen, rig.sent, rig.outcomes, rig.gateway.clients()], [['partial'], ['a'], ['unknown'], 0])
    rig.mode.a = 'ok'
    assert.deepEqual([await rig.ask(), rig.sent], ['a', ['a', 'a']])
  }))

  test('N-4/N5: 1 avoided account + 3 healthy seats never picks avoided while any healthy seat is free', async () => {
    const product = getCatalogProfile('go')
    const specs = [
      { id: 'revoked', group: 'g-revoked', limit: 2 },
      { id: 'h1', group: 'g-h1', limit: 1 },
      { id: 'h2', group: 'g-h2', limit: 1 },
      { id: 'h3', group: 'g-h3', limit: 1 },
    ]
    const endpoints = specs.map(({ id, group, limit }) => ({ id, group, label: id, route: 'go', limit, enabled: true, providerRef: 'p-' + id }))
    const groups = specs.map(({ group, limit }) => ({ id: group, route: 'go', label: group, limit }))
    const profiles = Object.fromEntries(specs.map(({ id }) => ['p-' + id, {
      api: product.api, baseURL: product.exactBases[0], apiKeyEnv: 'KEY_' + id, models: [{ id: product.supportedModelIds[0] }],
    }]))
    const registry = createChannelRegistry(() => profiles, () => endpoints)
    const lines = new Lines({
      store: { read: () => ({ revision: 1, endpoints, groups }) },
      registry,
      target: ep => ({ route: 'go', provider: ep.providerRef, model: product.supportedModelIds[0], baseURL: product.exactBases[0] }),
    })
    const rows = () => specs.map(({ id }) => ({
      ep: { id }, product, ref: 'key-' + id, key: '1:' + id, id: MODEL,
      target: { route: 'go', ref: 'p-' + id, model: product.supportedModelIds[0], baseURL: product.exactBases[0] },
    }))
    const sent = [], mode = { revoked: 401 }, holdResolvers = []
    const transport = async function* (_req, bind, admit, signal) {
      const id = bind.apiKey.slice('key-'.length)
      assert.ok(admit())
      sent.push(id)
      const m = mode[id] ?? 'ok'
      if (typeof m === 'number') throw Object.assign(Error('upstream ' + m), { status: m })
      if (m === 'hang') {
        await new Promise(resolve => {
          holdResolvers.push(resolve)
          signal.addEventListener('abort', resolve, { once: true })
        })
        if (signal.aborted) throw Object.assign(Error('aborted'), { name: 'AbortError' })
      }
      yield Buffer.from(frame({ content: 'ok' }) + frame({}, 'stop') + END)
    }
    const leases = {
      cooling: () => false,
      reserve: seat => ({
        sent: false,
        alive() { seat.alive() },
        admit() { return this.sent = seat.admit() },
        finish(outcome) { seat.finish({ state: outcome }) },
      }),
    }
    const gateway = createGatewayEngine(
      { lines, transport, resolveCredential: async ref => ({ value: ref }) },
      { renewing: () => false, candidates: rows, valid: () => true, recheck: () => true },
      leases, new AbortController().signal, () => true, () => {},
    )
    const ask = async (signal = new AbortController().signal) => {
      const turn = { requestId: 'n4-' + sent.length, deadline: Date.now() + 60_000, model: MODEL, wire: 'chat',
        affinity: { kind: 'none' }, session: { scope: 'client-n4' }, tools: [],
        messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'hi' }] }] }
      for await (const _ of gateway.engine.run(turn, signal)) { /* drain */ }
      return sent.at(-1)
    }
    const held = []
    try {
      // Initial request hits revoked account -> 401 -> soft-avoided.
      await assert.rejects(ask(), failed)
      assert.deepEqual(sent, ['revoked'])

      // Hold 2 of 3 healthy seats so 1 healthy seat (h3) remains free; fallback reopens nonCooling.
      for (const [i, id] of ['h1', 'h2'].entries()) {
        const s = lines.tryGatewaySeat({ ids: new Set([id]), sessionId: 'ephemeral-aux:gateway:' + (100 + i), deadline: Date.now() + 60_000 })
        assert.ok(s, 'held ' + id)
        held.push(s)
      }
      const wave1 = []
      for (let i = 0; i < 5; i++) wave1.push(await ask())
      assert.deepEqual(wave1, ['h3', 'h3', 'h3', 'h3', 'h3'])

      // Occupy the 3rd healthy seat too: with ALL healthy seats full, fallback uses the avoided account.
      const h3Seat = lines.tryGatewaySeat({ ids: new Set(['h3']), sessionId: 'ephemeral-aux:gateway:102', deadline: Date.now() + 60_000 })
      assert.ok(h3Seat, 'held h3')
      mode.revoked = 'hang'
      const fallbackDone = ask()
      await new Promise(r => setImmediate(r))
      assert.equal(sent.at(-1), 'revoked', 'falls back to avoided only when all healthy seats are full')

      // Free 1 healthy seat (h3) while avoided still has an in-flight fallback (weak to keepGood).
      h3Seat.finish({ state: 'unsent' })
      mode.revoked = 401
      const wave2 = []
      for (let i = 0; i < 5; i++) wave2.push(await ask())
      assert.deepEqual(wave2, ['h3', 'h3', 'h3', 'h3', 'h3'], 'never picks avoided while a healthy seat is free')

      for (const r of holdResolvers) r()
      await fallbackDone
    } finally {
      for (const r of holdResolvers) r()
      for (const s of held) s.finish({ state: 'unsent' })
      lines.dispose()
    }
  })
}

if (import.meta.main) registerResilienceRealModules((await import('node:test')).test)
