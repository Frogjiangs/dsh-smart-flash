/** 0.3.3 attack seat (Claude family) · 探测退座 (lines.ts rule 5 probe-undo): seat leaks, other lines, the official line.
 * Offline: in-memory store, no fetch. Harness copied from tests/r6/lite/probe-undo.spec.ts. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../../subscription/channels.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../../subscription/lines.ts'

const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED) })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const sig = () => new AbortController().signal
const ok = { state: 'ok' as const }
const rate = { state: 'refused' as const, reason: 'rate' as const, retryMs: 40 }

function memStore(plan: EndpointPlan) {
  const s = {
    plan: structuredClone(plan),
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => { s.plan = structuredClone({ ...next, revision: next.revision + 1 }); return structuredClone(s.plan) },
  }
  return s as EndpointStore & typeof s
}
const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => { const t = T[ep.route]; if (!t) throw Error('NOT_CONFIGURED'); return t }
function plan(go: number, o: { ollama?: boolean; official?: number } = {}): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: go },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: o.official ?? 1 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: go, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 3, enabled: o.ollama === true, providerRef: 'ollama-cloud' },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: o.official ?? 1, enabled: o.official !== undefined,
        paidApproved: o.official !== undefined, providerRef: 'deepseek' },
    ],
  }
}
const ep = (l: Lines, id: string) => l.view('panel').endpoints.find(e => e.id === id)!
const take = (l: Lines, n: number, tag: string, required?: string): Promise<Seat[]> =>
  Promise.all(Array.from({ length: n }, (_, i) => l.acquire(`${tag}-${i}`, sig(), required)))

describe('atk033 · 0.5.0 向下保护阀与零槽位泄漏（INV-03a/c/d）', () => {
  it('P1 429 降位后座位不漏、冷静期内保 2 路排队，稳态 5 分钟后放回 3 路但不越上限、再撞 429 立刻退回', async () => {
    vi.useFakeTimers()
    WAIT.probeGapMs = 2_000
    const l = new Lines({ store: memStore(plan(3)), registry: DEFAULT_REGISTRY, target })
    try {
      const three = await take(l, 3, 'b', 'opencode-go')
      expect(ep(l, 'go-1').inFlight).toBe(3)
      three[0]!.finish(rate)
      expect(ep(l, 'go-1').limit).toBe(2)
      three[1]!.finish(ok); three[2]!.finish(ok)
      expect(ep(l, 'go-1').inFlight, 'every seat came back').toBe(0)
      await vi.advanceTimersByTimeAsync(80)
      // 冷静期内满载不提前回弹
      for (let round = 0; round < 6; round++) {
        const two = await take(l, 2, `p${round}`, 'opencode-go')
        for (const s of two) s.finish(ok)
      }
      expect(ep(l, 'go-1').limit, 'inside 5m recovery hold: limit stays at 2').toBe(2)
      const two = await take(l, 2, 'c', 'opencode-go')
      const ac = new AbortController()
      let thirdGot = false
      const third = l.acquire('c-extra', ac.signal, 'opencode-go').then(() => { thirdGot = true }, () => {})
      await vi.advanceTimersByTimeAsync(30)
      expect(thirdGot).toBe(false)
      expect(l.queued()).toBe(1)
      ac.abort(new Error('TEST_ONLY done'))
      await third
      for (const s of two) s.finish(ok)
      expect(ep(l, 'go-1').inFlight).toBe(0)

      // 稳态满 5 分钟后逐格放回 epCap=3，绝不超过 3
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let round = 0; round < 4; round++) {
        const batch = await take(l, ep(l, 'go-1').limit, `rec${round}`, 'opencode-go')
        for (const s of batch) s.finish(ok)
      }
      expect(ep(l, 'go-1').limit, 'recovers back to configured epCap 3').toBe(3)
      // 刚放回就撞 429：当场退回 2 且无槽位泄漏
      const bounce = await take(l, 3, 'bounce', 'opencode-go')
      bounce[0]!.finish(rate); bounce[1]!.finish(ok); bounce[2]!.finish(ok)
      expect(ep(l, 'go-1').limit, 'immediate 429 after recovery undoes 3 → 2').toBe(2)
      expect(ep(l, 'go-1').inFlight).toBe(0)
    } finally { l.dispose(); vi.useRealTimers() }
  })

  it('P2 别的线路（Ollama）吃 429：不误伤 Go 上限，且两线均绝不向上突破初始上限', async () => {
    WAIT.probeGapMs = 2_000
    const l = new Lines({ store: memStore(plan(3, { ollama: true })), registry: DEFAULT_REGISTRY, target })
    try {
      for (const id of ['g-0', 'g-1', 'g-2']) l.pick(id, 'go')
      for (let round = 0; round < 6; round++) {
        const g = await take(l, 3, 'g')
        expect(g.every(s => s.route === 'go')).toBe(true)
        for (const s of g) s.finish(ok)
      }
      expect(ep(l, 'go-1').limit, 'INV-03a: Go never climbs above initial 3').toBe(3)
      for (const id of ['o-0', 'o-1', 'o-2']) l.pick(id, 'ollama')
      const o = await take(l, 3, 'o')
      expect(o.every(s => s.route === 'ollama')).toBe(true)
      o[0]!.finish(rate); o[1]!.finish(ok); o[2]!.finish(ok)
      expect(ep(l, 'ollama-1').limit, 'Ollama steps down 3 → 2 on 429').toBe(2)
      expect(ep(l, 'go-1').limit, 'Go keeps its limit untouched').toBe(3)
      expect(ep(l, 'go-1').inFlight).toBe(0)
      expect(ep(l, 'ollama-1').inFlight).toBe(0)
    } finally { l.dispose() }
  })

  it('P3 官方线路连续 429：上限不动、不探测、不退座（官方开着）', async () => {
    WAIT.probeGapMs = 50
    const l = new Lines({ store: memStore(plan(1, { official: 3 })), registry: DEFAULT_REGISTRY, target })
    /** Take up to n official seats within ms; pending acquires are cancelled so nothing is left holding a seat. */
    const grab = async (n: number, tag: string, ms = 300): Promise<Seat[]> => {
      const stop = new AbortController()
      const timer = setTimeout(() => stop.abort(new Error('TEST_ONLY timeout')), ms)
      const got = await Promise.allSettled(Array.from({ length: n }, (_, i) => l.acquire(`${tag}-${i}`, stop.signal, 'deepseek')))
      clearTimeout(timer)
      return got.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
    }
    try {
      const before = ep(l, 'ds-1').limit
      let rated = 0
      for (let round = 0; round < 4; round++) {
        const seats = await grab(3, `d${round}`)
        if (seats.length >= 2) { seats[0]!.finish(rate); rated++; for (const s of seats.slice(1)) s.finish(ok) } else for (const s of seats) s.finish(ok)
        await sleep(60)
      }
      for (let round = 0; round < 20; round++) for (const s of await grab(3, `e${round}`)) s.finish(ok)
      expect(rated, 'at least one 429 with two seats busy on the official line').toBeGreaterThan(0)
      expect(ep(l, 'ds-1').limit).toBe(before)
      expect(ep(l, 'ds-1').inFlight).toBe(0)
    } finally { l.dispose() }
  })
})
