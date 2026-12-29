import assert from 'node:assert/strict'
import { createServer, setGlobalProxyFromEnv } from 'node:http'
import { runStatus } from '../../../scripts/cli/status-cmd.mjs'
import { GATEWAY_HINT_CODES, enrichGatewayErrorPayload, formatGatewayErrorHint } from '../../../subscription/harness/error-hints.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'
import * as gemini from '../../../subscription/harness/gemini-generate.mjs'
import { listHarnesses, takesOutputLimit } from '../../../subscription/harness/templates/index.mjs'
import { afterTest } from './cleanup.mjs'

const CODES = ['INVALID_MAX_TOKENS', 'INVALID_THINKING_BUDGET', 'UNSUPPORTED_BETA', 'UNAUTHORIZED', 'INVALID_HOST', 'MODEL_NOT_ALLOWED',
  'NO_SUBSCRIPTION_ROUTE', 'UPSTREAM_UNAVAILABLE', 'OWNER_LOCKED', 'RATE_LIMITED', 'REQUEST_TOO_LARGE']
const CJK = /[\u2e80-\u9fff\uff00-\uffef]/, TOKEN = /[A-Za-z0-9_-]{43}/
const FLASH = 'deepseek-v4.1-flash-1214', FLAGS = ['--max-output-tokens 8192', '--write']
const states = result => Object.fromEntries(result.checks.map(({ id, state, code }) => [id, state === 'pass' ? 'pass' : state + ' ' + code]))
const PASSED = { listener: 'pass', auth: 'pass', models: 'pass' }

/** A real gateway. Any engine run is counted, because each one would be a paid call. */
async function open(t, rows, options) {
  const paths = [], seen = { inferCalls: 0, paths }
  const engine = { async * run() { seen.inferCalls++; yield { kind: 'finish', reason: 'stop' } } }
  const codecs = { ...createFullGatewayOptions().codecs, gemini }
  const gateway = await createGateway(engine, createFullGatewayOptions(codecs, { listModels: () => rows, ...options }))
  afterTest(t, () => gateway.close())
  const token = gateway.issueToken('alpha')
  const fetchImpl = (url, init) => { paths.push(init.method + ' ' + new URL(url).pathname); return fetch(url, init) }
  return { gateway, port: gateway.port, token, seen, fetchImpl }
}
async function listen(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  afterTest(t, () => { server.close(); server.closeAllConnections() })
  return server.address().port
}
/** Runs once as JSON and once as text. Both must describe the same checks, and neither may hold a token. */
async function both(options, secrets = []) {
  const data = await runStatus({ ...options, json: true }), shown = await runStatus(options), { text, ...rest } = shown
  assert.deepEqual(rest, data)
  assert.equal('text' in data, false)
  assert.deepEqual(JSON.parse(JSON.stringify(data)), data)
  for (const secret of [options.token, ...secrets]) if (secret) assert.equal(JSON.stringify([shown, data]).includes(secret), false)
  assert.doesNotMatch(JSON.stringify([shown, data]), TOKEN)
  if (options.lang !== 'zh') assert.doesNotMatch(text, CJK)
  return { ...data, text }
}

