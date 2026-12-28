import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, vi } from 'vitest'
import { ownerFixture } from '../owner/fixture.ts'
import { checkTurn, loopback } from './loopback.ts'
import { frames } from './sse.ts'
import { chatChunk, chatTool, client, messageTool, ownerWires, prompt } from './transcripts.ts'

async function disconnect(res: Response, tool: boolean) {
  for await (const { body } of frames(res)) {
    const delta = body.choices?.[0]?.delta ?? body.delta
    const piece = tool ? delta?.tool_calls?.[0]?.function.arguments ?? delta?.partial_json
      : delta?.content ?? delta?.text
    if (!piece) continue
    assert.equal(piece, tool ? '{"path":' : 'first')
    return // frames() cancels the response body before the next chunk
  }
  assert.fail('stream ended before the requested partial response')
}

for (const id of ['avante-nvim', 'codecompanion-nvim'] as const) {
  for (const wire of ['messages', 'chat'] as const) {
    const input = { ...prompt[wire], stream: true, tools: [wire === 'chat' ? chatTool : messageTool] }

    test(id + ' / ' + wire + ' cancels the recorded turn and releases its file-backed lease', () =>
      loopback(async ({ issue, engine, sends, cancelled, settled, pool }) => {
        const cli = issue(id, wire)
        engine.reply = async function* (_, signal) {
          yield { kind: 'open', index: 0, block: { kind: 'text', value: 'first' } }
          if (!signal.aborted) await once(signal, 'abort')
        }
        await disconnect(await cli.post(input), false)
        await vi.waitFor(() => assert.equal(settled.length, 1), { timeout: 5000 })
        assert.equal(sends.length, 1)
        checkTurn(sends[0], id, wire)
        assert.deepEqual(cancelled, [sends[0].requestId])
        assert.equal(pool.getSnapshot().available, 1)
      }))

    for (const tool of [false, true]) {
      test(id + ' / ' + wire + ' drops mid-' + (tool ? 'arguments' : 'text') + ' on the real owner', async () => {
        let sends = 0, cancelled = 0
        const f = await ownerFixture({ limit: 1, async *transport(_, binding, admit, signal) {
          assert.equal(binding.ep.id, 'nanoPlan')
          assert.ok(admit())
          sends++
          try {
            if (tool) {
              yield chatChunk({ role: 'assistant', tool_calls: [
                { index: 0, type: 'function', id: 'call_a', function: { name: 'read', arguments: '' } },
              ] })
              yield chatChunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] })
            } else yield chatChunk({ role: 'assistant', content: 'first' })
            if (!signal.aborted) await once(signal, 'abort')
          } finally {
            if (signal.aborted) cancelled++
          }
        } })
        try {
          const { token } = await f.issue(id, ownerWires[wire])
          const cli = client(id, wire, Number(new URL(f.baseUrl).port), token)
          await disconnect(await cli.post(input), tool)
          await vi.waitFor(async () => {
            assert.equal(cancelled, 1)
            assert.equal(f.lines.seatsOut(), 0)
            const status = await f.command({ kind: 'gatewayStatus' })
            assert.deepEqual(status.leases, { held: 0, active: 0, uncertain: 0 })
            assert.equal(status.activeClients, 0)
          }, { timeout: 5000 })
          assert.equal(sends, 1)
        } finally {
          await f.close()
        }
      })
    }
  }
}
