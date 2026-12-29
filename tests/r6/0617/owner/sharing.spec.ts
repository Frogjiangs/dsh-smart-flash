/** Sharing seats with the desktop: who has to wait, for how long, and that nobody is stopped again and again. */
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { createSmartFlashOwner } from '../../../../subscription/gateway-owner.ts'
import { stopwatch } from '../../clock.ts'
import { done, frame, meter, nanoMeter, ownerFixture, peer } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const real = Date.now
let ahead = 0, held: number | undefined
Date.now = () => (held ?? real()) + ahead
/** The clock stands still, so what a slow machine takes on its way does not count. `go` lets it run on from there. */
const hold = () => { held ??= real() }
const go = () => { if (held !== undefined) ahead -= real() - held; held = undefined }
afterEach(() => { ahead = 0; held = undefined })

async function only(f: Fixture, ...ids: string[]) {
  const plan = f.lines.endpointPlan()
  for (const e of plan.endpoints) e.enabled = ids.includes(e.id)
  f.lines.save(plan)
  for (const id of ids) await f.lines.verify(id)
}
/** Later, with fresh readings, so that only the seats decide. */
async function later(f: Fixture, ms: number, ...ids: string[]) {
  ahead += ms
  for (const id of ids) { f.meters[id] = id === 'go' ? meter() : nanoMeter(20, true); await f.lines.verify(id) }
}
let seq = 0
function outside(f: Fixture, ...ids: string[]) {
  const preempt = vi.fn(), waits: number[] = []
  const seat = f.lines.tryGatewaySeat({ ids: new Set(ids), sessionId: 'ephemeral-aux:gateway:' + ++seq, deadline: Date.now() + 120_000,
    occupant: { committed: false, preempt }, onWait: at => waits.push(at - Date.now()) })
  preempt.mockImplementation(() => seat!.finish({ state: 'cancelled' }))
  return { seat, preempt, waits }
}
const desktop = (f: Fixture, id = 'main') => f.lines.acquire(id, AbortSignal.timeout(20_000), undefined, undefined, { primary: true, subscriptionOnly: true })
async function step(f: Fixture, id = 'main') {
  const seat = await desktop(f, id)
  expect(seat.admit()).toBe(true)
  return () => seat.finish({ state: 'ok' })
}

it('leaves a seat the desktop took back alone until the desktop has been away for 12 seconds', async () => {
  const f = await ownerFixture({ limit: 1 })
  try {
    await only(f, 'nanoPlan')
    hold()
    const first = outside(f, 'nanoPlan')
    ;(await step(f))()
    expect(first.preempt).toHaveBeenCalledOnce()
    for (let n = 0; n < 4; n++) {
      ahead += 5000
      const between = outside(f, 'nanoPlan')
      expect(between.seat).toBeUndefined()
      expect(Math.min(...between.waits)).toBeGreaterThan(6900)
      expect(Math.min(...between.waits)).toBeLessThanOrEqual(7000)
      ;(await step(f))()
    }
    await later(f, 11_900, 'nanoPlan')
    expect(outside(f, 'nanoPlan').seat).toBeUndefined()
    await later(f, 200, 'nanoPlan')
    expect(outside(f, 'nanoPlan').seat).toBeDefined()
  } finally { await f.close() }
})

it('keeps as many seats as the desktop just used, and gives back the ones it stopped using', async () => {
  const f = await ownerFixture({ limit: 2 })
  try {
    await only(f, 'nanoPlan')
    const first = outside(f, 'nanoPlan')
    const endA = await step(f, 'a'), endB = await step(f, 'b')
    expect(first.preempt).toHaveBeenCalledOnce()
    endA(); endB()
    expect(outside(f, 'nanoPlan').seat).toBeUndefined()
    // One chat goes on. The seat of the other one is free again after its 12 seconds.
    ahead += 8000
    ;(await step(f, 'a'))()
    expect(outside(f, 'nanoPlan').seat).toBeUndefined()
    await later(f, 5000, 'nanoPlan')
    expect(outside(f, 'nanoPlan').seat).toBeDefined()
  } finally { await f.close() }
})

it('also waits when the desktop needed the total limit rather than the account', async () => {
  const f = await ownerFixture({ limit: 2 })
  try {
    await only(f, 'nanoPlan', 'go')
    f.lines.setTotalLimit(1)
    f.lines.pick('main', 'nanogpt-subscription')
    const first = outside(f, 'go')
    ;(await step(f))()
    expect(first.preempt).toHaveBeenCalledOnce()
    expect(outside(f, 'go').seat).toBeUndefined()
    await later(f, 12_100, 'go', 'nanoPlan')
    expect(outside(f, 'go').seat).toBeDefined()
  } finally { await f.close() }
})

