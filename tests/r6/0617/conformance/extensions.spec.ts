import assert from 'node:assert/strict'
import { test } from 'vitest'
import { checkTurn, loopback } from './loopback.ts'
import { stream } from './sse.ts'
import { prompt } from './transcripts.ts'

for (const id of ['cline', 'roo-code', 'kilo-code'] as const) {
  test(id + ' / Chat emits exactly the requested usage trailer', () =>
    loopback(async ({ issue, sends }) => {
      const cli = issue(id, 'chat')
      for (const include_usage of [false, true]) {
        const input = { ...prompt.chat, stream: true, stream_options: { include_usage } }
        const frames = await stream(await cli.post(input), '[DONE]')
        const last = sends.at(-1)!
        checkTurn(last, id, 'chat')
        assert.equal(last.controls?.includeUsage, include_usage)
        assert.equal(frames.filter(f => f.choices.length === 0).length, Number(include_usage))
        if (include_usage) {
          const trailer = frames.pop()!
          assert.deepEqual(trailer.choices, [])
          assert.deepEqual(trailer.usage, {
            prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 2 },
          })
          assert.ok(frames.every(f => f.usage === null))
        } else assert.ok(frames.every(f => !('usage' in f)))
        assert.equal(frames.at(-1).choices[0].finish_reason, 'stop')
        assert.equal(frames.map(f => f.choices[0].delta.content).join(''), 'main')
      }
      assert.equal(sends.length, 2)
    }))

  // Cline connects through Chat only.
  if (id !== 'cline') test(id + ' / Messages reports cached input and final output once', () =>
    loopback(async ({ issue, sends }) => {
      const cli = issue(id, 'messages')
      const frames = await stream(await cli.post({ ...prompt.messages, stream: true }), 'message_stop')
      checkTurn(sends[0], id, 'messages')
      assert.equal(sends[0].controls?.anthropicVersion, '2023-06-01')
      assert.deepEqual(frames.map(f => f.type), [
        'message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop',
      ])
      assert.deepEqual(frames[0].message.usage, { input_tokens: 8, cache_read_input_tokens: 2 })
      assert.equal(frames[2].delta.text, 'main')
      assert.equal(frames[4].delta.stop_reason, 'end_turn')
      assert.deepEqual(frames[4].usage, { input_tokens: 8, cache_read_input_tokens: 2, output_tokens: 3 })
    }))
}
