import assert from 'node:assert/strict'
import { toResponsesUsage, createResponsesStreamEncoder, aggregateResponsesResponse } from '../../../subscription/harness/openai-responses.mjs'
import { createSseParser } from '../../../subscription/harness/sse.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'

const MODEL = 'deepseek-v4.1-flash-1214'
const parseSse = raw => { const p = createSseParser(); return [...p.push(raw), ...p.flush()].map(f => JSON.parse(f.data)) }
const fullUsage = (inp, cached, out, reason) => ({
  input_tokens: inp, input_tokens_details: { cached_tokens: cached },
  output_tokens: out, output_tokens_details: { reasoning_tokens: reason }, total_tokens: inp + out,
})
function checkKotlinResponse(resp, status, model = MODEL) {
  assert.ok(typeof resp.id === 'string' && resp.id.length > 0 && resp.object === 'response' && typeof resp.created_at === 'number')
  assert.equal(resp.status, status); assert.equal(resp.model, model); assert.ok(Array.isArray(resp.output))
  assert.deepEqual(resp.tools, [])
}
function checkRustUsage(usage, expected) {
  assert.ok(usage && Number.isInteger(usage.input_tokens) && Number.isInteger(usage.output_tokens) && Number.isInteger(usage.total_tokens))
  assert.ok(Number.isInteger(usage.input_tokens_details?.cached_tokens) && Number.isInteger(usage.output_tokens_details?.reasoning_tokens))
  assert.deepEqual(usage, expected)
}

export function registerResponsesUsageDetails(test) {
  test('toResponsesUsage always emits required input/output details without synthesizing absent totals', () => {
    assert.equal(toResponsesUsage(undefined), null); assert.equal(toResponsesUsage(null), null); assert.equal(toResponsesUsage({}), null)
    checkRustUsage(toResponsesUsage({ input: 24, output: 12 }), fullUsage(24, 0, 12, 0))
    checkRustUsage(toResponsesUsage({ input: 30, cacheRead: 10, output: 12, reasoning: 4 }), fullUsage(40, 10, 12, 4))
    checkRustUsage(toResponsesUsage({ input: 0, output: 0 }), fullUsage(0, 0, 0, 0))
    checkRustUsage(toResponsesUsage({ input: 7, cacheRead: null, output: 3, reasoning: NaN }), fullUsage(7, 0, 3, 0))
    assert.deepEqual(toResponsesUsage({ input: 9 }), { input_tokens: 9, input_tokens_details: { cached_tokens: 0 } })
    assert.deepEqual(toResponsesUsage({ output: 5 }), { output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 } })
    assert.deepEqual(toResponsesUsage({ cacheRead: 40, output: 3 }), {
      input_tokens_details: { cached_tokens: 40 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 },
    })
  })

  test('streaming completed/incomplete and non-streaming responses satisfy Rust ResponseUsage and Kotlin tools: []', () => {
    const cases = [
      [{ input: 24, output: 12 }, fullUsage(24, 0, 12, 0)],
      [{ input: 30, cacheRead: 10, output: 12, reasoning: 4 }, fullUsage(40, 10, 12, 4)],
    ]
    for (const [usage, expected] of cases) {
      for (const [reason, status, incReason] of [['stop', 'completed', null], ['length', 'incomplete', 'max_output_tokens'], ['filter', 'incomplete', 'content_filter']]) {
        const events = [
          { kind: 'start', id: 'resp_' + reason }, { kind: 'open', index: 0, block: { kind: 'text', value: 'ok' } },
          { kind: 'close', index: 0 }, { kind: 'usage', usage }, { kind: 'finish', reason },
        ]
        const enc = createResponsesStreamEncoder({ model: MODEL, createdAt: 1700000000 })
        const frames = parseSse(events.flatMap(e => enc.push(e)).join(''))
        const created = frames.find(f => f.type === 'response.created')
        const inProg = frames.find(f => f.type === 'response.in_progress')
        const done = frames.find(f => f.type === (incReason ? 'response.incomplete' : 'response.completed'))
        checkKotlinResponse(created.response, 'in_progress'); checkKotlinResponse(inProg.response, 'in_progress')
        assert.equal(created.response.usage, null); assert.equal(inProg.response.usage, null)
        assert.notEqual(created.response.tools, done.response.tools)
        checkKotlinResponse(done.response, status); checkRustUsage(done.response.usage, expected)
        if (incReason) assert.deepEqual(done.response.incomplete_details, { reason: incReason })
        assert.deepEqual(aggregateResponsesResponse(events, { model: MODEL, createdAt: 1700000000 }), done.response)
      }
    }
  })

  test('live loopback /v1/responses emits strict usage details and tools: [] for SSE and JSON', async () => {
    const runs = [
      [{ input: 10, output: 5 }, 'stop', 'completed', fullUsage(10, 0, 5, 0)],
      [{ input: 10, cacheRead: 6, output: 5, reasoning: 2 }, 'length', 'incomplete', fullUsage(16, 6, 5, 2)],
    ]
    let idx = 0
    const engine = { async *run() {
      const [usage, reason] = runs[idx]
      yield { kind: 'start', id: 'resp_gw_' + idx }; yield { kind: 'open', index: 0, block: { kind: 'text', value: 'OK' } }
      yield { kind: 'close', index: 0 }; yield { kind: 'usage', usage }; yield { kind: 'finish', reason }
    } }
    const gw = await createGateway(engine, createFullGatewayOptions({ listModels: () => [{ id: MODEL }] }))
    try {
      const tok = gw.issueToken('forgecode')
      const post = stream => fetch(gw.baseUrl + '/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
        body: JSON.stringify({ model: MODEL, input: 'hi', stream }),
      })
      for (idx = 0; idx < runs.length; idx++) {
        const [, , status, expected] = runs[idx]
        const sseRes = await post(true)
        assert.equal(sseRes.status, 200)
        for (const f of parseSse(await sseRes.text()).filter(x => x.response)) {
          const term = f.type === 'response.completed' || f.type === 'response.incomplete'
          checkKotlinResponse(f.response, term ? status : 'in_progress')
          if (term) checkRustUsage(f.response.usage, expected); else assert.equal(f.response.usage, null)
        }
        const jsonRes = await post(false)
        assert.equal(jsonRes.status, 200)
        const body = await jsonRes.json()
        checkKotlinResponse(body, status)
        checkRustUsage(body.usage, expected)
      }
    } finally { await gw.close() }
  })
}
