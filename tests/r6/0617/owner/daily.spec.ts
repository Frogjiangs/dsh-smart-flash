import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { createSmartFlashOwner } from '../../../../subscription/gateway-owner.ts'
import { openClientCapsStore } from '../../../../subscription/gateway-client-caps-store.mjs'
import { gatewayRefusal } from '../../../../subscription/harness/error-hints.mjs'
import { done, frame, nanoMeter, ownerFixture, peer } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const status = { kind: 'gatewayStatus' } as const
const off = { kind: 'setGatewayEnabled', enabled: false } as const
const allow = { kind: 'setGatewayMeteredPools', allow: true } as const
const file = (f: Fixture) => join(f.root, 'gateway', 'state.json')
const reply = Buffer.from(frame({ content: 'ok' }) + done)
async function restart(f: Fixture) {
  await f.owner.stop()
  const owner = createSmartFlashOwner(f.deps)
  const read = () => owner.command(status, peer())
  await new Promise<void>(resolve => setImmediate(resolve))
  return { owner, read }
}

it('restores the listener and the same metered accounts after a late provider read, without a panel command', async () => {
  const f = await ownerFixture()
  try {
    const grant = await f.issue('pi', 'openai-chat')
    expect((await f.command(allow)).allowMeteredPools).toBe(true)
    const profile = f.profiles.go!
    delete f.profiles.go
    const { owner, read } = await restart(f)
    try {
      await vi.waitFor(async () => expect(await read()).toMatchObject({ phase: 'running', allowMeteredPools: false }))
      const state = readFileSync(file(f), 'utf8')
      for (const secret of [grant.token, 'test-go', 'TEST_go', 'offline-key-', 'opencode']) expect(state.includes(secret)).toBe(false)
      f.profiles.go = profile
      f.lines.checkLinesChanged()
      await vi.waitFor(async () => expect(await read()).toMatchObject({ phase: 'running', allowMeteredPools: true }))
      expect(readFileSync(file(f), 'utf8')).toBe(state)
      await owner.command(off, peer())
    } finally { await owner.stop() }
    const closed = await restart(f)
    try { expect(await closed.read()).toMatchObject({ phase: 'off', allowMeteredPools: false }) }
    finally { await closed.owner.stop() }
  } finally { await f.close() }
})

it('ignores an empty default provider slot until it is configured, including after reboot', async () => {
  const f = await ownerFixture()
  try {
    const plan = f.lines.endpointPlan()
    plan.endpoints.find(e => e.id === 'ollama')!.enabled = true
    const profile = f.profiles.ollama!
    delete f.profiles.ollama
    f.lines.save(plan)
    await f.lines.verify('go')
    expect((await f.command(allow)).allowMeteredPools).toBe(true)
    const { owner, read } = await restart(f)
    try {
      await vi.waitFor(async () => expect(await read()).toMatchObject({ phase: 'running', allowMeteredPools: true }))
      f.profiles.ollama = profile
      expect(await read()).toMatchObject({ allowMeteredPools: true, meteredPending: [{ id: 'ollama' }] })
    } finally { await owner.stop() }
  } finally { await f.close() }
})

it.each(['credential', 'account', 'revoke'] as const)('invalidates consent across restarts after %s', async change => {
  const f = await ownerFixture()
  try {
    await f.command(allow)
    if (change === 'revoke') await f.command({ ...allow, allow: false })
    await f.owner.stop()
    const resolve = f.deps.resolveCredential
    if (change === 'credential') f.deps.resolveCredential = async () => ({ value: 'replacement' })
    const profile = f.profiles.go!, oldRef = profile.apiKeyEnv
    if (change === 'account') profile.apiKeyEnv = 'OTHER'
    const { owner, read } = await restart(f)
    try {
      await vi.waitFor(async () => expect(await read()).toMatchObject({ phase: 'running', allowMeteredPools: false }))
    } finally { await owner.stop() }
    f.deps.resolveCredential = resolve
    profile.apiKeyEnv = oldRef
    const back = await restart(f)
    try {
      await vi.waitFor(async () => expect(await back.read()).toMatchObject({ phase: 'running' }))
      expect(await back.read()).toMatchObject({ allowMeteredPools: false })
    } finally { await back.owner.stop() }
  } finally { await f.close() }
})

