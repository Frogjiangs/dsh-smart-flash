import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, loopback } from './loopback.ts'
import { calls, stream } from './sse.ts'
import { json, messageTool, prompt, textReply, toolReply, user } from './transcripts.ts'

for (const bearer of [false, true]) {
  test('Claude Code Messages with ' + (bearer ? 'Bearer' : 'x-api-key'), () =>
    loopback(async ({ issue, engine, turns, pool }) => {
      const claude = issue('claude-code', 'messages', { bearer })
      assert.deepEqual(Object.keys(claude.headers), [bearer ? 'authorization' : 'x-api-key', 'anthropic-version'])
      assert.match(claude.guide.snippet, /ANTHROPIC_BASE_URL=/)
      const tools = [messageTool]
      const input = { ...prompt.messages, max_tokens: 2048, tools, thinking: { type: 'enabled', budget_tokens: 1024 } }
      const count = await claude.post({ messages: [user], tools }, '/v1/messages/count_tokens')
      assert.equal(count.headers.get('x-smart-flash-token-count'), 'estimate-v1')
      assert.ok((await json(count)).input_tokens > 0)
      const bad = await claude.post({ ...input, max_tokens: 1024 })
      assert.equal((await json(bad, 400)).error.code, 'INVALID_THINKING_BUDGET')
      assert.equal(turns.length, 0)
      assert.equal(pool.getUsageTotals().count, 0)
      engine.reply = () => toolReply()
      const chunks = await stream(await claude.post({ ...input, stream: true }), 'message_stop')
      checkTurn(turns[0], 'claude-code', 'messages')
      assert.equal(turns[0].controls?.anthropicVersion, '2023-06-01')
      assert.deepEqual(turns[0].controls?.thinking, input.thinking)
      assert.equal(turns[0].controls?.maxTokens, 2048)
      assert.equal(chunks[0].type, 'message_start')
      const blocks = calls(chunks, 'messages')
      assert.deepEqual(blocks, [{ id: 'call_a', name: 'read', input: { path: 'a' } }])
      assert.equal(chunks.at(-2).delta.stop_reason, 'tool_use')
      engine.reply = () => textReply()
      const reply = await json(await claude.post({ ...input, messages: [
        user, { role: 'assistant', content: [{ type: 'tool_use', ...blocks[0] }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: blocks[0].id, content: 'main' }] },
      ] }))
      assert.deepEqual(reply.content, [{ type: 'text', text: 'main' }])
      assert.equal(reply.stop_reason, 'end_turn')
      assert.deepEqual(turns[1].messages.at(-1)?.blocks, [{ kind: 'result', id: 'call_a', value: { content: 'main' } }])
    }))
}
