/** 等位决策考题的台子，也是唯一的适配文件：重写“请求没拿到空位时等谁、等多久、能不能付费”时，考题不改，只改这里。
 *
 * 走真实插件入口：index.ts、step.ts、lines.ts、checkpoint-choice.ts、paid-steps.ts 全是真的，宿主服务是内存替身，上游和额度
 * 接口是本地假的，时钟是模拟的。不联网、不读凭据、不碰真实 DSH。考题只看外面看得到的东西：
 *   posts     假上游真的收到了什么（谁、哪条线、第几毫秒）
 *   admitted  插件放行了什么（发送前最后一关通过；放行后仍可能没发出，见 failHeaders）
 *   job       这一次请求怎么结束、用户读到什么字
 *   project   给桥接器的公开投影；panel 给面板的公开回复（读面板会顺带刷新额度，和真实面板一样）
 * DSH 退出再打开、换版本、电脑睡过去再醒，见 quit、boot、nap。日用版的源码放在 tests/old 时，可以先跑它再升级（OLD）。
 * 只有文件末尾的 watchInputs 认得等位决策现在的参数名，它只统计随机题喂进了哪些输入，不参与判对错。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markAgentLoopRequest, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { vi } from 'vitest'
import { SUBSCRIPTIONS_SERVICE, type SmartFlashSubscriptions } from '../../../subscription/bridge-port.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LivePick, type LiveView } from '../../../subscription/contracts.ts'
import type { LiveFlashAdapter } from '../../../subscription/flash-model.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, WAIT } from '../../../subscription/lines.ts'
import { until as walk } from '../clock.ts'

const remote = vi.hoisted(() => ({ handle: undefined as undefined | ((id: string, command: unknown) => Promise<unknown>) }))
vi.mock('../../../src/remote.ts', () => ({ registerRemote: (_ctx: unknown, handle: typeof remote.handle) => { remote.handle = handle } }))
vi.mock('../../old/src/remote.ts', () => ({ registerRemote: (_ctx: unknown, handle: typeof remote.handle) => { remote.handle = handle } }))

/** 这棵树自己的插件；日用版那份（day.mjs 放进 tests/old，平时没有）。 */
export type Plugin = { apply: typeof Flash.apply }
export const NOW: Plugin = Flash
const old = '../../old/subscription/index.ts'
export const OLD: Plugin | undefined = existsSync(new URL(old, import.meta.url)) ? await import(/* @vite-ignore */ old) as Plugin : undefined

export const T0 = Date.UTC(2026, 11, 21, 22)
export const SEC = 1_000, MIN = 60_000, HOUR = 3_600_000
/** 六条线路。`pay` 是官方余额，其余都是订阅；同一家的几条是各自独立的账号。 */
export type LineId = 'go' | 'go2' | 'ol' | 'ol2' | 'pay' | 'go3'
export const LINES: readonly LineId[] = ['go', 'go2', 'ol', 'ol2', 'pay', 'go3']
const GO_MODEL = 'deepseek-v4.1-flash', OL_MODEL = 'deepseek-v4.1-flash:1214'
const GO_URL = 'https://opencode.ai/inference/go/openai/v1', OL_URL = 'https://ollama.com/v1', PAY_URL = 'https://api.deepseek.com'
const LINE: Record<LineId, { endpoint: string; group: string; route: string; provider: string; model: string; url: string }> = {
  go: { endpoint: 'go-1', group: 'go-main', route: 'go', provider: 'opencode-go', model: GO_MODEL, url: GO_URL },
  go2: { endpoint: 'go-2', group: 'go-two', route: 'go', provider: 'opencode-go-2', model: GO_MODEL, url: GO_URL },
  go3: { endpoint: 'go-3', group: 'go-three', route: 'go', provider: 'opencode-go-3', model: GO_MODEL, url: GO_URL },
  ol: { endpoint: 'ollama-1', group: 'ollama-main', route: 'ollama', provider: 'ollama-cloud', model: OL_MODEL, url: OL_URL },
  ol2: { endpoint: 'ollama-2', group: 'ollama-two', route: 'ollama', provider: 'ollama-cloud-2', model: OL_MODEL, url: OL_URL },
  pay: { endpoint: 'deepseek-api-1', group: 'deepseek-api-main', route: 'deepseek-api', provider: 'deepseek', model: 'deepseek-flash', url: PAY_URL },
}
export const endpointOf = (line: LineId): string => LINE[line].endpoint
export const groupOf = (line: LineId): string => LINE[line].group
/** 用 DeepSeek 登录账号付官方余额时，发送方是它。 */
const LOGIN = 'deepseek-account'
const lineBy = (key: 'provider' | 'endpoint', value: string): LineId => value === LOGIN ? 'pay' : LINES.find(l => LINE[l][key] === value)!
export const lineOfEndpoint = (id: string): LineId => lineBy('endpoint', id)
/** 用户手选的名字：自动、一家订阅或官方余额。 */
export type Pick = 'auto' | 'go' | 'ollama' | 'official'