it('reports corrupt settings and does not listen', async () => {
  const f = await ownerFixture()
  try {
    await f.owner.stop()
    writeFileSync(file(f), '{')
    const { owner, read } = await restart(f)
    try { expect(await read()).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', enabled: false }) }
    finally { await owner.stop() }
  } finally { await f.close() }
})

it('closes the listener and reports a failed OFF write', async () => {
  const f = await ownerFixture()
  try {
    if (existsSync(file(f))) renameSync(file(f), file(f) + '.old')
    mkdirSync(file(f))
    expect(await f.command(off)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', enabled: false })
    await expect(fetch(f.baseUrl + '/v1/models')).rejects.toThrow()
  } finally { await f.close() }
})

it('runs two tools on a two-seat account and drains a burst of eight without resends', async () => {
  let peak = 0, active = 0, sent = 0
  const both = Promise.withResolvers<void>()
  const f = await ownerFixture({ transport: async function* (_, __, admit) {
    if (!admit()) return
    sent++
    peak = Math.max(peak, ++active)
    if (active === 2) both.resolve()
    // Nobody finishes before the second one is there. Without a second one the peak below is wrong.
    await Promise.race([both.promise, sleep(20_000)])
    await sleep(20)
    active--
    yield reply
  } })
  try {
    const a = await f.issue('pi', 'openai-chat'), b = await f.issue('opencode', 'openai-chat')
    const started = performance.now()
    const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => f.post(i % 2 ? a.token : b.token)))
    const busy = responses.filter(r => r.status === 429).length
    console.log('daily burst', { busy, peak, sent, ms: Math.round(performance.now() - started) })
    expect({ busy, peak, sent }).toEqual({ busy: 0, peak: 2, sent: 8 })
    expect(responses.every(r => r.status === 200)).toBe(true)
  } finally { await f.close() }
})

it('holds the last seat for five minutes only after a desktop turn', async () => {
  const f = await ownerFixture()
  const now = Date.now
  try {
    const take = (n: number) => f.lines.tryGatewaySeat({ ids: new Set(['nanoPlan']),
      sessionId: 'ephemeral-aux:gateway:' + n, deadline: Date.now() + 5000 })
    const seat = await f.lines.acquire('main', new AbortController().signal, undefined, undefined, { primary: true, subscriptionOnly: true })
    expect(seat.admit()).toBe(true)
    seat.finish({ state: 'ok' })
    expect(take(1)).toBeDefined()
    expect(take(2)).toBeUndefined()
    Date.now = () => now() + 301_000
    f.meters.nanoPlan = nanoMeter(20, true)
    await f.lines.verify('nanoPlan')
    expect(take(3)).toBeDefined()
  } finally { Date.now = now; await f.close() }
})

it('wakes on release, gives the seat to desktop first and spends no burst permit while waiting', async () => {
  const f = await ownerFixture({ off: true })
  const now = Date.now
  try {
    openClientCapsStore(f.root).setClientCap('pi', { maxConcurrent: 1, maxPerWindow: 1 })
    await f.lines.verify('nanoPlan')
    f.lines.setTotalLimit(1)
    const { port } = await f.command({ kind: 'setGatewayEnabled', enabled: true })
    const { token } = await f.issue('pi', 'openai-chat')
    const ask = () => fetch('http://127.0.0.1:' + port + '/v1/chat/completions', { method: 'POST',
      headers: { authorization: 'Bearer ' + token }, body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'x' }] }) })
    const hold = await f.lines.acquire('main', AbortSignal.timeout(20_000), undefined, undefined, { primary: true })
    const watch = vi.spyOn(f.lines, 'onLinesChanged')
    const timeout = ask()
    await vi.waitFor(() => expect(watch).toHaveBeenCalled())
    Date.now = () => now() + 120_001
    f.lines.checkLinesChanged()
    const busy = await timeout
    expect(busy.status).toBe(429)
    expect(busy.headers.get('retry-after')).toBe('1')
    expect(await busy.json()).toMatchObject({ error: { code: 'LOCAL_SEATS_BUSY', message: gatewayRefusal('full') } })
    Date.now = now
    watch.mockClear()
    const pending = ask()
    await vi.waitFor(() => expect(watch).toHaveBeenCalled())
    const next = f.lines.acquire('desktop', AbortSignal.timeout(20_000), undefined, undefined, { primary: true })
    hold.finish({ state: 'unsent' })
    const seat = await next
    expect(f.sent).toHaveLength(0)
    seat.finish({ state: 'unsent' })
    expect((await pending).status).toBe(200)
    expect(f.sent).toHaveLength(1)
  } finally { Date.now = now; await f.close() }
})

