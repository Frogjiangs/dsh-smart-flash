/** The gateway stays on all day. What it costs while no tool uses it, and what the first request after that finds. */
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { meter, nanoMeter, ownerFixture } from '../0617/owner/fixture.ts'

const minute = 60_000, hour = 60 * minute
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }) })
afterEach(() => { vi.useRealTimers() })

async function pass(ms: number, step = 30_000) {
  for (let gone = 0; gone < ms; gone += step) {
    vi.advanceTimersByTime(step)
    await new Promise(resolve => setImmediate(resolve))
  }
}

/** One account behind the gateway. `log` keeps the order of its readings and of the requests sent to it. */
async function rig(percent = () => 20) {
  const log: string[] = []
  let answer: Promise<void> | undefined
  const f = await ownerFixture({ checks: { nanoPlan: async ep => {
    const { ref, ...target } = f.deps.profileOf(ep).target
    log.push('read')
    await answer
    log.push('answered')
    return { ...target, provider: ref, account: ep.id, ...nanoMeter(percent(), true) }
  } }, off: true })
  const { transport } = f.deps
  f.deps.transport = (...args) => { log.push('sent'); return transport!(...args) }
  await f.lines.verify('nanoPlan')
  const { port } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
  const { token } = await f.issue('pi', 'openai-chat')
  const call = (path: string, body?: object) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }) })
  const ask = async () => {
    const response = await call('/v1/chat/completions', { model: f.model, messages: [{ role: 'user', content: 'question' }] })
    await response.text()
    return response.status
  }
  const reads = () => log.filter(what => what === 'read').length
  const saved = <T>(read: (db: DatabaseSync) => T) => {
    const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
    try { return read(db) } finally { db.close() }
  }
  const revision = () => saved(db => (db.prepare('SELECT revision FROM pool_meta').get() as { revision: number }).revision)
  return { f, ask, call, log, reads, revision, saved, hold(until: Promise<void> | undefined) { answer = until } }
}

it('reads no quota and writes nothing while nobody uses it, then waits for one reading and goes on as before', async () => {
  const r = await rig()
  try {
    expect(await r.ask()).toBe(200)
    // A conversation keeps its account for half an hour. Until then every request must find fresh readings.
    await pass(20 * minute)
    const early = r.reads()
    await pass(10 * minute)
    expect(r.reads() - early).toBeGreaterThanOrEqual(8)
    const atHalfHour = r.reads()
    await pass(10 * minute)
    expect(r.reads()).toBe(atHalfHour)

    const reads = r.reads(), revision = r.revision()
    await pass(6 * hour)
    expect(r.reads() - reads).toBe(0)
    expect(r.revision() - revision).toBe(0)

    const { promise, resolve } = Promise.withResolvers<void>()
    r.hold(promise)
    r.log.length = 0
    const first = r.ask()
    await vi.waitFor(() => { expect(r.log).toEqual(['read']) }, { interval: 5 })
    resolve()
    r.hold(undefined)
    expect(await first).toBe(200)
    expect(r.log).toEqual(['read', 'answered', 'sent'])
    await pass(5 * minute)
    expect(r.reads()).toBeGreaterThanOrEqual(4)
  } finally { await r.f.close() }
}, 60_000)

it('checks again when a tool wakes before the first timer tick after a short sleep', async () => {
  const r = await rig()
  try {
    expect(await r.ask()).toBe(200)
    r.log.length = 0
    vi.setSystemTime(Date.now() + 5 * minute)
    expect(await r.ask()).toBe(200)
    expect(r.log).toEqual(['read', 'answered', 'sent'])
  } finally { await r.f.close() }
})

it.each(['ready', 'timed out'] as const)('waits up to 15 seconds for a recent chat’s own quota reading (%s)', async outcome => {
  const r = await rig(), held = Promise.withResolvers<void>()
  try {
    expect(await r.ask()).toBe(200)
    await r.f.command({ kind: 'setGatewayMeteredPools', allow: true })
    r.hold(held.promise)
    vi.setSystemTime(Date.now() + 5 * minute)
    r.f.meters.go = meter()
    await pass(30_000)
    const watch = vi.spyOn(r.f.lines, 'onLinesChanged')
    const next = r.ask()
    await vi.waitFor(() => expect(watch).toHaveBeenCalled(), { interval: 5 })
    expect(r.f.sent).toHaveLength(1)
    if (outcome === 'ready') held.resolve()
    else await vi.advanceTimersByTimeAsync(15_000)
    expect(await next).toBe(200)
    expect(r.f.resolved.at(-1)).toBe(outcome === 'ready' ? 'TEST_nanoPlan' : 'TEST_go')
  } finally { held.resolve(); await r.f.close() }
})

