/** A streaming reply ended at the upstream limit. Account for it exactly once, with its actual usage. */
import { afterEach, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { chatReply, followup, hostFixture } from '../service/host-fixture.ts'

let host: Awaited<ReturnType<typeof hostFixture>> | undefined
afterEach(async () => { await host?.close(); host = undefined })

async function reply(model: string, finish: 'stop' | 'length', output = 1) {
  const frames = chatReply(model, [{ delta: { role: 'assistant', content: 'Y' } }, { delta: {}, finish }])
  const body = (await frames.text()).replace('"completion_tokens":3,"total_tokens":15', '"completion_tokens":' + output + ',"total_tokens":' + (12 + output))
  return new Response(body, { headers: frames.headers })
}

it.each(['stop', 'length'] as const)('a one-token reply with finish reason %s keeps its outcome and does not cause a retry', async finish => {
  host = await hostFixture(call => reply(call.body.model, finish))
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
  const a = await host.create('limited')
  const routes = host.ctx.get('smartFlashSubscriptions')!
  routes.pick(a.session.id, 'ollama')
  await followup(a, 'Can you read this?')
  const rows = routes.view(a.session.id).receipts.filter(x => !x.auxiliary)
  expect(rows).toHaveLength(1)
  expect(host.requests).toHaveLength(1)
  expect(rows[0]).toMatchObject({ state: 'ok', input: 12, output: 1, route: 'ollama' })
  expect(rows[0]?.tokenLimit).toBe(finish === 'length' ? 'output' : undefined)
  expect(routes.view(SessionId('elsewhere')).receipts).toHaveLength(0)
})

it('reports a real one-token wire cap despite a much larger maxTokens in the prepared call', async () => {
  host = await hostFixture(call => reply(call.body.model, 'length'))
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
  const a = await host.create('chapter')
  const routes = host.ctx.get('smartFlashSubscriptions')!
  routes.pick(a.session.id, 'ollama')
  await followup(a, 'A note about boats. '.repeat(23_000))
  const wire = host.requests[0]!.body as { max_tokens?: number; max_completion_tokens?: number }
  expect(wire.max_tokens ?? wire.max_completion_tokens).toBe(1)
  const rows = routes.view(a.session.id).receipts.filter(r => !r.auxiliary)
  expect(rows.at(-1)).toMatchObject({ state: 'ok', output: 1, tokenLimit: 'output' })
  expect(rows.every(r => r.route === 'ollama')).toBe(true)
})

it('keeps a context refusal distinct from a reply stopped at its output budget', async () => {
  let callNo = 0
  host = await hostFixture(call => {
    switch (++callNo) {
      case 1: return Response.json({ error: { code: 'context_length_exceeded', message: "This model's maximum context length is 128000 tokens." } }, { status: 400 })
      case 2: return reply(call.body.model, 'length', 3)
      default: return reply(call.body.model, 'stop')
    }
  })
  await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
  const a = await host.create('subsequent')
  const routes = host.ctx.get('smartFlashSubscriptions')!
  routes.pick(a.session.id, 'ollama')
  for (const msg of ['first', 'second', 'third']) await followup(a, msg)
  expect(host.requests).toHaveLength(3)
  const rows = routes.view(a.session.id).receipts.filter(r => !r.auxiliary)
  expect(rows.map(r => [r.state, r.refusal, r.tokenLimit, r.output])).toEqual([
    ['refused', 'request', 'context', 0],
    ['ok', undefined, 'output', 3],
    ['ok', undefined, undefined, 1],
  ])
})
