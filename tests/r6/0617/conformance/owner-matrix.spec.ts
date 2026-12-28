import assert from 'node:assert/strict'
import { test } from 'vitest'
import { ownerFixture } from '../owner/fixture.ts'
import { client, json, model, ownerWires, pairs, prompt, upstreamText, user } from './transcripts.ts'

// One owner, one physical endpoint, 26 independent grants. Each grant also makes
// one denied request so a permissive model catalog cannot qualify a client.
test('the real owner routes every fixture pair through its scoped subscription seat once', async () => {
  const sent: { endpoint: string, body: Record<string, unknown> }[] = []
  const f = await ownerFixture({ limit: 1, async *transport(request, binding, admit) {
    assert.ok(admit())
    sent.push({ endpoint: binding.ep.id, body: request })
    yield* upstreamText()
  } })
  try {
    assert.equal(f.model, model)
    const ids = new Set<string>()
    for (const [id, wire] of pairs) {
      const { clientId, token } = await f.issue(id, ownerWires[wire])
      ids.add(clientId)
      const cli = client(id, wire, Number(new URL(f.baseUrl).port), token)
      const list = await json(await cli.get())
      assert.equal(list.data.length, 1, id)
      assert.equal(list.data[0].id, model)
      assert.deepEqual(list.data[0].capabilities.wires, [wire])
      const denied = wire === 'gemini' ? await cli.post(prompt.gemini, '/v1beta/models/other:generateContent')
        : await cli.post({ ...prompt[wire], model: 'other' })
      await json(denied, 403)
      assert.equal(sent.length, ids.size - 1, id + '/' + wire)
      const request = wire === 'gemini' ? { ...prompt.gemini, generationConfig: {
        temperature: 1, topP: 0.95, topK: 64, thinkingConfig: { includeThoughts: true },
      } } : prompt[wire]
      const reply = await json(await cli.post(request))
      const answer = wire === 'chat' ? reply.choices[0].message.content
        : wire === 'messages' ? reply.content[0].text
          : wire === 'responses' ? reply.output[0].content[0].text
            : reply.candidates[0].content.parts[0].text
      assert.equal(answer, 'main', id + '/' + wire)
      assert.equal(sent.length, ids.size)
      const call = sent.at(-1)!
      assert.equal(call.endpoint, 'nanoPlan')
      assert.equal(call.body.model, 'deepseek/deepseek-v4.1-flash-1214')
      assert.equal(call.body.stream, true)
      if (wire === 'gemini') {
        assert.equal(call.body.top_p, 0.95)
        assert.equal(call.body.temperature, 1)
        assert.ok(!('top_k' in call.body))
      }
      assert.ok(JSON.stringify(call.body.messages).includes(user.content))
      assert.ok(!JSON.stringify(call.body).includes(token))
      assert.equal(f.lines.seatsOut(), 0)
      const status = await f.command({ kind: 'gatewayStatus' })
      assert.deepEqual(status.leases, { held: 0, active: 0, uncertain: 0 })
      assert.equal(status.activeClients, 0)
    }
    assert.equal(ids.size, 26)
  } finally {
    await f.close()
  }
})
