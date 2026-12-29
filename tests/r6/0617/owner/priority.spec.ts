import { describe, expect, it } from 'vitest'
import { gatewayRefusal } from '../../../../subscription/harness/error-hints.mjs'
import { done, frame, ownerFixture } from './fixture.ts'

const status = { kind: 'gatewayStatus' } as const
describe('foreground priority on the live Lines instance', () => {
  it('serves an external tool while a desktop request holds another seat', async () => {
    const f = await ownerFixture({ off: true })
    try {
      await f.lines.verify('nanoPlan')
      const desktop = await f.lines.acquire('main', new AbortController().signal, undefined, undefined, { primary: true })
      const { port } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
      const { token } = await f.issue('hermes', 'openai-chat')
      const ask = () => fetch('http://127.0.0.1:' + port + '/v1/chat/completions', { method: 'POST',
        headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'x' }] }) })
      expect((await ask()).status).toBe(200)
      expect(f.lines.seatsOut()).toBe(1)
      desktop.finish({ state: 'unsent' })
      expect((await ask()).status).toBe(200)
      expect(f.lines.sessionCount()).toBe(1)
      expect(f.lines.queued()).toBe(0)
    } finally { await f.close() }
  })

  it.each(['credentials', 'before-send', 'after-first-frame', 'backpressure'])('returns the seat synchronously during %s', async at => {
    const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    let sends = 0, aborted = false
    const f = await ownerFixture({
      limit: 1,
      resolveCredential: async ref => {
        if (at === 'credentials') { reached.resolve(); await resume.promise }
        return { value: 'offline-key-' + ref }
      },
      transport: async function* (_, __, admit, signal) {
        signal.addEventListener('abort', () => { aborted = true })
        if (at === 'before-send') { reached.resolve(); await resume.promise }
        if (!admit()) return
        sends++
        if (at === 'backpressure') {
          const data = Buffer.from(frame({ content: 'x'.repeat(48_000) }))
          for (let i = 0; i < 300; i++) yield data
        } else yield Buffer.from(frame({ content: 'first' }))
        await resume.promise
        yield Buffer.from(done)
      },
    })
    try {
      f.lines.setTotalLimit(1)
      const { token } = await f.issue('hermes', 'openai-chat')
      const pending = f.post(token, { stream: true }).catch(() => undefined)
      const committed = at === 'after-first-frame' || at === 'backpressure'
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      if (committed) {
        const response = await pending
        expect(response?.status).toBe(200)
        reader = response!.body!.getReader()
        if (at === 'after-first-frame') expect(await reader.read()).toHaveProperty('done', false)
      } else await reached.promise
      expect(f.lines.seatsOut()).toBe(1)
      expect((await f.command(status)).activeClients).toBe(1)
      const desktop = f.lines.acquire('main', new AbortController().signal, undefined, undefined, { primary: true, subscriptionOnly: true })
      expect(f.lines.seatsOut()).toBe(1)
      expect(f.lines.queued()).toBe(0)
      expect((await f.command(status)).leases).toEqual({ held: 0, active: 0, uncertain: 0 })
      if (at !== 'credentials') expect(aborted).toBe(true)
      const seat = await desktop
      expect(seat.billing).toBe('subscription')
      seat.finish({ state: 'unsent' })
      // The answer does not wait for the credential store or the upstream.
      if (reader) await expect((async () => { while (!(await reader.read()).done); })()).rejects.toThrow()
      else {
        const res = await pending
        expect(res?.status).toBe(503)
        expect(await res!.json()).toEqual({ error: { type: 'server_error', code: 'upstream_error', message: gatewayRefusal('moment') } })
      }
      resume.resolve()
      expect(sends).toBe(at === 'before-send' || at === 'credentials' ? 0 : 1)
    } finally { resume.resolve(); await f.close() }
  })

  it('shares group and key limits with a sibling, preserving total occupancy for non-candidates', async () => {
    const f = await ownerFixture({ limit: 1, sibling: true })
    try {
      const take = (ids: string[], i: number) => f.lines.tryGatewaySeat({ ids: new Set(ids),
        sessionId: 'ephemeral-aux:gateway:' + i, deadline: Date.now() + 5000 })
      const a = take(['nanoPlan'], 1)!
      expect(a.admit()).toBe(true)
      expect(take(['nanoPlan2'], 2)).toBeUndefined()
      expect(take(['nanoPlan'], 3)).toBeUndefined()
      a.finish({ state: 'ok' })
      const plan = f.lines.endpointPlan()
      plan.groups.find(g => g.id === 'nanoPlan')!.limit = 2
      f.lines.save(plan)
      const b = take(['nanoPlan2'], 4)!
      expect(b.admit()).toBe(true)
      f.lines.setTotalLimit(1)
      expect(take(['nanoPlan'], 5)).toBeUndefined()
      b.finish({ state: 'ok' })
      expect(f.lines.sessionCount()).toBe(0)
      expect(f.lines.seatsOut()).toBe(0)
      expect(f.reads).toEqual(['nanoPlan', 'nanoPlan2', 'nano'])
    } finally { await f.close() }
  })
})
