import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, descriptor, loopback } from './loopback.ts'
import { json, prompt, textReply } from './transcripts.ts'

const spec = {
  name: 'branch_info', strict: true, schema: {
    type: 'object', additionalProperties: false, required: ['repo'],
    properties: { repo: {
      type: 'object', additionalProperties: false, required: ['branches'],
      properties: { branches: { type: 'array', items: { type: 'string' } } },
    } },
  },
}
const input = { ...prompt.chat, response_format: { type: 'json_schema', json_schema: spec } }

test('Continue preserves the strict nested schema and returns parseable JSON', () =>
  loopback(async ({ issue, engine, sends }) => {
    const cli = issue('continue', 'chat')
    assert.match(cli.guide.snippet, /useResponsesApi: false/)
    engine.reply = () => textReply('{"repo":{"branches":["main"]}}')
    const result = await json(await cli.post(input))
    assert.deepEqual(JSON.parse(result.choices[0].message.content), { repo: { branches: ['main'] } })
    checkTurn(sends[0], 'continue', 'chat')
    assert.deepEqual(sends[0].controls?.responseFormat, { type: 'json_schema', ...spec })
  }))

test('Continue rejects unsupported JSON schema or strict mode before admission', () =>
  loopback(async ({ issue, turns, sends, pool }) => {
    for (const [formats, code] of [
      [[], 'UNSUPPORTED_RESPONSE_FORMAT'], [['json_schema'], 'UNSUPPORTED_STRICT_SCHEMA'],
    ] as const) {
      const policy = { chat: { responseFormats: formats } }
      const cli = issue('continue', 'chat', { models: [{ ...descriptor('chat'), policy }] })
      assert.equal((await json(await cli.post(input), 400)).error.code, code)
    }
    assert.equal(turns.length, 0)
    assert.equal(sends.length, 0)
    assert.equal(pool.getUsageTotals().count, 0)
  }))