export type Refusal = { after?: number; quota?: boolean }
/** 假上游收到的一笔。答复之前它一直占着位子。 */
export type Post = {
  n: number; ms: number; who: string; line: LineId; paid: boolean; /** 上游收到的模型名、思考档、最多写多少。 */ model: string; effort?: string; maxTokens?: number; purpose?: string; open: boolean
  /** 没等到答复就被这边掐断：用户停止，或插件自己放弃了这条线。 */
  dropped?: true
  ok(): Promise<void>
  /** 答完并要调用一次工具：这一轮还没结束。 */
  tool(): Promise<void>
  /** `after` 秒是上游给的等待时间；`quota` 表示 429 说的是额度用完。 */
  refuse(status: number, how?: Refusal): Promise<void>
  /** 出了几个字，还没答完。 */
  part(): Promise<void>
  /** 答到一半断开。 */
  cut(): Promise<void>
  /** 发出它的那一次请求；缓存保温发的没有。 */
  job?: Job
  /** 缓存保温发的：只要一个字。 */
  warm?: true
  /** 网断了：一个字节都没回来。`failure`：换成别的一个字没出的收场。 */
  drop(failure?: { code?: string; status?: number; message?: string; providerRetryAfterMs?: number }): Promise<void>
  /** 用户停掉这一笔：位子空出来，不留速度样本（占位很久才答完，会让这条线被当成慢线）。 */
  quit(): Promise<void>
}
export type Job = {
  who: string; from: number; purpose?: string; running: boolean
  /** stop、tool-calls、error 或 aborted。 */
  end?: string; code?: string; text?: string; endMs?: number
  /** 用户看到的回答。 */
  said: string
  /** 结束时兑现。 */
  done: Promise<void>
  /** `quiet`：停止和上游答复落在同一刻时用，不另外推进时钟。 */
  stop(): Promise<void>
}
type Answer = { kind: 'ok' | 'tool' | 'cut' } | { kind: 'drop'; failure: object } | { kind: 'refuse'; status: number; how: Refusal }
type Reading = { left: number; spent?: { back?: number }; hold?: boolean; broken?: boolean; status?: number }
type Row = { id: string; firstLiveSeq: number; header: Record<string, unknown> }

