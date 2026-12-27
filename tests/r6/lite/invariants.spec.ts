/** lite/a invariants, seeded and shuffled: the real LlmRuntime + pi-ai + step.ts over an in-memory upstream, routed by the
 * new Lines core. Random faults (503, 500, 429, refused connection, drop after output), random Stop, many sessions at
 * once, and an unload in the middle. Whatever happens:
 *   1. every seat comes back (normal end, error, Stop, unload);
 *   2. Stop stops: nothing is sent for a request after its Stop, and its stream ends at once;
 *   3. nothing is sent again after output reached DSH (a tool call is never repeated by Smart Flash);
 *   4. the user's fresh message goes first and always finds the seat left for it;
 *   5. a step nobody watches never ends in an error because of line faults (only BROKEN after output, which DSH redoes). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stopwatch } from '../clock.ts'
import { createUserMessage, type RequestMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { LIVE_CODES } from '../../../subscription/failures.ts'
import { Lines, WAIT, type Target } from '../../../subscription/lines.ts'
import { GO, OLLAMA, adapterHost, broken, held, refusedConnection, status, text, type WireCall } from '../history/fixture.ts'

const SAVED = { ...WAIT }
beforeEach(() => { WAIT.restMs = 5; WAIT.restMaxMs = 40 })
afterEach(() => { Object.assign(WAIT, SAVED) })

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function memStore(plan: EndpointPlan): EndpointStore {
  let p = structuredClone(plan)
  return { read: () => structuredClone(p), save: next => { p = structuredClone({ ...next, revision: p.revision + 1 }); return structuredClone(p) } }
}
const PLAN: EndpointPlan = {
  revision: 1,
  groups: [
    { id: 'g1', route: 'go', label: 'Go 1', limit: 2 }, { id: 'g2', route: 'go', label: 'Go 2', limit: 2 },
    { id: 'o1', route: 'ollama', label: 'Ollama', limit: 2 }, { id: 'off', route: 'official', label: 'Official', limit: 1 },
  ],
  endpoints: [
    { id: 'go-1', label: 'Go 1', route: 'go', group: 'g1', limit: 2, enabled: true, providerRef: GO.provider },
    { id: 'go-2', label: 'Go 2', route: 'go', group: 'g2', limit: 2, enabled: true, providerRef: GO.provider },
    { id: 'ol-1', label: 'Ollama', route: 'ollama', group: 'o1', limit: 2, enabled: true, providerRef: OLLAMA.provider },
    { id: 'off-1', label: 'Official', route: 'official', group: 'off', limit: 1, enabled: false },
  ],
}
const target = (ep: EndpointConfig): Target => {
  if (ep.route === 'go') return { route: 'go', ...GO }
  if (ep.route === 'ollama') return { route: 'ollama', ...OLLAMA }
  throw Error('NOT_CONFIGURED')
}
const newLines = (plan = PLAN) => new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target })

const prompt = (value: string): RequestMessage => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] })
const goal = (value: string): RequestMessage => createUserMessage({ source: { kind: 'goal' } as never, content: [{ type: 'text', text: value }] })
const finishOf = (chunks: StreamChunk[]) => chunks.findLast(c => c.type === 'finish') as Extract<StreamChunk, { type: 'finish' }> | undefined

type Kind = 'user' | 'away' | 'title' | 'stop'
type Sent = { req: number; at: number; output: boolean }

async function shuffledRun(seed: number, count: number, unloadAt?: number) {
  const random = mulberry32(seed)
  const lines = newLines()
  const sent: Sent[] = []
  const reqOf = (call: WireCall) => Number(/REQ-(\d+)/.exec(JSON.stringify(call.body.messages))?.[1] ?? -1)
  const host = await adapterHost((call) => {
    const req = reqOf(call)
    const r = random()
    const model = call.body.model
    if (unloadAt !== undefined) {
      sent.push({ req, at: performance.now(), output: false })
      return held(model, [])
    }
    if (r < 0.10) { sent.push({ req, at: performance.now(), output: false }); return status(503) }
    if (r < 0.15) { sent.push({ req, at: performance.now(), output: false }); return status(500) }
    if (r < 0.23) { sent.push({ req, at: performance.now(), output: false }); return status(429) }
    if (r < 0.30) { sent.push({ req, at: performance.now(), output: false }); return refusedConnection() }
    if (r < 0.36) { sent.push({ req, at: performance.now(), output: true }); return broken(model, [{ delta: { role: 'assistant', content: 'half an answer' } }]) }
    sent.push({ req, at: performance.now(), output: true })
    return text(model, `answer ${req}`)
  }, lines as never)
  const kinds: Kind[] = []
  const stoppedAt = new Map<number, number>()
  const sinceStop = new Map<number, () => number>()
  /** 停止以后过了多久才结束；停止之前就结束了的不在里面。 */
  const endedAfter = new Map<number, number>()
  try {
    const runs = Array.from({ length: count }, async (_, req) => {
      const pick = random()
      const kind: Kind = pick < 0.35 ? 'user' : pick < 0.75 ? 'away' : pick < 0.85 ? 'title' : 'stop'
      kinds[req] = kind
      const delay = Math.floor(random() * 40)
      const stopAfter = Math.floor(random() * 15)
      await new Promise(r => setTimeout(r, delay))
      const ac = new AbortController()
      if (kind === 'stop') setTimeout(() => { stoppedAt.set(req, performance.now()); sinceStop.set(req, stopwatch()); ac.abort(Object.assign(Error('stopped'), { name: 'AbortError' })) }, stopAfter)
      const messages = kind === 'away' ? [prompt(`REQ-${req} start`), goal(`REQ-${req} go on`)] : [prompt(`REQ-${req}`)]
      const chunks = await host.run({
        sessionId: SessionId(`s-${req % 7}`), messages, signal: ac.signal,
        ...kind === 'title' ? { purpose: 'session-title' } : {},
      })
      const stopped = sinceStop.get(req)
      if (stopped) endedAfter.set(req, stopped())
      return chunks
    })
    let unloaded: Promise<void> | undefined
    if (unloadAt !== undefined) {
      await new Promise(r => setTimeout(r, unloadAt))
      expect(lines.seatsOut()).toBeGreaterThan(0)
      unloaded = host.ctx.fiber.dispose().then(() => undefined)
    }
    const results = await Promise.all(runs)
    await unloaded
    return { lines, sent, kinds, results, stoppedAt, endedAfter }
  } finally {
    await host.close().catch(() => {})
  }
}

