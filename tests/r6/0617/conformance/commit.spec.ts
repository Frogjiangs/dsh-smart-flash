import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { test, vi } from 'vitest'
import type { Event } from '../../../../subscription/harness/harness-port.js'
import { ownerFixture } from '../owner/fixture.ts'
import { loopback } from './loopback.ts'
import { frames, stream } from './sse.ts'
import { chatChunk, chatTool, client, geminiPath, json, model, prompt, textReply, upstreamDone } from './transcripts.ts'

test('real owner decodes split UTF-8, CRLF and multiline data before upstream EOF', async () => {
  const gate = Promise.withResolvers<void>()
  let ended = false, sends = 0
  const f = await ownerFixture({ async *transport(_, __, admit) {
    assert.ok(admit())
    sends++
    const raw = Buffer.from('data: {"choices":\r\ndata: [{"index":0,"delta":{"role":"assistant","content":"分支"},"finish_reason":null}]}\r\n\r\n')
    const utf = raw.indexOf('分') + 1
    yield raw.subarray(0, raw.indexOf('\r') + 1)
    yield raw.subarray(raw.indexOf('\r') + 1, utf)
    yield raw.subarray(utf, raw.length - 1)
    yield raw.subarray(raw.length - 1)
    await gate.promise
    yield chatChunk({ content: 'main' })
    yield chatChunk({}, 'stop')
    ended = true
    yield upstreamDone
  } })
  try {
    const { token } = await f.issue('hermes', 'openai-chat')
    const cli = client('hermes', 'chat', Number(new URL(f.baseUrl).port), token)
    const parts: string[] = []
    let done = 0
    for await (const { body } of frames(await cli.post({ ...prompt.chat, stream: true }))) {
      if (body === '[DONE]') { done++; continue }
      assert.equal(done, 0)
      const text = body.choices[0].delta.content
      if (!text) continue
      parts.push(text)
      if (parts.length === 1) {
        assert.equal(text, '分支')
        assert.equal(ended, false)
        assert.equal(f.lines.seatsOut(), 1)
        gate.resolve()
      }
    }
    assert.deepEqual(parts, ['分支', 'main'])
    assert.equal(done, 1)
    assert.equal(ended, true)
    assert.equal(sends, 1)
    assert.equal(f.lines.seatsOut(), 0)
  } finally {
    gate.resolve()
    await f.close()
  }
})

const commits: Record<string, Event> = {
  metered: { kind: 'usage', usage: { input: 7 } },
  text: { kind: 'open', index: 0, block: { kind: 'text', value: 'seen' } },
  thinking: { kind: 'open', index: 0, block: { kind: 'reasoning', value: 'seen' } },
  tool: { kind: 'open', index: 0, block: { kind: 'call', id: 'tool_1', name: 'read', value: {} } },
}
for (const [kind, event] of Object.entries(commits)) {
  test('upstream reset after ' + kind + ' never replays a request', () =>
    loopback(async ({ engine, issue, turns, sends, pool }) => {
      engine.reply = () => [event, { kind: 'error', status: 502, code: 'UPSTREAM_RESET' }]
      const cli = issue('hermes', 'chat')
      const response = await cli.post({ ...prompt.chat, stream: true })
      if (kind === 'metered') {
        assert.equal((await json(response, 502)).error.code, 'upstream_error')
        assert.equal(pool.getUsageTotals().input, 7)
      } else {
        const chunks = await stream(response)
        assert.equal(chunks.at(-1).error.code, 'upstream_error')
        assert.equal(chunks.filter(f => f.error).length, 1)
        assert.ok(!chunks.includes('[DONE]'))
      }
      assert.equal(turns.length, 1)
      assert.equal(sends.length, 1)
      assert.equal(pool.getUsageTotals().count, 1)
    }))
}

for (const [kind, first] of [
  ['metered', Buffer.from('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":0}}\n\n')],
  ['text', chatChunk({ role: 'assistant', content: 'seen' })],
  ['thinking', chatChunk({ role: 'assistant', reasoning_content: 'seen' })],
  ['tool', chatChunk({ role: 'assistant', tool_calls: [
    { index: 0, type: 'function', id: 'tool_1', function: { name: 'read', arguments: '{"path":' } },
  ] })],
] as const) {
  test('real owner makes one physical send when the provider resets after ' + kind, async () => {
    let sends = 0
    const f = await ownerFixture({ async *transport(_, __, admit) {
      assert.ok(admit())
      sends++
      yield first
      throw Object.assign(new Error('interrupted'), { code: 'ECONNRESET' })
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const cli = client('hermes', 'chat', Number(new URL(f.baseUrl).port), token)
      const res = await cli.post({ ...prompt.chat, tools: [chatTool], stream: true })
      if (res.status === 200) {
        const chunks = await stream(res)
        assert.equal(chunks.filter(f => f.error).length, 1)
        assert.ok(chunks.at(-1).error)
      } else {
        assert.ok(res.status >= 500)
        await json(res, res.status)
      }
      assert.equal(sends, 1)
      assert.equal(f.lines.seatsOut(), 0)
      assert.deepEqual((await f.command({ kind: 'gatewayStatus' })).leases, { held: 0, active: 0, uncertain: 0 })
    } finally {
      await f.close()
    }
  })
}

test('a disconnected client unblocks a pending HTTP drain without another send', () =>
  loopback(async ({ issue, gateway, engine, sends, cancelled, settled }) => {
    const cli = issue('hermes', 'chat')
    engine.reply = () => textReply('x'.repeat(256 * 1024))
    const started = channel('http.server.request.start')
    let outgoing: ServerResponse | undefined
    const hold = (message: unknown) => {
      const { request, response } = message as { request: IncomingMessage, response: ServerResponse }
      if (request.socket.localPort !== gateway.port) return
      outgoing = response
      response.cork()
    }
    const abort = new AbortController()
    started.subscribe(hold)
    try {
      const pending = fetch(cli.endpoint, {
        method: 'POST', headers: cli.headers, signal: abort.signal, redirect: 'error',
        body: JSON.stringify({ ...prompt.chat, stream: true, model }),
      }).catch((error: Error) => error.name)
      await vi.waitFor(() => {
        assert.ok(outgoing?.writableNeedDrain)
        assert.ok(outgoing.listenerCount('drain') > 0)
      }, { timeout: 5000 })
      abort.abort()
      assert.equal(await pending, 'AbortError')
      await vi.waitFor(() => assert.equal(settled.length, 1), { timeout: 5000 })
      assert.equal(sends.length, 1)
      assert.deepEqual(cancelled, [sends[0].requestId])
    } finally {
      started.unsubscribe(hold)
      abort.abort()
    }
  }))

test('both local estimates bypass the engine and the pool', () =>
  loopback(async ({ pool, issue, turns, sends }) => {
    const acquire = vi.spyOn(pool, 'acquireLease')
    const a = issue('claude-code', 'messages'), g = issue('gemini-cli', 'gemini')
    const counts = [
      await a.post(prompt.chat, '/v1/messages/count_tokens'),
      await g.post(prompt.gemini, geminiPath + ':countTokens'),
    ]
    for (const res of counts) {
      assert.equal(res.headers.get('X-Smart-Flash-Token-Count'), 'estimate-v1')
      const value = await json(res)
      assert.ok((value.input_tokens ?? value.totalTokens) > 0)
    }
    assert.equal(acquire.mock.calls.length, 0)
    assert.equal(turns.length, 0)
    assert.equal(sends.length, 0)
    assert.equal(pool.getUsageTotals().count, 0)
  }))
