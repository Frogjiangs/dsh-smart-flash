// Run with `node --test`. SF_ROOT=<repo> tests an unfixed checkout (Red -> Green).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p)
const sfRoot = process.env.SF_ROOT ? resolve(process.env.SF_ROOT) : undefined
const inRepo = !sfRoot && existsSync(join(here, 'subscription/harness/gateway-server.mjs'))
const roots = sfRoot ? [sfRoot] : inRepo ? [here]
  : [here, resolve(here, '../../repo/integrate-0618/dsh-smart-flash'), resolve(here, '../../repo/base/dsh-smart-flash')]
const locate = rel => roots.map(r => join(r, rel)).find(existsSync)
if (!inRepo) registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith('file:')) {
      const parent = resolve(fileURLToPath(context.parentURL))
      const base = roots.find(r => norm(parent).startsWith(norm(r + sep)))
      const hit = base && locate(join(dirname(relative(base, parent)), specifier))
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const load = rel => import(pathToFileURL(locate(rel)).href)
const [chat, responses, messages, gemini, { createSseParser }, { createGateway, createFullGatewayOptions }, { chatEvents }] = inRepo
  ? await Promise.all([
    import('../../../subscription/harness/openai-chat.mjs'),
    import('../../../subscription/harness/openai-responses.mjs'),
    import('../../../subscription/harness/anthropic-messages.mjs'),
    import('../../../subscription/harness/gemini-generate.mjs'),
    import('../../../subscription/harness/sse.mjs'),
    import('../../../subscription/harness/gateway-server.mjs'),
    import('../../../subscription/gateway-events.ts'),
  ])
  : await Promise.all([
    'subscription/harness/openai-chat.mjs', 'subscription/harness/openai-responses.mjs',
    'subscription/harness/anthropic-messages.mjs', 'subscription/harness/gemini-generate.mjs',
    'subscription/harness/sse.mjs', 'subscription/harness/gateway-server.mjs', 'subscription/gateway-events.ts',
  ].map(load))

const MODEL = 'deepseek-v4.1-flash-1214', WIRES = ['chat', 'responses', 'messages', 'gemini']
const sse = (delta, finish = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\r\n\r\n`
const parseSse = raw => { const p = createSseParser(); return [...p.push(raw), ...p.flush()].filter(f => !f.heartbeat) }
async function collectEvents(raw, wire = 'chat') {
  const bytes = Buffer.from(raw, 'utf8'), out = []
  async function* chunks() { for (let i = 0; i < bytes.length; i += 17) yield bytes.subarray(i, i + 17) }
  for await (const ev of chatEvents(chunks(), wire, 'req_fix')) out.push(ev)
  return out
}
function wireReq(gw, wire, tok, { tools = [], stream = true } = {}) {
  const base = { 'content-type': 'application/json' }
  if (wire === 'chat') return [gw.baseUrl + '/v1/chat/completions', { ...base, authorization: 'Bearer ' + tok },
    { model: MODEL, stream, messages: [{ role: 'user', content: 'go' }], ...(tools.length ? { tools: tools.map(t => ({ type: 'function', function: t })) } : {}) }]
  if (wire === 'responses') return [gw.baseUrl + '/v1/responses', { ...base, authorization: 'Bearer ' + tok },
    { model: MODEL, stream, input: 'go', ...(tools.length ? { tools: tools.map(t => ({ type: 'function', ...t })) } : {}) }]
  if (wire === 'messages') return [gw.baseUrl + '/v1/messages', { ...base, 'x-api-key': tok, 'anthropic-version': '2023-06-01' },
    { model: MODEL, stream, max_tokens: 1024, messages: [{ role: 'user', content: 'go' }], ...(tools.length ? { tools: tools.map(t => ({ name: t.name, input_schema: t.parameters })) } : {}) }]
  return [gw.baseUrl + `/v1beta/models/${MODEL}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
    { ...base, 'x-goog-api-key': tok }, { contents: [{ role: 'user', parts: [{ text: 'go' }] }], ...(tools.length ? { tools: [{ functionDeclarations: tools }] } : {}) }]
}

