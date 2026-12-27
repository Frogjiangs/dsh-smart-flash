/** 0.4.70 · 并发上限锁定、公平选路/短窗保护/Command Code 翻倍时段、TTFT+TPS 并发质量自收紧。
 * 先红后绿：在改产品代码前全部应失败，实现后全部转绿。 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { choose, tryStopped, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { doubleNow } from '../../../subscription/double-hours.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import { closeOpenHosts, makeAccountHost } from '../atk032/claude/harness.ts'
import { stateDir } from '../atk032/i/account-host.ts'
import { GO_MODEL } from './host-fixture.ts'

const SAVED_WAIT = { ...WAIT }
const temps: string[] = []
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'sf-fair-0470-'))
  temps.push(d)
  return d
}

beforeEach(() => {
  WAIT.restMs = 20
  WAIT.restMaxMs = 200
  WAIT.attendedMs = 4_000
  WAIT.unattendedMs = 4_000
})

afterEach(async () => {
  Object.assign(WAIT, SAVED_WAIT)
  vi.useRealTimers()
  vi.restoreAllMocks()
  await closeOpenHosts()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

const HOUR = 3_600_000, MIN = 60_000, DAY = 86_400_000
// 2026-12-22 20:00 UTC (Tuesday, off-peak for go/command-code/ollama)
const CALM = Date.UTC(2026, 11, 22, 20)
const MONDAY = Date.UTC(2026, 11, 21)

const sig = () => new AbortController().signal

function memStore(plan: EndpointPlan): EndpointStore & { current(): EndpointPlan } {
  let cur = structuredClone(plan)
  return {
    current: () => structuredClone(cur),
    read: () => structuredClone(cur),
    save: next => {
      cur = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(cur)
    },
  }
}

const makeLine = (id: string, more: Partial<LineNow> = {}): LineNow => ({
  id, route: id.startsWith('command-code') ? 'command-code' : id.split('-')[0]!,
  group: id, groupAt: 0, paid: false, on: true,
  at: { provider: id, model: 'flash' },
  busy: 0, limit: 3, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000,
  ...more,
})

const makeAsk = (now: number, more: Partial<Ask> = {}): Ask => ({
  rank: 2, aux: false, primary: false, compare: false, pay: 'never', image: false, reads: false,
  exclude: new Set(), avoid: new Set(), pick: 'auto',
  since: now, asked: now, limit: { seat: now + 6 * HOUR, quota: now + 6 * HOUR, undated: true },
  ...more,
})

const BASE_RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }

const meterWith = (now: number, w: { rolling?: number; weekly?: number; monthly?: number; weeklyDays?: number; monthlyDays?: number }): LineNow['meter'] => ({
  eligible: true,
  checkedAt: now,
  windows: [
    ...(w.rolling !== undefined ? [{ key: 'rolling', percent: 100 - w.rolling, status: 'ok', resetsAt: new Date(now + 3 * HOUR).toISOString() }] : []),
    ...(w.weekly !== undefined ? [{ key: 'weekly', percent: 100 - w.weekly, status: 'ok', resetsAt: new Date(now + (w.weeklyDays ?? 3) * DAY).toISOString() }] : []),
    ...(w.monthly !== undefined ? [{ key: 'monthly', percent: 100 - w.monthly, status: 'ok', resetsAt: new Date(now + (w.monthlyDays ?? 15) * DAY).toISOString() }] : []),
  ],
})

const TARGETS: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: GO_MODEL, baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  'command-code': { route: 'command-code', provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash', baseURL: 'https://api.commandcode.ai/provider/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}

const targetOf = (ep: EndpointConfig): Target => ({
  ...(TARGETS[ep.route] ?? TARGETS.go!),
  route: ep.route,
  provider: ep.providerRef ?? TARGETS[ep.route]?.provider ?? ep.id,
})

const subPlan = (groups: { id: string; route: string; label?: string; limit: number }[], official = false): EndpointPlan => ({
  revision: 1,
  groups: [
    ...groups.map(g => ({ id: g.id, route: g.route, label: g.label ?? g.id, limit: g.limit })),
    { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
    ...(official ? [{ id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 4 }] : []),
  ],
  endpoints: [
    ...groups.map((g, i) => ({
      id: `${g.id}-ep`, label: g.label ?? g.id, route: g.route, group: g.id, limit: g.limit, enabled: true,
      providerRef: `${g.route}-p${i + 1}`,
    })),
    { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
    ...(official ? [{
      id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 4, enabled: true, paidApproved: true, providerRef: 'deepseek',
    }] : []),
  ],
})

// ------------------------------------------------------------------ 1. 严格生效的单账号 fixed 与 totalLimit

describe('1 · 单账号最多同时与所有账号合计严格生效', () => {
  it('经 changePlan 填写单账号上限后自动锁定 fixed（即便数值与旧存储相同），自动学习绝不突破', async () => {
    WAIT.probeGapMs = 0
    const h = await makeAccountHost({
      signedIn: false,
      providers: {
        'opencode-go-2': {
          displayName: 'Go 2', apiKeyEnv: 'TEST_ONLY_GO2', api: 'openai-completions',
          baseURL: 'https://opencode.ai/inference/go/openai/v1',
          models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: { TEST_ONLY_GO2: 'test-only-placeholder-go2' },
    })
    // 初始为 auto 模式，group.limit = 2
    const init = await h.invoke({ kind: 'read' })
    expect(init.groups.find(g => g.id === 'go-main')?.limitMode).toBe('auto')

    // 通过管理页 changePlan 显式提交相同数字 2（或新数字 3）-> 必须锁定为 fixed！
    const afterSame = await h.invoke({ kind: 'changePlan', change: { group: 'go-main', set: { limit: 2 } } })
    expect(afterSame.groups.find(g => g.id === 'go-main')).toMatchObject({ limit: 2, limitMode: 'fixed', limitSource: 'user' })
    expect(afterSame.endpoints.find(e => e.id === 'go-1')).toMatchObject({ limit: 2, limitMode: 'fixed' })

    const afterThree = await h.invoke({ kind: 'changePlan', change: { group: 'go-main', set: { limit: 3 } } })
    expect(afterThree.groups.find(g => g.id === 'go-main')).toMatchObject({ limit: 3, limitMode: 'fixed', limitSource: 'user' })

    // 确认已落盘到 limit-modes.json
    const modes = JSON.parse(readFileSync(join(stateDir(h.host.home), 'limit-modes.json'), 'utf8')) as { groups: Record<string, string> }
    expect(modes.groups['go-main']).toBe('fixed')
  })

  it('savePlan 改了 group.limit 后锁定 fixed：auto 模式本身不向上突破，fixed 后连跑 25 轮满并发也不涨超设定上限（INV-03a）', async () => {
    WAIT.probeGapMs = 0
    const dir = tmp()
    const modesFile = join(dir, 'limit-modes.json')
    const store = memStore(subPlan([{ id: 'go-a', route: 'go', limit: 2 }]))
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, modesFile })
    try {
      // 0.5.0 INV-03a：auto 模式下连续满并发健康流量绝不向上突破初始上限 2
      const ok = { state: 'ok' as const, metrics: { ttftMs: 400, genMs: 500, totalMs: 900, outputTokens: 100 } }
      for (let r = 0; r < 12; r++) {
        const n = lines.view('s').endpoints[0]!.limit
        const seats = await Promise.all(Array.from({ length: n }, (_, i) => lines.acquire(`warm-${r}-${i}`, sig())))
        for (const s of seats) { s.admit(); s.finish(ok) }
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(2)

      // 通过 changePlan + save 把上限设为 3（与原 plan.limit 不同）-> 必须锁定 fixed=3！
      const next = changePlan(lines.endpointPlan(), { group: 'go-a', set: { limit: 3 } })
      lines.save(next)
      expect(lines.view('s').groups.find(g => g.id === 'go-a')).toMatchObject({ limit: 3, limitMode: 'fixed', limitSource: 'user' })
      expect(JSON.parse(readFileSync(modesFile, 'utf8')).groups['go-a']).toBe('fixed')

      // 继续跑 25 轮满并发健康请求：绝不突破 3！
      for (let r = 0; r < 25; r++) {
        const seats = await Promise.all([0, 1, 2].map(i => lines.acquire(`lock-${r}-${i}`, sig())))
        for (const s of seats) { s.admit(); s.finish(ok) }
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(3)

      // 第 4 路并发必须排队，绝不超发
      const three = await Promise.all([0, 1, 2].map(i => lines.acquire(`hold-${i}`, sig())))
      let fourthGot = false
      const ac = new AbortController()
      const fourth = lines.acquire('hold-3', ac.signal).then(s => { fourthGot = true; s.finish({ state: 'cancelled' }) }, () => {})
      await new Promise(r => setTimeout(r, 30))
      expect(fourthGot).toBe(false)
      expect(lines.queued()).toBe(1)
      ac.abort()
      await fourth
      for (const s of three) s.finish({ state: 'cancelled' })
    } finally {
      lines.dispose()
    }
  })

  it('totalLimit 总上限在主对话、子任务、T3 与 tryStopped 路径上均严守不超发', () => {
    const busyLines = [
      makeLine('go-1', { busy: 2, limit: 5 }),
      makeLine('go-2', { busy: 1, limit: 5 }),
    ]
    const rule: Rule = { ...BASE_RULE, cap: 3 }
    // 总占用 3 == cap 3：无论 rank 0 主对话、rank 2 任务还是 T3 都拿不到第 4 个位子
    for (const rank of [0, 1, 2] as const) {
      const d = choose(makeAsk(CALM, { rank, primary: rank < 2 }), busyLines, rule, CALM)
      expect(d.kind, `rank=${rank}`).toBe('wait')
    }
    // tryStopped 场景：即使全暂停重试，总上限已满也不得超发
    const pausedFull = [
      makeLine('go-1', { busy: 2, limit: 5, paused: 'auth' }),
      makeLine('go-2', { busy: 1, limit: 5, paused: 'auth' }),
    ]
    expect(tryStopped(makeAsk(CALM, { rank: 0, primary: true }), pausedFull, rule, CALM)).toBeUndefined()
  })
})

// ------------------------------------------------------------------ 2. 量到的快慢不把账号往后排

describe('2 · 后台按余量分，量到的快慢不算数', () => {
  it('余量最多的那个哪怕慢几倍也照样轮到它，不管别的账号是用完、在歇着还是停了', () => {
    for (const others of [[], [makeLine('ollama-1', { score: 1_000, spent: { look: CALM + MIN } })], [makeLine('ollama-1', { score: 1_000, restUntil: CALM + MIN, restKind: 'rate' }), makeLine('ollama-2', { score: 1_000, paused: 'auth' })]]) {
      const lines = [...others.map(l => ({ ...l, speedAt: CALM - 30_000 })),
        makeLine('go-slow', { groupAt: 0, score: 27_500, speedAt: CALM - 30_000, meter: meterWith(CALM, { monthly: 90 }) }),
        makeLine('go-fast', { groupAt: 1, score: 2_000, speedAt: CALM - 30_000, meter: meterWith(CALM, { monthly: 40 }) })]
      const d = choose(makeAsk(CALM), lines, BASE_RULE, CALM)
      expect(d.kind === 'take' && d.line.id).toBe('go-slow')
    }
  })
})

// ------------------------------------------------------------------ 3. 公平分配、短窗保护与 Command Code 翻倍时段

describe('3 · 路由公平分配、短窗保护与 Command Code 2× 时段', () => {
  it('并发均衡优先于陈年累计次数：老号 counts=4250、新号 counts=0，并发与顺序请求都均匀分配，绝不洪峰堆满新号', async () => {
    const dir = tmp()
    const sharePolicyFile = join(dir, 'share-policy.json')
    writeFileSync(sharePolicyFile, JSON.stringify({
      version: 1, mode: 'balance', weights: {}, order: [],
      counts: { 'go-1': 4250, 'go-2': 4251 }, countsSince: 0,
    }))
    const plan = subPlan([
      { id: 'go-1', route: 'go', limit: 6 },
      { id: 'go-2', route: 'go', limit: 6 },
      { id: 'go-4', route: 'go', limit: 6 },
      { id: 'go-5', route: 'go', limit: 6 },
    ])
    const equalMeter = async (ep: EndpointConfig) => ({
      ...targetOf(ep), account: ep.id, eligible: true, checkedAt: Date.now(),
      windows: [{ key: 'monthly', percent: 20, status: 'ok', resetsAt: new Date(Date.now() + 15 * DAY).toISOString() }],
    })
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf, check: equalMeter, sharePolicyFile })
    try {
      await lines.refresh(sig())
      // 1) 同时并发 8 条：每个账号恰好分到 2 条（而非全灌进 go-4 / go-5）
      const concurrent: Seat[] = []
      for (let i = 0; i < 8; i++) {
        const s = await lines.acquire(`conc-${i}`, sig(), undefined, undefined, { background: true })
        expect(s.admit()).toBe(true)
        concurrent.push(s)
      }
      const concCounts = new Map<string, number>()
      for (const s of concurrent) concCounts.set(s.endpointId, (concCounts.get(s.endpointId) ?? 0) + 1)
      expect([...concCounts.values()].sort()).toEqual([2, 2, 2, 2])
      for (const s of concurrent) s.finish({ state: 'ok' })

      // 2) 连续串行 12 条（每次都全空闲）：也均匀轮流（每号 3 条），绝不连续吞掉 12 条！
      const seqCounts = new Map<string, number>()
      for (let i = 0; i < 12; i++) {
        const s = await lines.acquire(`seq-${i}`, sig(), undefined, undefined, { background: true })
        expect(s.admit()).toBe(true)
        seqCounts.set(s.endpointId, (seqCounts.get(s.endpointId) ?? 0) + 1)
        s.finish({ state: 'ok' })
      }
      expect([...seqCounts.values()].sort()).toEqual([3, 3, 3, 3])
    } finally {
      lines.dispose()
    }
  })

  it('同档内与未知余量账号之间，优先选空闲（busy=0）与更低负载比例的账号', () => {
    const busyNew = makeLine('go-new', { groupAt: 0, busy: 2, limit: 6, meter: meterWith(CALM, { monthly: 80 }) })
    const idleOld = makeLine('go-old', { groupAt: 1, busy: 0, limit: 6, meter: meterWith(CALM, { monthly: 80 }) })
    const rule: Rule = { ...BASE_RULE, counts: { 'go-old': 4250, 'go-new': 0 } }
    const d1 = choose(makeAsk(CALM), [busyNew, idleOld], rule, CALM)
    expect(d1.kind === 'take' && d1.line.id).toBe('go-old')

    // 未知余量账号之间同样按并发负载均衡
    const u1 = makeLine('cc-1', { groupAt: 0, busy: 2, limit: 4 })
    const u2 = makeLine('cc-2', { groupAt: 1, busy: 0, limit: 4 })
    const u3 = makeLine('cc-3', { groupAt: 2, busy: 1, limit: 4 })
    const d2 = choose(makeAsk(CALM), [u1, u2, u3], BASE_RULE, CALM)
    expect(d2.kind === 'take' && d2.line.id).toBe('cc-2')
    const d3 = choose(makeAsk(CALM), [u1, u3], BASE_RULE, CALM)
    expect(d3.kind === 'take' && d3.line.id).toBe('cc-3')
  })

  it('短窗余量保护：本周仅余 1% 或 5 小时仅余 5% 的账号自动让位给短窗充裕的账号', () => {
    // 场景 A：go-3 本月余 80% 但本周只剩 1%，go-4 本月余 60% 但本周剩 66% -> 选 go-4
    const go3 = makeLine('go-3', { groupAt: 0, meter: meterWith(CALM, { rolling: 50, weekly: 1, monthly: 80 }) })
    const go4 = makeLine('go-4', { groupAt: 1, meter: meterWith(CALM, { rolling: 80, weekly: 66, monthly: 60 }) })
    const dWeek = choose(makeAsk(CALM), [go3, go4], BASE_RULE, CALM)
    expect(dWeek.kind === 'take' && dWeek.line.id).toBe('go-4')

    // 场景 B：go-3 5 小时窗仅余 5%，go-4 5 小时窗余 75% -> 选 go-4
    const go3Low5h = makeLine('go-3', { groupAt: 0, meter: meterWith(CALM, { rolling: 5, weekly: 70, monthly: 85 }) })
    const go4Ok5h = makeLine('go-4', { groupAt: 1, meter: meterWith(CALM, { rolling: 75, weekly: 65, monthly: 60 }) })
    const d5h = choose(makeAsk(CALM), [go3Low5h, go4Ok5h], BASE_RULE, CALM)
    expect(d5h.kind === 'take' && d5h.line.id).toBe('go-4')

    // 场景 C：仅有短窗（rolling / 5h，无 monthly）的账号之间，短窗充裕的优先于短窗 <=10% 的
    const synLow = makeLine('syn-1', { groupAt: 0, meter: meterWith(CALM, { rolling: 4 }) })
    const synHigh = makeLine('syn-2', { groupAt: 1, meter: meterWith(CALM, { rolling: 72 }) })
    const dSyn = choose(makeAsk(CALM), [synLow, synHigh], BASE_RULE, CALM)
    expect(dSyn.kind === 'take' && dSyn.line.id).toBe('syn-2')

    const fiveHLow = makeLine('cc-a', {
      groupAt: 0,
      meter: { eligible: true, checkedAt: CALM, windows: [{ key: '5h', percent: 95, status: 'ok', resetsAt: new Date(CALM + 2 * HOUR).toISOString() }, { key: 'monthly', percent: 15, status: 'ok', resetsAt: new Date(CALM + 15 * DAY).toISOString() }] },
    })
    const fiveHOk = makeLine('cc-b', {
      groupAt: 1,
      meter: { eligible: true, checkedAt: CALM, windows: [{ key: '5h', percent: 25, status: 'ok', resetsAt: new Date(CALM + 2 * HOUR).toISOString() }, { key: 'monthly', percent: 35, status: 'ok', resetsAt: new Date(CALM + 15 * DAY).toISOString() }] },
    })
    const d5hKey = choose(makeAsk(CALM), [fiveHLow, fiveHOk], BASE_RULE, CALM)
    expect(d5hKey.kind === 'take' && d5hKey.line.id).toBe('cc-b')
  })

  it('double-hours 对齐 Go 与 Command Code 双段 7h 峰时（UTC 01–04 & 06–10），支持自定义 route 名按 quota 识别', () => {
    const at = (dayOffset: number, h: number, ms = 0) => MONDAY + dayOffset * DAY + h * HOUR + ms
    // 毫秒边界：go、opencode-go 与 command-code 严格一致，UTC 04:00–06:00 为 1× 平价
    for (const key of ['go', 'opencode-go', 'command-code'] as const) {
      expect([
        doubleNow(key, at(0, 1, -1)),
        doubleNow(key, at(0, 1, 0)),
        doubleNow(key, at(0, 4, -1)),
        doubleNow(key, at(0, 4, 0)),
        doubleNow(key, at(0, 6, -1)),
        doubleNow(key, at(0, 6, 0)),
        doubleNow(key, at(0, 10, -1)),
        doubleNow(key, at(0, 10, 0)),
      ], key).toEqual([false, true, true, false, false, true, true, false])
    }

    // 整周逐小时核对：周一到周五 (0..4) 只有 [1,4) 和 [6,10)，周六周日 (5..6) 全 false
    for (let day = 0; day < 7; day++) {
      for (let h = 0; h < 24; h++) {
        const expected = day < 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10))
        expect(doubleNow('command-code', at(day, h)), `cc day=${day} h=${h}`).toBe(expected)
        expect(doubleNow('go', at(day, h)), `go day=${day} h=${h}`).toBe(expected)
      }
    }

    // 非 DeepSeek 模型不翻倍
    expect(doubleNow('command-code', at(1, 2), 'glm-5.3')).toBe(false)
    expect(doubleNow('command-code', at(1, 2), 'deepseek-v4.1-flash')).toBe(true)

    // 自定义路由名（如 my-cc，quota='command-code'）在 UTC 02:00 避让去平价 Ollama；在 UTC 05:00 平价窗口照常使用
    const customCcPeak = makeLine('my-cc-1', { route: 'my-cc', quota: 'command-code', groupAt: 0, limit: 3, meter: meterWith(at(1, 2), { monthly: 90 }) })
    const olPeak = makeLine('ollama-1', { route: 'ollama', groupAt: 1, limit: 3, meter: meterWith(at(1, 2), { monthly: 20 }) })
    expect(choose(makeAsk(at(1, 2)), [customCcPeak, olPeak], BASE_RULE, at(1, 2))).toMatchObject({ kind: 'take', line: { id: 'ollama-1' } })

    const customCcGap = makeLine('my-cc-1', { route: 'my-cc', quota: 'command-code', groupAt: 0, limit: 3, meter: meterWith(at(1, 5), { monthly: 90 }) })
    const goGap = makeLine('go-1', { route: 'go', quota: 'opencode-go', groupAt: 1, limit: 3, meter: meterWith(at(1, 5), { monthly: 85 }) })
    const olGap = makeLine('ollama-1', { route: 'ollama', groupAt: 2, limit: 3, meter: meterWith(at(1, 5), { monthly: 20 }) })
    expect(choose(makeAsk(at(1, 5)), [customCcGap, olGap], BASE_RULE, at(1, 5))).toMatchObject({ kind: 'take', line: { id: 'my-cc-1' } })
    expect(choose(makeAsk(at(1, 5)), [goGap, olGap], BASE_RULE, at(1, 5))).toMatchObject({ kind: 'take', line: { id: 'go-1' } })
  })
})

// ------------------------------------------------------------------ 4. 实时 TTFT + TPS 并发质量监测与自适应限速收紧

describe('4 · 实时 TTFT + TPS 监测与无 429 自适应收紧', () => {
  it('暗中降速（TPS 暴跌 < 50% 连续 3 笔）时无 429 也自动降并发、进入退避冷却并透明暴露 tokPerSec 与 quality', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    WAIT.probeGapMs = 0
    const lines = new Lines({ store: memStore(subPlan([{ id: 'go-a', route: 'go', limit: 4 }])), registry: DEFAULT_REGISTRY, target: targetOf })
    try {
      // 低并发建立基线：wasBusy=1，ttft=800ms，200 outputTokens / 1000ms = 200 tok/s
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`base-${i}`, sig())
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } })
      }
      const baseSpeed = lines.view('s').groups.find(g => g.id === 'go-a')?.speed
      expect(baseSpeed).toMatchObject({ ready: true, quality: 'ok' })
      expect(baseSpeed?.tokPerSec).toBeGreaterThanOrEqual(190)
      expect(baseSpeed?.tokPerSec).toBeLessThanOrEqual(210)

      // 高并发（3 路在跑）下连续 3 笔严重降速：60 outputTokens / 1000ms = 60 tok/s (< 200 * 0.50 = 100)
      const busy = await Promise.all([0, 1, 2].map(i => lines.acquire(`deg-${i}`, sig())))
      for (const s of busy) s.admit()
      // 模拟 3 笔依次完成时都处于 wasBusy >= 2：先再占 1 席保住 wasBusy>=2
      const holder = await lines.acquire('deg-hold', sig())
      holder.admit()
      for (const s of busy) {
        s.finish({ state: 'ok', metrics: { ttftMs: 900, genMs: 1_000, totalMs: 1_900, outputTokens: 60 } })
      }
      holder.finish({ state: 'cancelled' })

      // 即使没有任何 429，并发上限必须从 4 自动降为 3，并标出 quality='degraded', qualityReason='tps'
      const vAfter = lines.view('s')
      expect(vAfter.endpoints[0]!.limit).toBe(3)
      expect(vAfter.groups.find(g => g.id === 'go-a')?.speed).toMatchObject({ quality: 'degraded', qualityReason: 'tps' })

      // 5 分钟冷却期内，即使再跑满 20 笔健康请求也不应往上探并发
      for (let r = 0; r < 8; r++) {
        const batch = await Promise.all([0, 1, 2].map(i => lines.acquire(`cool-${r}-${i}`, sig())))
        for (const s of batch) {
          s.admit()
          s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } })
        }
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(3)

      // 过 5 分钟冷却期后质量状态恢复为 ok；连续健康满载逐格放回原上限 4，且绝不突破 epCap=4（INV-03a）
      vi.advanceTimersByTime(5 * MIN + 1_000)
      expect(lines.view('s').groups.find(g => g.id === 'go-a')?.speed?.quality).toBe('ok')
      for (let r = 0; r < 8; r++) {
        const cur = lines.view('s').endpoints[0]!.limit
        const batch = await Promise.all(Array.from({ length: cur }, (_, i) => lines.acquire(`rec-${r}-${i}`, sig())))
        for (const s of batch) {
          s.admit()
          s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } })
        }
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(4)
      vi.advanceTimersByTime(5 * MIN + 1_000)
      for (let r = 0; r < 4; r++) {
        const batch = await Promise.all([0, 1, 2, 3].map(i => lines.acquire(`cap-${r}-${i}`, sig())))
        for (const s of batch) {
          s.admit()
          s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } })
        }
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(4)
    } finally {
      lines.dispose()
    }
  })

  it('暗中排队（TTFT 飙升 > max(3x, +3000ms) 连续 3 笔）触发自动收紧，并遵守 120s DEC_GAP_MS 间隔（INV-03d）', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const lines = new Lines({ store: memStore(subPlan([{ id: 'go-a', route: 'go', limit: 4 }])), registry: DEFAULT_REGISTRY, target: targetOf })
    try {
      // 低并发基线：ttft=1000ms, 200 tok/s
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`b-${i}`, sig())
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 1_000, genMs: 1_000, totalMs: 2_000, outputTokens: 200 } })
      }
      // 连续 3 笔高并发 TTFT=5000ms (> max(3000, 4000)) -> 降 4 -> 3
      const hold = await lines.acquire('h1', sig())
      hold.admit()
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`q1-${i}`, sig())
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 5_000, genMs: 1_000, totalMs: 6_000, outputTokens: 200 } })
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(3)
      expect(lines.view('s').groups.find(g => g.id === 'go-a')?.speed).toMatchObject({ quality: 'degraded', qualityReason: 'ttft' })

      // 120 秒冷却期内（+90s < 120s）再来 3 笔高 TTFT：受 DEC_GAP_MS 保护不再连降
      vi.advanceTimersByTime(90_000)
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`q2-${i}`, sig())
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 5_000, genMs: 1_000, totalMs: 6_000, outputTokens: 200 } })
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(3)

      // 过满 120 秒（累计 +125s >= 120s）后再来 3 笔高 TTFT -> 降 3 -> 2
      vi.advanceTimersByTime(35_000)
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`q3-${i}`, sig())
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 5_000, genMs: 1_000, totalMs: 6_000, outputTokens: 200 } })
      }
      expect(lines.view('s').endpoints[0]!.limit).toBe(2)
      hold.finish({ state: 'cancelled' })
    } finally {
      lines.dispose()
    }
  })

  it('质量门控阻止轻度降速时涨并发；固定上限账号永不自动减并发；辅助请求与极短回复不污染 TPS', async () => {
    WAIT.probeGapMs = 0
    const lines = new Lines({
      store: memStore(subPlan([
        { id: 'go-auto', route: 'go', limit: 2 },
        { id: 'go-fixed', route: 'go', limit: 3 },
      ])),
      registry: DEFAULT_REGISTRY,
      target: targetOf,
    })
    try {
      lines.setLimitMode('go-fixed', 'fixed', 3)
      // 给 go-auto 建立基线 200 tok/s
      for (let i = 0; i < 2; i++) {
        const s = await lines.acquire(`auto-b-${i}`, sig(), undefined, undefined, { excludeEndpoints: ['go-fixed-ep'] })
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } })
      }
      // 极短回复 (<30 tokens)、除零/异常指标 (genMs=0/NaN/Infinity) 与辅助请求均不污染 tps
      const shortSeat = await lines.acquire('short', sig(), undefined, undefined, { excludeEndpoints: ['go-fixed-ep'] })
      shortSeat.admit()
      shortSeat.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 2_000, totalMs: 2_800, outputTokens: 10 } })
      for (const bad of [
        { ttftMs: 800, genMs: 0, totalMs: 800, outputTokens: 200 },
        { ttftMs: 800, genMs: 50, totalMs: 850, outputTokens: 200 },
        { ttftMs: 800, genMs: Number.NaN, totalMs: 800, outputTokens: 200 },
        { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: Number.POSITIVE_INFINITY },
      ]) {
        const s = await lines.acquire('bad-metrics', sig(), undefined, undefined, { excludeEndpoints: ['go-fixed-ep'] })
        s.admit()
        s.finish({ state: 'ok', metrics: bad })
      }
      const auxSeat = await lines.acquire('aux', sig(), undefined, 'session-title', { excludeEndpoints: ['go-fixed-ep'] })
      auxSeat.admit()
      auxSeat.finish({ state: 'ok', metrics: { ttftMs: 9_000, genMs: 2_000, totalMs: 11_000, outputTokens: 50 } })
      expect(lines.view('s').groups.find(g => g.id === 'go-auto')?.speed?.tokPerSec).toBe(200)

      // 满并发但降速至 120 tok/s (< 200 * 0.70 = 140)：门控拦截，绝不涨并发！
      for (let r = 0; r < 10; r++) {
        const pair = await Promise.all([0, 1].map(i => lines.acquire(`slow-${r}-${i}`, sig(), undefined, undefined, { excludeEndpoints: ['go-fixed-ep'] })))
        for (const s of pair) {
          s.admit()
          s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 120 } })
        }
      }
      expect(lines.view('s').endpoints.find(e => e.id === 'go-auto-ep')!.limit).toBe(2)

      // 固定上限账号即使严重降速也不得自动减并发
      for (let i = 0; i < 2; i++) {
        const s = await lines.acquire(`fix-b-${i}`, sig(), undefined, undefined, { excludeEndpoints: ['go-auto-ep'] })
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } })
      }
      const hold = await lines.acquire('fix-h', sig(), undefined, undefined, { excludeEndpoints: ['go-auto-ep'] })
      hold.admit()
      for (let i = 0; i < 4; i++) {
        const s = await lines.acquire(`fix-d-${i}`, sig(), undefined, undefined, { excludeEndpoints: ['go-auto-ep'] })
        s.admit()
        s.finish({ state: 'ok', metrics: { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 40 } })
      }
      hold.finish({ state: 'cancelled' })
      expect(lines.view('s').endpoints.find(e => e.id === 'go-fixed-ep')!.limit).toBe(3)
      expect(lines.view('s').groups.find(g => g.id === 'go-fixed')?.speed?.quality).toBe('degraded')
    } finally {
      lines.dispose()
    }
  })
})
