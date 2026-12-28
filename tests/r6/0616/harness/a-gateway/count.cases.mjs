import assert from 'node:assert/strict'
import { request } from 'node:http'
import { launch, model, echo } from '../../../0615/t3-harness/gateway-fixtures.mjs'
import { estimateTextTokens } from '../../../../../subscription/estimate-text.mjs'
import { estimateMessagesTokens } from '../../../../../subscription/harness/token-count.mjs'

const endpoint = '/v1/messages/count_tokens'
const prompt = { role: 'user', content: 'abcd' }
const body = { model, messages: [prompt] }
const image = data => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } })
const count = async (send, input) => {
  const res = await send(endpoint, input)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-smart-flash-token-count'), 'estimate-v1')
  const value = await res.json()
  assert.deepEqual(Object.keys(value), ['input_tokens'])
  assert.ok(Number.isSafeInteger(value.input_tokens))
  return value.input_tokens
}

export function registerCount(test) {
  test('estimate-v1 keeps routing sampling and rounding, counts actual input and ignores output budgets', async t => {
    const { send, calls, scopes } = await launch(t, echo, { mode: 'text-only' })
    assert.equal(estimateTextTokens(''), 0)
    assert.equal(estimateTextTokens('a界'.repeat(512)), 256)
    assert.equal(estimateMessagesTokens({ messages: [] }), 1)
    assert.equal(await count(send, body), 9)
    assert.equal(await count(send, { ...body, system: 'abc' }), 18)
    assert.equal(await count(send, { ...body, system: [{ type: 'text', text: 'abc', cache_control: { type: 'ephemeral' } }],
      max_tokens: 10000, metadata: { user_id: 'private'.repeat(300) } }), 18)
    assert.equal(await count(send, { ...body, messages: [{ ...prompt, content: '天地玄黄' }] }), 12)
    assert.equal(await count(send, { ...body, max_tokens: 1 }), 9)
    assert.deepEqual(scopes, Array(5).fill('alpha'))
    assert.equal(calls.length, 0)
  })

  test('custom schema and structured results count once with stable sorted keys and bounded nesting', async t => {
    const { send, calls } = await launch(t)
    const schema = { type: 'object', properties: { city: { type: 'string' } } }
    const tool = { name: 'lookup', description: 'test', input_schema: schema }
    const input = { ...body, tools: [tool] }
    const initial = await count(send, input)
    assert.equal(initial, 9 + 4 + 2 + 1 + estimateTextTokens(JSON.stringify(schema)))
    assert.equal(await count(send, input), initial)
    assert.ok(await count(send, { ...body, tools: [{ ...tool, input_schema: { ...schema, description: 'more'.repeat(80) } }] }) > initial)
    const decoded = { messages: [], tools: [{ ...tool, parameters: schema }] }
    assert.equal(estimateMessagesTokens(decoded), initial - 9)
    const value = { z: 'a界'.repeat(700), a: ['1', '2', { field: 'test' }] }
    const result = obj => ({ messages: [{ role: 'tool', blocks: [{ kind: 'result', id: 'call', value: obj }] }] })
    const sorted = { a: value.a, z: value.z }
    assert.equal(estimateMessagesTokens(result(value)), 9 + estimateTextTokens(JSON.stringify(sorted)))
    assert.equal(estimateMessagesTokens(result(value)), estimateMessagesTokens(result(sorted)))
    let deep = {}
    for (let i = 0; i < 70; ++i) deep = { inner: deep }
    assert.throws(() => estimateMessagesTokens(result(deep)))
    assert.equal(calls.length, 0)
  })

  test('tool continuation counts visible thinking, arguments and results, excluding signatures and completed thinking', async t => {
    const { send, calls } = await launch(t)
    const exchange = (thinking, signature, content, input = {}) => [prompt, { role: 'assistant', content: [
      { type: 'thinking', thinking, signature }, { type: 'redacted_thinking', data: signature },
      { type: 'tool_use', id: 'id', name: 'get', input },
    ] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'id', content }] }]
    const read = (...args) => count(send, { model, messages: exchange(...args) })
    const base = await read('abcd', 'sig', 'abcd')
    assert.equal(base, 9 + 4 + 5 + 7 + 4 + 6)
    assert.equal(await read('abcd', 'sig'.repeat(500), 'abcd'), base)
    assert.equal(await read('abcd'.repeat(20), 'sig', 'abcd'), base + 19)
    assert.equal(await read('abcd', 'sig', 'abcd'.repeat(20)), base + 19)
    assert.ok(await read('abcd', 'sig', 'abcd', { param: 'more'.repeat(70) }) > base)
    const completed = thinking => count(send, { model, messages: [
      ...exchange(thinking, 'sig', 'abcd'), { role: 'assistant', content: 'done' }, prompt,
    ] })
    assert.equal(await completed('abcd'), await completed('abcd'.repeat(40)))
    const withImage = await read('abcd', 'sig', [{ type: 'text', text: 'abcd' }, image('YQ==')])
    assert.equal(withImage, base + 1024)
    assert.equal(await read('abcd', 'sig', [{ type: 'text', text: 'abcd' }, image('YWJj'.repeat(1000))]), withImage)
    assert.equal(await count(send, { model, messages: [{ role: 'user', content: [image('YQ==')] }] }), 1032)
    assert.equal(calls.length, 0)
  })

  test('count rejects malformed, streaming, reserved, denied and unsupported inputs without engine work', async t => {
    const { send, raw, calls } = await launch(t)
    for (const input of [null, [], {}, { ...body, messages: [] }, { ...body, max_tokens: 0 }, { ...body, stream: true },
      { ...body, stream: 'false' }, { ...body, system: 5 }, { ...body, credentials: 'private' },
      { ...body, tools: [{ name: 'x', input_schema: [] }] },
      { model, messages: [{ role: 'user', content: [{ type: 'document', source: 'private' }] }] },
      { model, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'unmatched' }] }] }]) {
      const res = await send(endpoint, input)
      assert.equal(res.status, 400)
      const error = await res.json()
      assert.equal(error.type, 'error')
      assert.doesNotMatch(JSON.stringify(error), /private|unmatched/)
    }
    assert.equal((await send(endpoint, { ...body, model: 'denied' })).status, 403)
    const invalid = Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xff]), Buffer.from('"}')])
    assert.equal((await raw(endpoint, {}, invalid)).status, 400)
    assert.equal(calls.length, 0)
  })

  test('count honors declared and actual byte limits, fatal UTF-8 and trailer loop detection', async t => {
    const { gateway, token, raw, calls } = await launch(t, echo, { maxBodyBytes: 128 })
    assert.equal((await raw(endpoint, { 'content-length': 129, expect: '100-continue' })).status, 413)
    assert.equal((await raw(endpoint, { 'transfer-encoding': 'chunked' }, 'a'.repeat(129))).status, 413)
    const status = await new Promise((resolve, reject) => {
      const req = request(gateway.baseUrl + endpoint, { method: 'POST', agent: false,
        headers: { 'x-api-key': token, 'transfer-encoding': 'chunked', trailer: 'X-Smart-Flash-Hop' } }, res => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.write(JSON.stringify(body))
      req.addTrailers({ 'X-Smart-Flash-Hop': '1' })
      req.end()
    })
    assert.equal(status, 409)
    assert.equal(calls.length, 0)
  })
}