describe('lite/a invariants under seeded random faults, Stop, concurrency and unload', () => {
  for (const seed of [20261216, 7, 424242]) {
    it(`seed ${seed}: seats come back, Stop stops, no resend after output, nobody-watching steps never fail on line faults`, async () => {
      const { lines, sent, kinds, results, stoppedAt, endedAfter } = await shuffledRun(seed, 48)
      // 1. every seat back, nothing left queued
      expect(lines.seatsOut()).toBe(0)
      expect(lines.queued()).toBe(0)
      for (const ep of lines.view('probe').endpoints) expect(ep.inFlight).toBe(0)
      results.forEach((chunks, req) => {
        const finish = finishOf(chunks)
        expect(finish, `REQ-${req} ends with a finish`).toBeDefined()
        const mine = sent.filter(s => s.req === req)
        // 3. at most one send produced output, and nothing was sent after it
        const outputs = mine.filter(s => s.output)
        expect(outputs.length, `REQ-${req} output sends`).toBeLessThanOrEqual(1)
        if (outputs.length) expect(mine.at(-1)!.output, `REQ-${req}: no send after output`).toBe(true)
        const kind = kinds[req]
        if (kind === 'stop') {
          // 2. nothing sent after Stop (a send already on its way may land within a tick), and the stream ended promptly
          const at = stoppedAt.get(req)
          if (at !== undefined) {
            expect(mine.filter(s => s.at > at + 5).length, `REQ-${req} sends after Stop`).toBe(0)
            expect(endedAfter.get(req) ?? 0, `REQ-${req} ends soon after Stop`).toBeLessThan(500)
          }
          return
        }
        if (kind === 'title') return // droppable: may give up when nothing is free
        // 5. (and attended ones within their 2 minutes): success, or BROKEN after output for DSH to redo
        expect(finish!.reason.kind, `REQ-${req} (${kind}) was not stopped`).not.toBe('aborted')
        if (finish!.reason.kind === 'error') {
          const failure = (finish!.reason as { failure: { code: string } }).failure
          expect(failure.code, `REQ-${req} (${kind}) failed for a line fault`).toBe(LIVE_CODES.BROKEN)
          expect(outputs.length).toBe(1)
        }
      })
    }, 60_000)
  }

  it('unload in the middle: every open stream ends and every seat comes back without anyone calling finish by hand', async () => {
    const { lines, results } = await shuffledRun(99, 12, 60)
    expect(lines.seatsOut()).toBe(0)
    for (const chunks of results) expect(finishOf(chunks)).toBeDefined()
  }, 30_000)
})

