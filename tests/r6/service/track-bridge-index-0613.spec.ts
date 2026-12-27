/** 0.6.13 Track 4 (t4-bridge): what the Bridge reads from `project()` and what DSH's `session/disposed` leaves of its mark.
 * - BUG-01: the official balance never counts in `projection.lines` (INV-04.3: T3's work never pays), whatever the switch.
 * - BUG-04: the Bridge's capacity is Flash 1214's, even while the bound main session chats with another model.
 * - BUG-11: a session the Bridge marked keeps its mark while its step still runs, even after DSH disposed it.
 * - Lead additions: `officialBalanceServesT3: false` on every projection, and a non-blocking `refresh()`. */
import { afterEach, describe, expect, it } from 'vitest'
import { SUBSCRIPTIONS_UNAVAILABLE, SubscriptionDispatches } from '../../../subscription/bridge-port.ts'
import type { LiveView } from '../../../subscription/contracts.ts'
import { GLM, having, open } from '../any-model/accounts.ts'
import { MIN, SEC, groupOf, world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })

type Channel = NonNullable<LiveView['channels']>[number]
const ch = (id: string, billing: 'subscription' | 'payg', usable: number, more: Partial<Channel> = {}) =>
  ({ id, name: id, shortName: id, billing, enabled: true, limit: usable || 2, limitSource: 'default', usable, ...more }) as unknown as Channel
const official = (usable = 4) => ch('deepseek-api', 'payg', usable, { quota: 'deepseek', paidApproved: true } as Partial<Channel>)
const project = (channels: Channel[] | undefined, pick = 'auto') =>
  new SubscriptionDispatches().project(undefined, { pick, meters: {}, channels } as never)

describe('BUG-01 · projection.lines counts subscriptions only', () => {
  it('official balance switched on adds no seat: auto, pinned to official, or subscriptions all used up', () => {
    const subs = [ch('go', 'subscription', 2), ch('ollama', 'subscription', 3)]
    expect(project([...subs, official()])).toMatchObject({ lines: 5, officialBalanceEnabled: true, officialBalanceServesT3: false })
    expect(project([...subs, official()], 'deepseek-api').lines, 'owner pinned the official balance').toBe(5)
    expect(project([ch('go', 'subscription', 0), ch('ollama', 'subscription', 0), official()]).lines, 'no subscription seat').toBeUndefined()
    expect(project([...subs, official()], 'go').lines, 'a pinned subscription line: its own seats').toBe(2)
  })

  it('officialBalanceServesT3 is false on every projection, with or without channels', () => {
    expect(project(undefined)).toMatchObject({ officialBalanceServesT3: false })
    expect(project([])).toMatchObject({ officialBalanceServesT3: false })
    expect(project([ch('go', 'subscription', 2)])).toMatchObject({ officialBalanceServesT3: false })
    expect(project([official()])).toMatchObject({ officialBalanceEnabled: true, officialBalanceServesT3: false })
  })

  it('real plugin: Go 2 + Ollama 3 with the official balance on (limit 4) gives the Bridge 5, never 9', async () => {
    const x = w = await world({ lines: { go: 2, ol: 3, pay: 4 } })
    const paid = x.access.view('').channels?.find(c => c.id === 'deepseek-api')
    expect(paid, 'the official balance is on and would have counted').toMatchObject({ enabled: true, paidApproved: true })
    expect(paid!.usable ?? paid!.limit).toBeGreaterThan(0)
    expect(x.project('')).toMatchObject({ lines: 5, officialBalanceEnabled: true, officialBalanceServesT3: false })
    await x.pick('owner', 'official')
    expect(x.project('owner').lines, 'owner pinned the official balance: still subscription seats only').toBe(5)
    x.readings.go.spent = { back: Date.now() + 10 * MIN }
    x.readings.ol.spent = { back: Date.now() + 10 * MIN }
    await x.rpc({ kind: 'refresh' })
    const out = x.project('')
    expect(out.lines, 'no subscription seat: none for the Bridge').toBeUndefined()
    expect(out).toMatchObject({ officialBalanceEnabled: true, officialBalanceServesT3: false })
  })
})