export async function world(o: {
  /** 开着的线路和各自的固定并发；没写的线路关着。 */
  lines: Partial<Record<LineId, number>>
  /** 各账号本月剩余百分比，默认 50。 */
  left?: Partial<Record<LineId, number>>
  /** 已有的状态目录（换版本、重启）；不给就新建一个，并按 lines 配好。 */
  home?: string
  /** 额度接口多少毫秒才答，默认立刻。 */
  readMs?: number
  /** 官方余额用登录账号付，不用 API Key。 */
  login?: boolean
  /** Go 能看图，附件服务在。 */
  images?: boolean
  /** 用产品自己的两个看门狗：45 秒没出字、出了字又停 90 秒，就掐断。 */
  watchdogs?: boolean
  /** 这几条线路不手设并发，让插件自己学；`lines` 里的数不告诉它。 */
  auto?: readonly LineId[]
  /** 缓存保温的内置参数（真实产品里没量过寿命的线路不保温）。 */
  keepWarm?: unknown
  /** 先装哪一版，默认是这棵树自己的。 */
  plugin?: Plugin
  /** 除 Flash 1214 以外，各账号在 DSH 里还配了哪些模型；`modalities`、`efforts` 是 DSH 说它能看什么、能选哪几档思考。 */
  models?: Partial<Record<LineId, readonly { id: string; [field: string]: unknown }[]>>
}) {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date', 'performance'] })
  const home = o.home ?? mkdtempSync(join(tmpdir(), 'sf-seat-'))
  vi.stubEnv('DSH_HOME', home)
  /** 记账的起点，见 zero()。 */
  let base = 0
  const now = () => Date.now() - T0 - base
  /** 先让已经排好的回调跑完，再走 `ms`。 */
  let driven = false
  const pass = async (ms = 0) => {
    if (driven) return
    await vi.advanceTimersByTimeAsync(0)
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms)
  }

  // ---------------------------------------------------------------- 额度接口
  const readings = Object.fromEntries(LINES.map(l => [l, { left: o.left?.[l] ?? 50 }])) as Record<LineId, Reading>
  const held: Array<() => void> = []
  const usage = (line: LineId): unknown => {
    const r = readings[line], t = Date.now()
    if (r.spent?.back !== undefined && r.spent.back <= t) delete r.spent
    if (line === 'pay') return { is_available: !r.spent, balance_infos: [{ currency: 'CNY', total_balance: r.spent ? '0.00' : '88.00' }] }
    if (LINE[line].route === 'ollama') return { included: { balance_usd: r.spent ? 0 : r.left, allowance_usd: 100 } }
    const window = (percent: number, back: number, status = 'ok') => ({ percent, status, resetsAt: new Date(back).toISOString() })
    return { usage: {
      rolling: r.spent ? window(100, r.spent.back!, 'rate-limited') : window(0, t + 5 * HOUR),
      weekly: window(0, t + 5 * 24 * HOUR), monthly: window(100 - r.left, t + 10 * 24 * HOUR),
    } }
  }
  const json = (value: unknown) => ({ ok: true, status: 200, body: null, json: async () => value })
  /** 每次读额度：读了哪条线、第几毫秒开始和结束（含读失败），结束时上游已经收到几笔。 */
  const reads: { line: LineId; ms: number; endMs?: number; after?: number }[] = []
  /** 额度接口最近一次真的答了什么：插件此刻能知道的就是这些。 */
  const told: Partial<Record<LineId, { spent?: { back?: number }; ms: number }>> = {}
  vi.stubGlobal('fetch', async (input: string | URL, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
    const url = String(input)
    if (url === 'https://opencode.ai/inference/go/v1/models') return json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    const line = LINES.find(l => init?.headers?.authorization === `Bearer fake-${l}`)
    if (line === undefined || !['/v1/usage', '/api/balance', '/user/balance'].some(p => url.endsWith(p))) throw Error('offline only: ' + url)
    const read: typeof reads[number] = { line, ms: now() }
    reads.push(read)
    const end = () => Object.assign(read, { endMs: now(), after: posts.length })
    const wait = (start: (go: () => void) => void) => new Promise<void>((resolve, reject) => {
      start(resolve)
      init?.signal?.addEventListener('abort', () => { end(); reject(init.signal!.reason) }, { once: true })
    })
    if (o.readMs) await wait(go => { setTimeout(go, o.readMs) })
    if (readings[line].hold) await wait(go => { held.push(go) })
    end()
    if (readings[line].broken) throw Error('usage unavailable')
    if (readings[line].status) return { ok: false, status: readings[line].status, body: null, json: async () => ({}) }
    const reply = usage(line), { spent } = readings[line]
    told[line] = { ms: now(), ...spent ? { spent: { ...spent } } : {} }
    return json(reply)
  })

  // ---------------------------------------------------------------- 宿主替身
  const providers: Record<string, unknown> = Object.fromEntries(LINES.filter(l => l !== 'pay' || !o.login).map(l => [LINE[l].provider, {
    apiKeyEnv: 'KEY_' + l, api: 'openai-completions', baseURL: LINE[l].url, models: [{ id: LINE[l].model, contextWindow: 1_000_000, maxTokens: 65_536 }, ...o.models?.[l] ?? []],
  }]))
  const listeners = new Map<string, Array<(...args: any[]) => any>>()
  const cleanups: Array<() => unknown> = []
  const services: Record<string, unknown> = {
    ...o.images ? { attachments: { imageLimits: { mediaTypes: ['image/png'] } } } : {},
    ...o.login ? {
      deepseekLlmApiExtensions: { register: (_: string, p: unknown) => { extensions.field = p; return () => {} }, registerHeader: (_: string, p: unknown) => { extensions.header = p; return () => {} } },
      deepseekAccount: {
        async* watchState(signal: AbortSignal) {
          while (!signal.aborted) {
            yield { state: { status: signedIn.on ? 'credential-stored' : 'signed-out' } }
            await new Promise<void>(resolve => { signedIn.tell = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
          }
        },
        getBalance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: readings.pay.spent ? '0.00' : '88.00' }], bonusWallets: [] }),
      },
    } : {},
  }
  const sessions = new Map<string, Row>()
  const posts: Post[] = [], admitted: { ms: number; who: string; line: LineId; purpose?: string }[] = [], jobs: Job[] = []
  const wire = {
    /** 拿到席位之后、发送前最后一关之前：可以拖时间，也可以在这里做别的事。 */
    beforeGate: undefined as undefined | ((who: string, line: LineId, signal?: AbortSignal) => void | Promise<void>),
    /** 上游自己答这一笔（收工时把 `post.open` 关掉），不等考题来答。返回 undefined：这一笔照旧由考题答。 */
    serve: undefined as undefined | ((post: Post, req: GenerateOptions) => AsyncGenerator<StreamChunk> | undefined),
    /** 放行之后别的插件在请求头处出错：放行了，但一个字节也没发。 */
    failHeaders: undefined as undefined | ((who: string, line: LineId) => boolean),
  }
  const waterfall = (name: string, args: unknown[], last: () => any): any => {
    const chain = listeners.get(name) ?? []
    const run = (i: number): any => i < chain.length ? chain[i]!(...args, () => run(i + 1)) : last()
    return run(0)
  }
  const failed = (failure: object): StreamChunk => ({ type: 'finish', reason: { kind: 'error', failure } }) as StreamChunk
  async function* physical(req: GenerateOptions): AsyncGenerator<StreamChunk> {
    const who = String(req.sessionId), line = lineBy('provider', req.provider)
    const purpose = (req as { purpose?: string }).purpose, tag = purpose === undefined ? {} : { purpose }
    await wire.beforeGate?.(who, line, req.signal)
    if (req.provider === LOGIN) {
      // DSH 的 Messages 适配器：先问请求体扩展，再在 fetch 前一刻问请求头。
      const ask = { sessionId: req.sessionId, ...tag, signal: req.signal! }, ext = extensions
      const body = { model: req.model, max_tokens: req.maxTokens, stream: true, thinking: { type: 'enabled' }, output_config: { effort: req.reasoningEffort } }
      const refused = ext.field.prepare({ hostname: 'api.deepseek.com', body, ...ask }) !== undefined
      if (!refused) ext.header.value(ask)
      if (refused || req.signal?.aborted) { yield failed({ code: refused ? 'REQUEST_EXTENSION' : 'ABORTED', message: 'not sent' }); return }
    } else try {
      await waterfall('llm-pi-ai/request-headers', [{ provider: req.provider, model: req.model, baseURL: LINE[line].url, sessionId: req.sessionId }, new Headers()], () => new Headers())
    } catch (e) {
      yield failed({ code: 'REQUEST_HEADERS', message: String(e) })
      return
    }
    // 真的 fetch 不替已经停掉的请求开连接。
    if (req.signal?.aborted) { yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'stopped' } } } as StreamChunk; return }
    admitted.push({ ms: now(), who, line, ...tag })
    if (wire.failHeaders?.(who, line)) {
      yield failed({ code: 'REQUEST_HEADERS', message: 'another plugin threw while the headers were made' })
      return
    }
    let answer!: (a: Answer | undefined) => void
    const answered = new Promise<Answer | undefined>(resolve => { answer = resolve })
    const say = async (a: Answer) => {
      if (!post.open) throw Error(`${who}→${line} was already answered`)
      post.open = false
      answer(a)
      await pass()
    }
    let began = false, begin!: () => void
    const begun = new Promise<void>(resolve => { begin = resolve })
    const post: Post = {
      n: posts.length, ms: now(), who, line, paid: line === 'pay', model: String(req.model), effort: req.reasoningEffort, maxTokens: req.maxTokens, ...tag, open: true, job: caller.getStore(), ...req.maxTokens === 1 ? { warm: true } : {},
      ok: () => say({ kind: 'ok' }), tool: () => say({ kind: 'tool' }), cut: () => say({ kind: 'cut' }),
      drop: (failure = {}) => say({ kind: 'drop', failure }), part: async () => { begin(); await pass() },
      refuse: (status, how = {}) => say({ kind: 'refuse', status, how }),
      quit: () => jobs.findLast(j => j.who === who && j.running && j.purpose === purpose)!.stop(),
    }
    posts.push(post)
    const gone = () => { post.open = false; post.dropped = true; answer(undefined) }
    req.signal?.addEventListener('abort', gone, { once: true })
    if (req.signal?.aborted) gone()
    const own = wire.serve?.(post, req)
    if (own) { yield* own; return }
    // 长请求偶尔收到无内容的用量消息，不代表已经出字。
    for (;;) {
      let beat: ReturnType<typeof setTimeout> | undefined
      const idle = await Promise.race([answered.then(() => false), ...began ? [] : [begun.then(() => 'begin' as const)],
        new Promise<true>(resolve => { beat = setTimeout(() => resolve(true), 10 * MIN) })])
      clearTimeout(beat)
      if (!idle) break
      if (idle === 'begin') {
        began = true
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'half ' }
        continue
      }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } as StreamChunk
    }
    const a = await answered
    req.signal?.removeEventListener('abort', gone)
    if (a === undefined) {
      yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'stopped' } } } as StreamChunk
      return
    }
    if (a.kind === 'refuse') {
      yield failed({ code: 'HTTP_ERROR', status: a.status, message: a.how.quota ? 'usage limit reached' : 'fixture refusal',
        ...a.how.after === undefined ? {} : { providerRetryAfterMs: a.how.after * SEC } })
      return
    }
    if (a.kind === 'drop') { yield failed({ code: 'TRANSPORT', message: 'fetch failed: connect ENETUNREACH 1.2.3.4:443', ...a.failure }); return }
    if (!began) yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'answer' }
    if (a.kind === 'cut') { yield failed({ code: 'ECONNRESET', message: 'ECONNRESET' }); return }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'answer' } }
    yield { type: 'usage', usage: { inputTokens: 1_000, outputTokens: 5 } } as StreamChunk
    yield { type: 'finish', reason: { kind: a.kind === 'tool' ? 'tool-calls' : 'stop' } } as StreamChunk
  }
  const model = { context: { contextWindow: 1_000_000 }, inputModalities: ['text'], defaultMaxTokens: 65_536 }
  const modelOf = (provider: unknown, id?: unknown) => {
    const row = Object.values(o.models ?? {}).flat().find(m => m.id === id && Object.values(LINE).some(l => l.provider === provider)) as { contextWindow: number; maxTokens: number; modalities: string[]; efforts: string[] } | undefined
    return row ? { context: { contextWindow: row.contextWindow }, defaultMaxTokens: row.maxTokens, inputModalities: row.modalities, reasoning: { efforts: row.efforts.map(e => ({ id: e })), defaultEffort: row.efforts.at(-1) } } : flashOf(provider)
  }
  const flashOf = (provider: unknown) => provider === LOGIN ? { ...model, reasoning: { efforts: ['low', 'high', 'max'].map(id => ({ id })), defaultEffort: 'high' } }
    : o.images && String(provider).startsWith('opencode-go') ? { ...model, inputModalities: ['text', 'image'] } : model
  const caller = new AsyncLocalStorage<Job>()
  let adapter!: LiveFlashAdapter
  const extensions = { field: undefined as any, header: undefined as any }
  /** 登录状态：true 是已登录。 */
  const signedIn = { on: true, tell: () => {} }
  const ctx: any = {
    logger: { warn() {}, info() {}, error() {}, debug() {} },
    on(name: string, listener: (...args: any[]) => any, first = false) {
      const chain = listeners.get(name) ?? []
      listeners.set(name, first ? [listener, ...chain] : [...chain, listener])
      return () => {}
    },
    emit(name: string, ...args: unknown[]) { for (const l of listeners.get(name) ?? []) l(...args) },
    effect(start: () => () => unknown) { cleanups.push(start()) },
    provide(name: string, value: unknown) { services[name] = value },
    get: (name: string) => services[name],
    inject(names: string[], start: (scope: unknown) => void) { if (o.login && names.every(n => services[n])) start({ ...services, effect: ctx.effect }) },
    settings: { describe: () => [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision: 1 }], mutate: async () => {} },
    credentials: { resolve: async (ref: string) => ({ value: ref.replace('KEY_', 'fake-') }) },
    sessions: { get: (id: string) => sessions.get(String(id)) },
    llm: {
      registerAdapter(_ids: unknown, a: LiveFlashAdapter) { adapter = a }, listProviders: () => o.login ? [{ id: LOGIN }] : [], resolveModelInfo: async (provider: unknown, id: unknown) => modelOf(provider, id),
      listConfigurableProviders: () => Object.keys(providers).map(provider => ({ provider, settingsNs: 'llm-pi-ai', settingsPath: ['providers', provider] })),
      prepareCall: async (config: Record<string, unknown>, _signal: AbortSignal, decide?: (c: unknown, m: unknown) => object) => ({
        ...modelOf(config.provider, config.model), adapterDefaults: {}, config: { ...config, ...decide?.(config, modelOf(config.provider, config.model)) },
        stream: (r: GenerateOptions) => waterfall('llm/stream', [r], () => physical(r)),
      }),
    },
  }
  ctx[Symbol.for('cordis.root')] = ctx
  const PANEL = 'panel'
  const session = (id: string, header: Record<string, unknown> = {}) => { sessions.set(id, { id, firstLiveSeq: 1, header }) }
  session(PANEL)
  // 考题里一笔请求可能占位几小时：放宽“迟迟不出字就掐断”的两个看门狗，它们不属于等位决策。
  // Zero-usage heartbeats do not count as progress. Keep the leak backstop beyond the simulated stream timeout.
  const seatMaxMs = WAIT.seatMaxMs
  if (!o.watchdogs) WAIT.seatMaxMs = 49 * HOUR
  const load = (plugin: Plugin) => {
    plugin.apply(ctx, { keepAwake: { platform: 'linux' }, ...o.watchdogs ? {} : { firstTokenTimeoutMs: 48 * HOUR, streamStallTimeoutMs: 48 * HOUR }, ...o.keepWarm ? { keepWarm: o.keepWarm as never } : {} })
    return services[SUBSCRIPTIONS_SERVICE] as SmartFlashSubscriptions
  }
  let plugin = o.plugin ?? NOW, access = load(plugin)
  /** 面板的一条命令。读面板会顺带刷新额度读数，所以只在题目需要面板时用。 */
  const rpc = async (command: LiveCommand, id = PANEL): Promise<LiveView & Record<string, any>> => {
    const reply = remote.handle!(id, command)
    reply.catch(() => {})
    await pass()
    return await reply as LiveView & Record<string, any>
  }

  // ---------------------------------------------------------------- 线路
  const plan = async () => structuredClone((await rpc({ kind: 'read' })).endpointPlan!)
  const edit = async (change: (rows: Map<LineId, { enabled: boolean; providerRef?: string }>) => void) => {
    const next = await plan()
    change(new Map(next.endpoints.flatMap(e => {
      const line = LINES.find(l => LINE[l].endpoint === e.id)
      return line ? [[line, e] as const] : []
    })))
    await rpc({ kind: 'saveEndpoints', plan: next })
  }
  const switchOfficial = (on: boolean) => rpc({ kind: 'setOfficial', on })
  if (o.home === undefined) {
    const first = await plan()
    for (const line of ['go2', 'ol2', 'go3'] as const) if (o.lines[line] !== undefined) {
      const { endpoint, group, route, provider } = LINE[line], like = first.endpoints.find(e => e.route === route)!
      first.groups.push({ ...o.auto?.includes(line) ? first.groups.find(g => g.route === route)! : { limit: 1 }, id: group, route: route as never, label: line })
      first.endpoints.push({ ...like, id: endpoint, group, label: line, providerRef: provider })
    }
    for (const line of LINES) {
      const n = o.lines[line], e = first.endpoints.find(x => x.id === LINE[line].endpoint), g = first.groups.find(x => x.id === LINE[line].group)
      if (!e || !g) continue
      e.enabled = n !== undefined && line !== 'pay'
      e.providerRef = LINE[line].provider
      if (n !== undefined && !o.auto?.includes(line)) e.limit = g.limit = n
    }
    await rpc({ kind: 'saveEndpoints', plan: first })
    for (const line of LINES) if (o.lines[line] !== undefined && line !== 'pay')
      await rpc({ kind: 'setLimitMode', groupId: LINE[line].group, ...o.auto?.includes(line) ? { mode: 'auto' } : { mode: 'fixed', limit: o.lines[line]! } })
    if (o.lines.pay !== undefined) await switchOfficial(true)
    await rpc({ kind: 'refresh' })
  }

  // ---------------------------------------------------------------- 会话和请求
  type Talk = { history: unknown[]; asked?: unknown[]; reply?: unknown; checkpoint?: string; cut?: boolean; born?: string; model?: string }
  const talks = new Map<string, Talk>()
  const talk = (who: string): Talk => {
    if (!sessions.has(who)) session(who)
    let t = talks.get(who)
    if (!t) talks.set(who, t = { history: [] })
    return t
  }
  let serial = 0
  const message = (kind: string) => ({ role: 'user', id: `m${++serial}`, source: { kind }, content: [{ type: 'text', text: 'go on' }] as unknown[] })
  const run = (who: string, messages: unknown[], purpose?: string): Job => {
    const t = talk(who), stop = new AbortController(), model = t.model ?? LIVE_MODEL
    const request = { provider: LIVE_PROVIDER, model, sessionId: who, messages, signal: stop.signal,
      ...purpose === undefined ? {} : { purpose } } as unknown as GenerateOptions
    if (purpose === undefined) { markAgentLoopRequest(request); t.asked = messages; t.cut = true }
    const job: Job = { who, from: now(), running: true, said: '', done: Promise.resolve(), ...purpose === undefined ? {} : { purpose },
      stop: async () => { stop.abort(Error('用户停止')); await pass() } }
    jobs.push(job)
    job.done = caller.run(job, async () => {
      for await (const chunk of waterfall('llm/stream', [request], () => { throw Error('not ours') }) as AsyncIterable<StreamChunk>) {
        if (chunk.type === 'text-delta') job.said += chunk.text
        if (chunk.type !== 'finish') continue
        job.end = chunk.reason.kind
        const failure = (chunk.reason as { failure?: { code: string; message: string } }).failure
        if (failure) { job.code = failure.code; job.text = failure.message }
        else if (purpose === undefined) {
          // 和 DSH 一样把回答存进历史；要调用工具的，工具结果紧跟在后面。
          t.cut = false
          const call = job.end === 'tool-calls' ? [`call-${++serial}`] : []
          t.history = [...messages, { role: 'assistant', id: `m${++serial}`,
            source: { provider: LIVE_PROVIDER, model, ...chunk.replayState ? { replayState: chunk.replayState } : {} },
            content: [{ type: 'text', text: 'answer' }, ...call.map(id => ({ type: 'tool-call', id, name: 'look', arguments: '{}' }))] },
          ...call.map(id => ({ role: 'tool', id: `m${++serial}`, toolCallId: id, content: [{ type: 'text', text: 'result' }] }))]
        }
      }
    }).catch(e => { job.end = 'thrown'; job.text = String(e) }).finally(() => { job.running = false; job.endMs = now() })
    return job
  }
  const ask = async (who: string, messages: unknown[], purpose?: string): Promise<Job> => {
    const job = run(who, messages, purpose)
    await pass()
    return job
  }
  /** 用户发一条新消息。 */
  const say = (who: string, id?: string) => ask(who, [...talk(who).history, id === undefined ? message('user') : { ...message('user'), id }])
  /** 工具做完后的下一步（没人盯着）。 */
  const next = (who: string) => ask(who, talk(who).history)
  /** DSH 自己开的一轮：目标、定时任务，或主会话派给子任务的话。 */
  const auto = (who: string, kind = 'goal') => ask(who, [...talk(who).history, message(kind)])
  /** 宿主把断开的同一步原样重做。 */
  const redo = (who: string) => ask(who, talk(who).asked!)
  /** DSH 重启后让没做完的对话接着干：正在问的那一步，问的话已经存进记录，回答没有。 */
  const resume = (who: string, kind = 'session-auto-resume') => {
    const t = talk(who)
    return ask(who, [...(t.cut ? t.asked! : t.history), message(kind)])
  }
  const aux = (who: string, purpose = 'session-title', messages: unknown[] = []) => ask(who, [...messages, message('user')], purpose)
  const last = (who: string): Post => {
    const p = posts.findLast(x => x.who === who)
    if (!p) throw Error(`${who} has sent nothing; its job ended with ${jobs.findLast(j => j.who === who)?.text ?? 'nothing yet'}`)
    return p
  }

  const pick = async (who: string, value: Pick) => {
    talk(who)
    access.pick(who, (value === 'official' ? LINE.pay.route : value) as LivePick, 'user')
    await pass()
  }
  /** 某个会话占住一条线的一席：手选那一家发出，再改回自动。同一家有两条时，另一条先占满才轮到它。 */
  const hold = async (who: string, line: LineId): Promise<Post> => {
    const value = line === 'pay' ? 'official' : LINE[line].route as Pick
    await pick(who, value)
    await say(who)
    const p = last(who)
    if (p.line !== line || !p.open) throw Error(`${who} went to ${p.line}, not ${line}`)
    await pick(who, 'auto')
    return p
  }
  /** 会话在这条线上成功答过一次：这条线从此是它的原账号。 */
  const settle = async (who: string, line: LineId) => { await (await hold(who, line)).ok() }
  /** 占着位子的会话收到失败答复，同一刻被用户停掉：线路记下失败，这个会话自己不再去抢别的位子。 */
  const failAndLeave = async (p: Post, status: number, how: Refusal = {}) => {
    const job = jobs.findLast(j => j.who === p.who && j.running)!
    const answered = p.refuse(status, how)
    void job.stop()
    await answered
    await pass()
  }

  let seq = 10
  /** 一次压缩写下的全部事件，确认也到了。之后这个会话的历史从压缩标记开始。 */
  const compact = async (who: string, kind: 'manual' | 'auto' = 'manual') => {
    const id = `cp${++serial}`, t = talk(who), s = sessions.get(who)
    const see = (event: object) => ctx.emit('session/event', s, event)
    const data = { compactionId: id, ...kind === 'manual' ? { sourceCommandId: `cmd-${id}` } : {} }, life = { ...data, turn: kind === 'manual' ? null : 4 }
    see({ seq: ++seq, type: 'compaction/start', data: life })
    const summary = ++seq
    see({ seq: summary, type: 'compaction/summary', data })
    see({ seq: ++seq, type: 'user/message', data: { source: { kind: 'compact-checkpoint', ...data } }, surfaceOp: { op: 'replace' } })
    see({ seq: ++seq, type: 'compaction/end', data: life })
    if (kind === 'manual') see({ seq: ++seq, type: 'command/done', data: { kind: 'success', commandId: `cmd-${id}`, sourceEventSeq: summary } })
    t.history = [{ role: 'user', id: `cp-${id}`, source: { kind: 'compact-checkpoint', compactionId: id }, content: [{ type: 'text', text: 'summary' }] }]
    await pass()
  }
  /** 目标：DSH 自己一轮接一轮做下去，一轮出错就停下等人，插件可能替他按“恢复目标”（按了就调 `resumed`）。 */
  type Goal = { id: string; revision: number; phase: 'active' | 'paused' | 'complete'; activation: 'armed' | 'disarmed' }
  type Agent = { id: string; status: 'idle' | 'running'; model: { current(): object }; goal: Goal; resumed(): void }
  const agents = new Map<string, Agent>()
  const current = (who: string) => () => ({ provider: LIVE_PROVIDER, model: talk(who).model ?? LIVE_MODEL })
  services.agents = { get: (id: unknown) => agents.get(String(id)) ?? (talks.get(String(id))?.model ? { id: String(id), status: 'idle', model: { current: current(String(id)) } } : undefined) }
  /** 用户在模型菜单里给这个对话选了哪个模型；不写就是 Flash 1214。 */
  const use = (who: string, model?: string) => { talk(who).model = model }
  /** 「管理线路和账号」里勾上或取消一个模型。 */
  const tick = (id: string, on = true) => rpc({ kind: 'setModel', id, on } as LiveCommand)
  services.goals = { get: (a: Agent) => a.goal, resume: (a: Agent) => { a.resumed() } }
  /** 会话里发生的一件事（一步开始、一条回答、一轮结束、目标变了），插件听得到。 */
  const event = (who: string, type: string, data: object = {}) => { ctx.emit('session/event', sessions.get(who), { seq: ++seq, type, data }) }
  const goal = (who: string, resumed: () => void): Agent => {
    talk(who)
    const agent: Agent = { id: who, status: 'idle', model: { current: current(who) }, goal: { id: `goal-${who}`, revision: 1, phase: 'active', activation: 'armed' }, resumed }
    agents.set(who, agent)
    return agent
  }
  /** DSH 放掉一个做完的会话；再 session() 一次就是重新打开，对话记录还在。 */
  const release = async (who: string) => {
    const s = sessions.get(who)
    sessions.delete(who)
    if (s) ctx.emit('session/disposed', s)
    await pass()
  }
  /** 主会话派出的子任务。同名但父会话或创建时间不同的是另一个会话，记录从头开始。 */
  const child = (id: string, parent: string, createdAt = 1) => {
    const born = parent + createdAt
    if (talks.get(id)?.born !== born) talks.delete(id)
    talk(parent)
    session(id, { id, parentSession: parent, origin: 'subagent', createdAt })
    talk(id).born = born
  }
  /** T3 的工作会话，桥接器正在替它发送。返回的两个函数分别放掉两种观察。 */
  const t3 = (id: string) => {
    talk(id)
    const unmark = access.observeDispatch!(id, () => {}, { subscriptionOnly: true }), unwatch = access.observeWait!(id, () => {})
    return { unmark, unwatch }
  }

  // ---------------------------------------------------------------- 看结果
  const project = (who: string) => access.project!(who)
  const waiting = (who: string) => project(who).waiting
  const inFlight = () => (project(PANEL).accounts ?? []).reduce((n, a) => n + a.inFlight, 0)
  const panel = (who: string) => rpc({ kind: 'read' }, who)
  const paid = (who?: string) => posts.filter(p => p.paid && (who === undefined || p.who === who)).length
  /** `P→go@75` 一笔一项，秒数四舍五入；付费的带「付费」。 */
  const log = (who?: string) => posts.filter(p => who === undefined || p.who === who)
    .map(p => `${p.who}→${p.line}@${Math.round(p.ms / SEC)}${p.paid ? ' 付费' : ''}`)
  /** 从现在起时钟由外面推：台子里的动作都不再自己走时间。返回的函数推到第 `until` 毫秒，一个定时器一个定时器地走，
   * 中间让真的回调跑完（比逐毫秒推快几十倍，长时间的模拟用它）。真的过了 `realMs` 还没推完就报错，不干等。 */
  const drive = (realMs = 60_000) => {
    driven = true
    const began = process.hrtime.bigint()
    let steps = 0
    const each = () => {
      if (++steps % 100 === 0 && Number(process.hrtime.bigint() - began) / 1e6 > realMs)
        throw Error(`真的过了 ${realMs / SEC} 秒，模拟才走到 ${Math.round(now() / SEC)} 秒：走了 ${steps} 个定时器，还挂着 ${vi.getTimerCount()} 个，发出 ${posts.length} 笔，请求 ${jobs.length} 次`)
    }
    return async (until: number) => { await walk(() => false, Math.max(0, until - now()), { each }) }
  }
  const undrive = () => { driven = false }
  /** 从现在起重新记账，时间也从零算。 */
  const zero = () => { base = Date.now() - T0; posts.length = 0; admitted.length = 0; reads.length = 0 }
  /** 收场，也是每道题的第四项：全部停止，位子全空出来，再走 7 小时，一笔都不许多，占用和排队归零。返回多出来的东西，应为空。 */
  const afterStop = async (): Promise<string[]> => {
    const running = jobs.filter(j => j.running)
    for (const j of running) void j.stop()
    await pass()
    const before = posts.length, passed = admitted.length
    for (const p of posts) if (p.open) await p.ok()
    for (let i = 0; i < 7; i++) await pass(HOUR)
    const extra = posts.slice(before).map(p => `停止后又发 ${p.who}→${p.line}`)
    if (admitted.length !== passed) extra.push('停止后又放行')
    if (inFlight()) extra.push(`占用没归零：${inFlight()}`)
    for (const id of sessions.keys()) if (waiting(id)) extra.push(`${id} 还在排队`)
    for (const j of running) if (j.running) extra.push(`${j.who} 停不下来`)
    return extra
  }
  const unload = async () => { for (const stop of cleanups.splice(0).reverse()) void stop(); await pass(3 * SEC) }
  /** 停用之后再启用（热重载就是紧接着启用）：同一个 DSH、同一个状态目录，旧的监听像真的一样都摘掉。 */
  const enable = async (next = plugin) => { listeners.clear(); access = load(plugin = next); await pass() }
  /** DSH 退出：没做完的请求全断开，进程里的东西都没了，只剩状态目录和对话记录。`crash`：来不及收拾，盘上停在这一刻。 */
  const quit = async (crash = false) => {
    const state = join(home, 'state'), kept = join(home, 'kept')
    if (crash) cpSync(state, kept, { recursive: true })
    for (const stop of cleanups.splice(0).reverse()) void stop()
    for (const j of jobs) if (j.running) void j.stop()
    listeners.clear()
    delete services[SUBSCRIPTIONS_SERVICE]
    for (const l of LINES) delete told[l]
    delete (globalThis as Record<symbol, unknown>)[Symbol.for('smart-flash/paid-steps/1')]
    if (crash) { rmSync(state, { recursive: true, force: true }); cpSync(kept, state, { recursive: true }); rmSync(kept, { recursive: true, force: true }) }
    await pass()
  }
  /** 再打开：对话都在，每个都是新开的（之前的事件不会重播）。`next` 是换成的版本。 */
  const boot = async (next = plugin) => {
    for (const [id, s] of sessions) sessions.set(id, { ...s, firstLiveSeq: seq + 1 })
    await enable(next)
  }
  /** 电脑睡了 `ms`：钟走了，程序一步没动。`late`：Windows 上睡着时到点的定时器一醒就全到，别的系统接着数剩下的时间。 */
  const nap = (ms: number, late: boolean) => {
    if (!late) { vi.setSystemTime(Date.now() + ms); return }
    const { clock } = globalThis.setTimeout as unknown as { clock: { now: number; timers: Record<string, { callAt: number; createdAt: number }> } }
    const wake = clock.now + ms
    // 同时到点的按创建时间排：记成原来该到的时刻，先后就不变。
    for (const t of Object.values(clock.timers)) if (t.callAt < wake) Object.assign(t, { createdAt: t.callAt, callAt: wake })
    clock.now = wake
  }
  /** 重启 DSH 或升级插件：卸载后重新加载，状态目录和各会话的对话记录都是原来那份，还在跑的请求断掉。 */
  const restart = async () => {
    await unload()
    delete services[SUBSCRIPTIONS_SERVICE]
    for (const [id, { header }] of sessions) session(id, header)
    await enable()
  }
  const close = async (keep = false) => {
    WAIT.seatMaxMs = seatMaxMs
    for (const release of held.splice(0)) release()
    vi.useRealTimers()
    for (const stop of cleanups.splice(0).reverse()) await stop()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    // 运行日志的文件可能还在关：Windows 上立刻删会偶尔报“目录不空”。
    if (!keep) rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
  }
  await pass()
  return {
    home, now, pass, posts, admitted, jobs, reads, told, wire, readings, ctx, services,
    /** 压着的额度读数现在返回。 */
    answerReads: async () => { for (const r of Object.values(readings)) r.hold = false; for (const go of held.splice(0)) go(); await pass() },
    say, next, auto, redo, aux, last, pick, hold, settle, failAndLeave, compact, release, child, session, t3,
    edit, switchOfficial, rpc, drive, undrive, ask, message, talk, signedIn, project, waiting, inFlight, panel, paid, log, zero, afterStop, unload, enable, restart, close,
    quit, boot, nap, resume, goal, event, use, tick,
    /** 现在装着的是不是日用版那份。 */
    onOld: () => plugin === OLD,
    get access() { return access },
    /** DSH 的模型菜单问的就是它。 */
    get adapter() { return adapter },
    providers,
  }
}
export type World = Awaited<ReturnType<typeof world>>