it('reserves nothing extra where the desktop never had to take a seat back', async () => {
  const f = await ownerFixture({ limit: 2 })
  try {
    await only(f, 'nanoPlan')
    ;(await step(f))()
    expect(outside(f, 'nanoPlan').seat).toBeDefined()
  } finally { await f.close() }
})

it('gives the free seat beside a working desktop chat away, and keeps one when no chat is working', async () => {
  const f = await ownerFixture({ limit: 2 })
  try {
    await only(f, 'nanoPlan')
    const end = await step(f), beside = outside(f, 'nanoPlan')
    expect(beside.seat).toBeDefined()
    expect(outside(f, 'nanoPlan').seat).toBeUndefined()
    // Between two steps, and while the user reads: the last seat stays free, so the next step never has to stop anyone.
    end()
    for (let n = 0; n < 5; n++) {
      ahead += 8000
      expect(outside(f, 'nanoPlan').seat).toBeUndefined()
      const next = await step(f)
      expect(outside(f, 'nanoPlan').seat).toBeUndefined()
      next()
    }
    expect(beside.preempt).not.toHaveBeenCalled()
    beside.seat!.finish({ state: 'ok' })
    const alone = outside(f, 'nanoPlan')
    expect(alone.seat).toBeDefined()
    expect(outside(f, 'nanoPlan').seat).toBeUndefined()
    await later(f, 5 * 60_000 + 1000, 'nanoPlan')
    expect(outside(f, 'nanoPlan').seat).toBeDefined()
  } finally { await f.close() }
})

it('stops one outside tool for a second desktop chat, once, and only when no seat is free', async () => {
  const f = await ownerFixture({ limit: 3 })
  try {
    await only(f, 'nanoPlan')
    const endA = await step(f, 'a'), tools = [outside(f, 'nanoPlan'), outside(f, 'nanoPlan')]
    expect(tools.map(t => !!t.seat)).toEqual([true, true])
    let endB = await step(f, 'b')
    const stopped = () => tools.reduce((n, t) => n + t.preempt.mock.calls.length, 0)
    expect(stopped()).toBe(1)
    for (let n = 0; n < 4; n++) {
      endB()
      ahead += 3000
      expect(outside(f, 'nanoPlan').seat).toBeUndefined()
      endB = await step(f, 'b')
    }
    expect(stopped()).toBe(1)
    endB()
    await later(f, 12_100, 'nanoPlan')
    expect(outside(f, 'nanoPlan').seat).toBeDefined()
    endA()
  } finally { await f.close() }
})

it('still keeps a seat where another recent chat has its own account', async () => {
  const f = await ownerFixture({ limit: 2 })
  try {
    await only(f, 'go', 'nanoPlan')
    f.lines.pick('here', 'go')
    f.lines.pick('there', 'nanogpt-subscription')
    ;(await step(f, 'there'))()
    const end = await step(f, 'here'), took = []
    for (let n = 0; n < 4; n++) took.push(outside(f, 'go', 'nanoPlan').seat?.endpointId)
    expect(took.filter(Boolean).sort()).toEqual(['go', 'nanoPlan'])
    end()
  } finally { await f.close() }
})

it('stops an outside tool once, not at every desktop step, and then lets it finish', async () => {
  let sent = 0
  const f = await ownerFixture({ limit: 1, transport: async function* (_, __, admit, signal) {
    if (!admit()) return
    // The first one would run for long. Only being stopped ends it.
    if (!sent++) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
    yield Buffer.from(frame({ content: 'ok' }) + done)
  } })
  try {
    await only(f, 'nanoPlan')
    const { token } = await f.issue('pi', 'openai-chat'), replies: number[] = []
    const tool = (async () => { while (!replies.includes(200)) { const r = await f.post(token); await r.text(); replies.push(r.status) } })()
    await vi.waitFor(() => expect(sent).toBe(1))
    for (let n = 0; n < 6; n++) { const end = await step(f); await sleep(30); end(); await sleep(30) }
    await vi.waitFor(() => expect(replies).toHaveLength(1))
    expect({ sent, replies }).toEqual({ sent: 1, replies: [503] })
    await later(f, 12_100, 'nanoPlan')
    f.lines.checkLinesChanged()
    await tool
    expect({ sent, replies }).toEqual({ sent: 2, replies: [503, 200] })
  } finally { await f.close() }
})

it('keeps a desktop chat on the account that has its cache: one outside request gives way, the chat does not move', async () => {
  const f = await ownerFixture({ limit: 1 })
  try {
    await only(f, 'go', 'nanoPlan')
    f.lines.pick('main', 'nanogpt-subscription')
    ;(await step(f))()
    f.lines.pick('main', 'auto')
    const tool = outside(f, 'nanoPlan')
    expect(tool.seat).toBeDefined()
    const next = await desktop(f)
    expect(tool.preempt).toHaveBeenCalledTimes(1)
    expect(next.endpointId).toBe('nanoPlan')
    next.finish({ state: 'unsent' })
  } finally { await f.close() }
})

