/**
 * The three promises of the merged stream path (stream's single pass-through + flow's handover, watchdog and
 * cancel cleanup), each on the real DSH LlmRuntime + pi-ai with an offline wire:
 *   1. Output already shown is never sent again; a refusal before any output may still move to another lease.
 *   2. A consumer that stops (iterator.return() or its own AbortSignal) ends the call at once, at every phase.
 *   3. Every lease handed out comes back exactly once, including one granted after the consumer left.
 */
import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease, type LiveRouting } from '../../../subscription/contracts.ts'
import { adapterHost, broken, FakeRouter, GO, held, status, text, type LeaseResult } from '../history/fixture.ts'
import { prompt } from '../history/messages.ts'

const request = (id: string, signal?: AbortSignal) => ({
  provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(id), messages: [prompt('go')], ...signal ? { signal } : {},
})
const within = <T>(p: Promise<T>, ms = 300): Promise<T | 'timeout'> =>
  Promise.race([p, new Promise<'timeout'>(r => setTimeout(() => r('timeout'), ms))])
const shown = (chunks: StreamChunk[]): string => chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** FakeRouter names each lease after its acquire count, so n acquires must come back as n distinct finishes. */
function everyLeaseBackOnce(router: FakeRouter): void {
  expect(router.finished).toHaveLength(router.calls.length)
  expect(new Set(router.finished.map(f => f.endpointId)).size).toBe(router.calls.length)
}

describe('1 · output already shown is never sent again', () => {
  it('a stream that breaks after output ends with an error on the same single send', async () => {
    const host = await adapterHost((c, i) => i === 0
      ? broken(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL ' } }])
      : text(c.body.model, 'MUST-NOT-RESEND'))
    try {
      const chunks = await host.run({ messages: [prompt('break after output')] })
      expect(shown(chunks)).toBe('PARTIAL ')
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
      expect(host.wire.calls).toHaveLength(1)
      everyLeaseBackOnce(host.router)
    } finally {
      await host.close()
    }
  })

  it('a refusal before any output moves to another lease, and the answer is shown once', async () => {
    const host = await adapterHost((c, i) => i === 0 ? status(429) : text(c.body.model, 'ANSWER'))
    try {
      const chunks = await host.run({ messages: [prompt('429 first')] })
      expect(shown(chunks)).toBe('ANSWER')
      expect(host.wire.calls).toHaveLength(2)
      expect(host.router.finished.map(f => f.result.state)).toEqual(['refused', 'ok'])
      everyLeaseBackOnce(host.router)
    } finally {
      await host.close()
    }
  })
})

describe('2 + 3 · stopping ends the call at once and gives every lease back', () => {
  it('return() before the first read takes no lease at all', async () => {
    const host = await adapterHost(() => { throw Error('must not send') })
    try {
      const it = host.ctx.llm.stream(request('never-read'))[Symbol.asyncIterator]()
      expect(await within(it.return!())).not.toBe('timeout')
      expect(host.router.calls).toHaveLength(0)
    } finally {
      await host.close()
    }
  })

  it('return() while connected but before the first token', async () => {
    const host = await adapterHost(c => held(c.body.model, []))
    try {
      const it = host.ctx.llm.stream(request('silent'))[Symbol.asyncIterator]()
      const pending = it.next()
      await sleep(30)
      expect(await within(it.return!())).not.toBe('timeout')
      await pending.catch(() => {})
      expect(host.router.finished.map(f => f.result.state)).toEqual(['cancelled'])
      everyLeaseBackOnce(host.router)
    } finally {
      await host.close()
    }
  })

  it("the consumer's own AbortSignal mid-stream ends the read and settles the lease as cancelled", async () => {
    const host = await adapterHost(c => held(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL' } }]))
    try {
      const stop = new AbortController()
      const it = host.ctx.llm.stream(request('outer-abort', stop.signal))[Symbol.asyncIterator]()
      for (let step = await it.next(); !step.done && step.value.type !== 'text-delta'; step = await it.next()) { /* read up to output */ }
      stop.abort()
      const rest = within((async () => { const out: StreamChunk[] = []; for (let s = await it.next(); !s.done; s = await it.next()) out.push(s.value); return out })())
      const tail = await rest
      expect(tail).not.toBe('timeout')
      expect((tail as StreamChunk[]).at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
      expect(host.router.finished.map(f => f.result.state)).toEqual(['cancelled'])
      expect(host.wire.calls).toHaveLength(1)
    } finally {
      await host.close()
    }
  })

  it('return() during a handover (first lease refused, second still streaming) gives both leases back', async () => {
    const host = await adapterHost((c, i) => i === 0 ? status(429) : held(c.body.model, [{ delta: { role: 'assistant', content: 'SECOND' } }]))
    try {
      const it = host.ctx.llm.stream(request('handover-cancel'))[Symbol.asyncIterator]()
      for (let step = await it.next(); !step.done && step.value.type !== 'text-delta'; step = await it.next()) { /* up to output */ }
      const pending = it.next()
      await sleep(20)
      expect(await within(it.return!())).not.toBe('timeout')
      await pending.catch(() => {})
      expect(host.wire.calls).toHaveLength(2)
      expect(host.router.finished.map(f => f.result.state)).toEqual(['refused', 'cancelled'])
      everyLeaseBackOnce(host.router)
    } finally {
      await host.close()
    }
  })

  it('a lease granted only after the consumer left is handed back unused', async () => {
    const finished: LeaseResult[] = []
    let grant!: () => void
    const late: LiveRouting = {
      acquire: () => new Promise<LiveLease>(resolve => {
        grant = () => resolve({
          endpointId: 'go-late', route: 'go', provider: GO.provider, model: GO.model, baseURL: GO.baseURL,
          admit: () => true, finish: r => { finished.push(r) },
        })
      }),
    }
    const host = await adapterHost(() => { throw Error('must not send') }, late as never)
    try {
      const it = host.ctx.llm.stream(request('late-lease'))[Symbol.asyncIterator]()
      const pending = it.next()
      await sleep(20)
      expect(await within(it.return!())).not.toBe('timeout')
      await pending.catch(() => {})
      grant()
      await sleep(20)
      expect(finished.map(r => r.state)).toEqual(['unsent'])
      expect(host.wire.calls).toHaveLength(0)
    } finally {
      await host.close()
    }
  })
})
