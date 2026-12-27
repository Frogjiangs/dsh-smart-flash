/** S08 · speed routing attacks, rewritten for 0.3.0 `Lines` (subscription/lines.ts). The 0.2.x file drove the deleted
 * `routing.ts` + `speed-tracker.ts`. In 0.3.0 speed has one use (lite/a DESIGN): a line more than 3× slower than the
 * fastest goes behind, in the 「按本月余额平分」 share only; one reply moves a line's speed at most 4× (R5 SPEED_STEP); a
 * session stays on its own line while it has a seat; `speedNote` is gone. What these attacks still guard:
 *   A · the panel's next account is where the next auto request really goes
 *   B · a line paused for 404 is usable at once after the owner saves fixed settings and refreshes
 *   C · one slow outlier does not mark the faster line slow (no starvation)
 *   D · a reply with no timing (what step.ts reports for an empty or auxiliary success) is not a speed sample
 *   G · worst-case speed swings on one long session: line changes (re-read prompts) stay bounded
 * E/F (the speed note's wording) left with `speedNote`; subscription-ui/speed-note.spec.tsx keeps the panel side. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../../subscription/channels.ts'
import { Lines, type Target } from '../../../../subscription/lines.ts'

afterEach(() => { vi.useRealTimers() })
const MIN = 60_000
const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
function memStore(plan: EndpointPlan): EndpointStore & { plan(): EndpointPlan } {
  let p = structuredClone(plan)
  return {
    plan: () => structuredClone(p),
    read: () => structuredClone(p),
    save: next => (p = structuredClone({ ...next, revision: next.revision + 1 }), structuredClone(p)),
  }
}
/** Go and Ollama, three seats each; `ollamaFirst` lists Ollama's account first (the share's tie order). */
function twoLines(ollamaFirst = false) {
  const go = { g: { id: 'go-main', route: 'go', label: 'Go', limit: 3 }, e: { id: 'go-1', route: 'go', group: 'go-main', label: 'OpenCode Go', limit: 3, enabled: true, providerRef: 'opencode-go' } }
  const ol = { g: { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 }, e: { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', limit: 3, enabled: true, providerRef: 'ollama-cloud' } }
  const both = ollamaFirst ? [ol, go] : [go, ol]
  const store = memStore({
    revision: 1,
    groups: [...both.map(x => x.g), { id: 'official-main', route: 'official', label: 'legacy', limit: 1 }],
    endpoints: [...both.map(x => x.e), { id: 'official-1', route: 'official', group: 'official-main', label: 'legacy', limit: 1, enabled: false }],
  } as EndpointPlan)
  return { store, lines: new Lines({ store, registry: DEFAULT_REGISTRY, target }) }
}
const sig = (): AbortSignal => new AbortController().signal
type Timing = { ttftMs: number; genMs: number; out: number; input?: number }
/** One complete turn: acquire (auto), finish ok with the given timing. Returns the endpoint id used. */
async function turn(lines: Lines, sid: string, timing: (route: string) => Timing): Promise<string> {
  const seat = await lines.acquire(sid, sig())
  const t = timing(seat.route)
  seat.finish({
    state: 'ok', usage: { inputTokens: t.input ?? 2_000, outputTokens: t.out },
    metrics: { ttftMs: t.ttftMs, genMs: t.genMs, totalMs: t.ttftMs + t.genMs, outputTokens: t.out },
  })
  return seat.endpointId
}
async function seed(lines: Lines, route: 'go' | 'ollama', n: number, ttftMs: number, genMs = 1_500, out = 150): Promise<void> {
  for (let i = 0; i < n; i++) {
    const sid = `seed-${route}-${i}-${Math.random()}`
    lines.pick(sid, route, 'user')
    await turn(lines, sid, () => ({ ttftMs, genMs, out }))
  }
}
const samplesOf = (lines: Lines, group: string): number => lines.view('x').groups.find(g => g.id === group)?.speed?.samples ?? 0

describe('S08 speed routing attacks (0.3.0 Lines)', () => {
  it('A · panel autoNext names the endpoint the next auto request is really sent to (speed known)', async () => {
    for (const mode of ['balance', 'order'] as const) {
      const { lines } = twoLines()
      try {
        if (mode === 'order') lines.setSharePolicy({ mode, order: ['ollama-main', 'go-main'] })
        await seed(lines, 'go', 3, 4_500)
        await seed(lines, 'ollama', 3, 1_000)
        const v = lines.view('fresh')
        const marked = (v.accounts ?? []).filter(a => a.autoNext).map(a => a.route)
        const seat = await lines.acquire('fresh', sig())
        expect(marked, `${mode}: panel marks ${marked} but the request went to ${seat.route}`).toEqual([seat.route])
        expect(v.nextAuto?.route, `${mode}: nextAuto`).toBe(seat.route)
        seat.finish({ state: 'unsent' })
      } finally { lines.dispose() }
    }
  })

  it('B · a line paused for 404 is usable again as soon as the user saves changed settings for it', async () => {
    const store = memStore({
      revision: 1,
      groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 2 }, { id: 'ollama-main', route: 'ollama', label: 'O', limit: 1 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 }],
      endpoints: [{ id: 'go-1', route: 'go', group: 'go-main', label: 'OpenCode Go', limit: 2, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'O', limit: 1, enabled: false },
        { id: 'official-1', route: 'official', group: 'official-main', label: 'legacy', limit: 1, enabled: false }],
    })
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target })
    try {
      const seat = await lines.acquire('s', sig())
      seat.finish({ state: 'refused', reason: 'model' })
      expect(lines.view('s').endpoints.find(e => e.id === 'go-1')).toMatchObject({ checkState: 'fail' })
      // The user edits the line in the panel (here: renames it), then ↻ 刷新.
      const next = store.plan()
      next.endpoints.find(e => e.id === 'go-1')!.label = 'OpenCode Go (fixed)'
      lines.save(next)
      await lines.refresh(sig())
      const ac = new AbortController()
      let settled: unknown
      void lines.acquire('s', ac.signal).then(x => { settled = x }, e => { settled = e })
      for (let i = 0; i < 10 && settled === undefined; i++) await new Promise(r => setTimeout(r, 20))
      ac.abort()
      expect((settled as { endpointId?: string })?.endpointId, `still paused after the user changed the settings: ${String((settled as Error)?.message ?? settled ?? 'waiting')}`).toBe('go-1')
      ;(settled as { finish?: (r: { state: 'cancelled' }) => void })?.finish?.({ state: 'cancelled' })
    } finally { lines.dispose() }
  })

  it('C · one slow outlier does not send new sessions elsewhere (balance share)', async () => {
    const { lines } = twoLines(true)
    try {
      await seed(lines, 'go', 3, 4_500)      // Go ≈ 9.5 s per reply
      await seed(lines, 'ollama', 3, 1_000)  // Ollama ≈ 6 s per reply: the faster one, first in the tie order
      expect(await turn(lines, 'before', () => ({ ttftMs: 1_000, genMs: 1_500, out: 150 })), 'Ollama leads before the outlier').toBe('ollama-1')
      // One 120 s outlier on Ollama (a single stuck upstream request).
      lines.pick('outlier', 'ollama', 'user')
      await turn(lines, 'outlier', () => ({ ttftMs: 120_000, genMs: 1_500, out: 150 }))
      const used: string[] = []
      for (let k = 1; k <= 4; k++) used.push(await turn(lines, `n${k}`, route => ({ ttftMs: route === 'go' ? 4_500 : 1_000, genMs: 1_500, out: 150 })))
      expect(used[0], `after one outlier the faster line is starved: ${used.join(',')}`).toBe('ollama-1')
    } finally { lines.dispose() }
  })

  it('D · a reply with no timing (an empty or auxiliary success, as step.ts reports it) is not a speed sample', async () => {
    const { lines } = twoLines()
    try {
      await seed(lines, 'ollama', 3, 3_000)
      const before = samplesOf(lines, 'ollama-main')
      expect(before).toBe(3)
      lines.pick('empty', 'ollama', 'user')
      const seat = await lines.acquire('empty', sig())
      // step.ts gives metrics only when a first token came (and never for auxiliary requests).
      seat.finish({ state: 'ok', usage: { inputTokens: 2_000, outputTokens: 0 } })
      expect(samplesOf(lines, 'ollama-main'), 'an empty reply was counted as a speed sample').toBe(before)
    } finally { lines.dispose() }
  })

  it('G · worst-case speed switching on one long session: count line changes and re-read tokens in 2 h', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 16, 8, 0, 0), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    // Attacker upstream: Go and Ollama swap between 1 s and 12 s first token every 5.5 minutes; sessions pinned to each
    // line keep both measured, so the long auto session sees every swap.
    const { lines } = twoLines()
    try {
      await seed(lines, 'go', 4, 1_000)
      await seed(lines, 'ollama', 4, 12_000)
      let lastEp = '', switches = 0, refill = 0, ctx = 20_000
      const t0 = Date.now()
      for (let k = 0; k < 240; k++) {           // a turn every 30 s for 2 h
        vi.advanceTimersByTime(30_000)
        const phase = Math.floor((Date.now() - t0) / (5.5 * MIN)) % 2
        for (const pin of ['go', 'ollama'] as const) {
          lines.pick('pin-' + pin, pin, 'user')
          await turn(lines, 'pin-' + pin, route => ({ ttftMs: ((route === 'go') === (phase === 0)) ? 1_000 : 12_000, genMs: 1_500, out: 150 }))
        }
        const ep = await turn(lines, 'long', route => {
          const fast = (route === 'go') === (phase === 0)
          return { ttftMs: fast ? 1_000 : 12_000, genMs: 1_500, out: 150, input: ctx }
        })
        if (lastEp && ep !== lastEp) { switches++; refill += ctx }
        lastEp = ep
        ctx += 400
      }
      // 0.2.x promised at most one speed switch per 5 min plus probe turns; 0.3.0 keeps a session on its own line while
      // it has a seat, so the long session should not move at all.
      expect(switches, `${switches} line changes, ${refill} tokens re-read`).toBeLessThanOrEqual(Math.ceil(120 / 5) + 2 * Math.ceil(120 / 15))
      expect(switches).toBe(0)
    } finally { lines.dispose() }
  }, 60_000)
})