it('holds outside requests back only from accounts the waiting desktop chat can use', async () => {
  // An off-peak home waits for its seat. At peak prices the cheaper alternative wins immediately.
  held = Date.UTC(2026, 11, 20, 15)
  const f = await ownerFixture({ limit: 2 }), stop = new AbortController()
  const wait = (id: string) => f.lines.acquire(id, stop.signal, undefined, undefined, { primary: true, subscriptionOnly: true, until: Date.now() + 6 * 3_600_000 }).catch(() => undefined)
  try {
    await only(f, 'go', 'nanoPlan')
    for (const id of ['a', 'b', 'only go', 'any']) f.lines.pick(id, 'go')
    ;(await step(f, 'any'))()
    f.lines.pick('any', 'auto')
    const endA = await step(f, 'a'), endB = await step(f, 'b')
    const first = wait('only go')
    expect(f.lines.queued()).toBe(1)
    const other = outside(f, 'go', 'nanoPlan')
    expect(other.seat?.endpointId).toBe('nanoPlan')
    other.seat!.finish({ state: 'ok' })
    // This one waits for its own account too, but may go to the other one any moment.
    const second = wait('any')
    expect(f.lines.queued()).toBe(2)
    expect(outside(f, 'go', 'nanoPlan').seat).toBeUndefined()
    stop.abort()
    await Promise.all([first, second])
    endA(); endB()
  } finally { stop.abort(); await f.close() }
})

it('leaves a busy home after 15 seconds for a free account of another provider', async () => {
  const f = await ownerFixture({ limit: 1 })
  try {
    await only(f, 'go', 'nanoPlan')
    await f.command({ kind: 'setGatewayMeteredPools', allow: true })
    const { token } = await f.issue('pi', 'openai-chat')
    expect((await f.post(token)).status).toBe(200)
    const home = f.resolved.at(-1) === 'TEST_go' ? 'go' : 'nanoPlan', other = home === 'go' ? 'nanoPlan' : 'go'
    const busy = outside(f, home)
    const watch = vi.spyOn(f.lines, 'onLinesChanged')
    const waiting = f.post(token)
    await vi.waitFor(() => expect(watch).toHaveBeenCalled())
    expect(f.sent).toHaveLength(1)
    ahead += 15_100
    f.lines.checkLinesChanged()
    expect((await waiting).status).toBe(200)
    expect(f.resolved.at(-1)).toBe('TEST_' + other)
    busy.seat!.finish({ state: 'ok' })
  } finally { await f.close() }
})

/** What a killed DSH leaves behind: requests nobody has settled. They count until their deadline. */
function crashed(f: Fixture, account: string, count: number, ms: number) {
  const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
  const row = db.prepare('SELECT * FROM leases LIMIT 1').get() as Record<string, string | number>
  for (let n = 0; n < count; n++) {
    const next = { ...row, lease_id: account + n, attempt_id: account + n, request_id: account + n, account_id: account, state: 'active', deadline: Date.now() + ms }
    db.prepare(`INSERT INTO leases(${Object.keys(next).join()}) VALUES (${Object.keys(next).map(() => '?').join()})`).run(...Object.values(next))
  }
  db.close()
}
it.each(['the same account', 'another account'])('waits for seats a crashed DSH still holds, or uses %s', async which => {
  const f = await ownerFixture()
  try {
    await only(f, 'nanoPlan', 'go')
    await f.command({ kind: 'setGatewayMeteredPools', allow: which === 'another account' })
    const { token } = await f.issue('pi', 'openai-chat')
    expect((await f.post(token)).status).toBe(200)
    const home = f.resolved.at(-1)!.slice(5)
    await f.owner.stop()
    // Starting up takes nothing from the second and a half.
    hold()
    crashed(f, home, 2, 1500)
    const owner = createSmartFlashOwner(f.deps)
    try {
      let now: any
      await vi.waitFor(async () => expect(now = await owner.command({ kind: 'gatewayStatus' }, peer())).toMatchObject({ phase: 'running', allowMeteredPools: which === 'another account' }))
      expect(now.leases.uncertain).toBe(2)
      go()
      const started = performance.now(), took = stopwatch()
      const reply = await fetch('http://127.0.0.1:' + now.port + '/v1/chat/completions', { method: 'POST',
        headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'question' }] }) })
      expect(reply.status).toBe(200)
      if (which === 'another account') {
        expect(f.resolved.at(-1)).not.toBe('TEST_' + home)
        expect(took()).toBeLessThan(900)
      } else expect(performance.now() - started).toBeGreaterThan(900)
    } finally { await owner.stop() }
  } finally { await f.close() }
})