describe('BUG-04 · project() is Flash 1214 capacity, whatever model the main session uses', () => {
  it('main session on GLM-5.3 (only Go has it): the Bridge still sees Go 2 + Ollama 3, both usable; the panel still says Ollama lacks GLM', async () => {
    const x = w = await open({ lines: { go: 2, ol: 3 }, models: having(['go'], GLM) }, GLM)
    expect(x.project('main').lines).toBe(5)
    x.use('main', GLM)
    const p = x.project('main')
    expect(p.lines, 'Flash 1214 seats on both accounts').toBe(5)
    expect(p.accounts?.map(a => [a.group, a.usable])).toEqual(expect.arrayContaining([[groupOf('go'), true], [groupOf('ol'), true]]))
    expect(p.accounts?.filter(a => a.status.kind === 'absent')).toEqual([])
    const panel = await x.panel('main')
    expect(panel.model?.id).toBe(GLM)
    expect(panel.accounts!.filter(a => a.status.kind === 'absent').map(a => a.group)).toContain(groupOf('ol'))
    expect(x.project('main').lines, 'reading the panel changes nothing for the Bridge').toBe(5)
  })
})

describe('BUG-11 · session/disposed keeps the Bridge mark until the running step ends', () => {
  it('a subagent of the disposed, still-sending marked session never pays; it waits for subscription seats', async () => {
    const x = w = await world({ lines: { go: 2, ol: 1, pay: 1 } })
    await x.hold('x', 'ol')
    const mark = x.t3('M')
    await x.auto('M', 'agent-message')
    expect(x.last('M').line, 'T3 takes one Go seat and leaves the owner the other').toBe('go')
    const y = await x.hold('y', 'go')
    x.child('C', 'M')
    // DSH disposes M while its step still holds Go; the host still answers for M during the synchronous emit.
    x.ctx.emit('session/disposed', x.ctx.sessions.get('M'))
    await x.pass()
    await x.auto('C', 'agent-message')
    await x.pass(30 * SEC)
    expect(x.log('C'), 'every subscription seat is busy: the child waits, it does not overflow to the official balance').toEqual([])
    expect(x.paid()).toBe(0)
    await x.last('M').ok()
    await y.ok()
    await x.pass()
    expect(x.last('C').line, 'once two Go seats free, the child takes one').toBe('go')
    await x.last('C').ok()
    expect(x.paid()).toBe(0)
    // The Bridge lets go later: harmless after the session was swept.
    expect(() => { mark.unmark(); mark.unwatch() }).not.toThrow()
  })

  it('an idle marked session is forgotten at once on dispose (the mark goes with it)', async () => {
    const x = w = await world({ lines: { go: 1, ol: 1, pay: 1 } })
    x.t3('idle')
    x.access.pick('idle', 'go', 't3')
    expect(x.access.view('idle').pick).toBe('go')
    await x.release('idle')
    expect(x.access.view('idle').pick, 'a disposed idle session keeps nothing').toBe('auto')
  })
})

describe('lead addition · refresh() asks fresh subscription readings, without blocking', () => {
  it('reads stale subscription meters (not the official balance) with no work-routes.json; refused once the plugin is gone', async () => {
    const x = w = await world({ lines: { go: 1, ol: 1, pay: 1 } })
    await x.pass(2 * MIN)
    const before = x.reads.length
    await x.pass()
    expect(x.reads.length, 'nothing reads on its own meanwhile').toBe(before)
    const svc = x.access
    expect(svc.refresh!()).toBeUndefined()
    await x.pass()
    const fresh = x.reads.slice(before).map(r => r.line)
    expect(new Set(fresh)).toEqual(new Set(['go', 'ol']))
    await x.unload()
    expect(() => svc.refresh!()).toThrow(SUBSCRIPTIONS_UNAVAILABLE)
  })
})