export function registerGatewayUxDiag(test) {
  test('every code has an English and a Chinese hint', () => {
    assert.deepEqual([...GATEWAY_HINT_CODES].sort(), [...CODES].sort())
    for (const code of [...CODES, 'UNKNOWN']) for (const extra of [{}, { cap: 8192, client: 'droid', model: FLASH, port: 19000, tokenEnv: 'GATEWAY_KEY' }]) {
      const en = formatGatewayErrorHint(code, extra), zh = formatGatewayErrorHint(code, { ...extra, lang: 'zh' })
      assert.deepEqual([en.code, zh.code], [code, code])
      assert.doesNotMatch(en.hint + en.command, CJK)
      assert.match(zh.hint, CJK)
      assert.equal(zh.command, en.command)
      for (const { hint, command = '' } of [en, zh]) {
        assert.doesNotMatch(hint, /[{}]|undefined/)
        assert.match(command, /^$|^smart-flash (?:init|doctor|status)\b/)
      }
      assert.ok(Object.isFrozen(en))
      assert.deepEqual(formatGatewayErrorHint(code, extra), en)
    }
  })

  test('the output limit command appears only for clients that accept it', () => {
    const command = context => formatGatewayErrorHint('INVALID_MAX_TOKENS', context).command
    assert.equal(command({ cap: 8192 }), ['smart-flash init <client>', ...FLAGS].join(' '))
    assert.equal(command({ client: 'droid' }), 'smart-flash status')
    for (const cap of [0, -1, 1.5, NaN, Infinity, '8192']) assert.equal(command({ cap }), 'smart-flash status')
    for (const { id, wires } of listHarnesses({ lang: 'en' })) {
      const wire = wires.find(w => takesOutputLimit(id, w))
      const extra = wire && !takesOutputLimit(id, wires[0]) ? ['--wire ' + wire] : []
      const flags = ['copilot-cli', 'claude-code', 'openclaude'].includes(id) ? FLAGS.filter(flag => flag !== '--write') : FLAGS
      assert.equal(command({ cap: 8192, client: id }), ['smart-flash init ' + id, ...(wire ? [...flags, ...extra] : [])].join(' '))
    }
    for (const lang of ['en', 'zh']) {
      for (const code of ['INVALID_MAX_TOKENS', 'INVALID_THINKING_BUDGET']) assert.match(formatGatewayErrorHint(code, { cap: 8192, lang }).hint, /8192/)
    }
    const known = { client: 'claude-code', model: FLASH, port: 19000, tokenEnv: 'GATEWAY_KEY' }
    for (const code of ['UNAUTHORIZED', 'INVALID_HOST']) assert.equal(formatGatewayErrorHint(code, known).command,
      'smart-flash doctor claude-code --model ' + FLASH + ' --port 19000 --token-env GATEWAY_KEY')
    assert.equal(formatGatewayErrorHint('UNAUTHORIZED').command, 'smart-flash doctor')
  })

  test('hints never repeat a token, key, prompt or shell text', () => {
    const token = 'aB3_'.repeat(10) + 'xyz'
    for (const bad of [token, 'sk-live-abc', 'sk_live_abc', 'Bearer ' + token, 'x; rm -rf ~', '$(id)', 'a\nb', '<b>', 'my secret prompt']) {
      const context = { client: bad, model: bad, tokenEnv: bad, cap: bad, port: bad, lang: bad }
      const error = { code: bad, message: bad, param: bad, status: bad, cap: bad, type: bad }
      for (const code of [...CODES, bad]) {
        for (const result of [formatGatewayErrorHint(code, context), enrichGatewayErrorPayload({ ...error, code }, context),
          enrichGatewayErrorPayload({ error: { ...error, code } }, context), enrichGatewayErrorPayload(Object.assign(Error(bad), { code }), context)]) {
          assert.equal(JSON.stringify(result).includes(JSON.stringify(bad).slice(1, -1)), false)
        }
      }
    }
    for (const value of [undefined, null, 'text', 42, [], {}, { error: null }]) {
      assert.equal(formatGatewayErrorHint(value, value).code, 'UNKNOWN')
      assert.equal(enrichGatewayErrorPayload(value, value).code, 'UNKNOWN')
    }
    assert.equal(formatGatewayErrorHint('constructor').code, 'UNKNOWN')
  })

  test('real gateway replies on every protocol lead to the right hint', async t => {
    const rows = [{ id: 'flash', maxOutputTokens: 8192, capabilities: { wires: ['chat', 'responses', 'messages', 'gemini'] } }]
    const { port, token, seen } = await open(t, rows, { maxBodyBytes: 2000, allows: (client, id) => id === 'granted' })
    const post = async (path, body, headers = { authorization: 'Bearer ' + token }) => {
      const reply = await fetch('http://127.0.0.1:' + port + path, { method: 'POST', headers, body: JSON.stringify(body) })
      const { status, code } = enrichGatewayErrorPayload(await reply.json(), { status: reply.status })
      return [status, code]
    }
    const messages = [{ role: 'user', content: 'hi' }], ask = { model: 'flash', messages, max_tokens: 4096 }
    const contents = [{ role: 'user', parts: [{ text: 'hi' }] }], google = '/v1beta/models/flash:generateContent'
    for (const path of ['/v1/chat/completions', '/v1/messages']) {
      assert.deepEqual(await post(path, { ...ask, max_tokens: 9000 }), [400, 'INVALID_MAX_TOKENS'])
      assert.deepEqual(await post(path, { ...ask, model: 'other' }), [403, 'MODEL_NOT_ALLOWED'])
      assert.deepEqual(await post(path, { ...ask, model: 'granted' }), [503, 'NO_SUBSCRIPTION_ROUTE'])
      assert.deepEqual(await post(path, ask, {}), [401, 'UNAUTHORIZED'])
      assert.deepEqual(await post(path, { ...ask, messages: [{ role: 'user', content: 'x'.repeat(3000) }] }), [413, 'REQUEST_TOO_LARGE'])
    }
    assert.deepEqual(await post('/v1/messages', { ...ask, thinking: { type: 'enabled', budget_tokens: 1 } }), [400, 'INVALID_THINKING_BUDGET'])
    assert.deepEqual(await post('/v1/messages', { ...ask, betas: ['new-beta'] }), [400, 'UNSUPPORTED_BETA'])
    assert.deepEqual(await post('/v1/responses', { model: 'flash', input: 'hi', max_output_tokens: 9000 }), [400, 'INVALID_MAX_TOKENS'])
    assert.deepEqual(await post(google, { contents, generationConfig: { maxOutputTokens: 9000 } }), [400, 'INVALID_MAX_TOKENS'])
    assert.deepEqual(await post(google, { contents }, {}), [401, 'UNAUTHORIZED'])
    assert.equal(seen.inferCalls, 0)
    for (const [status, code] of [[429, 'RATE_LIMITED'], [502, 'UPSTREAM_UNAVAILABLE'], [503, 'UPSTREAM_UNAVAILABLE']]) {
      assert.equal(enrichGatewayErrorPayload({ error: { code: 'upstream_error' } }, { status }).code, code)
    }
    const { command } = enrichGatewayErrorPayload({ error: { code: 'INVALID_MAX_TOKENS', max_output_tokens: 8192 } }, { client: 'droid' })
    assert.equal(command, ['smart-flash init droid', ...FLAGS].join(' '))
  })

  test('status lists the exact models and never calls one', async t => {
    const rows = [{ id: FLASH, contextWindow: 128000, maxOutputTokens: 8192, capabilities: { wires: ['chat', 'messages'] } }, 'plain/model']
    const { seen, gateway, ...input } = await open(t, rows)
    const list = 'GET /v1/models'
    const plain = await both(input)
    assert.deepEqual(states(plain), PASSED)
    assert.deepEqual(plain.models, [{ id: FLASH, wires: ['chat', 'messages'], contextWindow: 128000, maxOutputTokens: 8192 }, { id: 'plain/model' }])
    assert.deepEqual([plain.ok, 'error' in plain, plain.baseUrl, seen.paths], [true, false, gateway.baseUrl, Array(4).fill(list)])
    for (const lang of ['en', 'zh']) for (const fetchImpl of [input.fetchImpl, undefined]) {
      const deep = await both({ ...input, fetchImpl, lang, probeWires: true })
      assert.deepEqual(states(deep), { ...PASSED, 'count-tokens': 'pass', 'x-api-key': 'pass', 'wrong-token': 'pass' })
      for (const part of [FLASH, '8192', lang === 'zh' ? '没有调用模型' : 'No model was called']) assert.ok(deep.text.includes(part))
    }
    assert.deepEqual([...new Set(seen.paths)], [list, 'POST /v1/messages/count_tokens'])
    assert.equal(seen.inferCalls, 0)
  })

  test('status skips token counting for a token without Messages and explains an empty list', async t => {
    const chat = await open(t, [{ id: 'chat-only', capabilities: { wires: ['chat'] } }])
    const { ok, checks } = await both({ ...chat, probeWires: true })
    assert.deepEqual([ok, checks[3].state, checks[3].code], [true, 'skip', 'WIRE_NOT_COVERED'])
    const empty = await both({ ...await open(t, []), probeWires: true })
    assert.deepEqual([empty.ok, empty.error, states(empty)], [false, 'NO_MODELS', { ...PASSED, models: 'fail NO_MODELS' }])
    assert.equal(empty.checks[2].command, undefined)
  })

  test('status explains a missing, malformed or refused token', async t => {
    const { port, token, seen, gateway } = await open(t, ['flash'])
    gateway.revokeToken('alpha')
    for (const [value, code] of [[undefined, 'TOKEN_MISSING'], ['', 'TOKEN_MISSING'], ['sk-other-service-key', 'TOKEN_INVALID'], [token + '\n', 'TOKEN_INVALID'],
      [token, 'UNAUTHORIZED']]) for (const lang of ['en', 'zh']) {
      const result = await both({ port, token: value, lang, probeWires: true, tokenEnvVar: 'GATEWAY_KEY' }, [token])
      assert.deepEqual([result.ok, result.error, states(result)], [false, code, { listener: 'pass', auth: 'fail ' + code }])
      assert.match(result.checks[1].action, /GATEWAY_KEY/)
      assert.equal(result.checks[1].command, 'smart-flash doctor --port ' + port + ' --token-env GATEWAY_KEY')
    }
    assert.equal(seen.inferCalls, 0)
  })

  test('status stays on 127.0.0.1 and keeps the token from other programs', async t => {
    const token = 'T'.repeat(43), heard = []
    const fetchImpl = () => assert.fail('no request may leave')
    for (const host of ['localhost', '0.0.0.0', '192.168.1.2', 'example.com', '127.0.0.1.example.com', '::1', '']) {
      const { error, baseUrl } = await both({ port: 18432, token, host, fetchImpl })
      assert.deepEqual([error, baseUrl], ['INVALID_HOST', 'http://127.0.0.1:18432'])
    }
    for (const port of [undefined, 0, 65536, 1.5, '18432']) await assert.rejects(runStatus({ port, token, fetchImpl }), RangeError)
    const replies = [[200, '{"object":"list","data":[]}'], [401, '<html>'], [302, ''], [401, '{"error":{"code":"' + token + '"}}']]
    for (const [status, body] of replies) for (const custom of [undefined, fetch]) {
      const port = await listen(t, (req, res) => { heard.push(req.rawHeaders.join()); res.writeHead(status, { location: '/v1/other' }).end(body) })
      assert.equal((await both({ port, token, fetchImpl: custom })).error, 'WRONG_SERVICE')
    }
    assert.equal(heard.join().includes(token), false)
    const { port, token: real } = await open(t, ['flash']), proxy = await listen(t, () => heard.push('proxy'))
    const restore = setGlobalProxyFromEnv({ http_proxy: 'http://127.0.0.1:' + proxy })
    try { assert.equal((await both({ port, token: real, probeWires: true })).ok, true) } finally { restore() }
    assert.equal(heard.includes('proxy'), false)
    const echo = await listen(t, (req, res) => req.headers.authorization ? res.end(JSON.stringify({ object: 'list', data: [{ id: 'a' + token }] }))
      : res.writeHead(401).end('{"error":{"code":"UNAUTHORIZED"}}'))
    assert.deepEqual(states(await both({ port: echo, token })), { ...PASSED, models: 'fail WRONG_SERVICE' })
  })

  test('status explains a gateway that is off or does not answer', async t => {
    const token = 'T'.repeat(43), { port, gateway } = await open(t, ['flash'])
    await gateway.close()
    for (const lang of ['en', 'zh']) for (const fetchImpl of [undefined, fetch]) {
      const { error, checks } = await both({ port, token, lang, fetchImpl, probeWires: true })
      assert.deepEqual([error, checks.length], ['GATEWAY_OFF', 1])
      assert.ok(checks[0].action.includes('127.0.0.1:' + port) && checks[0].action.includes(lang === 'zh' ? '开启本机网关' : 'Turn on the local gateway'))
    }
    const quiet = await listen(t, () => {})
    const waits = [undefined, fetch].map(fetchImpl => runStatus({ port: quiet, token, fetchImpl }))
    for (const { error } of await Promise.all(waits)) assert.equal(error, 'GATEWAY_TIMEOUT')
    const leaky = async () => { throw new TypeError('Bearer ' + token + ' is an invalid header value.') }
    assert.equal((await both({ port, token, fetchImpl: leaky })).error, 'WRONG_SERVICE')
  })
}
