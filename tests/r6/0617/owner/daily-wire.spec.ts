import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { toChatRequest } from '../../../../subscription/gateway-request.ts'
import type { GatewayBinding } from '../../../../subscription/gateway-routes.ts'
import type { GatewayTurn } from '../../../../subscription/harness/gateway-server.mjs'
import { getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { done, frame, model, nanoMeter, ownerFixture } from './fixture.ts'

it.each(['pi', 'opencode'])('streams the first plain Chat thought to %s while upstream is still thinking', async client => {
  let closed = false
  const seen = Promise.withResolvers<void>()
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (!admit()) return
    yield Buffer.from(frame({ reasoning_content: 'part1' }))
    // Goes on once the tool has read the first part. If that comes only with the rest, this gives up.
    await Promise.race([seen.promise, sleep(20_000)])
    closed = true
    yield Buffer.from(frame({ reasoning_content: 'part2' }) + frame({ content: 'end' }) + done)
  } })
  try {
    const { token } = await f.issue(client, 'openai-chat')
    const res = await f.post(token, { stream: true })
    expect(res.status).toBe(200)
    let stream = '', live: boolean | undefined
    for await (const chunk of res.body!) {
      stream += Buffer.from(chunk).toString()
      if (live === undefined && stream.includes('part1')) { live = !closed; seen.resolve() }
    }
    expect(stream.match(/part[12]/g)).toEqual(['part1', 'part2'])
    expect(live).toBe(true)
  } finally { await f.close() }
})

it('keeps the full tool prefix after six minutes with store false', async () => {
  const now = Date.now
  const f = await ownerFixture()
  try {
    const { token } = await f.issue('opencode', 'openai-chat')
    const messages = [{ role: 'user', content: 'start' },
      { role: 'assistant', content: null, reasoning_content: '  one\ntwo  ', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' }]
    const ask = () => f.post(token, { messages, store: false })
    expect((await ask()).status).toBe(200)
    const prefix = Buffer.from(JSON.stringify(f.sent[0]!.messages))
    Date.now = () => now() + 360_000
    f.meters.nanoPlan = nanoMeter(20, true)
    await f.lines.verify('nanoPlan')
    expect((await ask()).status).toBe(200)
    const later = Buffer.from(JSON.stringify(f.sent[1]!.messages))
    expect(later.equals(prefix)).toBe(true)
    expect(f.sent[1]!.messages).toEqual(messages)
  } finally { Date.now = now; await f.close() }
})

it('forwards empty-signature history, filters signed/redacted blocks and rejects ciphertext', () => {
  const binding = { id: model, target: { model: 'deepseek-v4.1-flash' }, product: getCatalogProfile('go') } as GatewayBinding
  const send = (value: object) => (toChatRequest({ messages: [{ role: 'assistant', blocks: [
    { kind: 'reasoning', value }, { kind: 'text', value: 'answer' }] }], tools: [] } as unknown as GatewayTurn, binding)
    .messages as Record<string, unknown>[])[0]!.reasoning_content
  expect(send({ thinking: 'ok', signature: 'signed' })).toBe('')
  expect(send({ thinking: 'ok', type: 'redacted_thinking' })).toBe('')
  expect(() => send({ encrypted_content: 'cipher' })).toThrow('UNSUPPORTED_REASONING')
  expect(send({ thinking: 'ok', signature: '' })).toBe('ok')
})

it('gives every Responses output item the response id, including messages and function calls', async () => {
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (!admit()) return
    yield Buffer.from(frame({ reasoning_content: 'think' }) + frame({ content: 'answer' })
      + frame({ tool_calls: [{ index: 0, id: 'call_a', function: { name: 'read', arguments: '{}' } }] }, 'tool_calls')
      + 'data: [DONE]\n\n')
  } })
  try {
    const { token } = await f.issue('codex-cli', 'openai-responses')
    const items = new Set<string>()
    for (let i = 0; i < 2; i++) {
      const res = await f.post(token, { input: 'hello', store: false }, '/v1/responses')
      expect(res.status).toBe(200)
      const response = await res.json() as { id: string; output: { id: string }[] }
      for (const { id } of response.output) { expect(id).toContain(response.id); items.add(id) }
    }
    expect(items.size).toBe(6)
  } finally { await f.close() }
})