/** 只给随机题统计覆盖率用：0.4.29 里每次取位实际带了哪些输入。重写改了参数名，就只改这张对照表。 */
export function watchInputs() {
  const seen: Record<string, number> = { 取位次数: 0 }
  const real = Lines.prototype.acquire
  const spy = vi.spyOn(Lines.prototype, 'acquire').mockImplementation(function (this: Lines, ...args: Parameters<typeof real>) {
    const [, , prefer, purpose, o] = args
    const has: Record<string, boolean> = {
      主对话: o?.primary === true, 等位截止: o?.until !== undefined,
      未完成一轮的原线路: prefer !== undefined, 躲开刚失败的线: !!o?.avoidEndpoints?.length, 明确拒绝过的线: !!o?.excludeEndpoints?.length,
      历史里的原账号: o?.answered !== undefined, 压缩后第一笔: o?.afterCheckpoint === true, T3发送中: o?.sending === true,
      只许订阅: o?.subscriptionOnly === true, 已付过的重做: o?.noQuotaWait === true, 没人盯着: o?.unattended === true, 辅助请求: purpose !== undefined,
    }
    seen.取位次数!++
    for (const [name, on] of Object.entries(has)) seen[name] = (seen[name] ?? 0) + +on
    return real.apply(this, args)
  })
  return { seen, stop: () => spy.mockRestore() }
}
