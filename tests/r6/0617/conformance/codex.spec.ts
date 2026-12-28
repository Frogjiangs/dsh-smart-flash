import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createGatewayHistory } from '../../../../subscription/gateway-history.ts'
import { renderHarnessPlan } from '../../../../subscription/harness/templates/index.mjs'
import { checkTurn, loopback } from './loopback.ts'
import { stream } from './sse.ts'
import { fn, json, model, prompt, textReply, toolReply, user } from './transcripts.ts'

test('Codex CLI streams Responses in sequence and continues the returned call exactly once', () =>
  loopback(async ({ issue, engine, sends, gateway }) => {
    const codex = issue('codex-cli', 'responses')
    assert.deepEqual(renderHarnessPlan('codex', { port: gateway.port, model }).guide, codex.guide)
    assert.match(codex.guide.snippet, /wire_api = "responses"/)
    assert.match(codex.guide.snippet, /supports_websockets = false/)
    engine.reply = () => [
      { kind: 'open', index: 0, block: { kind: 'reasoning', value: { summary: [] } } },
      { kind: 'delta', index: 0, field: 'thinking', data: 'Inspect branch' },
      { kind: 'close', index: 0 },
      ...toolReply(),
    ]
    const tools = [{ type: 'function', ...fn }]
    const reasoning = { effort: 'medium', summary: 'auto' }
    const chunks = await stream(await codex.post({
      ...prompt.responses, instructions: 'First turn only', tools, reasoning, stream: true,
    }), 'response.completed')
    checkTurn(sends[0], 'codex-cli', 'responses')
    assert.deepEqual(sends[0].controls?.reasoning, reasoning)
    assert.deepEqual(sends[0].tools, tools)
    assert.deepEqual(chunks.map(f => f.sequence_number), chunks.map((_, i) => i))
    assert.equal(chunks[0].type, 'response.created')
    const deltas = (type: string) => chunks.filter(c => c.type === type).map(c => c.delta)
    assert.deepEqual(deltas('response.reasoning_summary_text.delta'), ['Inspect branch'])
    assert.deepEqual(deltas('response.function_call_arguments.delta'), ['{"path":', '"a"}'])
    const previous = chunks.at(-1).response
    assert.equal(previous.id, 'resp_' + sends[0].requestId)
    assert.equal(previous.status, 'completed')
    assert.equal(previous.id, chunks[0].response.id)
    const [summary, call] = previous.output
    assert.deepEqual(summary.summary, [{ type: 'summary_text', text: 'Inspect branch' }])
    assert.equal(call.type, 'function_call')
    assert.equal(call.call_id, 'call_a')
    assert.equal(call.arguments, '{"path":"a"}')
    assert.equal(chunks.find(f => f.type === 'response.function_call_arguments.done').arguments, call.arguments)
    engine.reply = () => textReply()
    const answer = await json(await codex.post({
      previous_response_id: previous.id, tools, instructions: 'Second turn',
      input: [{ type: 'function_call_output', call_id: call.call_id, output: 'main' }],
    }))
    assert.equal(answer.output[0].content[0].text, 'main')
    assert.notEqual(answer.id, previous.id)
    assert.equal(sends.length, 2)
    const follow = sends[1]
    assert.equal(follow.controls?.previousResponseId, previous.id)
    assert.deepEqual(follow.messages.flatMap(m => m.blocks).filter(b => b.kind !== 'reasoning')
      .map(b => [b.kind, b.id, b.value]), [
      ['text', undefined, 'Second turn'], ['text', undefined, user.content],
      ['call', 'call_a', call.arguments], ['result', 'call_a', 'main'],
    ])
  }, { history: createGatewayHistory() }))
