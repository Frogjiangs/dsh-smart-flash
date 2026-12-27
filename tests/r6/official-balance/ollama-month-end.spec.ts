/** 0.6.7 · Ollama 余额报了月底（`included.period.until` → `resetsAt`）以后，在真的 `Lines` 上：
 * - 用完了，有活等着时仍是每分钟再读一次；中途充值或升级套餐，下一条就回到订阅，不再花官方余额。
 * - 官方余额关着时，等不等、报不报错和 0.6.6 一样：主对话当场说用完（现在写明几号恢复），后台照旧排队等。
 * - 月底只用来告诉用户几号恢复和在账号之间分本月额度，不推迟再读。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, WAIT, type Target } from '../../../subscription/lines.ts'

const T0 = Date.UTC(2026, 11, 16, 8, 0, 0)
const DAY = 86_400_000
/** Ollama 报的本月月底：十天后。 */
const UNTIL = T0 + 10 * DAY
const sig = () => new AbortController().signal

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
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}

/** 一个 Ollama 账号；官方余额开或关。 */
const plan = (official: boolean): EndpointPlan => ({
  revision: 1,
  groups: [
    { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
    { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 1 },
  ],
  endpoints: [
    { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: true, providerRef: 'ollama-cloud' },
    { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 1, enabled: official, paidApproved: official,
      providerRef: 'deepseek' },
  ],
})

/** 本地替身：Ollama 的余额（可中途改，当作用户充了值），官方余额充足。不连任何网络。 */
function service() {
  const s = { balance: 0, reads: { ollama: 0, official: 0 } }
  const check = vi.fn(async (ep: EndpointConfig): Promise<LiveBinding> => {
    const now = Date.now()
    if (ep.route === OFFICIAL_BALANCE_ROUTE) {
      s.reads.official++
      return { ...target(ep), account: 'acct-official', checkedAt: now, eligible: true, balanceCny: 100 }
    }
    s.reads.ollama++
    return {
      ...target(ep), account: 'acct-ollama', checkedAt: now, eligible: s.balance >= 1,
      includedUsd: s.balance, allowanceUsd: 20, resetsAt: new Date(UNTIL).toISOString(),
    }
  })
  return { s, check }
}

const make = (p: EndpointPlan, check: (ep: EndpointConfig, signal: AbortSignal) => Promise<LiveBinding>) =>
  new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target, check })

beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers() })

describe('Ollama 报了月底，用完以后', () => {
  it('官方余额开着：先走官方；一分钟后再来一条，先再读一次 Ollama，充上值了就回订阅', async () => {
    const { s, check } = service()
    const l = make(plan(true), check)
    try {
      await l.refresh()
      const first = await l.acquire('s1', sig())
      expect(first.route, 'Ollama 用完、官方余额开着：这一条走官方').toBe(OFFICIAL_BALANCE_ROUTE)
      expect(first.admit()).toBe(true)
      first.finish({ state: 'ok' })

      // 用户在 Ollama 那边充了值（或升了套餐）。月底还在十天后。
      s.balance = 20
      const before = s.reads.ollama
      vi.setSystemTime(T0 + WAIT.readEveryMs + 1_000)
      const next = await l.acquire('s2', sig())
      expect(s.reads.ollama, '有活等着，过了一分钟就再读一次，不等到月底').toBe(before + 1)
      expect(next.route, '读到能用了就回订阅，不再花官方余额').toBe('ollama')
      next.finish({ state: 'unsent' })
    } finally {
      l.dispose()
    }
  })

  it('官方余额关着：主对话当场说用完并写明几号恢复；后台任务照旧排队等，不因月底还远就当场放弃', async () => {
    const { check } = service()
    const l = make(plan(false), check)
    try {
      await l.refresh()
      await expect(l.acquire('fg', sig(), undefined, undefined, { primary: true })).rejects.toThrow(/约 (?:明天 |\d+月\d+日 )?\d{2}:\d{2} 恢复/)

      const stop = new AbortController()
      let settled = false
      const bg = l.acquire('bg', stop.signal, undefined, undefined, { background: true })
        .then(lease => { settled = true; lease.finish({ state: 'unsent' }) }, () => { settled = true })
      await new Promise(r => setTimeout(r, 50))
      expect(settled, '和 0.6.6 一样排队等（最长 6 小时，有活等着每分钟再读）').toBe(false)
      expect(l.waiting('bg'), '等额度：时刻是 Ollama 报的月底，只是告诉用户').toMatchObject({ reason: 'quota_reset', until: UNTIL })
      stop.abort()
      await bg
    } finally {
      l.dispose()
    }
  })
})
