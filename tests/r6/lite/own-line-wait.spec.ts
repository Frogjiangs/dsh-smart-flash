/** 0.3.5 C1: a conversation that waits for its own full account while another
 * subscription line is free says so — waiting() carries `accountWait: true` and that line's route, and waitDetail() names the
 * line and until when (0.4.30: facts only, the panel words them). When every subscription line is really full it names
 * none, and a new conversation never counts as waiting for its own line. */
import { afterEach, describe, expect, it } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'

const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED) })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const sig = () => new AbortController().signal
const ok = { state: 'ok' as const }

function memStore(plan: EndpointPlan) {
  const s = {
    plan: structuredClone(plan),
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => {
      s.plan = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(s.plan)
    },
  }
  return s as EndpointStore & typeof s
}
const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
function plan(o: { go?: number; ollama?: number; official?: boolean } = {}): EndpointPlan {
  const go = o.go ?? 1, ol = o.ollama ?? 2, official = o.official ?? false
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: go },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: Math.max(1, ol) },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: go, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: Math.max(1, ol), enabled: ol > 0, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 4, enabled: official, paidApproved: official,
        providerRef: 'deepseek' },
    ],
  }
}
const make = (p: EndpointPlan, extra: Partial<ConstructorParameters<typeof Lines>[0]> = {}) =>
  new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target, ...extra })
/** Settles to the seat's route, or 'pending' while it still waits. */
const race = async (p: Promise<Seat>, ms: number): Promise<string> =>
  Promise.race([p.then(s => s.route, e => `error:${(e as Error).message}`), sleep(ms).then(() => 'pending')])

describe('0.3.5 C1 · waiting for the conversation\'s own line says so', () => {
  const hold = async (lines: Lines, route: string, sid = 'holder') => {
    lines.pick(sid, route, 'user')
    const seat = await lines.acquire(sid, sig())
    expect(seat.route).toBe(route)
    return seat
  }

  it('own line full while Ollama is free: waiting says accountWait + route, waitDetail names the own line and the 3 s', async () => {
    WAIT.attendedMs = 3_000
    const lines = make(plan())
    // Answered once on Go: that is its account from now on.
    const once = await lines.acquire('s1', sig())
    expect(once.route).toBe('go')
    expect(once.admit()).toBe(true)
    once.finish(ok)
    const go = await hold(lines, 'go')
    const p = lines.acquire('s1', sig(), undefined, undefined, { unattended: true })
    await sleep(50)
    expect(lines.waiting('s1')).toMatchObject({ reason: 'capacity', route: 'go', accountWait: true })
    const { waitsFor } = lines.waitDetail('s1')!
    expect(waitsFor!.endpointId).toBe('go-1')
    expect(waitsFor!.until - lines.waiting('s1')!.since).toBe(3_000)
    expect(lines.view('s1').message).toBeUndefined()
    go.finish(ok)
    expect(await race(p, 200)).toBe('go')
    ;(await p).finish(ok)
    lines.dispose()
  })

  it('every subscription line really full: no accountWait, capacity, names no line', async () => {
    const lines = make(plan({ ollama: 1 }))
    const go = await hold(lines, 'go', 'h1')
    const ollama = await hold(lines, 'ollama', 'h2')
    const p = lines.acquire('s1', sig(), undefined, undefined, { unattended: true })
    void p.catch(() => {})
    await sleep(50)
    expect(lines.waiting('s1')?.accountWait).toBeUndefined()
    expect(lines.waiting('s1')?.reason).toBe('capacity')
    expect(lines.waitDetail('s1')).toEqual({ position: 1, ahead: 0 })
    expect(lines.view('s1').message).toBeUndefined()
    go.finish(ok)
    ollama.finish(ok)
    lines.dispose()
  })

  it('a new conversation with every line full never carries accountWait', async () => {
    const lines = make(plan({ ollama: 1 }))
    const go = await hold(lines, 'go', 'h1')
    const ollama = await hold(lines, 'ollama', 'h2')
    const fresh = lines.acquire('fresh', sig())
    void fresh.catch(() => {})
    await sleep(50)
    expect(lines.waiting('fresh')?.reason).toBe('capacity')
    expect(lines.waiting('fresh')).not.toHaveProperty('accountWait')
    go.finish(ok)
    ollama.finish(ok)
    lines.dispose()
  })
})
