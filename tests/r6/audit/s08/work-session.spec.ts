/** S08 · bridge work sessions (id prefix `t3-`) never use the paid line (0.3.0: the DeepSeek official balance, the only
 * one left), main or auxiliary; the Bridge's `lines` count only usable subscription seats; plus a guard on the bridge's
 * work-session id format. Rewritten for 0.3.0 `Lines` (subscription/lines.ts); the 0.2.x file drove the deleted
 * `routing.ts` SubscriptionRouter with an approved pay-as-you-go row.
 *   S08_ROOT=<flash root> npx vitest run tests/r6/audit/s08/work-session.spec.ts */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../../subscription/channels.ts'
import { Lines, WAIT, WORK_SESSION_PREFIX, type Seat, type Target } from '../../../../subscription/lines.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = process.env.S08_ROOT ? path.resolve(process.env.S08_ROOT) : path.resolve(here, '../../../..')
const OFF = OFFICIAL_BALANCE_ROUTE
const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED) })

const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return { ...t, provider: ep.providerRef ?? t.provider }
}
function memStore(plan: EndpointPlan): EndpointStore {
  let p = structuredClone(plan)
  return { read: () => structuredClone(p), save: next => (p = structuredClone({ ...next, revision: next.revision + 1 }), structuredClone(p)) }
}
/** Go (limit goLimit), Ollama off, the official balance ON and approved (limit 4): the paid line is there to be refused. */
function withOfficial(goLimit = 1): Lines {
  return new Lines({
    store: memStore({
      revision: 1,
      groups: [{ id: 'go-main', route: 'go', label: 'go', limit: goLimit }, { id: 'ollama-main', route: 'ollama', label: 'ollama', limit: 1 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 }, { id: 'ds-main', route: OFF, label: '官方', limit: 4 }],
      endpoints: [
        { id: 'go-1', route: 'go', group: 'go-main', label: 'Go', limit: goLimit, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama', limit: 1, enabled: false, providerRef: 'ollama-cloud' },
        { id: 'official-1', route: 'official', group: 'official-main', label: 'legacy', limit: 1, enabled: false },
        { id: 'ds-1', route: OFF, group: 'ds-main', label: '官方', limit: 4, enabled: true, paidApproved: true, providerRef: 'deepseek' },
      ],
    }),
    registry: DEFAULT_REGISTRY, target,
  })
}
const sig = (): AbortSignal => new AbortController().signal
/** What an acquire came to within `ms`: a seat, an error, or still waiting. */
async function settledWithin(p: Promise<Seat>, ms = 200): Promise<Seat | Error | 'waiting'> {
  let out: Seat | Error | 'waiting' = 'waiting'
  void p.then(x => { out = x }, (e: unknown) => { out = e instanceof Error ? e : Error(String(e)) })
  for (let t = 0; t < ms && out === 'waiting'; t += 20) await new Promise(r => setTimeout(r, 20))
  return out
}
const routeOf = (x: Seat | Error | 'waiting'): string | undefined => typeof x === 'object' && 'route' in x ? x.route : undefined
const release = (x: Seat | Error | 'waiting'): void => { if (typeof x === 'object' && 'finish' in x) x.finish({ state: 'cancelled' }) }

describe('S08 bridge work sessions stay on subscription', () => {
  it('H1 · subscription full: a t3- work session waits (main) or drops (title) instead of taking the approved official line', async () => {
    const lines = withOfficial(1)
    try {
      const mine = await lines.acquire('owner-1', sig())          // the owner's own session holds the only Go seat
      expect(mine.route).toBe('go')
      const ac = new AbortController()
      const got = await settledWithin(lines.acquire('t3-mk2x9-abc123', ac.signal))
      const auxAc = new AbortController()
      const aux = await settledWithin(lines.acquire('t3-mk2x9-abc123', auxAc.signal, undefined, 'title'))
      expect(routeOf(got), 'work session main request').not.toBe(OFF)
      expect(got, 'the main request waits for a subscription seat').toBe('waiting')
      expect(routeOf(aux), 'work session auxiliary request').not.toBe(OFF)
      ac.abort(); auxAc.abort()
      release(got); release(aux)
      const owner2 = await settledWithin(lines.acquire('owner-2', sig()))
      expect(routeOf(owner2), 'the owner may still use the line they switched on').toBe(OFF)
      release(owner2)
      mine.finish({ state: 'cancelled' })
    } finally { lines.dispose() }
  })

  it('H2 · subscription resting after a 429: a t3- work session never falls back to the official line', async () => {
    const lines = withOfficial(2)
    try {
      const l = await lines.acquire('owner-1', sig())
      expect(l.route).toBe('go')
      l.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })
      expect(lines.view('t3-mk2x9-zzz999').endpoints.find(e => e.id === 'go-1')?.state).toBe('cooldown')
      const ac = new AbortController()
      const got = await settledWithin(lines.acquire('t3-mk2x9-zzz999', ac.signal))
      expect(routeOf(got)).not.toBe(OFF)
      expect(got).toBe('waiting')
      ac.abort(); release(got)
      // The owner's own new conversation may spill to the line they switched on; T3 work may not.
      const owner2 = await settledWithin(lines.acquire('owner-2', sig()))
      expect(routeOf(owner2)).toBe(OFF)
      release(owner2)
    } finally { lines.dispose() }
  })

  it('H2-panel · subscription resting after a 429: the view of a t3- work session does not name the official line as its next', async () => {
    const lines = withOfficial(2)
    try {
      const l = await lines.acquire('owner-1', sig())
      l.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })
      const v = lines.view('t3-mk2x9-zzz999')
      const next = (v.accounts ?? []).filter(a => a.autoNext).map(a => a.route)
      expect(next, 'panel next account for a work session').not.toContain(OFF)
      expect(v.nextAuto?.route, 'nextAuto for a work session').not.toBe(OFF)
    } finally { lines.dispose() }
  })

  it('J · Bridge lines count only usable subscription seats: a 429-resting group gives 0, all resting gives no number', async () => {
    const lines = new Lines({
      store: memStore({
        revision: 1,
        groups: [{ id: 'go-a', route: 'go', label: 'a', limit: 2 }, { id: 'go-b', route: 'go', label: 'b', limit: 3 },
          { id: 'ollama-main', route: 'ollama', label: 'o', limit: 1 }, { id: 'official-main', route: 'official', label: 'x', limit: 1 }],
        endpoints: [
          { id: 'go-1', route: 'go', group: 'go-a', label: 'A', limit: 2, enabled: true, providerRef: 'opencode-go' },
          { id: 'go-2', route: 'go', group: 'go-b', label: 'B', limit: 3, enabled: true, providerRef: 'opencode-go-2' },
          { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'O', limit: 1, enabled: false },
          { id: 'official-1', route: 'official', group: 'official-main', label: 'X', limit: 1, enabled: false },
        ],
      }),
      registry: DEFAULT_REGISTRY, target,
    })
    try {
      // Exactly what subscription/bridge-port.ts sends the Bridge as `lines`.
      const count = (): number => (lines.view('t3-x-y').channels ?? [])
        .reduce((sum, c) => c.billing === 'subscription' && c.enabled ? sum + (c.usable ?? c.limit) : sum, 0)
      expect(count()).toBe(5)
      const first = await lines.acquire('pa', sig())
      const firstLimit = first.endpointId === 'go-1' ? 2 : 3
      first.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })
      expect(count(), 'the group that got a 429 is resting').toBe(5 - firstLimit)
      const second = await lines.acquire('pb', sig())
      expect(second.endpointId).not.toBe(first.endpointId)
      second.finish({ state: 'refused', reason: 'quota', retryMs: 60_000 })
      expect(count(), 'every subscription line resting: no number (the Bridge then opens 1)').toBe(0)
    } finally { lines.dispose() }
  })

  it('I · guard: the bridge still names work sessions t3-…, the prefix Lines keys on', () => {
    const bridge = process.env.S08_BRIDGE ? path.resolve(process.env.S08_BRIDGE) : path.resolve(root, '../harness-bridge')
    const src = readFileSync(path.join(bridge, 'src/workers.ts'), 'utf8')
    const made = /const id=`(t3-)\$\{Date\.now\(\)\.toString\(36\)\}-\$\{Math\.random\(\)\.toString\(36\)\.slice\(2,8\)\}`/.exec(src)
    expect(made, 'harness-bridge/src/workers.ts no longer creates `t3-${time}-${rand}` ids: update WORK_SESSION_PREFIX and S08').not.toBeNull()
    expect(WORK_SESSION_PREFIX, 'lines.ts must export the prefix it keys on').toBe('t3-')
    // The id the agent host returns is the one used later; it must keep the prefix (workers.ts: opened ?? id).
    expect(/const opened=String\(handle\.agent\?\.session\?\.id\?\?id\)/.test(src), 'workers.ts changed how the opened id is chosen').toBe(true)
  })
})