it('revokes queued requests without taking a seat or sending', async () => {
  const f = await ownerFixture()
  try {
    f.lines.setTotalLimit(1)
    const hold = await f.lines.acquire('main', AbortSignal.timeout(20_000), undefined, undefined, { primary: true })
    const { token, clientId } = await f.issue('pi', 'openai-chat')
    const watch = vi.spyOn(f.lines, 'onLinesChanged')
    const pending = f.post(token).catch(() => undefined)
    await vi.waitFor(() => expect(watch).toHaveBeenCalled())
    await f.command({ kind: 'gatewayRevokeClient', clientId })
    expect(await pending).toBeUndefined()
    hold.finish({ state: 'unsent' })
    expect(f.sent).toHaveLength(0)
    expect(f.lines.seatsOut()).toBe(0)
  } finally { await f.close() }
})

it('does not grant metered access until all credentials match, and revocation wins a late check', async () => {
  const f = await ownerFixture()
  const resume = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
  try {
    const plan = f.lines.endpointPlan()
    plan.endpoints.find(e => e.id === 'nanoPlan')!.enabled = false
    f.lines.save(plan)
    await f.lines.verify('go')
    await f.command(allow)
    const resolve = f.deps.resolveCredential
    f.deps.resolveCredential = async ref => { started.resolve(); await resume.promise; return resolve(ref) }
    const { owner, read } = await restart(f)
    try {
      await started.promise
      expect(await read()).toMatchObject({ allowMeteredPools: false, models: [] })
      await owner.command({ ...allow, allow: false }, peer())
      resume.resolve()
      await sleep(20)
      expect(await read()).toMatchObject({ allowMeteredPools: false, models: [] })
      expect(JSON.parse(readFileSync(file(f), 'utf8'))).not.toHaveProperty('consent')
    } finally { await owner.stop() }
  } finally { resume.resolve(); await f.close() }
})

it('does not let an external request push an automatic desktop turn onto paid fallback', async () => {
  const f = await ownerFixture({ limit: 1 })
  try {
    const plan = f.lines.endpointPlan()
    for (const ep of plan.endpoints) if (!['nanoPlan', 'official'].includes(ep.id)) ep.enabled = false
    f.lines.save(plan)
    const preempt = vi.fn()
    const external = f.lines.tryGatewaySeat({ ids: new Set(['nanoPlan']), sessionId: 'ephemeral-aux:gateway:1',
      deadline: Date.now() + 5000, occupant: { committed: false, preempt } })!
    preempt.mockImplementation(() => external.finish({ state: 'cancelled' }))
    const desktop = await f.lines.acquire('main', AbortSignal.timeout(20_000), undefined, undefined, { primary: true })
    expect(desktop.billing).toBe('subscription')
    expect(preempt).toHaveBeenCalledOnce()
    desktop.finish({ state: 'unsent' })
  } finally { await f.close() }
})

