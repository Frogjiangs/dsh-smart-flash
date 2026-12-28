import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, descriptor, loopback } from './loopback.ts'
import { json, model, prompt } from './transcripts.ts'

test('Copilot BYOK Chat sees exactly the authorized capabilities, including policy downgrades', () =>
  loopback(async ({ issue, sends }) => {
    const source = descriptor('chat')
    for (const enabled of [true, false]) {
      const row = enabled ? source : { ...source, policy: {}, capabilities: { ...source.capabilities, toolWires: [] } }
      const cli = issue('copilot-byok', 'chat', { models: [row] })
      const [config] = JSON.parse(cli.guide.snippet)
      assert.equal(config.apiType, 'chat-completions')
      assert.equal(config.models[0].url, cli.endpoint)
      const expected = {
        id: model, object: 'model', created: 1700000000, owned_by: 'smart-flash',
        context_window: 128000, max_output_tokens: 8192,
        capabilities: {
          wires: ['chat'], toolWires: enabled ? ['chat'] : [], streaming: true, reasoning: enabled,
          json_object: enabled, json_schema: enabled, parallel_tool_calls: enabled,
        },
      }
      const catalog = await json(await cli.get())
      assert.deepEqual(catalog.data, [expected])
      assert.deepEqual(await json(await cli.get('/v1/models/' + model)), expected)
      const reply = await json(await cli.post(prompt.chat))
      assert.equal(reply.choices[0].message.content, 'main')
      checkTurn(sends.at(-1)!, 'copilot-byok', 'chat')
    }
    assert.equal(sends.length, 2)
  }))
