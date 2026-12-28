import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, loopback } from './loopback.ts'
import { chatTool, json, user } from './transcripts.ts'

test('Kimi replays reasoning and call arguments verbatim and rejects a mismatched same-name result', () =>
  loopback(async ({ issue, turns }) => {
    const kimi = issue('kimi-cli', 'chat')
    assert.match(kimi.guide.launch!, /KIMI_MODEL_API_KEY=/)
    const reasoning_content = 'inspect\nbranch'
    const args = '{ "path": "a" }'
    const assistant = { role: 'assistant', content: null, reasoning_content, tool_calls: [
      { id: 'call_1', type: 'function', function: { name: 'read', arguments: args } },
    ] }
    const ask = (tool_call_id: string) => kimi.post({ tools: [chatTool], messages: [
      user, assistant, { role: 'tool', name: 'read', tool_call_id, content: 'main' },
      { role: 'user', content: 'Which branch?' },
    ] })
    const bad = await json(await ask('call_2'), 400)
    assert.equal(bad.error.code, 'UNMATCHED_TOOL_RESULT')
    assert.equal(turns.length, 0)
    const result = await json(await ask('call_1'))
    assert.equal(result.choices[0].message.content, 'main')
    checkTurn(turns[0], 'kimi-cli', 'chat')
    assert.deepEqual(turns[0].messages.slice(1), [
      { role: 'assistant', blocks: [
        { kind: 'reasoning', value: reasoning_content }, { kind: 'call', id: 'call_1', name: 'read', value: args },
      ] },
      { role: 'tool', blocks: [{ kind: 'result', id: 'call_1', name: 'read', value: 'main' }] },
      { role: 'user', blocks: [{ kind: 'text', value: 'Which branch?' }] },
    ])
  }))