it('does not interrupt an external request on an account the waiting desktop cannot use', async () => {
  const f = await ownerFixture({ limit: 1 })
  try {
    await f.lines.verify('go')
    const take = (id: string, n: number) => {
      const preempt = vi.fn()
      const seat = f.lines.tryGatewaySeat({ ids: new Set([id]), sessionId: 'ephemeral-aux:gateway:' + n,
        deadline: Date.now() + 5000, occupant: { committed: false, preempt } })!
      preempt.mockImplementation(() => seat.finish({ state: 'cancelled' }))
      return { seat, preempt }
    }
    const usable = take('nanoPlan', 1), other = take('go', 2)
    f.lines.pick('main', 'nanogpt-subscription')
    const desktop = await f.lines.acquire('main', AbortSignal.timeout(20_000), undefined, undefined, { primary: true, subscriptionOnly: true })
    expect(desktop.endpointId).toBe('nanoPlan')
    expect(usable.preempt).toHaveBeenCalledOnce()
    expect(other.preempt).not.toHaveBeenCalled()
    desktop.finish({ state: 'unsent' })
    other.seat.finish({ state: 'ok' })
  } finally { await f.close() }
})

it('pins 30 turns to the same home across three changing account loads, scoped by client', async () => {
  const f = await ownerFixture({ limit: 3 })
  try {
    const plan = f.lines.endpointPlan()
    const ep = plan.endpoints.find(e => e.id === 'nanoPlan')!
    const group = plan.groups.find(g => g.id === ep.group)!
    const ids = [ep.id, 'otherA', 'otherB']
    for (const id of ids.slice(1)) {
      f.profiles[id] = { ...f.profiles.nanoPlan!, apiKeyEnv: 'TEST_' + id }
      f.meters[id] = nanoMeter(20, true)
      plan.groups.push({ ...group, id })
      plan.endpoints.push({ ...ep, id, group: id, providerRef: 'test-' + id })
    }
    f.lines.save(plan)
    for (const id of ids) await f.lines.verify(id)
    const { token } = await f.issue('pi', 'openai-chat')
    const other = await f.issue('pi', 'openai-chat')
    const used: string[] = []
    for (let n = 0; n < 30; n++) {
      const hold = ids.filter((_, i) => i !== n % 3).map((id, i) => f.lines.tryGatewaySeat({
        ids: new Set([id]), sessionId: 'ephemeral-aux:gateway:' + (100 + i), deadline: Date.now() + 5000,
      })!)
      try {
        expect((await f.post(token)).status).toBe(200)
        used.push(f.resolved.at(-1)!)
        if (n === 1) {
          expect((await f.post(other.token)).status).toBe(200)
          expect(f.resolved.at(-1)).toBe('TEST_otherA')
        }
      } finally { for (const seat of hold) seat.finish({ state: 'unsent' }) }
    }
    const changes = used.slice(1).filter((v, i) => used[i] !== v).length
    console.log('daily affinity', { changes, accounts: new Set(used).size, turns: used.length })
    expect(changes).toBe(0)
    expect(f.lines.sessionCount()).toBe(0)
  } finally { await f.close() }
})

it('preempts only one request, preferring the latest without output over a newer streaming request', async () => {
  const resume = Promise.withResolvers<void>(), aborted: number[] = []
  const started = Array.from({ length: 3 }, () => Promise.withResolvers<void>()), streaming = Promise.withResolvers<void>()
  let n = 0
  const f = await ownerFixture({ limit: 4, transport: async function* (_, __, admit, signal) {
    if (!admit()) return
    const i = n++
    signal.addEventListener('abort', () => aborted.push(i))
    started[i]!.resolve()
    if (i === 2) yield Buffer.from(frame({ content: 'first' }))
    await resume.promise
    yield reply
  } })
  const pending: Promise<number>[] = []
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    for (let i = 0; i < 3; i++) {
      pending.push(f.post(token, { stream: true }).then(async res => { if (i === 2) streaming.resolve(); await res.text(); return res.status }).catch(() => 0))
      await started[i]!.promise
    }
    await streaming.promise
    f.lines.setTotalLimit(3)
    const signal = AbortSignal.timeout(20_000)
    const seat = await f.lines.acquire('main', signal, undefined, undefined, { primary: true, subscriptionOnly: true })
    expect(aborted).toEqual([1])
    expect(f.lines.seatsOut()).toBe(3)
    expect(seat.admit()).toBe(true)
    seat.finish({ state: 'ok' })
    resume.resolve()
    expect(await Promise.all(pending)).toEqual([200, 503, 200])
    expect(n).toBe(3)
  } finally { resume.resolve(); await f.close(); await Promise.all(pending) }
})
