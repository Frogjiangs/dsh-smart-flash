/** fix-recover 专项回归锁：
 * 1. 自动模式降级后，稳态满载逐格放回到配置上限 epCap，绝不超过 epCap（INV-03a）。
 * 2. 同一次短暂 429 波动内的重复 429 不会提前把退避拉爆；放回后再撞 429 会当场退回并指数拉长退避（5m → 10m → 20m → 40m → 60m），
 *    回到 epCap 稳态 60 分钟后重置退避。
 * 3. 重启从 lines.json 读回降过的上限后，稳态满载可逐格放回原 epCap（不再永久锁死在降后的数）。
 * 4. 多 Key 账号组在组满载（groupBusy >= groupCap）时也能正确标记满载并恢复，且绝不突破组硬上限。
 * 5. 用户固定上限账号与官方余额账号绝不受自动升降影响。
 * 全程假时钟、零真 sleep、零网络。 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'

const SAVED_WAIT = { ...WAIT }
const MIN = 60_000
const CALM = Date.UTC(2026, 11, 22, 20)
const temps: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'sf-recover-')); temps.push(d); return d }

const sig = () => new AbortController().signal
const ok = { state: 'ok' as const, metrics: { ttftMs: 500, genMs: 1_000, totalMs: 1_500, outputTokens: 200 } }
const rate = { state: 'refused' as const, reason: 'rate' as const, retryMs: 2_000 }

const targetOf = (ep: EndpointConfig): Target => ep.route === OFFICIAL_BALANCE_ROUTE
  ? { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }
  : { route: ep.route, provider: ep.providerRef ?? ep.id, model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }

function memStore(plan: EndpointPlan): EndpointStore {
  let cur = structuredClone(plan)
  return {
    read: () => structuredClone(cur),
    save: next => { cur = structuredClone({ ...next, revision: next.revision + 1 }); return structuredClone(cur) },
  }
}

function makePlan(goLimit: number, opts: { keys?: number; official?: boolean } = {}): EndpointPlan {
  const keys = opts.keys ?? 1
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: goLimit },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ...(opts.official ? [{ id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 3 }] : []),
    ],
    endpoints: [
      ...Array.from({ length: keys }, (_, i) => ({
        id: `go-${i + 1}`, label: `Go ${i + 1}`, route: 'go', group: 'go-main', limit: goLimit, enabled: true, providerRef: `opencode-go-${i + 1}`,
      })),
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ...(opts.official ? [{
        id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 3, enabled: true, paidApproved: true, providerRef: 'deepseek',
      }] : []),
    ],
  }
}

const limitOf = (l: Lines, id = 'go-1') => l.view('panel').endpoints.find(e => e.id === id)!.limit
const runFull = async (l: Lines, rounds: number, tag: string, id = 'go-1'): Promise<void> => {
  for (let r = 0; r < rounds; r++) {
    const n = limitOf(l, id)
    const seats: Seat[] = await Promise.all(Array.from({ length: n }, (_, i) => l.acquire(`${tag}-${r}-${i}`, sig())))
    for (const s of seats) { expect(s.admit()).toBe(true); s.finish(ok) }
  }
}

beforeEach(() => { vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] }) })
afterEach(() => {
  Object.assign(WAIT, SAVED_WAIT)
  vi.useRealTimers()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

describe('fix-recover · 自动并发有界恢复与指数退避', () => {
  it('多级降级（4→3→2）后逐格恢复（2→3→4），绝不超过 epCap=4', async () => {
    const l = new Lines({ store: memStore(makePlan(4)), registry: DEFAULT_REGISTRY, target: targetOf })
    try {
      // 4 → 3
      const s4 = await Promise.all([0, 1, 2, 3].map(i => l.acquire(`d1-${i}`, sig())))
      for (const s of s4) s.admit()
      s4[0]!.finish(rate); for (const s of s4.slice(1)) s.finish(ok)
      expect(limitOf(l)).toBe(3)

      // 120s 后再 429：3 → 2
      await vi.advanceTimersByTimeAsync(125_000)
      const s3 = await Promise.all([0, 1, 2].map(i => l.acquire(`d2-${i}`, sig())))
      for (const s of s3) s.admit()
      s3[0]!.finish(rate); for (const s of s3.slice(1)) s.finish(ok)
      expect(limitOf(l)).toBe(2)

      // 过 5 分钟稳态满载：先放回 2 → 3（一格一格放，不一次跳到 4）
      await vi.advanceTimersByTimeAsync(5 * MIN + 1_000)
      await runFull(l, 4, 'step1')
      expect(limitOf(l), '第一阶段只放回一格 2 → 3').toBe(3)

      // 再过 5 分钟稳态满载：放回 3 → 4
      await vi.advanceTimersByTimeAsync(5 * MIN + 1_000)
      await runFull(l, 4, 'step2')
      expect(limitOf(l), '第二阶段放回 3 → 4').toBe(4)

      // 继续跑多轮并过 60 分钟：绝不超过配置上限 4
      await vi.advanceTimersByTimeAsync(60 * MIN + 1_000)
      await runFull(l, 10, 'cap')
      expect(limitOf(l), 'INV-03a: 绝不超过 epCap=4').toBe(4)
    } finally { l.dispose() }
  })

  it('单次 90 秒 429 波动内不拉爆退避；放回再撞 429 则指数退避（5m→10m→20m），稳态 60m 后重置', async () => {
    const l = new Lines({ store: memStore(makePlan(3)), registry: DEFAULT_REGISTRY, target: targetOf })
    try {
      // 同一次 90s 波动里连吃 3 次 429：只降一次 3→2，且初始恢复等待保持 5 分钟（不被提前翻倍成 20m）
      const s3 = await Promise.all([0, 1, 2].map(i => l.acquire(`st0-${i}`, sig())))
      for (const s of s3) s.admit()
      s3[0]!.finish(rate); for (const s of s3.slice(1)) s.finish(ok)
      expect(limitOf(l)).toBe(2)
      for (const dt of [20_000, 20_000]) {
        await vi.advanceTimersByTimeAsync(dt)
        const s2 = await Promise.all([0, 1].map(i => l.acquire(`st-${dt}-${i}`, sig())))
        for (const s of s2) s.admit()
        s2[0]!.finish(rate); s2[1]!.finish(ok)
        expect(limitOf(l)).toBe(2)
      }
      await vi.advanceTimersByTimeAsync(5 * MIN + 1_000)
      await runFull(l, 3, 'after-storm')
      expect(limitOf(l), '单次波动结束后 5 分钟正常恢复 2 → 3').toBe(3)

      // 放回后马上撞 429（第 1 次反弹）：立刻退回 2，退避翻倍至 10 分钟
      const b1 = await Promise.all([0, 1, 2].map(i => l.acquire(`b1-${i}`, sig())))
      for (const s of b1) s.admit()
      b1[0]!.finish(rate); b1[1]!.finish(ok); b1[2]!.finish(ok)
      expect(limitOf(l)).toBe(2)

      await vi.advanceTimersByTimeAsync(6 * MIN)
      await runFull(l, 4, 'b1-wait')
      expect(limitOf(l), '反弹后 6 分钟不够（需 10 分钟）').toBe(2)

      await vi.advanceTimersByTimeAsync(5 * MIN)
      await runFull(l, 3, 'b1-rec')
      expect(limitOf(l), '满 10 分钟后再次尝试 2 → 3').toBe(3)

      // 第 2 次反弹：退避翻倍至 20 分钟
      const b2 = await Promise.all([0, 1, 2].map(i => l.acquire(`b2-${i}`, sig())))
      for (const s of b2) s.admit()
      b2[0]!.finish(rate); b2[1]!.finish(ok); b2[2]!.finish(ok)
      expect(limitOf(l)).toBe(2)

      await vi.advanceTimersByTimeAsync(15 * MIN)
      await runFull(l, 4, 'b2-wait')
      expect(limitOf(l), '二次反弹后 15 分钟不够（需 20 分钟）').toBe(2)

      await vi.advanceTimersByTimeAsync(6 * MIN)
      await runFull(l, 3, 'b2-rec')
      expect(limitOf(l), '满 20 分钟后放回 2 → 3').toBe(3)

      // 回到 epCap=3 后稳态持续 60 分钟：退避重置回 5 分钟
      await vi.advanceTimersByTimeAsync(60 * MIN + 1_000)
      await runFull(l, 2, 'reset-backoff')
      const fresh = await Promise.all([0, 1, 2].map(i => l.acquire(`fresh-${i}`, sig())))
      for (const s of fresh) s.admit()
      fresh[0]!.finish(rate); fresh[1]!.finish(ok); fresh[2]!.finish(ok)
      expect(limitOf(l)).toBe(2)

      await vi.advanceTimersByTimeAsync(5 * MIN + 1_000)
      await runFull(l, 3, 'fresh-rec')
      expect(limitOf(l), '稳态 60m 重置后，再次偶发降级 5 分钟即恢复').toBe(3)
    } finally { l.dispose() }
  })

  it('重启从 lines.json 读回降过的上限后，稳态满载逐格恢复至 epCap', async () => {
    const dir = tmp()
    const file = join(dir, 'lines.json')
    writeFileSync(file, JSON.stringify({ version: 1, lines: { 'go-1': { limit: 1 } } }))
    const l = new Lines({ store: memStore(makePlan(3)), registry: DEFAULT_REGISTRY, target: targetOf, file })
    try {
      expect(limitOf(l), '开机先按 lines.json 存下的 1 启动').toBe(1)
      await runFull(l, 5, 'boot1')
      expect(limitOf(l), '稳态满载后恢复 1 → 2').toBe(2)
      await vi.advanceTimersByTimeAsync(5 * MIN + 1_000)
      await runFull(l, 4, 'boot2')
      expect(limitOf(l), '再过 5 分钟稳态满载恢复 2 → 3').toBe(3)
      await vi.advanceTimersByTimeAsync(5 * MIN + 1_000)
      await runFull(l, 4, 'boot3')
      expect(limitOf(l), '不超过配置上限 3').toBe(3)
    } finally { l.dispose() }
  })

  it('多 Key 账号组组满载时触发恢复且不破组硬帽；用户固定上限与官方余额完全不受影响', async () => {
    const dir = tmp()
    const file = join(dir, 'lines.json')
    writeFileSync(file, JSON.stringify({ version: 1, lines: { 'go-1': { limit: 1 } } }))
    const l = new Lines({ store: memStore(makePlan(2, { keys: 2, official: true })), registry: DEFAULT_REGISTRY, target: targetOf, file })
    try {
      expect(limitOf(l, 'go-1')).toBe(1)
      expect(limitOf(l, 'go-2')).toBe(2)
      // 2 把 Key 共用组硬帽 2：go-1 跑 1 笔 + go-2 跑 1 笔即可打满组上限，go-1 稳态满载恢复至 2
      for (let r = 0; r < 5; r++) {
        const s1 = await l.acquire(`mk-a-${r}`, sig(), undefined, undefined, { excludeEndpoints: ['go-2', 'ds-1'] })
        const s2 = await l.acquire(`mk-b-${r}`, sig(), undefined, undefined, { excludeEndpoints: ['go-1', 'ds-1'] })
        expect(s1.admit()).toBe(true)
        expect(s2.admit()).toBe(true)
        s1.finish(ok); s2.finish(ok)
      }
      expect(limitOf(l, 'go-1')).toBe(2)
      expect(l.view('panel').groups.find(g => g.id === 'go-main')?.limit).toBe(2)

      // 切到固定上限后，429 不降、满载不升
      l.setLimitMode('go-main', 'fixed', 2)
      const fx = await Promise.all([0, 1].map(i => l.acquire(`fx-${i}`, sig(), undefined, undefined, { excludeEndpoints: ['ds-1'] })))
      for (const s of fx) s.admit()
      fx[0]!.finish(rate); fx[1]!.finish(ok)
      expect(limitOf(l, 'go-1')).toBe(2)
      expect(limitOf(l, 'ds-1')).toBe(3)
    } finally { l.dispose() }
  })
})
