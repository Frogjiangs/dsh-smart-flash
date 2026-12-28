import assert from 'node:assert/strict'
import { test } from 'vitest'
import { parseYaml } from '../../../../scripts/cli/config-blocks.mjs'
import { checkTurn, loopback } from './loopback.ts'
import { calls, stream } from './sse.ts'
import { chatTool, json, messageTool, prompt, textReply, toolReply, user } from './transcripts.ts'

for (const id of ['pi', 'oh-my-pi'] as const) for (const wire of ['chat', 'messages'] as const) {
  test(id + ' / ' + wire + ' keeps parallel calls paired through replay', () =>
    loopback(async ({ issue, sends, engine }) => {
      const pi = issue(id, wire)
      const chat = wire === 'chat'
      const omp = id === 'oh-my-pi'
      const settings = omp ? parseYaml(pi.guide.snippet).root : JSON.parse(pi.guide.snippet)
      const config = settings.providers['smart-flash']
      assert.equal(config.api, chat ? 'openai-completions' : 'anthropic-messages')
      assert.equal(config.apiKey, omp ? 'SMART_FLASH_TOKEN' : '$SMART_FLASH_TOKEN')
      if (omp) {
        assert.equal(config.auth, 'apiKey')
        assert.equal(config.models[0].reasoning, false)
      }
      engine.reply = () => toolReply(true)
      const tools = [chat ? chatTool : messageTool]
      const first = { ...prompt[wire], tools, stream: true,
        ...(chat ? { parallel_tool_calls: true } : { tool_choice: { type: 'auto', disable_parallel_tool_use: false } }) }
      const frames = await stream(await pi.post(first), chat ? '[DONE]' : 'message_stop')
      checkTurn(sends[0], id, wire)
      assert.equal(sends[0].controls?.parallelToolCalls, true)
      const result = calls(frames, wire)
      assert.deepEqual(result, [
        { id: 'call_a', name: 'read', input: { path: 'a' } },
        { id: 'call_b', name: 'read', input: { path: 'b' } },
      ])
      if (chat) {
        assert.equal(frames.at(-1).choices[0].finish_reason, 'tool_calls')
        assert.deepEqual(frames.flatMap(f => f.choices[0].delta.tool_calls ?? []).map(c => c.index), [0, 0, 1, 1, 1, 0])
      } else {
        assert.deepEqual(frames.filter(f => f.type === 'content_block_stop').map(f => f.index), [0, 1])
        assert.equal(frames.at(-2).delta.stop_reason, 'tool_use')
      }
      const reverse = [...result].reverse()
      const messages = chat ? [
        user, { role: 'assistant', content: null, tool_calls: result.map(({ id, name, input }) =>
          ({ type: 'function', id, function: { name, arguments: JSON.stringify(input) } })) },
        ...reverse.map(c => ({ role: 'tool', tool_call_id: c.id, content: c.input.path })),
      ] : [
        user, { role: 'assistant', content: result.map(c => ({ type: 'tool_use', ...c })) },
        { role: 'user', content: reverse.map(c => ({ type: 'tool_result', tool_use_id: c.id, content: c.input.path })) },
      ]
      engine.reply = () => textReply()
      const reply = await json(await pi.post({ ...prompt[wire], messages, tools }))
      assert.equal(chat ? reply.choices[0].message.content : reply.content[0].text, 'main')
      checkTurn(sends[1], id, wire)
      const blocks = sends[1].messages.flatMap(m => m.blocks)
      assert.deepEqual(blocks.filter(b => b.kind === 'call').map(b => b.id), ['call_a', 'call_b'])
      assert.deepEqual(blocks.filter(b => b.kind === 'result').map(b => [b.id, b.value]), [
        ['call_b', chat ? 'b' : { content: 'b' }], ['call_a', chat ? 'a' : { content: 'a' }],
      ])
      assert.equal(sends.length, 2)
    }))
}
