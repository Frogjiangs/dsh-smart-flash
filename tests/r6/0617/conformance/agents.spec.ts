import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Event } from '../../../../subscription/harness/harness-port.js'
import { checkTurn, loopback } from './loopback.ts'
import { stream } from './sse.ts'
import { json, model, prompt, textReply } from './transcripts.ts'

for (const id of ['openclaw', 'nanobot', 'zeroclaw'] as const) {
  test(id + ' / Chat separates equal prompts across tokens, enforces capacity and recovers', () =>
    loopback(async ({ issue, engine, sends, pool }) => {
      const a = issue(id, 'chat', { scope: 'first' })
      const b = issue(id, 'chat', { scope: 'second' })
      const detail = await json(await a.get('/v1/models/' + model))
      assert.equal(detail.id, model)
      assert.deepEqual(detail.capabilities.wires, ['chat'])
      await json(await b.get('/v1/models/unknown'), 404)
      const gate = Promise.withResolvers<void>()
      engine.reply = async function* (turn): AsyncGenerator<Event> {
        yield { kind: 'open', index: 0, block: { kind: 'text', value: turn.session.scope } }
        await gate.promise
        yield { kind: 'finish', reason: 'stop' }
      }
      const start = (cli: typeof a) => cli.post({ ...prompt.chat, stream: true })
      let responses: Response[]
      try {
        responses = await Promise.all([start(a), start(b)])
        assert.equal(pool.getSnapshot().active, 2)
        const [first, second] = [...sends].sort((x, y) => x.session.scope.localeCompare(y.session.scope))
        checkTurn(first, 'first', 'chat')
        checkTurn(second, 'second', 'chat')
        assert.notEqual(first.session.id, second.session.id)
        assert.deepEqual(first.messages, second.messages)
        assert.equal(first.affinity.kind, 'soft-prefix')
        assert.notEqual(first.affinity.key, second.affinity.key)
        const blocked = await json(await start(a), 429)
        assert.equal(blocked.error.type, 'rate_limit_error')
        assert.equal(sends.length, 2)
      } finally {
        gate.resolve()
      }
      const replies = await Promise.all(responses.map(res => stream(res, '[DONE]')))
      assert.deepEqual(replies.map(chunks => chunks.map(f => f.choices[0].delta.content).join('')), ['first', 'second'])
      assert.equal(pool.getSnapshot().available, 2)
      engine.reply = () => textReply()
      const answer = await json(await a.post(prompt.chat))
      assert.equal(answer.choices[0].message.content, 'main')
      assert.equal(sends.length, 3)
      assert.equal(sends[2].affinity.key, sends.find(s => s.session.scope === 'first')!.affinity.key)
      assert.equal(new Set(sends.map(s => s.session.id)).size, 3)
    }, { capacity: 2 }))
}
