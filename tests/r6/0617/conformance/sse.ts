import assert from 'node:assert/strict'

// Read incrementally, independently of the server's SSE parser and formatters.
// Leaving the loop early is a real HTTP disconnect.
export async function* frames(res: Response) {
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream\b/)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      pending += decoder.decode(value, { stream: !done })
      const blocks = pending.split(/\r?\n\r?\n/)
      pending = blocks.pop()!
      for (const block of blocks) {
        const lines = block.split(/\r?\n/)
        const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim()
        const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        const body = data === '[DONE]' ? data : JSON.parse(data)
        if (event) assert.equal(body.type, event)
        yield { event, body }
      }
      if (done) break
    }
    assert.equal(pending, '', 'truncated SSE frame')
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

export async function stream(res: Response, terminal?: string) {
  const out = []
  for await (const frame of frames(res)) out.push(frame)
  assert.ok(out.length)
  if (terminal) {
    const last = out.pop()!
    if (terminal === '[DONE]') {
      assert.equal(last.body, terminal)
      assert.ok(out.every(f => f.body !== terminal && !f.event))
    } else {
      assert.equal(last.event, terminal)
      assert.ok(out.every(f => f.event && f.event !== terminal))
      out.push(last)
    }
  }
  return out.map(f => f.body)
}

// Reassemble the client-visible call fragments by wire index, including interleaved Chat calls.
export function calls(payloads: any[], wire: 'chat' | 'messages') {
  const calls: { id: string, name: string, parts: string[] }[] = []
  for (const body of payloads) {
    if (wire === 'chat') {
      for (const call of body.choices[0]?.delta.tool_calls ?? []) {
        if (call.id) {
          assert.equal(call.index, calls.length)
          assert.equal(call.type, 'function')
          calls.push({ id: call.id, name: call.function.name, parts: [] })
        }
        if (call.function.arguments) calls[call.index].parts.push(call.function.arguments)
      }
    } else if (body.type === 'content_block_start' && body.content_block.type === 'tool_use') {
      assert.equal(body.index, calls.length)
      const { id, name, input } = body.content_block
      assert.deepEqual(input, {})
      calls.push({ id, name, parts: [] })
    } else if (body.delta?.type === 'input_json_delta') {
      calls[body.index].parts.push(body.delta.partial_json)
    }
  }
  return calls.map(({ id, name, parts }) => {
    assert.equal(parts.length, 2)
    return { id, name, input: JSON.parse(parts.join('')) }
  })
}