it('never tries an unconfirmed account if the only proven one ran out overnight', async () => {
  let percent = 20
  const r = await rig(() => percent)
  try {
    expect(await r.ask()).toBe(200)
    vi.setSystemTime(Date.now() + 8 * hour)
    r.f.meters.go = meter()
    await r.f.lines.verify('go')
    percent = 100
    r.log.length = 0
    expect(await r.ask()).toBe(503)
    expect(r.log).toEqual(['read', 'answered'])
    expect(r.f.sent).toHaveLength(1)
    expect(r.f.resolved).not.toContain('TEST_go')
  } finally { await r.f.close() }
})

it('revoking a resting account does not start another quota request for it', async () => {
  const r = await rig()
  try {
    await r.f.command({ kind: 'setGatewayMeteredPools', allow: true })
    await r.f.lines.verify('go')
    vi.setSystemTime(Date.now() + 8 * hour)
    r.f.reads.length = 0
    await r.f.command({ kind: 'setGatewayMeteredPools', allow: false })
    expect(r.f.reads).not.toContain('go')
  } finally { await r.f.close() }
})

it('turning off a resting gateway does not start another quota request', async () => {
  const r = await rig()
  try {
    vi.setSystemTime(Date.now() + 8 * hour)
    r.log.length = 0
    await r.f.command({ kind: 'setGatewayEnabled', enabled: false })
    expect(r.log).toEqual([])
  } finally { await r.f.close() }
})

it('answers the first request when the used-up quota came back in the meantime', async () => {
  let percent = 20
  const r = await rig(() => percent)
  try {
    expect(await r.ask()).toBe(200)
    percent = 100
    await pass(5 * minute)
    expect(await r.ask()).toBe(503)
    percent = 5
    // Its window ends an hour after the last reading, long after the gateway has stopped looking.
    await pass(4 * hour)
    r.log.length = 0
    expect(await r.ask()).toBe(200)
    expect(r.log).toEqual(['read', 'answered', 'sent'])
  } finally { await r.f.close() }
}, 60_000)

it('still lists its models to a tool or to the settings page after hours of rest', async () => {
  for (const look of ['tool', 'page']) {
    const r = await rig()
    try {
      await pass(4 * hour)
      r.log.length = 0
      if (look === 'tool') {
        const { data } = await (await r.call('/v1/models')).json() as { data: { id: string }[] }
        expect(data.map(m => m.id)).toEqual([r.f.model])
      } else {
        const status = await r.f.command({ kind: 'gatewayStatus' })
        expect(status.models.map((m: { id: string }) => m.id)).toContain(r.f.model)
        expect(status.errorCode).toBeUndefined()
      }
      expect(r.log[0]).toBe('read')
    } finally { await r.f.close() }
  }
}, 60_000)

it('forgets old requests a few at a time even when earlier requests finished later', async () => {
  const r = await rig()
  try {
    expect(await r.ask()).toBe(200)
    r.saved(db => {
      const copy = db.prepare(`INSERT INTO leases SELECT ?1, ?1, scope, ?1, attempt_no, account_id, host, epoch, ?2, deadline, ?3, 1, quota_rev
        FROM leases WHERE state='finished' LIMIT 1`)
      db.exec('BEGIN')
      // A previous owner left a whole batch of uncertain requests that were only just reconciled.
      for (let i = 0; i < 10; i++) copy.run('recent' + i, 'finished', Date.now())
      for (let i = 0; i < 45; i++) copy.run('old' + i, 'finished', 1)
      copy.run('stuck', 'uncertain', 1)
      db.exec('COMMIT')
    })
    const left = () => r.saved(db => (db.prepare("SELECT count(*) AS n FROM leases WHERE lease_id LIKE 'old%'").get() as { n: number }).n)
    for (let before = 45; before > 0;) {
      await pass(30_000)
      const now = left()
      expect(before - now).toBeGreaterThan(0)
      expect(before - now).toBeLessThanOrEqual(20)
      before = now
      expect(await r.ask()).toBe(200)
    }
    expect(r.saved(db => db.prepare("SELECT state FROM leases WHERE lease_id='stuck'").get())).toEqual({ state: 'uncertain' })
    expect(r.saved(db => db.prepare("SELECT count(*) AS n FROM leases WHERE lease_id LIKE 'recent%'").get())).toEqual({ n: 10 })
    const status = await r.f.command({ kind: 'gatewayStatus' })
    expect(status.telemetry.clients[0].okCount).toBe(r.f.sent.length)
  } finally { await r.f.close() }
}, 60_000)