describe('lite/a invariants on the lines alone', () => {
  const signal = () => new AbortController().signal
  it('the user goes first: T3 leaves the last free seat to the user\'s own conversations, and the queue serves those first', async () => {
    const lines = newLines({
      ...PLAN,
      groups: PLAN.groups.map(g => g.id === 'g1' ? { ...g, limit: 3 } : g),
      endpoints: PLAN.endpoints.map(ep => ep.id === 'go-1' ? { ...ep, limit: 3 } : { ...ep, enabled: false }),
    })
    const a = await lines.acquire('own-1', signal(), undefined, undefined, { unattended: true })
    const b = await lines.acquire('own-2', signal(), undefined, undefined, { unattended: true })
    const order: string[] = []
    const ask = (id: string, options?: object) => lines.acquire(id, signal(), undefined, undefined, options).then(s => { order.push(id); return s })
    const t3 = ask('t3-x', { background: true })
    await new Promise(r => setTimeout(r, 10))
    expect(order).toEqual([]) // one seat free: kept for the user's own conversations
    const own = await ask('own-3', { unattended: true })
    expect(order).toEqual(['own-3']) // the next step of one of them takes it
    const step = ask('own-4', { unattended: true }), fresh = ask('mine')
    a.finish({ state: 'ok' })
    const user = await fresh
    b.finish({ state: 'ok' })
    const s4 = await step
    await new Promise(r => setTimeout(r, 10))
    expect(order).toEqual(['own-3', 'mine', 'own-4']) // the fresh message first, then the next step
    own.finish({ state: 'ok' })
    await new Promise(r => setTimeout(r, 10))
    expect(order).toHaveLength(3) // T3 still leaves the last seat
    user.finish({ state: 'ok' })
    const s5 = await t3
    expect(order).toEqual(['own-3', 'mine', 'own-4', 't3-x'])
    for (const s of [s4, s5]) s.finish({ state: 'ok' })
    expect(lines.seatsOut()).toBe(0)
    lines.dispose()
  })

  it('Stop while queued leaves at once; nobody-watching work waits for a resting line instead of failing', async () => {
    WAIT.restMs = 30
    const lines = newLines({ ...PLAN, endpoints: PLAN.endpoints.map(ep => ep.id === 'go-1' ? { ...ep, limit: 1 } : { ...ep, enabled: false }) })
    const first = await lines.acquire('s1', signal())
    const ac = new AbortController()
    const queued = lines.acquire('s2', ac.signal)
    ac.abort(Error('stop'))
    await expect(queued).rejects.toThrow('stop')
    expect(lines.queued()).toBe(0)
    first.finish({ state: 'refused', reason: 'upstream' }) // the only line now rests
    const t0 = performance.now()
    const later = await lines.acquire('s3', signal(), undefined, undefined, { unattended: true })
    expect(performance.now() - t0).toBeGreaterThanOrEqual(20)
    later.finish({ state: 'ok' })
    expect(lines.seatsOut()).toBe(0)
    lines.dispose()
  })

  it('learns: a rate refusal gives one seat less; the official line is used only after subscriptions, and never while off', async () => {
    const plan: EndpointPlan = { ...PLAN, endpoints: PLAN.endpoints.map(ep => ep.id === 'go-1' ? { ...ep, limit: 2 } : ep.route === 'official' ? { ...ep, enabled: true } : { ...ep, enabled: false }) }
    // On with the owner's consent on record (paidApproved, as the switch writes it): an unconsented row is off (0.3.0 R2 BLK-2).
    const official = {
      id: 'ds-1', label: 'DeepSeek', route: 'deepseek-api', group: 'off', limit: 4, enabled: true, paidApproved: true, providerRef: 'deepseek',
    }
    const lines = new Lines({
      store: memStore({ ...plan, endpoints: [...plan.endpoints.filter(e => e.route !== 'official'), official] }), registry: DEFAULT_REGISTRY,
      target: ep => ep.route === 'deepseek-api' ? { route: 'deepseek-api', provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com' } : target(ep),
    })
    const s1 = await lines.acquire('u1', signal())
    expect(s1.endpointId).toBe('go-1')
    const s2 = await lines.acquire('u2', signal())
    expect(s2.endpointId).toBe('go-1')
    const s3 = await lines.acquire('u3', signal())
    expect(s3.endpointId).toBe('ds-1') // subscriptions full: the official balance
    await expect(lines.acquire('t', signal(), undefined, 'session-title')).rejects.toThrow() // droppable never goes paid
    s1.finish({ state: 'refused', reason: 'rate' })
    expect(lines.view('u1').endpoints.find(e => e.id === 'go-1')!.limit).toBe(1)
    for (const s of [s2, s3]) s.finish({ state: 'ok' })
    // switched off: not one more request there
    const store = lines.save({ ...lines.view('u1').endpointPlan, endpoints: lines.view('u1').endpointPlan.endpoints.map(e => e.id === 'ds-1' ? { ...e, enabled: false } : e) }, true)
    expect(store.endpoints.find(e => e.id === 'ds-1')!.enabled).toBe(false)
    await new Promise(r => setTimeout(r, 50))
    const held1 = await lines.acquire('u4', signal())
    const ac = new AbortController()
    const none = lines.acquire('u5', ac.signal)
    await new Promise(r => setTimeout(r, 20))
    ac.abort(Error('stop'))
    await expect(none).rejects.toThrow('stop')
    expect(held1.endpointId).toBe('go-1')
    held1.finish({ state: 'ok' })
    expect(lines.seatsOut()).toBe(0)
    lines.dispose()
  })
})