export function registerSseDrainFix(test) {
  test('P0: multi-byte UTF-8 CJK/emoji SSE drain completes without Node 24 deadlock across all 4 wires', async () => {
    const piece = '中文测试🚀一二三四五六🧪', count = 2500
    const engine = { async *run(turn) {
      yield { kind: 'start', id: turn.wire + '_drain' }
      yield { kind: 'open', index: 0, block: { kind: 'text', value: '' } }
      for (let i = 0; i < count; i++) yield { kind: 'delta', index: 0, field: 'text', data: piece }
      yield { kind: 'close', index: 0 }; yield { kind: 'finish', reason: 'stop' }
    } }
    const row = { id: MODEL, capabilities: { wires: WIRES, toolWires: WIRES, streaming: true } }
    const gw = await createGateway(engine, createFullGatewayOptions({ chat, responses, messages, gemini }, { listModels: () => [row] }))
    try {
      for (const wire of WIRES) {
        const [url, headers, body] = wireReq(gw, wire, gw.issueToken('drain-' + wire))
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
        assert.equal(res.status, 200)
        const raw = await res.text()
        assert.equal(raw.includes('\uFFFD'), false)
        const frames = parseSse(raw).map(f => (f.data === '[DONE]' ? f.data : JSON.parse(f.data)))
        const got = wire === 'chat' ? frames.filter(f => f !== '[DONE]').map(f => f.choices?.[0]?.delta?.content ?? '').join('')
          : wire === 'responses' ? frames.filter(f => f.type === 'response.output_text.delta').map(f => f.delta).join('')
          : wire === 'messages' ? frames.filter(f => f.type === 'content_block_delta').map(f => f.delta.text).join('')
          : frames.flatMap(f => f.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? '').join('')
        assert.equal(got, piece.repeat(count))
      }
    } finally { await gw.close() }
  })

  test('P1: chatEvents skips standalone empty/whitespace data: keepalives and rejects bad JSON as INVALID_UPSTREAM_STREAM', async () => {
    const ok = 'data:\r\n\r\n' + sse({ content: 'alpha' }) + 'data:\r\n\r\ndata:   \r\n\r\ndata:\r\ndata:\r\n\r\n'
      + sse({ content: '-beta' }, 'stop') + 'data: [DONE]\r\n\r\ndata:\r\n\r\n'
    const events = await collectEvents(ok, 'chat')
    assert.equal(events.filter(e => e.kind === 'delta').map(e => e.data).join(''), 'alpha-beta')
    assert.deepEqual(events.at(-1), { kind: 'finish', reason: 'stop' })
    for (const bad of ['data: {broken\r\n\r\ndata: [DONE]\r\n\r\n', sse({ content: 'x' }, 'stop') + 'data: [DONE]\r\n\r\ndata: {"late":1}\r\n\r\n']) {
      await assert.rejects(() => collectEvents(bad, 'chat'), e => e instanceof Error && e.message === 'INVALID_UPSTREAM_STREAM')
    }
  })

  test('P2: finish_reason=length truncated tool args succeed cleanly on all 4 wires without weakening normal validation', async () => {
    const mixed = sse({ tool_calls: [{ index: 0, id: 'c_ok', type: 'function', function: { name: 'fn_0', arguments: '{"ok":1}' } }] })
      + sse({ tool_calls: [{ index: 1, id: 'c_cut', type: 'function', function: { name: 'fn_0', arguments: '{"a":' } }] }, 'length') + 'data: [DONE]\r\n\r\n'
    const single = sse({ tool_calls: [{ index: 0, id: 'c_cut', type: 'function', function: { name: 'fn_0', arguments: '{"a":' } }] }, 'length') + 'data: [DONE]\r\n\r\n'
    const emptyLen = sse({ tool_calls: [{ index: 0, id: 'c_empty', type: 'function', function: { name: 'fn_0', arguments: '' } }] }, 'length') + 'data: [DONE]\r\n\r\n'
    assert.deepEqual(chat.aggregateChatCompletion(await collectEvents(single, 'chat'), { model: MODEL }).choices[0].finish_reason, 'length')
    assert.equal(chat.aggregateChatCompletion(await collectEvents(single, 'chat'), { model: MODEL }).choices[0].message.tool_calls[0].function.arguments, '{"a":')
    assert.equal(chat.aggregateChatCompletion(await collectEvents(emptyLen, 'chat'), { model: MODEL }).choices[0].message.tool_calls[0].function.arguments, '')
    const resp = responses.aggregateResponsesResponse(await collectEvents(single, 'responses'), { model: MODEL })
    assert.equal(resp.status, 'incomplete'); assert.equal(resp.incomplete_details.reason, 'max_output_tokens')
    assert.equal(resp.output[0].arguments, '{"a":')
    const msg = messages.aggregateMessagesResponse(await collectEvents(single, 'messages'), { model: MODEL })
    assert.equal(msg.stop_reason, 'max_tokens'); assert.deepEqual(msg.content[0].input, {})
    const gemSingle = gemini.aggregateGeminiResponse(await collectEvents(single, 'gemini'), { model: MODEL })
    assert.equal(gemSingle.candidates[0].finishReason, 'MAX_TOKENS'); assert.deepEqual(gemSingle.candidates[0].content.parts, [])
    const gemMixed = gemini.aggregateGeminiResponse(await collectEvents(mixed, 'gemini'), { model: MODEL })
    assert.equal(gemMixed.candidates[0].finishReason, 'MAX_TOKENS')
    assert.deepEqual(gemMixed.candidates[0].content.parts, [{ functionCall: { id: 'c_ok', name: 'fn_0', args: { ok: 1 } } }])

    // Normal finish reasons and explicit close MUST still reject invalid JSON with INVALID_TOOL_ARGUMENTS / INVALID_UPSTREAM_STREAM.
    for (const badReason of ['tool_calls', 'stop', 'content_filter']) {
      await assert.rejects(() => collectEvents(sse({ tool_calls: [{ index: 0, id: 'c_bad', type: 'function', function: { name: 'fn_0', arguments: '{"a":' } }] }, badReason) + 'data: [DONE]\r\n\r\n', 'chat'),
        e => e instanceof Error && e.message === 'INVALID_UPSTREAM_STREAM')
    }
    const openBad = { kind: 'open', index: 0, block: { kind: 'call', id: 'c_bad', name: 'fn_0', value: '{"a":' } }
    for (const agg of [chat.aggregateChatCompletion, responses.aggregateResponsesResponse, messages.aggregateMessagesResponse, gemini.aggregateGeminiResponse]) {
      for (const end of [{ kind: 'finish', reason: 'tool' }, { kind: 'finish', reason: 'stop' }, { kind: 'close', index: 0 }]) {
        assert.throws(() => agg([openBad, end], { model: MODEL }), { code: 'INVALID_TOOL_ARGUMENTS', status: 502 })
      }
    }

    // End-to-end live loopback check on all 4 wires (streaming SSE + non-streaming JSON).
    const tools = [{ name: 'fn_0', parameters: { type: 'object' } }]
    const engine = { async *run(turn) { for (const ev of await collectEvents(single, turn.wire)) yield ev } }
    const row = { id: MODEL, capabilities: { wires: WIRES, toolWires: WIRES, streaming: true } }
    const gw = await createGateway(engine, createFullGatewayOptions({ chat, responses, messages, gemini }, { listModels: () => [row] }))
    try {
      for (const wire of WIRES) for (const stream of [true, false]) {
        const [url, headers, body] = wireReq(gw, wire, gw.issueToken(`p2-${wire}-${stream}`), { tools, stream })
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })
        const raw = await res.text()
        assert.equal(res.status, 200, `${wire} stream=${stream}: ${raw}`)
        assert.equal(raw.includes('INVALID_TOOL_ARGUMENTS'), false)
      }
    } finally { await gw.close() }
  })
}

if (import.meta.main) registerSseDrainFix((await import('node:test')).test)
