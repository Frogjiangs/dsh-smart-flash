/** 全会话保温离线假时钟测试，含真实 Flash.apply(ctx) 接线、v2 开关跨重启与宿主版本。 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateEndpoints, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import {
  DEFAULT_REGISTRY, GO_CHAT_URL, GO_FLASH_MODEL, GO_PROVIDER,
  OLLAMA_CHAT_URL, OLLAMA_FLASH_MODEL, OLLAMA_PROVIDER,
} from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveLease, type LiveRoute, type LiveView } from '../../../subscription/contracts.ts'
import { Lines } from '../../../subscription/lines.ts'
import { LOG_DIR } from '../../../subscription/run-log.ts'
import { readV2Config } from '../../../subscription/storage/v2-store.ts'
import {
  DEFAULT_WARM_INTERVAL_MS, DEFAULT_WARM_MAX_IDLE_MS, DEFAULT_WARM_MIN_TOKENS, DEFAULT_WARM_TIMEOUT_MS,
  SessionWarmer, type SessionWarmerAcquire, type WarmTarget,
} from '../../../subscription/session-warmer.ts'

const remote = vi.hoisted(() => ({ handle: undefined as undefined | ((id: string, command: unknown) => Promise<unknown>) }))
vi.mock('../../../src/remote.ts', () => ({ registerRemote: (_ctx: unknown, handle: typeof remote.handle) => { remote.handle = handle } }))

const MIN = 60_000, HOUR = 3_600_000
const T0 = Date.UTC(2026, 11, 23, 12, 0, 0)
/** 保险丝：0.6.1 出错后会在同一毫秒里转不停。转够这么多圈就放它过去，题目才走得完，也说得出转了几圈。 */
const FUSE = 300
/** 到了保温点再多走一秒：原地空转的话，这一秒里就转满了。 */
const DUE = DEFAULT_WARM_INTERVAL_MS + 1_000

const msg = (text = 'hello context'): RequestMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
} as unknown as RequestMessage)

function sampleTarget(overrides: Partial<WarmTarget> = {}): WarmTarget {
  return {
    sessionId: 'main-1',
    endpointId: 'go-1',
    route: 'go',
    provider: GO_PROVIDER,
    model: GO_FLASH_MODEL,
    baseURL: GO_CHAT_URL,
    billing: 'subscription',
    messages: [msg('system prompt ' + 'x'.repeat(200))],
    inputTokens: 24_000,
    ...overrides,
  }
}

interface MockHostOpts {
  supportsOff?: boolean
  onStream?: (req: GenerateOptions, headers: Headers) => AsyncGenerator<StreamChunk>
  holdPrepare?: () => Promise<void>
}

