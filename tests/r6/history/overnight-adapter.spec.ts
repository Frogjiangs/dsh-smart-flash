/** Overnight, adapter side: a round DSH opened by itself tells the router nobody is watching, and a connection the line
 * dropped before any reply (a pooled socket gone stale while the computer slept) is sent once more on a subscription
 * line. Real LlmRuntime and pi-ai over an in-memory fetch; the router is scripted. */
import { describe, expect, it } from 'vitest'
import { createUserMessage, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { isUnattended } from '../../../subscription/request.ts'
import type { LiveAcquireHandover, LiveLease, LiveRouting } from '../../../subscription/contracts.ts'
import { GO, adapterHost, broken, text } from './fixture.ts'
import { injected, live, prompt, words } from './messages.ts'

const sourced = (kind: string, value = 'continue'): RequestMessage =>
  createUserMessage({ source: { kind } as never, content: [{ type: 'text', text: value }] })
const textOf = (chunks: StreamChunk[]) => chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')

type Finish = Parameters<LiveLease['finish']>[0]
/** Every lease on go-1, billed as `billing`; records the options of each acquire and each lease's finish. */
class LineRouter implements LiveRouting {
  readonly calls: { argc: number; options?: LiveAcquireHandover }[] = []
  readonly finished: Finish[] = []
  constructor(readonly billing: 'subscription' | 'payg' = 'subscription') {}
  acquire(_sessionId: string, _signal: AbortSignal, _required?: string, _purpose?: string, options?: LiveAcquireHandover): Promise<LiveLease> {
    const { until: _until, ...rest } = options ?? {}
    if (rest.excludeEndpoints?.some(id => id === 'go-1' || id === 'go') || (this.billing === 'payg' && (rest.excludeEndpoints?.includes('ds-1') || rest.subscriptionOnly))) {
      return Promise.reject(Error('no other line'))
    }
    this.calls.push(Object.keys(rest).length ? { argc: 5, options: rest } : { argc: 3 })
    return Promise.resolve({
      endpointId: this.billing === 'payg' ? 'ds-1' : 'go-1',
      route: this.billing === 'payg' ? 'deepseek-api' : 'go',
      provider: this.billing === 'payg' ? 'deepseek' : GO.provider,
      model: this.billing === 'payg' ? 'deepseek-flash' : GO.model,
      baseURL: this.billing === 'payg' ? 'https://api.deepseek.com/v1' : GO.baseURL,
      billing: this.billing, ...this.billing === 'payg' ? { paidApproved: true } : {},
      admit: () => true, finish: result => { this.finished.push(result) },
    })
  }
}
/** What undici reports when it reuses a keep-alive socket the far end has closed. */
function staleSocket(): never {
  throw Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
  })
}

describe('who opened the round', () => {
  it('a goal round, a resumed session or a schedule is unattended; the user\'s own message is not', () => {
    expect(isUnattended([prompt('hi')])).toBe(false)
    for (const kind of ['goal', 'session-auto-resume', 'schedule']) expect(isUnattended([prompt('hi'), sourced(kind)])).toBe(true)
    // The newest of the two decides; notices (subagent results, runtime context) and one-off inputs are skipped.
    expect(isUnattended([sourced('goal'), prompt('steer')])).toBe(false)
    expect(isUnattended([prompt('hi'), sourced('goal'), live('go', [words('ok')]), injected('subagent-settled', 'done'),
      { role: 'user', content: [{ type: 'text', text: 'summarize' }] }])).toBe(true)
  })

  it('tells the router so, and an ordinary round still asks with three arguments', async () => {
    const router = new LineRouter()
    const host = await adapterHost(c => text(c.body.model, 'OK'), router as never)
    try {
      await host.run({ messages: [prompt('P')] })
      await host.run({ messages: [prompt('P'), sourced('goal')] })
      expect(router.calls).toEqual([{ argc: 3 }, { argc: 5, options: { unattended: true } }])
    } finally {
      await host.close()
    }
  })
})

describe('a connection dropped before any reply', () => {
  it.each([
    ['a stale pooled socket', () => staleSocket()],
    ['a 200 stream that drops before any delta', (model: string) => broken(model, [])],
  ])('%s on a subscription line: sent once more, on a fresh connection', async (_name, first) => {
    const router = new LineRouter()
    const host = await adapterHost((c, i) => i === 0 ? first(c.body.model) : text(c.body.model, 'AFTER-WAKE'), router as never)
    try {
      expect(textOf(await host.run({ messages: [prompt('P')] }))).toBe('AFTER-WAKE')
      expect(host.wire.calls).toHaveLength(2)
      // The first outcome stays unknown but pauses the line only briefly; the resend stays on subscription lines.
      expect(router.finished.map(f => f.state)).toEqual(['unknown', 'ok'])
    } finally {
      await host.close()
    }
  })

  it('on a pay-as-you-go line: not sent again', async () => {
    const router = new LineRouter('payg')
    const host = await adapterHost((c, i) => i === 0 ? staleSocket() : text(c.body.model, 'MUST-NOT-HAPPEN'), router as never)
    try {
      const chunks = await host.run({ messages: [prompt('P')] })
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
      expect(host.wire.calls).toHaveLength(1)
    } finally {
      await host.close()
    }
  })

  it('after output: kept, never sent again', async () => {
    const router = new LineRouter()
    const host = await adapterHost((c, i) => i === 0
      ? broken(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL' } }])
      : text(c.body.model, 'MUST-NOT-HAPPEN'), router as never)
    try {
      expect(textOf(await host.run({ messages: [prompt('P')] }))).toBe('PARTIAL')
      expect(host.wire.calls).toHaveLength(1)
      expect(router.finished.map(f => f.state)).toEqual(['unknown'])
    } finally {
      await host.close()
    }
  })
})
