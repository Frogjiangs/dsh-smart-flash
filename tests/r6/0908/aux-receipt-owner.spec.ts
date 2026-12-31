import { expect, it, vi } from 'vitest'
import type { LiveViewExt } from '../../../subscription/client-live-helpers.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines } from '../../../subscription/lines.ts'
import { balanceCapacity } from '../../../subscription/receipt-balance.ts'
import { targetOf } from '../lite-router.ts'
import { Checks, MemoryStore, plan, signal, useClock } from '../routing/harness.ts'
import { endpointOf, groupOf, world } from '../service/seat-decision-rig.ts'

it('includes proven auxiliary usage in its subscription balance only when enabled', async () => {
  const w = await world({ lines: { ol: 1 }, left: { ol: 12 } })
  const id = 'synthetic-chat'
  const read = async () => (await w.panel(id)) as LiveViewExt
  const samples = (view: LiveViewExt, withAuxiliary: boolean) =>
    balanceCapacity(view, view.receipts, Date.now(), withAuxiliary)

  try {
    await w.say(id)
    expect(w.last(id).line).toBe('ol')
    await w.last(id).ok()
    await w.aux(id)
    expect(w.last(id)).toMatchObject({ line: 'ol', purpose: 'session-title', paid: false })
    await w.last(id).ok()
    const single = await read()
    expect(single.receipts).toHaveLength(2)
    expect(samples(single, true)).toEqual([])

    await w.say(id)
    expect(w.last(id).line).toBe('ol')
    await w.last(id).ok()
    const view = await read()
    const aux = view.receipts.find(row => row.auxiliary)
    expect(aux).toMatchObject({
      route: 'ollama', endpointId: endpointOf('ol'), model: 'deepseek-v4.1-flash:1214',
      state: 'ok', input: 1000, output: 5, sentAt: expect.any(Number),
    })
    expect(aux).not.toHaveProperty('routeReason')
    expect(samples(view, false)).toMatchObject([{
      group: groupOf('ol'), remaining: 12, plan: { samples: 2, auxiliarySamples: 0 },
    }])
    expect(samples(view, true)).toMatchObject([{
      group: groupOf('ol'), remaining: 12, plan: { samples: 3, auxiliarySamples: 1 },
    }])
    expect(aux).toHaveProperty('bindingChanged', false)
    expect(w.paid()).toBe(0)

    w.ctx.emit('credentials/reference-updated', 'KEY_ol')
    await w.pass()
    const changed = await read()
    expect(changed.receipts.find(row => row.auxiliary)).toHaveProperty('bindingChanged', true)
    expect(samples(changed, true)).toEqual([])
    expect(w.paid()).toBe(0)
  } finally {
    await w.close()
  }
})

it('pairs a shared meter with the credential that sent the auxiliary request', async () => {
  const groups = ['main', 'other'].map(id => ({ id, route: 'ollama' as const, limit: 2 }))
  const endpoints = [
    { id: 'a', group: 'main', route: 'ollama' as const, limit: 2, providerRef: 'provider-a' },
    { id: 'alias', group: 'other', route: 'ollama' as const, limit: 2, providerRef: 'provider-alias' },
  ]
  const store = Object.assign(new MemoryStore(plan(groups, endpoints)), { unreadable: false })
  const checks = new Checks()
  useClock()
  const router = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, check: checks.check })
  try {
    const boundIds = new Set(['a', 'alias', 'b'])
    router.trackBindings(rows => rows.filter(ep => boundIds.has(ep.id)).map(ep => {
      const { provider, baseURL: url } = targetOf({ ...ep, enabled: true })
      return { id: ep.id, route: ep.route, provider, ref: ep.id === 'b' ? 'OTHER_REF' : 'SHARED_REF', url }
    }))
    await router.refresh()
    const seat = await router.acquire('chat', signal(), undefined, 'session-title', {
      excludeEndpoints: ['alias'], until: Date.now(),
    })
    expect(seat.admit()).toBe(true)
    seat.finish({ state: 'ok', usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 } })

    const read = () => router.view('chat')
    expect(read().receipts).toMatchObject([{ endpointId: 'a', auxiliary: true, state: 'ok', bindingChanged: false }])
    store.unreadable = true
    expect(read().receipts[0]).not.toHaveProperty('bindingChanged')
    store.unreadable = false
    expect(read().receipts[0]).toHaveProperty('bindingChanged', false)

    checks.reply.set('b', { kind: 'ok', includedUsd: 7 })
    const next = router.endpointPlan()
    next.endpoints.push({
      id: 'b', route: 'ollama', group: 'other', limit: 2, label: 'Independent account',
      providerRef: 'provider-b', enabled: true,
    })
    router.save(next)
    await vi.advanceTimersByTimeAsync(1000)
    await router.verify('b')
    const view = read()
    expect(view.accounts.find(account => account.endpointIds?.includes('a'))?.meter?.includedUsd).toBe(7)
    expect(view.receipts[0]).not.toHaveProperty('bindingChanged')
  } finally {
    router.dispose()
    vi.useRealTimers()
  }
})
