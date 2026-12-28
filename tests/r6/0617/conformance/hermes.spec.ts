import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, descriptor, loopback } from './loopback.ts'
import { calls, stream } from './sse.ts'
import { chatTool, fn, json, prompt, textReply, toolReply, user } from './transcripts.ts'

test('Hermes Chat reassembles arguments and carries the tool result and unsigned reasoning', () =>
  loopback(async ({ issue, engine, sends }) => {
    const hermes = issue('hermes', 'chat')
    assert.match(hermes.guide.snippet, /transport: "chat_completions"/)
    assert.match(hermes.guide.snippet, /key_env: "SMART_FLASH_TOKEN"/)
    engine.reply = () => [
      { kind: 'open', index: 0, block: { kind: 'reasoning', value: 'read first' } },
      { kind: 'close', index: 0 },
      { kind: 'open', index: 1, block: { kind: 'reasoning', value: 'private thought' } },
      { kind: 'delta', index: 1, field: 'signature', data: 'private signature' },
      { kind: 'close', index: 1 },
      ...toolReply(),
    ]
    const body = { ...prompt.chat, tools: [chatTool], stream: true }
    const chunks = await stream(await hermes.post(body), '[DONE]')
    checkTurn(sends[0], 'hermes', 'chat')
    assert.deepEqual(sends[0].tools, [{ type: 'function', ...fn }])
    assert.deepEqual(sends[0].messages, [{ role: 'user', blocks: [{ kind: 'text', value: user.content }] }])
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls')
    const thought = chunks.map(c => c.choices[0].delta.reasoning_content).join('')
    assert.equal(thought, 'read first')
    assert.doesNotMatch(JSON.stringify(chunks), /private|"reasoning":/)
    const parsed = calls(chunks, 'chat')
    assert.deepEqual(parsed, [{ id: 'call_a', name: 'read', input: { path: 'a' } }])
    const [{ id, name, input }] = parsed
    const tool_calls = [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }]
    engine.reply = () => textReply()
    const result = await json(await hermes.post({ tools: [chatTool], messages: [
      user, { role: 'assistant', content: null, reasoning_content: thought, tool_calls },
      { role: 'tool', tool_call_id: id, content: 'main' },
    ] }))
    assert.equal(result.choices[0].message.content, 'main')
    assert.deepEqual(sends[1].messages.at(-1)?.blocks, [{ kind: 'result', id: 'call_a', value: 'main' }])

    const hidden = issue('hermes', 'chat', { models: [{ ...descriptor('chat'), policy: {} }] })
    engine.reply = () => [{ kind: 'open', index: 4, block: { kind: 'reasoning', value: 'hidden' } }, ...textReply()]
    const plain = await stream(await hidden.post(body), '[DONE]')
    assert.doesNotMatch(JSON.stringify(plain), /hidden|reasoning/)
    assert.equal(sends.length, 3)
  }))