function createMockCtx(opts: MockHostOpts = {}) {
  const listeners = new Map<string, Array<(...args: any[]) => any>>()
  const sent: Array<{ req: GenerateOptions; headers: Headers }> = []
  let prepareCalls = 0
  let streamCalls = 0
  const ctx = {
    on(name: string, fn: (...args: any[]) => any, first = false) {
      const list = listeners.get(name) ?? []
      listeners.set(name, first ? [fn, ...list] : [...list, fn])
      return () => {
        const cur = listeners.get(name)
        if (!cur) return
        const idx = cur.indexOf(fn)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    llm: {
      async prepareCall(config: Record<string, unknown>, _signal: AbortSignal, decide?: (c: unknown, m: unknown) => object) {
        prepareCalls++
        if (opts.holdPrepare) await opts.holdPrepare()
        const modelInfo = opts.supportsOff === false
          ? { reasoning: { efforts: [{ id: 'high' }] } }
          : { reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }
        const finalConfig = { ...config, ...(decide?.(config, modelInfo) ?? {}) }
        return {
          config: finalConfig,
          stream(req: GenerateOptions): AsyncIterable<StreamChunk> {
            streamCalls++
            return (async function* () {
              const baseURL = req.provider.startsWith('ollama') ? OLLAMA_CHAT_URL : GO_CHAT_URL
              const chain = listeners.get('llm-pi-ai/request-headers') ?? []
              const run = (i: number): Headers => i < chain.length
                ? chain[i]!({ provider: req.provider, model: req.model, baseURL, sessionId: req.sessionId }, new Headers(), () => run(i + 1))
                : new Headers()
              const headers = run(0)
              sent.push({ req, headers })
              if (opts.onStream) {
                yield* opts.onStream(req, headers)
                return
              }
              yield { type: 'text-delta', index: 0, text: '.' } as StreamChunk
              yield { type: 'usage', usage: { inputTokens: 1_000, cacheReadTokens: 23_000, outputTokens: 1 } } as StreamChunk
              yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
            })()
          },
        }
      },
    },
  }
  return { ctx: ctx as never, sent, get prepareCalls() { return prepareCalls }, get streamCalls() { return streamCalls }, listeners }
}

function createFakeAcquire(overrides: Partial<LiveLease> = {}) {
  const calls: Array<{ sessionId: string; purpose: string; opts: unknown }> = []
  const finishes: Array<{ state: string; usage?: unknown }> = []
  let admittedCount = 0
  const acquire: SessionWarmerAcquire = async (sessionId, _signal, _required, purpose, opts) => {
    calls.push({ sessionId, purpose, opts })
    return {
      endpointId: opts.answered?.endpointId ?? 'go-1',
      provider: opts.answered?.provider ?? GO_PROVIDER,
      model: opts.answered?.model ?? GO_FLASH_MODEL,
      route: (opts.answered?.provider?.startsWith('ollama') ? 'ollama' : 'go') as LiveRoute,
      baseURL: opts.answered?.provider?.startsWith('ollama') ? OLLAMA_CHAT_URL : GO_CHAT_URL,
      billing: 'subscription',
      admit: () => { admittedCount++; return true },
      finish: r => { finishes.push({ state: r.state, usage: r.usage }) },
      ...overrides,
    }
  }
  return { acquire, calls, finishes, get admittedCount() { return admittedCount } }
}

const disposers: Array<() => void> = []
afterEach(() => {
  for (const d of disposers.splice(0)) d()
  vi.useRealTimers()
})

describe('SessionWarmer · 全会话无污染缓存保温', () => {
  it('1. 默认开启且覆盖主对话/子智能体/T3；小会话(<4000 tokens)跳过；遵守 LRU<=64 上限', async () => {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx()
    const acq = createFakeAcquire()
    const window = { key: 'weekly', percent: 95, status: 'ok', resetsAt: new Date(T0 + HOUR).toISOString() }
    const warmer = new SessionWarmer({
      ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire,
      quotaOf: () => ({ meter: { eligible: true, checkedAt: T0, windows: [{ ...window, key: 'rolling', percent: 10 }, window] } }),
    })
    disposers.push(() => warmer.dispose())

    expect(warmer.status()).toMatchObject({ on: true, measured: true, sessions: 0, maxSessions: 64, minContextTokens: DEFAULT_WARM_MIN_TOKENS, maxIdleMs: DEFAULT_WARM_MAX_IDLE_MS })

    // 极小冷启动会话跳过
    warmer.touch(sampleTarget({ sessionId: 'tiny-1', inputTokens: 1_000 }))
    expect(warmer.status().sessions).toBe(0)

    // 主会话 + 子智能体 + T3 会话全量登记（带 tools 与 reasoningEffort，验证原前缀逐字节保留）
    const sampleTools = [{ name: 'read_file', description: 'read', parameters: { type: 'object', properties: {} } }] as unknown as GenerateOptions['tools']
    const reqWithPrefix = { provider: GO_PROVIDER, model: GO_FLASH_MODEL, sessionId: 'main-1', messages: sampleTarget().messages, tools: sampleTools, reasoningEffort: 'high' } as unknown as GenerateOptions
    warmer.touch(sampleTarget({ sessionId: 'main-1', endpointId: 'go-1', provider: GO_PROVIDER, model: GO_FLASH_MODEL, route: 'go', baseURL: GO_CHAT_URL, request: reqWithPrefix }))
    warmer.touch(sampleTarget({ sessionId: 'subagent-1', endpointId: 'ollama-1', provider: OLLAMA_PROVIDER, model: OLLAMA_FLASH_MODEL, route: 'ollama', baseURL: OLLAMA_CHAT_URL, request: reqWithPrefix }))
    warmer.touch(sampleTarget({ sessionId: 't3-worker-1', endpointId: 'go-1', provider: GO_PROVIDER, model: GO_FLASH_MODEL, route: 'go', baseURL: GO_CHAT_URL, request: reqWithPrefix }))
    expect(warmer.status('main-1')).toMatchObject({ sessions: 3, here: true })

    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS - 1)
    expect(host.sent).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(host.sent).toHaveLength(3)
    expect(host.sent.map(s => String(s.req.sessionId)).sort()).toEqual(['main-1', 'subagent-1', 't3-worker-1'])
    for (const s of host.sent) {
      expect(s.req.maxTokens).toBe(1)
      expect(s.req.reasoningEffort).toBe('high')
      expect(s.req.tools).toEqual(sampleTools)
    }
    const goCall = host.sent.find(s => String(s.req.sessionId) === 'main-1')!
    expect(goCall.headers.get('x-opencode-session')).toMatch(/^dsh-[0-9a-f]{32}$/)
    expect(warmer.status().warms).toBe(3)
    expect(warmer.status().lastHit).toBeCloseTo(23_000 / 24_000, 4)
    expect(warmer.status().usage).toEqual({ samples: 3, cacheSamples: 3, input: 72_000, cacheRead: 69_000, output: 3 })
    window.percent = 95.01
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(warmer.status().skipped?.quota).toBe(3)
    window.percent = 25; window.status = 'spent'
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(warmer.status().skipped?.quota).toBe(6)
    expect(acq.calls).toHaveLength(3)

    // LRU <= 64 淘汰最老会话
    const w2 = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire, options: { maxSessions: 3 } })
    disposers.push(() => w2.dispose())
    for (const sid of ['s1', 's2', 's3', 's4']) w2.touch(sampleTarget({ sessionId: sid }))
    expect(w2.status().sessions).toBe(3)
    expect(w2.status('s1').here).toBeUndefined()
    expect(w2.status('s4').here).toBe(true)
  })

  it('上游省略缓存字段仍计入输入和输出，关掉后仍可查看', async () => {
    vi.useFakeTimers({ now: T0 })
    let calls = 0
    const host = createMockCtx({ async *onStream() {
      const usage = ++calls === 1 ? { inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 50, outputTokens: 0 }
        : { inputTokens: 10, outputTokens: 1 }
      yield { type: 'usage', usage } as StreamChunk
      yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
    } })
    const w = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: createFakeAcquire().acquire })
    disposers.push(() => w.dispose())
    w.touch(sampleTarget())
    await vi.advanceTimersByTimeAsync(2 * DEFAULT_WARM_INTERVAL_MS)
    expect(w.status().lastHit).toBeUndefined()
    expect(w.setEnabled(false)).toMatchObject({ on: false, warms: 2, usage: { samples: 2, cacheSamples: 1, input: 110, cacheRead: 0, output: 1 } })
  })

  it('2. 持续活跃 0 额外发包；停顿满 4 分钟续保；空闲满 4 小时自动止停', async () => {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx()
    const acq = createFakeAcquire()
    const warmer = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire })
    disposers.push(() => warmer.dispose())

    warmer.touch(sampleTarget({ sessionId: 'busy-1' }))
    // 连续 30 轮，每 2 分钟真实活动一次（< 4 分钟间隔）-> 0 保温发包
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(2 * MIN)
      warmer.pause('busy-1')
      await vi.advanceTimersByTimeAsync(5_000)
      warmer.touch(sampleTarget({ sessionId: 'busy-1' }))
    }
    expect(host.sent).toHaveLength(0)

    // 停顿后 4 小时内每 4 分钟续保 1 次（59 次），满 4 小时立刻自动止停
    await vi.advanceTimersByTimeAsync(4 * HOUR)
    const countAt4h = host.sent.length
    expect(countAt4h).toBe(59)
    expect(warmer.status().sessions).toBe(0)
    expect(warmer.status().skipped?.idle).toBe(1)

    // 再推进 2 小时：0 额外发包
    await vi.advanceTimersByTimeAsync(2 * HOUR)
    expect(host.sent).toHaveLength(countAt4h)
  })

  it('3. 绝不多花一分钱：官方余额/按量商四重锁死，且 acquire 强制 background+subscriptionOnly+cache-warm', async () => {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx()
    const badAcq = createFakeAcquire({ route: 'deepseek-api', provider: 'deepseek', billing: 'payg', baseURL: 'https://api.deepseek.com' })
    const warmer = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: badAcq.acquire })
    disposers.push(() => warmer.dispose())

    // touch 拒绝记录官方/按量会话
    warmer.touch(sampleTarget({ sessionId: 'paid-1', route: 'deepseek-api', provider: 'deepseek', billing: 'payg', baseURL: 'https://api.deepseek.com' }))
    warmer.touch(sampleTarget({ sessionId: 'paid-2', route: 'deepseek-api', provider: 'deepseek-account', billing: 'payg', baseURL: 'https://api.deepseek.com' }))
    expect(warmer.status().sessions).toBe(0)

    // 即使已登记订阅会话，但 acquire 恶意返回 payg lease -> 立刻 finish(unsent) 拒发
    warmer.touch(sampleTarget({ sessionId: 'sub-hijack' }))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(badAcq.calls).toHaveLength(1)
    expect(badAcq.calls[0]).toMatchObject({
      sessionId: 'sub-hijack',
      purpose: 'cache-warm',
      opts: { background: true, subscriptionOnly: true },
    })
    expect(badAcq.finishes).toEqual([{ state: 'unsent', usage: undefined }])
    expect(host.prepareCalls).toBe(0)
    expect(host.streamCalls).toBe(0)
    expect(warmer.status().sessions).toBe(0)
  })

  it.each([
    ['供应商', { provider: GO_PROVIDER + '-replacement' }],
    ['模型', { model: GO_FLASH_MODEL + '-replacement' }],
  ] as const)('原账号行改了%s时不拿旧对话去保温，即使只有第一条消息', async (_, replacement) => {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx(), acq = createFakeAcquire(replacement)
    const w = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire })
    disposers.push(() => w.dispose())
    w.touch(sampleTarget())
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(acq.calls).toHaveLength(1)
    expect(host.sent).toHaveLength(0)
    expect(acq.finishes).toEqual([{ state: 'unsent', usage: undefined }])
  })

  it('4. 真实请求立刻抢占取消在途保温；prepareCall 挂起期间停止/关闭 0 次 stream（BLK-4）；与 Lines 联调零健康污染（INV-08a）', async () => {
    vi.useFakeTimers({ now: T0 })
    // 4a. 在途流式保温期间真实请求介入 -> 立即 abort 并归还 cancelled
    let warmAborted = false
    const streamHost = createMockCtx({
      onStream: async function* (req) {
        await new Promise<void>(resolve => {
          req.signal?.addEventListener('abort', () => { warmAborted = true; resolve() }, { once: true })
        })
        yield { type: 'finish', reason: { kind: 'aborted' } } as StreamChunk
      },
    })
    const acq = createFakeAcquire()
    const warmer = new SessionWarmer({ ctx: streamHost.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire })
    disposers.push(() => warmer.dispose())

    warmer.touch(sampleTarget({ sessionId: 'preempt-1' }))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(streamHost.sent).toHaveLength(1)
    warmer.pause('preempt-1')
    await vi.advanceTimersByTimeAsync(10)
    expect(warmAborted).toBe(true)
    expect(acq.finishes.at(-1)?.state).toBe('cancelled')
    expect(warmer.status().skipped?.yield).toBeGreaterThanOrEqual(1)

    // 4b. prepareCall 挂起期间 pause / setEnabled(false) / dispose -> 返回后 0 次 stream（BLK-4）
    let releasePrepare!: () => void
    const heldHost = createMockCtx({ holdPrepare: () => new Promise<void>(r => { releasePrepare = r }) })
    const heldAcq = createFakeAcquire()
    const wBlk4 = new SessionWarmer({ ctx: heldHost.ctx, registry: DEFAULT_REGISTRY, acquire: heldAcq.acquire })
    disposers.push(() => wBlk4.dispose())
    wBlk4.touch(sampleTarget({ sessionId: 'blk4-1' }))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(heldHost.prepareCalls).toBe(1)
    wBlk4.setEnabled(false)
    releasePrepare()
    await vi.advanceTimersByTimeAsync(50)
    expect(heldHost.streamCalls).toBe(0)
    expect(heldAcq.finishes).toEqual([{ state: 'unsent', usage: undefined }])

    // 4c. 与真实 Lines 联调：保温失败（429/500/refused）绝不触发冷却或降并发（INV-08a）
    const plan: EndpointPlan = validateEndpoints({
      revision: 1,
      groups: [
        { id: 'go-g', route: 'go', label: 'Go', limit: 2 },
        { id: 'ol-g', route: 'ollama', label: 'Ollama', limit: 2 },
        { id: 'off-g', route: 'official', label: 'Official', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', route: 'go', label: 'Go', limit: 2, group: 'go-g', enabled: true, providerRef: GO_PROVIDER },
        { id: 'ollama-1', route: 'ollama', label: 'Ollama', limit: 2, group: 'ol-g', enabled: true, providerRef: OLLAMA_PROVIDER },
        { id: 'official-1', route: 'official', label: 'Official', limit: 1, group: 'off-g', enabled: false },
      ],
    })
    let curPlan = structuredClone(plan)
    const store: EndpointStore = { read: () => structuredClone(curPlan), save: next => (curPlan = structuredClone(next)) }
    const target = ({ route }: EndpointPlan['endpoints'][number]) => ({
      route, provider: route === 'ollama' ? OLLAMA_PROVIDER : GO_PROVIDER,
      model: route === 'ollama' ? OLLAMA_FLASH_MODEL : GO_FLASH_MODEL,
      baseURL: route === 'ollama' ? OLLAMA_CHAT_URL : GO_CHAT_URL,
    })
    const lines = new Lines({
      store, registry: DEFAULT_REGISTRY, target,
      check: async ep => ({ ...target(ep), account: ep.group, eligible: true, checkedAt: Date.now() }),
    })
    disposers.push(() => lines.dispose())
    const failHost = createMockCtx({
      onStream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 429, message: 'rate limit' } } } as StreamChunk
      },
    })
    const wLines = new SessionWarmer({
      ctx: failHost.ctx, registry: DEFAULT_REGISTRY,
      acquire: (sid, sig, req, purpose, opts) => lines.acquire(sid, sig, req, purpose, opts),
    })
    disposers.push(() => wLines.dispose())
    wLines.touch(sampleTarget({ sessionId: 'health-check' }))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    const view = lines.view('health-check')
    const goEp = view.endpoints.find(e => e.id === 'go-1')!
    expect(goEp.limit).toBe(2)
    expect(goEp.checkState).not.toBe('cooldown')
    expect(goEp.inFlight).toBe(0)
  })

  it('5. 零敏感信息泄漏：status() 绝不含会话 ID、消息正文或密钥', async () => {
    vi.useFakeTimers({ now: T0 })
    const sentinel = 'SECRET_PROMPT_BODY_9f8e7d6c'
    const host = createMockCtx()
    const acq = createFakeAcquire()
    const warmer = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire })
    disposers.push(() => warmer.dispose())

    warmer.touch(sampleTarget({ sessionId: 'private-session-xyz', messages: [msg(sentinel)] }))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    const serialized = JSON.stringify(warmer.status('private-session-xyz'))
    expect(serialized).not.toContain(sentinel)
    expect(serialized).not.toContain('private-session-xyz')
    expect(serialized).not.toContain(GO_CHAT_URL)
  })

  it('6. forget / setEnabled / dispose 零定时器泄漏且卸载后 0 发包', async () => {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx()
    const acq = createFakeAcquire()
    const warmer = new SessionWarmer({ ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire })
    disposers.push(() => warmer.dispose())

    warmer.touch(sampleTarget({ sessionId: 's-a' }))
    warmer.touch(sampleTarget({ sessionId: 's-b' }))
    expect(vi.getTimerCount()).toBe(1)

    // forget s-a
    warmer.forget('s-a')
    expect(warmer.status().sessions).toBe(1)

    // setEnabled(false) 清空计时器，推进 1 小时 0 发包
    expect(warmer.setEnabled(false).on).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(host.sent).toHaveLength(0)

    // 重新开启（未超 4 小时）立即恢复保温
    expect(warmer.setEnabled(true).on).toBe(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(host.sent).toHaveLength(1)
    expect(String(host.sent[0]!.req.sessionId)).toBe('s-b')

    // dispose 后零定时器、零监听器、后续操作为空
    warmer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    expect(host.listeners.get('llm-pi-ai/request-headers') ?? []).toHaveLength(0)
    warmer.touch(sampleTarget({ sessionId: 's-after' }))
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(host.sent).toHaveLength(1)
  })

  async function startHost(reopen?: string) {
    if (!reopen) vi.useFakeTimers({ now: T0 })
    const home = reopen ?? mkdtempSync(join(tmpdir(), 'sf-warmer-e2e-'))
    vi.stubEnv('DSH_HOME', home)
    remote.handle = undefined
    const listeners = new Map<string, Array<(...args: any[]) => any>>()
    const cleanups: Array<() => unknown> = []
    const services: Record<string, unknown> = {}
    const sessions = new Map<string, { id: string; firstLiveSeq: number; header: Record<string, unknown> }>()
    const physicalCalls: Array<{ sessionId: string; maxTokens?: number; provider: string; model: string; hasTools: boolean }> = []
    /** 状态折叠出过错的会话 → 被读了几次。DSH 之后每次读它的模型都抛同一个错（dsh-session-data 的 stateOf）。 */
    const unreadable = new Map<string, number>()
    services.agents = { get: (id: string) => ({ model: { current() {
      const reads = unreadable.get(String(id))
      if (reads !== undefined) unreadable.set(String(id), reads + 1)
      if (reads !== undefined && reads < FUSE) throw new Error('projection apply failed')
      return { provider: LIVE_PROVIDER, model: LIVE_MODEL }
    } } }) }
    let mockInputTokens = 16_000

    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = String(input)
      if (url.endsWith('/v1/models')) return { ok: true, status: 200, json: async () => ({ data: [{ id: GO_FLASH_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] }) }
      if (url.endsWith('/v1/usage')) return { ok: true, status: 200, json: async () => ({ usage: { rolling: { percent: 10, status: 'ok', resetsAt: new Date(Date.now() + HOUR).toISOString() }, weekly: { percent: 10, status: 'ok', resetsAt: new Date(Date.now() + 24 * HOUR).toISOString() }, monthly: { percent: 10, status: 'ok', resetsAt: new Date(Date.now() + 240 * HOUR).toISOString() } } }) }
      if (url.endsWith('/api/balance')) return { ok: true, status: 200, json: async () => ({ included: { balance_usd: 12, allowance_usd: 14 } }) }
      throw new Error('offline only: ' + url)
    })

    const waterfall = (name: string, args: unknown[], last: () => any): any => {
      const chain = listeners.get(name) ?? []
      const run = (i: number): any => i < chain.length ? chain[i]!(...args, () => run(i + 1)) : last()
      return run(0)
    }

    const providers = {
      [GO_PROVIDER]: { apiKeyEnv: 'K_GO', api: 'openai-completions', baseURL: GO_CHAT_URL, models: [{ id: GO_FLASH_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] },
    }
    const ctx: any = {
      logger: { warn() {}, info() {}, error() {}, debug() {} },
      on(name: string, fn: (...args: any[]) => any, first = false) {
        const list = listeners.get(name) ?? []
        listeners.set(name, first ? [fn, ...list] : [...list, fn])
        return () => { const cur = listeners.get(name); if (cur) { const i = cur.indexOf(fn); if (i >= 0) cur.splice(i, 1) } }
      },
      emit(name: string, ...args: unknown[]) { for (const fn of [...(listeners.get(name) ?? [])]) fn(...args) },
      effect(start: () => () => unknown) { cleanups.push(start()) },
      provide(name: string, val: unknown) { services[name] = val },
      get: (name: string) => services[name],
      inject() {},
      settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision: 1 }], mutate: async () => {} },
      credentials: { resolve: async () => ({ value: 'fake-token' }) },
      sessions: { get: (id: string) => sessions.get(String(id)) },
      llm: {
        registerAdapter() {},
        listProviders: () => [],
        listConfigurableProviders: () => [{ provider: GO_PROVIDER, settingsNs: 'llm-pi-ai', settingsPath: ['providers', GO_PROVIDER] }],
        resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, inputModalities: ['text'], defaultMaxTokens: 65_536, reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }),
        prepareCall: async (cfg: Record<string, unknown>, _sig: AbortSignal, decide?: (c: unknown, m: unknown) => object) => {
          const modelInfo = { context: { contextWindow: 1_000_000 }, inputModalities: ['text'], defaultMaxTokens: 65_536, reasoning: { efforts: [{ id: 'off' }, { id: 'high' }] } }
          return {
            ...modelInfo, adapterDefaults: {}, config: { ...cfg, ...(decide?.(cfg, modelInfo) ?? {}) },
            stream: (r: GenerateOptions) => waterfall('llm/stream', [r], () => (async function* () {
              waterfall('llm-pi-ai/request-headers', [{ provider: r.provider, model: r.model, baseURL: GO_CHAT_URL, sessionId: r.sessionId }, new Headers()], () => new Headers())
              physicalCalls.push({ sessionId: String(r.sessionId), maxTokens: r.maxTokens, provider: r.provider, model: r.model, hasTools: r.tools !== undefined })
              yield { type: 'text-delta', index: 0, text: 'ok' } as StreamChunk
              yield { type: 'usage', usage: { inputTokens: mockInputTokens, cacheReadTokens: 0, outputTokens: 2 } } as StreamChunk
              yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
            })()),
          }
        },
      },
    }

    const Flash = await import('../../../subscription/index.ts')
    Flash.apply(ctx, { keepAwake: { platform: 'linux' } })
    const unload = () => Promise.all(cleanups.splice(0).reverse().map(stop => stop()))
    disposers.unshift(() => {
      unload()
      vi.unstubAllGlobals(); vi.unstubAllEnvs()
      if (!reopen) rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
    })

    const sendLogical = async (sid: string, text: string, tokens = 16_000) => {
      mockInputTokens = tokens
      sessions.set(sid, { id: sid, firstLiveSeq: 1, header: {} })
      const req = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: sid, messages: [msg(text)] } as unknown as GenerateOptions
      for await (const _chunk of waterfall('llm/stream', [req], () => { throw new Error('unhandled') }) as AsyncIterable<StreamChunk>) { /* drain */ }
    }

    const rpc = (cmd: LiveCommand, sid = '') => remote.handle!(sid, cmd) as Promise<LiveView>
    return { home, unload, physicalCalls, sendLogical, rpc, unreadable }
  }

  it('7. 完整 Flash.apply(ctx) 接线：默认保温长会话、开关生效、旧目录无新文件、短报文不发', async () => {
    const { home, unload, physicalCalls, sendLogical, rpc } = await startHost()
    await sendLogical('synthetic-short', 'go on', 20_000)
    await vi.advanceTimersByTimeAsync(5 * MIN)
    expect(physicalCalls.filter(c => c.sessionId === 'synthetic-short' && c.maxTokens === 1)).toHaveLength(0)

    // 7b. 真实长上下文会话（>= 4000 tokens 且 >= 3000 chars）：默认开启，4 分钟后自动保温
    await sendLogical('real-long', 'system '.repeat(600))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    const warms = physicalCalls.filter(c => c.sessionId === 'real-long' && c.maxTokens === 1)
    expect(warms).toHaveLength(1)
    expect(warms[0]).toMatchObject({ provider: GO_PROVIDER, model: GO_FLASH_MODEL, maxTokens: 1, hasTools: false })

    // 7c. 通过真实 RPC setKeepWarm 动态开关，且状态目录零新增 keep-warm.json
    expect(remote.handle).toBeDefined()
    const offView = await rpc({ kind: 'setKeepWarm', on: false }, 'real-long')
    expect(offView.keepWarm?.on).toBe(false)
    await vi.advanceTimersByTimeAsync(10 * MIN)
    expect(physicalCalls.filter(c => c.sessionId === 'real-long' && c.maxTokens === 1)).toHaveLength(1)
    const stateFiles = readdirSync(join(home, 'state', 'smart-flash-subscriptions'))
    expect(stateFiles).not.toContain('keep-warm.json')

    // 7d. 卸载后零残留定时器、零后续保温
    unload()
    await vi.advanceTimersByTimeAsync(5_000)
    const afterUnload = physicalCalls.length
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(physicalCalls.length).toBe(afterUnload)
  })

  it('连续保温 31 次仍保留前台回执，保温次数和实际发送用量单独记全', async () => {
    const { home, unload, physicalCalls, sendLogical, rpc } = await startHost()
    const sid = 'long-idle'
    await sendLogical(sid, 'system '.repeat(600))
    const before = await rpc({ kind: 'read' }, sid)
    expect(before.receipts).toMatchObject([{ state: 'ok', input: 16_000 }])
    await vi.advanceTimersByTimeAsync(31 * DEFAULT_WARM_INTERVAL_MS)
    const after = await rpc({ kind: 'read' }, sid)
    expect(physicalCalls.filter(c => c.maxTokens === 1)).toHaveLength(31)
    expect(after.keepWarm).toMatchObject({ warms: 31, lastHit: 0 })
    expect(after.capacity.totalInFlight).toBe(0)
    expect(after).toMatchObject({ projection: { lastReceipt: { state: 'ok', admittedAt: T0 } } })
    await unload()
    const dir = join(home, 'state', 'smart-flash-subscriptions', LOG_DIR)
    const rows = readdirSync(dir).flatMap(name => readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)))
    expect(rows.filter(r => r.k === 'req' && r.aux && r.res === 'ok' && r.in === 16_000)).toHaveLength(31)
    expect(after.receipts).toEqual(before.receipts)
    expect(after.projection?.auxiliary).toEqual(before.projection?.auxiliary)
  })

  it('8. 未设时默认开启且不建 v2 文件，关闭后从同一个 v2 配置重启仍关闭', async () => {
    const first = await startHost(), file = join(first.home, 'state', 'smart-flash-v2', 'config.json')
    expect((await first.rpc({ kind: 'read' })).keepWarm?.on).toBe(true)
    expect(existsSync(file)).toBe(false)
    await first.rpc({ kind: 'setKeepWarm', on: false })
    expect(readV2Config(file)?.keepWarm).toEqual({ on: false })
    first.unload()
    const second = await startHost(first.home)
    expect((await second.rpc({ kind: 'read' })).keepWarm?.on).toBe(false)
    await second.sendLogical('after-restart', 'system '.repeat(600))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(second.physicalCalls.map(c => c.maxTokens)).not.toContain(1)
  })

  it('9. setKeepWarm 开关往返都推进 revision，每次 RPC 只算一份线路视图', async () => {
    const { rpc } = await startHost(), before = await rpc({ kind: 'read' })
    const view = vi.spyOn(Lines.prototype, 'view')
    try {
      const off = await rpc({ kind: 'setKeepWarm', on: false }), on = await rpc({ kind: 'setKeepWarm', on: true })
      expect(off.revision).toBeGreaterThan(before.revision!)
      expect(on.revision).toBeGreaterThan(off.revision!)
      expect(view).toHaveBeenCalledTimes(2)
    } finally { view.mockRestore() }
  })

  it('10. 升级自 0.4.70 旧版 keep-warm.json {on:false} 时尊重显式关闭（0 偷跑），手动打开后才发保温', async () => {
    vi.useFakeTimers({ now: T0 })
    const home = mkdtempSync(join(tmpdir(), 'sf-warmer-legacy-'))
    disposers.push(() => rmSync(home, { recursive: true, force: true }))
    const legacyDir = join(home, 'state', 'smart-flash-subscriptions')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(join(legacyDir, 'keep-warm.json'), JSON.stringify({ on: false }))
    const host = await startHost(home)
    expect((await host.rpc({ kind: 'read' })).keepWarm?.on).toBe(false)
    await host.sendLogical('legacy-off', 'system '.repeat(600))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS * 2)
    expect(host.physicalCalls.filter(c => c.maxTokens === 1)).toHaveLength(0)
    // 显式在 0.6.1 开启后写入 v2，重启后保持开启并正常发保温
    await host.rpc({ kind: 'setKeepWarm', on: true })
    host.unload()
    const again = await startHost(home)
    expect((await again.rpc({ kind: 'read' })).keepWarm?.on).toBe(true)
    await again.sendLogical('legacy-now-on', 'system '.repeat(600))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(again.physicalCalls.filter(c => c.sessionId === 'legacy-now-on' && c.maxTokens === 1)).toHaveLength(1)
  })

  // ---- 11–15：调度里哪一步出错，都只耽误那一个会话、那一次（0.6.1 复核 N7：出错后按 0 毫秒重排，原地空转，后面的会话轮不到）

  /** 三个会话先后登记，排在最前的 `bad` 额度怎么都读不出来。 */
  function withUnreadableQuota() {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx(), fault = { on: true, reads: 0 }
    const warmer = new SessionWarmer({
      ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: createFakeAcquire().acquire,
      quotaOf: sid => {
        if (sid === 'bad' && fault.on && ++fault.reads < FUSE) throw new Error('state unreadable')
        return {}
      },
    })
    disposers.push(() => warmer.dispose())
    for (const sessionId of ['bad', 'good-1', 'good-2']) warmer.touch(sampleTarget({ sessionId }))
    return { warmer, fault, sent: () => host.sent.map(s => String(s.req.sessionId)) }
  }

  it('11. 一个会话的额度一直读不出来：每个间隔只试一次，别的会话准点保温；读得出来以后它自己接上', async () => {
    const { warmer, fault, sent } = withUnreadableQuota()
    await vi.advanceTimersByTimeAsync(DUE)
    expect({ reads: fault.reads, sent: sent() }).toEqual({ reads: 1, sent: ['good-1', 'good-2'] })
    await vi.advanceTimersByTimeAsync(2 * DEFAULT_WARM_INTERVAL_MS)
    expect({ reads: fault.reads, sent: sent() }).toEqual({ reads: 3, sent: ['good-1', 'good-2', 'good-1', 'good-2', 'good-1', 'good-2'] })
    // 界面看得见它没保上，也没有因此把它除名。
    expect(warmer.status('bad')).toMatchObject({ on: true, here: true, sessions: 3, warms: 6, skipped: { failed: 3 } })
    fault.on = false
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(sent().slice(6).sort()).toEqual(['bad', 'good-1', 'good-2'])
  })

  it('12. 出错期间，关掉就一次都不再试，重新打开接着保温；让路、恢复、忘掉、卸载也当场算数', async () => {
    const { warmer, fault, sent } = withUnreadableQuota()
    const since = (n: number) => sent().slice(n)
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    warmer.setEnabled(false)
    expect(vi.getTimerCount()).toBe(0)
    const off = { reads: fault.reads, sent: sent().length }
    await vi.advanceTimersByTimeAsync(HOUR)
    expect({ reads: fault.reads, sent: sent().length }).toEqual(off)

    warmer.setEnabled(true)
    await vi.advanceTimersByTimeAsync(10)
    expect({ reads: fault.reads, sent: since(off.sent) }).toEqual({ reads: off.reads + 1, sent: ['good-1', 'good-2'] })

    // good-1 来了正式请求：只有它让路；请求结束后，过一个间隔接上。
    warmer.pause('good-1')
    const paused = sent().length
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(since(paused)).toEqual(['good-2'])
    warmer.resume('good-1')
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(since(paused + 1).sort()).toEqual(['good-1', 'good-2'])

    // 坏的那个会话关掉以后不再去读它；卸载后什么都不剩。
    warmer.forget('bad')
    const reads = fault.reads
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(fault.reads).toBe(reads)
    warmer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    const last = sent().length
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(sent()).toHaveLength(last)
  })

  it('13. 通知界面的回调出错：登记、排期、关掉照样算数；上游一直拒绝时也不会连着重发', async () => {
    vi.useFakeTimers({ now: T0 })
    let gone = false
    const host = createMockCtx({ onStream: async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 429, message: 'rate limit' } } } as StreamChunk
    } })
    const warmer = new SessionWarmer({
      ctx: host.ctx, registry: DEFAULT_REGISTRY, acquire: createFakeAcquire().acquire,
      onChange: () => { if (gone && host.sent.length < FUSE) throw new Error('panel gone') },
    })
    disposers.push(() => warmer.dispose())
    warmer.touch(sampleTarget({ sessionId: 'refused' }))
    gone = true
    await vi.advanceTimersByTimeAsync(DUE)
    expect(host.sent.length, '到点后一秒内发了几次').toBe(1)
    await vi.advanceTimersByTimeAsync(5 * DEFAULT_WARM_INTERVAL_MS)
    expect(host.sent.length, '连着失败三次就放弃').toBe(3)
    expect(warmer.status().sessions).toBe(0)

    // 回调一直坏着时才登记的会话也排得上；在途的那次，关掉时当场取消。
    let aborted = false
    const slow = createMockCtx({ onStream: async function* (req) {
      await new Promise<void>(resolve => { req.signal?.addEventListener('abort', () => { aborted = true; resolve() }, { once: true }) })
      yield { type: 'finish', reason: { kind: 'aborted' } } as StreamChunk
    } })
    const acq = createFakeAcquire()
    const w2 = new SessionWarmer({ ctx: slow.ctx, registry: DEFAULT_REGISTRY, acquire: acq.acquire, onChange: () => { throw new Error('panel gone') } })
    disposers.push(() => w2.dispose())
    expect(() => w2.touch(sampleTarget({ sessionId: 'in-flight' }))).not.toThrow()
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(slow.sent).toHaveLength(1)
    expect(w2.setEnabled(false).on).toBe(false)
    await vi.advanceTimersByTimeAsync(10)
    expect({ aborted, finish: acq.finishes.at(-1)?.state, timers: vi.getTimerCount() }).toEqual({ aborted: true, finish: 'cancelled', timers: 0 })
  })

  it('14. 要席位时宿主卡住、取消也不理：60 秒放手，别的会话照常；关掉再打开不用陪着等；迟到的席位当场还掉；连卡三次就不再为它占着', async () => {
    vi.useFakeTimers({ now: T0 })
    const host = createMockCtx(), acq = createFakeAcquire(), late: Array<(lease: LiveLease) => void> = []
    const warmer = new SessionWarmer({
      ctx: host.ctx, registry: DEFAULT_REGISTRY,
      acquire: (sid, ...rest) => sid === 'stuck' ? new Promise(resolve => { late.push(resolve) }) : acq.acquire(sid, ...rest),
    })
    disposers.push(() => warmer.dispose())
    for (const sessionId of ['stuck', 'next']) warmer.touch(sampleTarget({ sessionId }))
    const sent = () => host.sent.map(s => String(s.req.sessionId))
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect({ asked: late.length, sent: sent() }).toEqual({ asked: 1, sent: [] })
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_TIMEOUT_MS)
    expect(sent()).toEqual(['next'])

    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect({ asked: late.length, sent: sent() }).toEqual({ asked: 2, sent: ['next'] })
    warmer.setEnabled(false)
    warmer.setEnabled(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(sent()).toEqual(['next', 'next'])

    const before = acq.finishes.length
    for (const give of late) give(await acq.acquire('stuck', new AbortController().signal, undefined, 'cache-warm', {}))
    await vi.advanceTimersByTimeAsync(10)
    expect(acq.finishes.slice(before).map(f => f.state)).toEqual(['unsent', 'unsent'])
    expect(sent()).toEqual(['next', 'next'])

    // 关掉那次不算它的错；连这次一共卡满三回，就等它下次正式说话再登记，别的会话一直在保。
    await vi.advanceTimersByTimeAsync(5 * (DEFAULT_WARM_INTERVAL_MS + DEFAULT_WARM_TIMEOUT_MS))
    expect({ asked: late.length, sessions: warmer.status().sessions, stuck: warmer.status('stuck').here }).toEqual({ asked: 4, sessions: 1, stuck: undefined })
    expect(sent().length).toBeGreaterThanOrEqual(6)
  })

  it('15. 整个插件：DSH 里一个会话的状态坏了，读它的模型每次都抛；别的会话照常保温，它不空转', async () => {
    const { physicalCalls, sendLogical, rpc, unreadable } = await startHost()
    await sendLogical('broken', 'system '.repeat(600))
    await sendLogical('fine', 'system '.repeat(600))
    unreadable.set('broken', 0)
    const warmed = () => physicalCalls.filter(c => c.maxTokens === 1).map(c => c.sessionId)
    await vi.advanceTimersByTimeAsync(DUE)
    expect({ reads: unreadable.get('broken'), warmed: warmed() }).toEqual({ reads: 1, warmed: ['fine'] })
    expect((await rpc({ kind: 'read' })).keepWarm).toMatchObject({ on: true, sessions: 2, warms: 1, skipped: { failed: 1 } })
    // DSH 把那个会话重新读好以后，下一个间隔它自己接上。
    unreadable.delete('broken')
    await vi.advanceTimersByTimeAsync(DEFAULT_WARM_INTERVAL_MS)
    expect(warmed().slice(1).sort()).toEqual(['broken', 'fine'])
  })

  it('切换保温不复制用户线路，0.6.1 的旧格式仍能读到关闭选择', async () => {
    const { home, rpc } = await startHost()
    const v2Root = join(home, 'state', 'smart-flash-v2')
    const rename = (label: string) => rpc({ kind: 'changePlan', change: { group: 'go-main', set: { label } } })
    await rename('原来的账号名')
    await rpc({ kind: 'setKeepWarm', on: false })
    const saved = readFileSync(join(v2Root, 'config.json'), 'utf8')
    expect.soft(saved).not.toContain('原来的账号名')
    expect.soft(saved).not.toContain('providerRef')
    expect(readV2Config(join(v2Root, 'config.json'))?.keepWarm).toEqual({ on: false })
  })

  it.each([false, true])('已有 v2 开关 %s 优先，切换保留完整配置和备份，损坏时能回退', async on => {
    const first = await startHost()
    const plan = (await first.rpc({ kind: 'read' })).endpointPlan
    first.unload()
    const dir = join(first.home, 'state', 'smart-flash-v2'), file = join(dir, 'config.json')
    mkdirSync(dir, { recursive: true })
    const legacy = join(first.home, 'state', 'smart-flash-subscriptions', 'keep-warm.json')
    const old = JSON.stringify({ on: !on, lines: { go: { measured: true } } })
    writeFileSync(legacy, old)
    const doc = { schemaVersion: 2, updatedAt: 123, plan, keepWarm: { on, extra: [1, 2] }, future: { field: 3 } }
    writeFileSync(file, JSON.stringify(doc))
    const host = await startHost(first.home)
    expect((await host.rpc({ kind: 'read' })).keepWarm?.on).toBe(on)
    expect((await host.rpc({ kind: 'setKeepWarm', on: !on })).keepWarm?.on).toBe(!on)
    host.unload()
    expect.soft(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      ...doc, updatedAt: expect.any(Number), keepWarm: { ...doc.keepWarm, on: !on },
    })
    expect(readFileSync(legacy, 'utf8')).toBe(old)
    expect(readFileSync(file + '.bak', 'utf8')).toBe(JSON.stringify(doc))
    writeFileSync(file, '{')
    const recovered = await startHost(first.home)
    expect((await recovered.rpc({ kind: 'read' })).keepWarm?.on).toBe(on)
  })

  it('遇到新版配置不覆盖，关停立即生效并说明未保存，重开失败仍保持关闭', async () => {
    const { home, rpc } = await startHost()
    const dir = join(home, 'state', 'smart-flash-v2'), file = join(dir, 'config.json')
    mkdirSync(dir, { recursive: true })
    const newer = JSON.stringify({ schemaVersion: 3, future: 1 })
    writeFileSync(file, newer)
    expect(await rpc({ kind: 'setKeepWarm', on: false })).toMatchObject({ keepWarm: { on: false }, message: expect.stringContaining('没存上') })
    await expect(rpc({ kind: 'setKeepWarm', on: true })).rejects.toThrow('没存上')
    expect((await rpc({ kind: 'read' })).keepWarm?.on).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(newer)
  })
})
