/**
 * Wave 0 · 第一把锁：黑盒不变量 INV-01 / INV-02 / INV-03
 *
 * 纯假时钟、零真 sleep、零脆性文案断言，只依赖真实导出接口：
 *   - INV-01：账号级硬上限（含多 Key 组不翻倍）与全局 totalLimit + admit() 原子复核
 *   - INV-02：OpenCode Go 跨账号共享 KV 零自毁（history.ts）+ Go 0s 自由池 vs 隔离商短等粘性
 *   - INV-03：彻底废除向上自学习 + 向下保护阀四锁（>=100k 豁免 / 单并发不锁死 / >=120s 冷却防震荡 / 零死线饿死）
 *
 * 预期在 0.4.70 基线上「旧洞必红、已修必绿」，供 Wave 1 重写赛马锁死防回退。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
  type AssistantMessage, type ContentBlock, type ReplayEnvelope, type RequestMessage, type TokenUsage, type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import { validateEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, GO_CHAT_URL, GO_FLASH_MODEL, GO_PROVIDER, OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER } from '../../../subscription/channels.ts'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveRoute } from '../../../subscription/contracts.ts'
import { projectLiveHistory, wrapLiveReplay } from '../../../subscription/history.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'
import { changePlan } from '../../../subscription/plan-change.ts'

const SAVED_WAIT = { ...WAIT }
const HOUR = 3_600_000
const MIN = 60_000
const DAY = 86_400_000
// 2026-12-22 20:00 UTC（周二，Go / Command Code / Ollama 全线非峰时）
const CALM = Date.UTC(2026, 11, 22, 20)

const SMALL_USAGE: TokenUsage = {
  inputTokens: 2_000,
  outputTokens: 200,
  cacheReadTokens: 10_000,
  cacheWriteTokens: 0,
  totalTokens: 12_200,
}

const COLD_PREFILL_150K_USAGE: TokenUsage = {
  inputTokens: 150_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 150_200,
}

const HEALTHY_METRICS = { ttftMs: 800, genMs: 1_000, totalMs: 1_800, outputTokens: 200 } as const
const SEVERE_SLOW_METRICS = { ttftMs: 18_000, genMs: 5_000, totalMs: 23_000, outputTokens: 200 } as const

interface GroupSpec {
  readonly id: string
  readonly route: 'go' | 'ollama'
  readonly limit: number
  readonly keys?: readonly { readonly id: string; readonly providerRef: string; readonly limit?: number }[]
}

function makePlan(specs: readonly GroupSpec[]): EndpointPlan {
  const groups: EndpointPlan['groups'] = []
  const endpoints: EndpointPlan['endpoints'] = []
  const routesSeen = new Set<string>()
  for (const g of specs) {
    routesSeen.add(g.route)
    groups.push({ id: g.id, route: g.route, label: g.id, limit: g.limit })
    const keys = g.keys ?? [{ id: `${g.id}-ep`, providerRef: g.route === 'go' ? `${GO_PROVIDER}-${g.id}` : `${OLLAMA_PROVIDER}-${g.id}` }]
    for (const k of keys) {
      endpoints.push({
        id: k.id,
        label: k.id,
        route: g.route,
        group: g.id,
        limit: k.limit ?? g.limit,
        enabled: true,
        providerRef: k.providerRef,
      })
    }
  }
  if (!routesSeen.has('go')) {
    groups.push({ id: 'go-pad', route: 'go', label: 'go-pad', limit: 2 })
    endpoints.push({ id: 'go-pad-ep', label: 'go-pad-ep', route: 'go', group: 'go-pad', limit: 2, enabled: false, providerRef: 'opencode-go-pad' })
  }
  if (!routesSeen.has('ollama')) {
    groups.push({ id: 'ollama-pad', route: 'ollama', label: 'ollama-pad', limit: 3 })
    endpoints.push({ id: 'ollama-pad-ep', label: 'ollama-pad-ep', route: 'ollama', group: 'ollama-pad', limit: 3, enabled: false, providerRef: 'ollama-cloud-pad' })
  }
  groups.push({ id: 'official-main', route: 'official', label: 'legacy', limit: 1 })
  endpoints.push({ id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false })
  return validateEndpoints({ revision: 1, groups, endpoints })
}

function memStore(plan: EndpointPlan): EndpointStore {
  let cur = structuredClone(plan)
  return {
    read: () => structuredClone(cur),
    save: next => {
      cur = structuredClone({ ...validateEndpoints(next), revision: next.revision + 1 })
      return structuredClone(cur)
    },
  }
}

function targetOf(ep: EndpointConfig): Target {
  if (ep.route === 'ollama') {
    return {
      route: 'ollama',
      provider: ep.providerRef ?? OLLAMA_PROVIDER,
      model: OLLAMA_FLASH_MODEL,
      baseURL: OLLAMA_CHAT_URL,
    }
  }
  return {
    route: ep.route,
    provider: ep.providerRef ?? GO_PROVIDER,
    model: GO_FLASH_MODEL,
    baseURL: GO_CHAT_URL,
  }
}

function makeLineNow(id: string, more: Partial<LineNow> = {}): LineNow {
  const route = id.startsWith('ollama') ? 'ollama' : 'go'
  return {
    id,
    route,
    group: id,
    groupAt: 0,
    paid: false,
    on: true,
    at: { provider: id, model: route === 'ollama' ? OLLAMA_FLASH_MODEL : GO_FLASH_MODEL },
    busy: 0,
    limit: 3,
    restUntil: 0,
    strikes: 0,
    reading: false,
    sees: false,
    window: 1_000_000,
    ...more,
  }
}

function makeAsk(now: number, more: Partial<Ask> = {}): Ask {
  return {
    rank: 2,
    aux: false,
    primary: false,
    compare: false,
    pay: 'never',
    image: false,
    reads: false,
    exclude: new Set(),
    avoid: new Set(),
    pick: 'auto',
    since: now,
    asked: now,
    limit: { seat: now + 6 * HOUR, quota: now + 6 * HOUR, undated: true },
    ...more,
  }
}

function monthlyMeter(now: number, remainPct: number, days = 15): NonNullable<LineNow['meter']> {
  return {
    eligible: true,
    checkedAt: now,
    windows: [{ key: 'monthly', percent: 100 - remainPct, status: 'ok', resetsAt: new Date(now + days * DAY).toISOString() }],
  }
}

const BASE_RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }

function piReplay(provider: string, model: string, content: readonly ContentBlock[], responseId: string): ReplayEnvelope {
  return {
    response: {
      kind: 'pi-ai',
      version: 2,
      api: 'openai-completions',
      provider,
      model,
      responseId,
      stopReason: content.some(b => b.type === 'tool-call') ? 'toolUse' : 'stop',
    },
    blocks: content.map(b => b.type === 'reasoning'
      ? { type: 'reasoning', thinkingSignature: 'reasoning_content' }
      : { type: b.type }),
  }
}

function logicalAssistant(
  origin: { readonly provider: string; readonly model: string; readonly route: LiveRoute; readonly endpointId: string },
  content: readonly ContentBlock[],
  responseId: string,
): AssistantMessage {
  const replayState = wrapLiveReplay(origin, piReplay(origin.provider, origin.model, content, responseId))
  return createAssistantMessage({
    content: [...content],
    source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState },
  })
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

beforeEach(() => {
  vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  Object.assign(WAIT, SAVED_WAIT)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ==================================================================
// INV-01 · 账号级硬上限（含多 Key 不翻倍）与全局总上限 + admit() 原子复核
// ==================================================================

describe('INV-01 · 账号级硬上限与全局总上限', () => {
  it('INV-01a [多 Key 组硬上限]: 2 把 Key 设账号固定上限 3，合计在途并发绝对 <= 3（绝不翻倍成 6）', async () => {
    const plan = makePlan([{
      id: 'go-multi',
      route: 'go',
      limit: 3,
      keys: [
        { id: 'go-k1', providerRef: 'opencode-go', limit: 3 },
        { id: 'go-k2', providerRef: 'opencode-go-2', limit: 3 },
      ],
    }])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    const active: Seat[] = []
    let peakGroupInFlight = 0
    try {
      lines.setLimitMode('go-multi', 'fixed', 3)

      const pending = Array.from({ length: 6 }, (_, i) =>
        lines.acquire(`mk-${i}`, ac.signal).then(seat => {
          expect(seat.admit()).toBe(true)
          active.push(seat)
          if (active.length > peakGroupInFlight) peakGroupInFlight = active.length
          return seat
        }),
      )
      await flushMicrotasks()

      expect(active.length).toBe(3)
      expect(peakGroupInFlight).toBeLessThanOrEqual(3)
      expect(lines.queued()).toBe(3)

      // 逐个释放并验证剩余 3 个排队的依次进入，全程峰值 <= 3
      let completed = 0
      while (completed < 6) {
        const seat = active.shift()
        expect(seat).toBeDefined()
        seat!.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
        completed++
        await flushMicrotasks()
        expect(active.length).toBeLessThanOrEqual(3)
      }
      await Promise.all(pending)
      expect(peakGroupInFlight).toBeLessThanOrEqual(3)
    } finally {
      ac.abort()
      for (const s of active) s.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('INV-01b [多 Key changePlan 生效]: 2 把 Key 经 changePlan 将组上限从 5 调至 3 后，合计在途并发绝对 <= 3', async () => {
    const plan = makePlan([{
      id: 'go-multi',
      route: 'go',
      limit: 5,
      keys: [
        { id: 'go-k1', providerRef: 'opencode-go', limit: 5 },
        { id: 'go-k2', providerRef: 'opencode-go-2', limit: 5 },
      ],
    }])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    const active: Seat[] = []
    try {
      const next = changePlan(lines.endpointPlan(), { group: 'go-multi', set: { limit: 3 } })
      lines.save(next)

      const waiters = Array.from({ length: 8 }, (_, i) =>
        lines.acquire(`cp-${i}`, ac.signal).then(seat => {
          seat.admit()
          active.push(seat)
        }, () => {}),
      )
      await flushMicrotasks()

      expect(active.length).toBeLessThanOrEqual(3)
      expect(lines.seatsOut()).toBeLessThanOrEqual(3)
      expect(lines.queued()).toBeGreaterThanOrEqual(5)

      ac.abort()
      for (const s of active) s.finish({ state: 'cancelled' })
      await Promise.all(waiters)
    } finally {
      ac.abort()
      lines.dispose()
    }
  })

  it('INV-01c [全局 totalLimit + 单账号硬上限并发突发]: totalLimit=4 且双账号各上限 3，12 路混合突发全程零越界', async () => {
    const plan = makePlan([
      { id: 'go-a', route: 'go', limit: 3 },
      { id: 'go-b', route: 'go', limit: 3 },
    ])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    const inFlight = new Set<Seat>()
    const perGroup = new Map<string, number>()
    let peakTotal = 0
    const peakGroup = new Map<string, number>()
    try {
      lines.setLimitMode('go-a', 'fixed', 3)
      lines.setLimitMode('go-b', 'fixed', 3)
      lines.setTotalLimit(4)

      const groupOf = (epId: string) => epId.startsWith('go-a') ? 'go-a' : 'go-b'
      const all = Array.from({ length: 12 }, (_, i) => {
        const opts = i < 4 ? { primary: true } : i < 8 ? { unattended: true } : { background: true }
        return lines.acquire(`burst-${i}`, ac.signal, undefined, undefined, opts).then(seat => {
          expect(seat.admit()).toBe(true)
          inFlight.add(seat)
          const g = groupOf(seat.endpointId)
          const gNow = (perGroup.get(g) ?? 0) + 1
          perGroup.set(g, gNow)
          if (inFlight.size > peakTotal) peakTotal = inFlight.size
          if (gNow > (peakGroup.get(g) ?? 0)) peakGroup.set(g, gNow)
          expect(inFlight.size).toBeLessThanOrEqual(4)
          expect(gNow).toBeLessThanOrEqual(3)
          return seat
        })
      })

      await flushMicrotasks()
      expect(inFlight.size).toBeLessThanOrEqual(4)
      expect(lines.seatsOut()).toBeLessThanOrEqual(4)

      let done = 0
      while (done < 12) {
        const seat = [...inFlight][0]
        expect(seat).toBeDefined()
        inFlight.delete(seat!)
        const g = groupOf(seat!.endpointId)
        perGroup.set(g, (perGroup.get(g) ?? 1) - 1)
        seat!.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
        done++
        await flushMicrotasks()
        expect(inFlight.size).toBeLessThanOrEqual(4)
      }
      await Promise.all(all)
      expect(peakTotal).toBeLessThanOrEqual(4)
      expect(peakGroup.get('go-a') ?? 0).toBeLessThanOrEqual(3)
      expect(peakGroup.get('go-b') ?? 0).toBeLessThanOrEqual(3)
    } finally {
      ac.abort()
      for (const s of inFlight) s.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('INV-01d [admit() 原子复核 / TOCTOU]: 预占座后下调 totalLimit 或线路刚熔断（暂停/429 冷却），admit() 必须拒放', async () => {
    // 1) 预占 4 座、已放行 2 座后把 totalLimit 收紧到 2：第 3、4 座 admit() 必须返回 false
    const planCap = makePlan([
      { id: 'go-a', route: 'go', limit: 3 },
      { id: 'go-b', route: 'go', limit: 3 },
    ])
    const linesCap = new Lines({ store: memStore(planCap), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    try {
      linesCap.setLimitMode('go-a', 'fixed', 3)
      linesCap.setLimitMode('go-b', 'fixed', 3)
      linesCap.setTotalLimit(4)

      const seats = await Promise.all([0, 1, 2, 3].map(i => linesCap.acquire(`toctou-${i}`, ac.signal)))
      expect(seats[0]!.admit()).toBe(true)
      expect(seats[1]!.admit()).toBe(true)

      // 异步 prepareCall 空窗期内用户把全局总上限从 4 收紧到 2
      linesCap.setTotalLimit(2)

      expect(seats[2]!.admit()).toBe(false)
      seats[2]!.finish({ state: 'unsent' })
      expect(seats[3]!.admit()).toBe(false)
      seats[3]!.finish({ state: 'unsent' })
      seats[0]!.finish({ state: 'cancelled' })
      seats[1]!.finish({ state: 'cancelled' })
    } finally {
      linesCap.dispose()
    }

    // 2) 预占 2 座后第 1 座触发 401 auth 暂停：第 2 座 admit() 必须返回 false
    const linesPause = new Lines({ store: memStore(makePlan([{ id: 'go-a', route: 'go', limit: 3 }])), registry: DEFAULT_REGISTRY, target: targetOf })
    try {
      linesPause.setLimitMode('go-a', 'fixed', 3)
      const [s1, s2] = await Promise.all([
        linesPause.acquire('pause-1', ac.signal),
        linesPause.acquire('pause-2', ac.signal),
      ])
      expect(s1.admit()).toBe(true)
      s1.finish({ state: 'refused', reason: 'auth' })
      expect(s2.admit()).toBe(false)
      s2.finish({ state: 'unsent' })
    } finally {
      linesPause.dispose()
    }

    // 3) 预占 2 座后第 1 座触发 429 冷却（30s）：第 2 座 admit() 必须返回 false
    const linesRate = new Lines({ store: memStore(makePlan([{ id: 'go-a', route: 'go', limit: 3 }])), registry: DEFAULT_REGISTRY, target: targetOf })
    try {
      linesRate.setLimitMode('go-a', 'fixed', 3)
      const [r1, r2] = await Promise.all([
        linesRate.acquire('rate-1', ac.signal),
        linesRate.acquire('rate-2', ac.signal),
      ])
      expect(r1.admit()).toBe(true)
      r1.finish({ state: 'refused', reason: 'rate', retryMs: 30_000 })
      expect(r2.admit()).toBe(false)
      r2.finish({ state: 'unsent' })
    } finally {
      linesRate.dispose()
    }
  })
})

// ==================================================================
// INV-02 · OpenCode Go 跨账号共享 KV 零自毁 + 0s 自由池 vs 隔离商短等粘性
// ==================================================================

describe('INV-02 · OpenCode Go 跨账号共享 KV 零自毁 + 0s 自由池', () => {
  it('INV-02a [history.ts 零自毁]: opencode-go 与 opencode-go-2 及自定义 Go 编号之间切换时，绝不得剥离历史思考块与 replayState', async ({ onTestFinished }) => {
    const plan = makePlan([
      { id: 'one', route: 'go', limit: 1, keys: [{ id: 'go-1', providerRef: GO_PROVIDER }] },
      { id: 'two', route: 'go', limit: 1, keys: [{ id: 'go-2', providerRef: 'opencode-go-2' }] },
      { id: 'three', route: 'go', limit: 1, keys: [{ id: 'go-3', providerRef: 'my-other-go' }] },
    ])
    let change: Record<string, Partial<Target>> = {}
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY,
      target: ep => ({ ...targetOf(ep), ...change[ep.id] }) })
    onTestFinished(() => lines.dispose())
    const signal = new AbortController().signal
    const seats = [await lines.acquire('one', signal), await lines.acquire('two', signal), await lines.acquire('three', signal)]
    const go1 = seats.find(s => s.provider === GO_PROVIDER)!
    const go2 = seats.find(s => s.provider === 'opencode-go-2')!
    const go3 = seats.find(s => s.provider === 'my-other-go')!
    const content: ContentBlock[] = [
      { type: 'reasoning', text: 'GO-SHARED-REASONING-CHAIN' },
      { type: 'tool-call', id: 'call_go_shared' as ToolCallId, name: 'read_file', arguments: '{"path":"a.ts"}' },
    ]
    const go1Msg = logicalAssistant(
      { provider: 'opencode-go', model: GO_FLASH_MODEL, route: 'go', endpointId: 'go-1' },
      content,
      'resp-go-1-shared',
    )
    const history: RequestMessage[] = [
      createSystemMessage('SYSTEM'),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'PROMPT' }] }),
      go1Msg,
      createToolResultMessage({ callId: 'call_go_shared' as ToolCallId, content: [{ type: 'text', text: 'OK' }], isError: false }),
    ]

    // 正向：opencode-go -> opencode-go-2（同上游 Go 共享池、同模型）
    const toGo2 = projectLiveHistory(history, go2)
    expect(toGo2.restored).toBe(1)
    expect(toGo2.stripped).toBe(0)
    const msg2 = toGo2.messages[2]
    expect(msg2?.role).toBe('assistant')
    if (msg2?.role === 'assistant') {
      expect(msg2.content).toEqual(content)
      expect(msg2.source.replayState).toBeDefined()
      const env = msg2.source.replayState as ReplayEnvelope
      expect(env.blocks?.[0]).toMatchObject({ type: 'reasoning', thinkingSignature: 'reasoning_content' })
      // 与 dsh-llm-pi-ai replayedAssistant() 一致性契约：response.provider/model 必须与 source.provider/model 一致
      const resp = env.response as { provider?: string; model?: string }
      expect(resp.provider).toBe(msg2.source.provider)
      expect(resp.model).toBe(msg2.source.model)
    }

    // 反向：opencode-go-2 -> opencode-go
    const go2Msg = logicalAssistant(
      { provider: 'opencode-go-2', model: GO_FLASH_MODEL, route: 'go', endpointId: 'go-2' },
      [{ type: 'reasoning', text: 'GO2-THOUGHT' }, { type: 'text', text: 'ANSWER' }],
      'resp-go-2-shared',
    )
    const backToGo1 = projectLiveHistory([history[0]!, history[1]!, go2Msg], go1)
    expect(backToGo1.restored).toBe(1)
    expect(backToGo1.stripped).toBe(0)
    const backMsg = backToGo1.messages[2]
    expect(backMsg?.role === 'assistant' && backMsg.source.replayState).toBeDefined()

    // 自定义编号 my-other-go 双向共享
    const toCustom = projectLiveHistory(history, go3)
    expect(toCustom.restored).toBe(1)
    expect(toCustom.stripped).toBe(0)
    const customMsg = logicalAssistant(
      { provider: 'my-other-go', model: GO_FLASH_MODEL, route: 'go', endpointId: 'go-3' },
      [{ type: 'reasoning', text: 'CUSTOM-THOUGHT' }, { type: 'text', text: 'ANSWER' }],
      'resp-go-3-shared',
    )
    const backFromCustom = projectLiveHistory([history[0]!, history[1]!, customMsg], go1)
    expect(backFromCustom.restored).toBe(1)
    expect(backFromCustom.stripped).toBe(0)

    // 仅有同名前缀、没有原端点、或原始 pi-ai 身份对不上，都不能改绑。
    expect(projectLiveHistory(history, { provider: go2.provider, model: go2.model }).stripped).toBe(1)
    const wrongSource = logicalAssistant({ ...go1, endpointId: 'go-2' }, content, 'wrong-source')
    expect(projectLiveHistory([wrongSource], go2).stripped).toBe(1)
    const mismatch = createAssistantMessage({ content, source: { provider: LIVE_PROVIDER, model: LIVE_MODEL,
      replayState: wrapLiveReplay(go1, piReplay('opencode-go-other', GO_FLASH_MODEL, content, 'wrong-provider')) } })
    expect(projectLiveHistory([mismatch], go2).stripped).toBe(1)
    const native = createAssistantMessage({ content, source: { provider: go1.provider, model: go1.model,
      replayState: piReplay(go1.provider, go1.model, content, 'no-origin') } })
    expect(projectLiveHistory([native], go2).stripped).toBe(1)
    change = { 'go-1': { model: 'glm-5.3' } }
    expect(projectLiveHistory(history, go2).stripped).toBe(1)
    change = { 'go-1': { baseURL: 'https://other.example.com/v1' } }
    expect(projectLiveHistory(history, go2).stripped).toBe(1)
    change = { 'go-3': { baseURL: 'https://other.example.com/v1' } }
    expect(projectLiveHistory(history, go3).stripped).toBe(1)
    change = {}
    go2.finish({ state: 'unsent' })
    expect(projectLiveHistory(history, go2).stripped).toBe(1)
    const disabled = lines.endpointPlan()
    disabled.endpoints.find(e => e.id === 'go-1')!.enabled = false
    lines.save(disabled)
    expect(projectLiveHistory(history, go3).stripped).toBe(1)
  })

  it('INV-02b [隔离商与跨商安全边界]: Ollama 1<->2、Go<->Ollama 及跨模型切换必须剥离私有 replayState 且保留正文', () => {
    const goContent: ContentBlock[] = [{ type: 'reasoning', text: 'GO-PRIVATE' }, { type: 'text', text: 'GO-OUT' }]
    const olContent: ContentBlock[] = [{ type: 'reasoning', text: 'OL-PRIVATE' }, { type: 'text', text: 'OL-OUT' }]
    const goMsg = logicalAssistant(
      { provider: 'opencode-go', model: GO_FLASH_MODEL, route: 'go', endpointId: 'go-1' },
      goContent,
      'resp-go-secret',
    )
    const olMsg = logicalAssistant(
      { provider: 'ollama-cloud', model: OLLAMA_FLASH_MODEL, route: 'ollama', endpointId: 'ollama-1' },
      olContent,
      'resp-ol-secret',
    )

    // 1) Ollama 1 -> Ollama 2（0% 跨号共享，属隔离商）：剥离私有 replayState
    const ol1ToOl2 = projectLiveHistory([olMsg], { provider: 'ollama-cloud-2', model: OLLAMA_FLASH_MODEL })
    expect(ol1ToOl2.restored).toBe(0)
    expect(ol1ToOl2.stripped).toBe(1)
    expect(ol1ToOl2.messages[0]?.role === 'assistant' && ol1ToOl2.messages[0].source.replayState).toBeUndefined()
    expect(ol1ToOl2.messages[0]?.content).toEqual(olContent)
    expect(JSON.stringify(ol1ToOl2.messages)).not.toContain('resp-ol-secret')

    // 2) Go <-> Ollama 跨商切换：剥离私有 replayState
    const goToOl = projectLiveHistory([goMsg], { provider: 'ollama-cloud', model: OLLAMA_FLASH_MODEL })
    expect(goToOl.restored).toBe(0)
    expect(goToOl.stripped).toBe(1)
    expect(JSON.stringify(goToOl.messages)).not.toContain('resp-go-secret')

    const olToGo = projectLiveHistory([olMsg], { provider: 'opencode-go', model: GO_FLASH_MODEL })
    expect(olToGo.restored).toBe(0)
    expect(olToGo.stripped).toBe(1)
    expect(JSON.stringify(olToGo.messages)).not.toContain('resp-ol-secret')

    // 3) 同 Go 商但不同模型：必须剥离 replayState
    const diffModel = projectLiveHistory([goMsg], { provider: 'opencode-go-2', model: 'glm-5.3' })
    expect(diffModel.restored).toBe(0)
    expect(diffModel.stripped).toBe(1)
    expect(diffModel.messages[0]?.role === 'assistant' && diffModel.messages[0].source.replayState).toBeUndefined()
  })

  it('INV-02c [Go 0s 自由池零队头阻塞]: 原 Go 账号满载而兄弟 Go 账号空闲时，0ms 立刻分流不干等', async () => {
    const plan = makePlan([
      { id: 'go-1', route: 'go', limit: 1, keys: [{ id: 'go-1-ep', providerRef: 'opencode-go', limit: 1 }] },
      { id: 'go-2', route: 'go', limit: 1, keys: [{ id: 'go-2-ep', providerRef: 'opencode-go-2', limit: 1 }] },
    ])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    let blocker: Seat | undefined
    let secondSeat: Seat | undefined
    try {
      lines.setLimitMode('go-1', 'fixed', 1)
      lines.setLimitMode('go-2', 'fixed', 1)

      // 第 1 轮：sess-go 在 go-1 上完成一次成功应答
      const first = await lines.acquire('sess-go', ac.signal, undefined, undefined, { primary: true, excludeEndpoints: ['go-2-ep'] })
      expect(first.endpointId).toBe('go-1-ep')
      expect(first.admit()).toBe(true)
      first.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })

      // 另一任务占满 go-1（1/1），go-2 完全空闲（0/1）
      blocker = await lines.acquire('blocker', ac.signal, undefined, undefined, { excludeEndpoints: ['go-2-ep'] })
      expect(blocker.endpointId).toBe('go-1-ep')
      expect(blocker.admit()).toBe(true)

      // 第 2 轮：sess-go 应在 0s 内直接分流到空闲的 go-2，零队头阻塞
      const p = lines.acquire('sess-go', ac.signal, undefined, undefined, { primary: true }).then(s => { secondSeat = s }, () => {})
      await flushMicrotasks()

      expect(secondSeat?.endpointId).toBe('go-2-ep')
      expect(lines.queued()).toBe(0)

      ac.abort()
      await p
    } finally {
      ac.abort()
      secondSeat?.finish({ state: 'cancelled' })
      blocker?.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('INV-02d [隔离商短等粘性保护]: Ollama 原号满载 5s 内保留粘性不盲切兄弟号，原号释放即续用保本地 KV', async () => {
    const plan = makePlan([
      { id: 'ollama-1', route: 'ollama', limit: 1, keys: [{ id: 'ollama-1-ep', providerRef: 'ollama-cloud', limit: 1 }] },
      { id: 'ollama-2', route: 'ollama', limit: 1, keys: [{ id: 'ollama-2-ep', providerRef: 'ollama-cloud-2', limit: 1 }] },
    ])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    let blocker: Seat | undefined
    let secondSeat: Seat | undefined
    try {
      lines.setLimitMode('ollama-1', 'fixed', 1)
      lines.setLimitMode('ollama-2', 'fixed', 1)

      const first = await lines.acquire('sess-ol', ac.signal, undefined, undefined, { primary: true, excludeEndpoints: ['ollama-2-ep'] })
      expect(first.endpointId).toBe('ollama-1-ep')
      expect(first.admit()).toBe(true)
      first.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })

      blocker = await lines.acquire('ol-blocker', ac.signal, undefined, undefined, { excludeEndpoints: ['ollama-2-ep'] })
      expect(blocker.admit()).toBe(true)

      const waiting = lines.acquire('sess-ol', ac.signal, undefined, undefined, { primary: true }).then(s => { secondSeat = s })
      await vi.advanceTimersByTimeAsync(5_000)

      // 5s 内仍等原号 ollama-1，绝不盲切 ollama-2 毁本地 KV
      expect(secondSeat).toBeUndefined()
      expect(lines.waitDetail('sess-ol')?.waitsFor?.endpointId).toBe('ollama-1-ep')

      // 第 6s 原号释放：立刻回到 ollama-1
      await vi.advanceTimersByTimeAsync(1_000)
      blocker.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
      blocker = undefined
      await waiting
      expect(secondSeat?.endpointId).toBe('ollama-1-ep')
    } finally {
      ac.abort()
      secondSeat?.finish({ state: 'cancelled' })
      blocker?.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('INV-02e [隔离商短等有界 <=15s]: Ollama 原号持续满载超过 15s 后必须溢出至空闲兄弟号，拒绝 120s 死等', async () => {
    const plan = makePlan([
      { id: 'ollama-1', route: 'ollama', limit: 1, keys: [{ id: 'ollama-1-ep', providerRef: 'ollama-cloud', limit: 1 }] },
      { id: 'ollama-2', route: 'ollama', limit: 1, keys: [{ id: 'ollama-2-ep', providerRef: 'ollama-cloud-2', limit: 1 }] },
    ])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    let blocker: Seat | undefined
    let secondSeat: Seat | undefined
    try {
      lines.setLimitMode('ollama-1', 'fixed', 1)
      lines.setLimitMode('ollama-2', 'fixed', 1)

      const first = await lines.acquire('sess-ol-bound', ac.signal, undefined, undefined, { primary: true, excludeEndpoints: ['ollama-2-ep'] })
      expect(first.admit()).toBe(true)
      first.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })

      blocker = await lines.acquire('ol-blocker-long', ac.signal, undefined, undefined, { excludeEndpoints: ['ollama-2-ep'] })
      expect(blocker.admit()).toBe(true)

      const p = lines.acquire('sess-ol-bound', ac.signal, undefined, undefined, { primary: true }).then(s => { secondSeat = s }, () => {})

      // 5s 时仍在短等原号
      await vi.advanceTimersByTimeAsync(5_000)
      expect(secondSeat).toBeUndefined()

      // 推进至 16s（>15s 短等上限）：必须及时溢出到空闲 ollama-2，绝不陷入 120s 死等
      await vi.advanceTimersByTimeAsync(11_000)
      expect(secondSeat?.endpointId).toBe('ollama-2-ep')

      ac.abort()
      await p
    } finally {
      ac.abort()
      secondSeat?.finish({ state: 'cancelled' })
      blocker?.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })
})

// ==================================================================
// INV-03 · 彻底废除向上自学习 + 向下保护阀四锁 + 零死线饿死
// ==================================================================

describe('INV-03 · 彻底废除向上自学习 + 向下保护阀四锁 + 零死线饿死', () => {
  it('INV-03a [废除向上自学习]: 自动模式下持续满载健康流量绝不突破初始上限（杜绝 10,000 / 飙至 15）', async () => {
    const plan = makePlan([{ id: 'go-auto', route: 'go', limit: 3 }])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    try {
      // 不调用 setLimitMode('fixed')，保持默认 auto 模式
      expect(lines.view('s').groups.find(g => g.id === 'go-auto')?.limitMode).toBe('auto')

      let peakLimit = 0
      for (let round = 0; round < 50; round++) {
        const curLimit = lines.view('s').endpoints.find(e => e.id === 'go-auto-ep')!.limit
        if (curLimit > peakLimit) peakLimit = curLimit
        const seats = await Promise.all(
          Array.from({ length: curLimit }, (_, i) => lines.acquire(`up-${round}-${i}`, ac.signal)),
        )
        for (const s of seats) {
          expect(s.admit()).toBe(true)
          s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
        }
        await vi.advanceTimersByTimeAsync(WAIT.probeGapMs + 5_000)
      }
      const finalLimit = lines.view('s').endpoints.find(e => e.id === 'go-auto-ep')!.limit
      if (finalLimit > peakLimit) peakLimit = finalLimit

      expect(peakLimit).toBeLessThanOrEqual(3)
      expect(finalLimit).toBeLessThanOrEqual(3)
    } finally {
      ac.abort()
      lines.dispose()
    }
  })

  it('INV-03b [向下阀锁 ① · >=100k 大冷预填充豁免]: uncached=150k 的正常高 TTFT 绝不误降并发或标劣化', async () => {
    const plan = makePlan([{ id: 'go-cold', route: 'go', limit: 4 }])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    let holder: Seat | undefined
    try {
      // 低并发建立健康基线（ttft=800ms, 200 tok/s）
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`cold-base-${i}`, ac.signal)
        expect(s.admit()).toBe(true)
        s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
      }

      // 高并发（wasBusy >= 2）下连续 4 笔 uncached=150k 大冷预填充：TTFT 18s 但解码 200 tok/s 正常
      holder = await lines.acquire('cold-hold', ac.signal)
      expect(holder.admit()).toBe(true)
      for (let i = 0; i < 4; i++) {
        const s = await lines.acquire(`cold-big-${i}`, ac.signal)
        expect(s.admit()).toBe(true)
        s.finish({
          state: 'ok',
          usage: COLD_PREFILL_150K_USAGE,
          metrics: { ttftMs: 18_000, genMs: 1_000, totalMs: 19_000, outputTokens: 200 },
        })
      }
      holder.finish({ state: 'cancelled' })
      holder = undefined

      expect(lines.view('s').endpoints.find(e => e.id === 'go-cold-ep')!.limit).toBe(4)
      expect(lines.view('s').groups.find(g => g.id === 'go-cold')?.speed?.qualityReason).not.toBe('ttft')
    } finally {
      ac.abort()
      holder?.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('INV-03c [向下阀锁 ② · 单并发不锁死]: peakBusy===1 降速不减并发，且高压反复收紧永不低于 1', async () => {
    const plan = makePlan([{ id: 'go-solo', route: 'go', limit: 3 }])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    try {
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`solo-base-${i}`, ac.signal)
        expect(s.admit()).toBe(true)
        s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
      }

      // 连续 6 笔单并发（peakBusy=1）严重降速：绝不扣减并发上限
      for (let i = 0; i < 6; i++) {
        const s = await lines.acquire(`solo-slow-${i}`, ac.signal)
        expect(s.admit()).toBe(true)
        s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: SEVERE_SLOW_METRICS })
      }
      expect(lines.view('s').endpoints.find(e => e.id === 'go-solo-ep')!.limit).toBe(3)

      // 即便在多轮冷却期后反复高并发劣化，并发下限恒 >= 1，线路永不锁死为 0
      for (let wave = 0; wave < 4; wave++) {
        const lim = lines.view('s').endpoints.find(e => e.id === 'go-solo-ep')!.limit
        if (lim >= 2) {
          const hold = await lines.acquire(`floor-hold-${wave}`, ac.signal)
          hold.admit()
          for (let i = 0; i < 3; i++) {
            const s = await lines.acquire(`floor-${wave}-${i}`, ac.signal)
            s.admit()
            s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: SEVERE_SLOW_METRICS })
          }
          hold.finish({ state: 'cancelled' })
        }
        await vi.advanceTimersByTimeAsync(130_000)
      }
      expect(lines.view('s').endpoints.find(e => e.id === 'go-solo-ep')!.limit).toBeGreaterThanOrEqual(1)
      const alive = await lines.acquire('still-usable', ac.signal)
      expect(alive.admit()).toBe(true)
      alive.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
    } finally {
      ac.abort()
      lines.dispose()
    }
  })

  it('INV-03d [向下阀锁 ③ · >=120s 冷却防震荡]: 降速收紧后 120s 内既不误抬也不连续二次掉窗', async () => {
    const plan = makePlan([{ id: 'go-cool', route: 'go', limit: 4 }])
    const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target: targetOf })
    const ac = new AbortController()
    let holder: Seat | undefined
    try {
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`cool-base-${i}`, ac.signal)
        expect(s.admit()).toBe(true)
        s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
      }

      // 第 1 次高并发严重劣化：收紧 4 -> 3
      holder = await lines.acquire('cool-h1', ac.signal)
      holder.admit()
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`cool-d1-${i}`, ac.signal)
        s.admit()
        s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: SEVERE_SLOW_METRICS })
      }
      holder.finish({ state: 'cancelled' })
      holder = undefined
      expect(lines.view('s').endpoints.find(e => e.id === 'go-cool-ep')!.limit).toBe(3)

      // 冷却期内（+30s）：健康满载也不得提前反弹（防锯齿震荡）
      await vi.advanceTimersByTimeAsync(30_000)
      for (let r = 0; r < 4; r++) {
        const batch = await Promise.all([0, 1, 2].map(i => lines.acquire(`cool-ok-${r}-${i}`, ac.signal)))
        for (const s of batch) {
          s.admit()
          s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: HEALTHY_METRICS })
        }
      }
      expect(lines.view('s').endpoints.find(e => e.id === 'go-cool-ep')!.limit).toBe(3)

      // 仍处于 >=120s 冷却窗内（累计 +90s < 120s）：再来 3 笔高并发劣化不得二次连降（3 -> 2）
      await vi.advanceTimersByTimeAsync(60_000)
      holder = await lines.acquire('cool-h2', ac.signal)
      holder.admit()
      for (let i = 0; i < 3; i++) {
        const s = await lines.acquire(`cool-d2-${i}`, ac.signal)
        s.admit()
        s.finish({ state: 'ok', usage: SMALL_USAGE, metrics: SEVERE_SLOW_METRICS })
      }
      holder.finish({ state: 'cancelled' })
      holder = undefined

      expect(lines.view('s').endpoints.find(e => e.id === 'go-cool-ep')!.limit).toBe(3)
    } finally {
      ac.abort()
      holder?.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('INV-03f: 快的 Ollama 不凭固有速度差饿死余量更多的 Go', () => {
    const lines: LineNow[] = [
      makeLineNow('ollama-1', { groupAt: 0, score: 1_800, speedAt: CALM - 30_000, meter: monthlyMeter(CALM, 20) }),
      makeLineNow('go-1', { groupAt: 1, score: 7_500, speedAt: CALM - 30_000, meter: monthlyMeter(CALM, 90) }),
    ]
    const d = choose(makeAsk(CALM), lines, BASE_RULE, CALM)
    expect(d.kind).toBe('take')
    if (d.kind === 'take') {
      expect(d.line.id).toBe('go-1')
    }
  })
})
