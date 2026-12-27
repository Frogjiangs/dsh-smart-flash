/** 0.3.3 probe-undo (next.md #40, tmp/0301/w/s4a/REPORT.md §7). Rule 5 learns a seat on a line at full use (a probe);
 *  a 429 soon after this line's own probe says that seat was one too many, and it goes back at once, even inside the
 *  once-a-minute burst hold. Before: the hold kept the line one seat above its real limit for up to a minute, so every
 *  fill hit 429 again and moved a conversation off its line. The hold itself (gates-r6 many s4b) is unchanged.
 *  Red on 0.3.2, green after. Offline: in-memory store, no fetch. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'

const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED); vi.useRealTimers() })
const sig = () => new AbortController().signal
const ok = { state: 'ok' as const }
const rate = { state: 'refused' as const, reason: 'rate' as const, retryMs: 40 }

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
/** One Go line with `go` seats; Ollama and the official balance off. */
function plan(go: number): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: go },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 1 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: go, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: false, providerRef: 'ollama-cloud' },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 1, enabled: false, paidApproved: false,
        providerRef: 'deepseek' },
    ],
  }
}
const make = () => new Lines({ store: memStore(plan(3)), registry: DEFAULT_REGISTRY, target })
const limitOf = (l: Lines) => l.view('panel').endpoints.find(e => e.id === 'go-1')!.limit
const take = (l: Lines, n: number, tag: string): Promise<Seat[]> =>
  Promise.all(Array.from({ length: n }, (_, i) => l.acquire(`${tag}-${i}`, sig())))

describe('bounded recovery & downward valve (INV-03a/c/d) · recover up to epCap, exponential backoff on bounce, 120 s cooldown, floor >= 1', () => {
  it('429 drops 3 → 2 once; inside 120 s holds at 2; recovers 2 → 3 after 5 min steady full use (never above 3) and backs off longer on bounce', async () => {
    vi.useFakeTimers()
    const l = make()
    try {
      const three = await take(l, 3, 'a')
      expect(three.map(s => s.route)).toEqual(['go', 'go', 'go'])
      three[0]!.finish(rate)
      three[1]!.finish(ok)
      three[2]!.finish(ok)
      expect(limitOf(l), 'the first 429: one seat less').toBe(2)

      await vi.advanceTimersByTimeAsync(80)
      for (let round = 0; round < 10; round++) {
        const two = await take(l, 2, `p${round}`)
        for (const s of two) s.finish(ok)
      }
      expect(limitOf(l), 'inside 5 min hold: limit stays at 2').toBe(2)

      // Still inside 120 s downward valve cooldown (INV-03d): another 429 takes no further seat.
      await vi.advanceTimersByTimeAsync(30_000)
      const two = await take(l, 2, 'c')
      two[0]!.finish(rate)
      two[1]!.finish(ok)
      expect(limitOf(l), 'INV-03d: second 429 inside 120 s cooldown holds at 2').toBe(2)

      // Past 5 min steady hold: recovers 2 → 3 (epCap), never climbs above 3
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let round = 0; round < 4; round++) {
        const batch = await take(l, limitOf(l), `rec${round}`)
        for (const s of batch) s.finish(ok)
      }
      expect(limitOf(l), 'steady healthy full use recovers 2 → 3').toBe(3)
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let round = 0; round < 4; round++) {
        const batch = await take(l, 3, `cap${round}`)
        for (const s of batch) s.finish(ok)
      }
      expect(limitOf(l), 'INV-03a: never climbs above configured epCap 3').toBe(3)

      // Bounce immediately after recovery: undoes 3 → 2 and doubles recovery hold to 10 min
      const bounced = await take(l, 3, 'bounce')
      bounced[0]!.finish(rate)
      bounced[1]!.finish(ok)
      bounced[2]!.finish(ok)
      expect(limitOf(l), '429 bounce steps back 3 → 2').toBe(2)

      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let round = 0; round < 4; round++) {
        const batch = await take(l, 2, `hold${round}`)
        for (const s of batch) s.finish(ok)
      }
      expect(limitOf(l), 'after bounce: 5 min is no longer enough (backed off to 10 min)').toBe(2)

      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let round = 0; round < 4; round++) {
        const batch = await take(l, limitOf(l), `rec2-${round}`)
        for (const s of batch) s.finish(ok)
      }
      expect(limitOf(l), 'after 10 min total steady hold: recovers 2 → 3 again').toBe(3)
      expect(l.seatsOut()).toBe(0)
    } finally {
      l.dispose()
    }
  })

  it('past the 120 s cooldown, a 429 at busy >= 2 steps 2 → 1, and concurrency floor never drops below 1', async () => {
    vi.useFakeTimers()
    const l = make()
    try {
      const three = await take(l, 3, 'a')
      three[0]!.finish(rate)
      three[1]!.finish(ok)
      three[2]!.finish(ok)
      expect(limitOf(l)).toBe(2)

      await vi.advanceTimersByTimeAsync(121_000)
      const two = await take(l, 2, 'b')
      two[0]!.finish(rate)
      two[1]!.finish(ok)
      expect(limitOf(l), 'past 120 s cooldown: 429 at busy=2 steps down 2 → 1').toBe(1)

      await vi.advanceTimersByTimeAsync(121_000)
      const solo = await take(l, 1, 'solo')
      solo[0]!.finish(rate)
      expect(limitOf(l), 'INV-03c: solo 429 never drops concurrency below 1').toBe(1)
      expect(l.seatsOut()).toBe(0)
    } finally {
      l.dispose()
    }
  })
})
