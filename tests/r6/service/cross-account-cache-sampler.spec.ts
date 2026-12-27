/** 0.6.0 · 被动跨号缓存取样器：同一个会话换了账号，运行记录在那一行多写五个数，别的什么都不做。
 *
 *   prevEp 上一次答完的账号　prevIn 上一次的输入量　prevGapS 隔了几秒　sameRoute 同一家（1）还是换了家（0）
 *   stripped 发出前有几条旧回答被去掉了别家的私有思考状态（0 = 原样带过去，缓存有机会接上）
 *
 * 走的是真路：DSH 的 LlmRuntime 和 pi-ai、send.ts、send-gate.ts、history.ts、run-log.ts，最后一组再走一遍整个插件。
 * 时钟是假的，网络和日志盘都在内存里。文件后半是 F2 同一批改动的守门题（付费、丢块、暂停保温、脱敏）。 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  BlockAssembler, createAssistantMessage, createUserMessage, type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, createChannelRegistry } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease, type LiveRouting } from '../../../subscription/contracts.ts'
import { safeFailure } from '../../../subscription/failures.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines, type Seat, type Target } from '../../../subscription/lines.ts'
import { CallScope, createLive, type LiveAdapterHooks } from '../../../subscription/live-state.ts'
import { hasSharedAccountCache } from '../../../subscription/profiles/builtin.ts'
import { LOG_DIR, createRunLog, sessionTag, type RunLogFs } from '../../../subscription/run-log.ts'
import { notTaken, sendOnce } from '../../../subscription/send.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { GO_MODEL, OLLAMA_MODEL, hostFixture, textReply } from './host-fixture.ts'

const T0 = Date.UTC(2026, 11, 23, 20, 0, 0)
beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
})
const closers: (() => unknown)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ------------------------------------------------------------------ 台子

const GO_URL = 'https://opencode.ai/inference/go/openai/v1', OLLAMA_URL = 'https://ollama.com/v1', CMD_URL = 'https://api.commandcode.ai/provider/v1'
const chat = (baseURL: string, model: string, key: string) =>
  ({ api: 'openai-completions', baseURL, apiKeyEnv: key, models: [{ id: model, contextWindow: 200_000, maxTokens: 65_536 }] })
/** 账号名 → DSH 里的供应商。两个 Command Code 是同一个地址、两把钥匙。 */
const PROVIDERS: Record<string, ReturnType<typeof chat>> = {
  'opencode-go': chat(GO_URL, GO_MODEL, 'F2_GO_1'), 'opencode-go-2': chat(GO_URL, GO_MODEL, 'F2_GO_2'),
  'ollama-cloud': chat(OLLAMA_URL, OLLAMA_MODEL, 'F2_OL_1'), 'ollama-cloud-2': chat(OLLAMA_URL, OLLAMA_MODEL, 'F2_OL_2'),
  'command-code': chat(CMD_URL, 'deepseek/deepseek-v4.1-flash', 'F2_CMD_1'), 'command-code-2': chat(CMD_URL, 'deepseek/deepseek-v4.1-flash', 'F2_CMD_2'),
}
const EP: Record<string, string> = {
  'go-1': 'opencode-go', 'go-2': 'opencode-go-2', 'ol-1': 'ollama-cloud', 'ol-2': 'ollama-cloud-2', 'cmd-1': 'command-code', 'cmd-2': 'command-code-2',
}
const SECRET = { prompt: 'SAMPLER-PROMPT-MARKER', thought: 'SAMPLER-THOUGHT-MARKER', answer: 'SAMPLER-ANSWER-MARKER', key: 'offline-placeholder' }

type Wire = { url: string; auth: string; messages: Record<string, unknown>[] }
type Reply = (call: Wire, index: number, model: string) => Response
/** 想了一段再答；输入量每次多一千，好认是哪一次的。 */
const thinks: Reply = (_call, i, model) => sse(model, [
  { delta: { role: 'assistant', reasoning_content: SECRET.thought } }, { delta: { content: SECRET.answer } }, { delta: {}, finish: 'stop' },
], { prompt_tokens: (i + 1) * 1_000, completion_tokens: 40, total_tokens: (i + 1) * 1_000 + 40, prompt_tokens_details: { cached_tokens: i * 900 } })
function sse(model: string, frames: { delta: object; finish?: string }[], usage?: object): Response {
  return new Response(`${frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: 'f2', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...i === frames.length - 1 && usage ? { usage } : {},
  })}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
}
const refuse = (code: number) => Response.json({ error: { message: 'too many requests' } }, { status: code })

type Row = Record<string, unknown>
const SAMPLE = ['prevEp', 'prevIn', 'prevGapS', 'sameRoute', 'stripped'] as const
const sampleOf = (row: Row | undefined): Row => Object.fromEntries(SAMPLE.flatMap(k => row && k in row ? [[k, row[k]]] : []))

async function open(reply: Reply = thinks) {
  const wire: Wire[] = [], strays: string[] = [], files = new Map<string, string>(), plan: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method !== 'POST' || ![GO_URL, OLLAMA_URL, CMD_URL].some(u => req.url === `${u}/chat/completions`)) {
      strays.push(`${req.method} ${req.url}`)
      throw Error('offline')
    }
    const body = await req.json() as { model: string; messages: Wire['messages'] }
    wire.push({ url: req.url, auth: req.headers.get('authorization') ?? '', messages: body.messages })
    return reply(wire.at(-1)!, wire.length - 1, body.model)
  })
  const fs: RunLogFs = {
    mkdir: async () => {}, readdir: async () => [...files.keys()], size: async f => Buffer.byteLength(files.get(basename(f)) ?? ''),
    unlink: async f => { files.delete(basename(f)) }, append: async (f, data) => { files.set(basename(f), (files.get(basename(f)) ?? '') + data) },
  }
  const log = createRunLog({ dir: 'in-memory', version: '0.6.0', fs })
  const registry = createChannelRegistry(() => PROVIDERS as never, () => [])
  // 和 index.ts 接记录的接法一样：要到席位、放行、答完，各记一笔；走哪个账号由题目点名。
  const routes: LiveRouting = {
    async acquire(session, _signal, _required, purpose, opts) {
      const trace = log.request({ session, who: 'user', aux: purpose !== undefined, hops: opts?.avoidEndpoints?.length ?? 0 })
      const endpointId = plan.shift()
      if (endpointId === undefined) throw Error('题目没点名账号')
      const provider = EP[endpointId]!, profile = PROVIDERS[provider]!
      const lease: LiveLease = {
        endpointId, provider, model: profile.models[0]!.id, baseURL: profile.baseURL, billing: 'subscription',
        route: registry.matchProvider(provider, profile as never)!.id,
        canReplayFrom: origin => hasSharedAccountCache(lease.route) && origin.route === lease.route
          && EP[origin.endpointId] === origin.provider && origin.model === lease.model
          && PROVIDERS[origin.provider]?.baseURL === lease.baseURL,
        admit: () => { trace.admitted(true); return true }, finish: r => { trace.finished(r) },
      }
      trace.leased(lease)
      return lease
    },
  }
  const ctx = new Context()
  closers.push(() => ctx.fiber.dispose(), () => log.dispose())
  ctx.provide('credentials', { resolve: async (ref: string) => ({ value: `${SECRET.key}-${ref}` }) } as never)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: PROVIDERS as never })
  await ctx.plugin({ name: 'f2-sampler', inject: ['llm'], apply: (scoped: Context) => installLiveAdapter(scoped, routes, registry) })

  const talks = new Map<string, RequestMessage[]>()
  /** 说一句，按点名的账号走（多个 = 前面的被拒就轮到下一个），答完接进这个会话的历史。`leave`：看到第一个字就走。 */
  async function say(session: string, eps: string | string[], o: { purpose?: string; leave?: boolean } = {}) {
    plan.push(...[eps].flat())
    const ask = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `${SECRET.prompt} ${wire.length}` }] })
    const messages = [...talks.get(session) ?? [], ask], parts = new BlockAssembler()
    let end: StreamChunk | undefined
    const request = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(session), messages, ...o.purpose ? { purpose: o.purpose } : {} }
    for await (const chunk of ctx.llm.stream(request as GenerateOptions)) {
      parts.push(chunk)
      end = chunk
      if (o.leave && chunk.type.endsWith('-delta')) break
    }
    const replayState = end?.type === 'finish' ? end.replayState : undefined
    if (replayState !== undefined && !o.purpose) {
      talks.set(session, [...messages, createAssistantMessage({ content: parts.blocks(), source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState } as never })])
    }
    plan.length = 0
    return end
  }
  const text = async () => { await log.flush(); return [...files.values()].join('') }
  const rows = async (session?: string): Promise<Row[]> => (await text()).split('\n').filter(Boolean).map(l => JSON.parse(l) as Row)
    .filter(r => r.k === 'req' && (session === undefined || r.s === sessionTag(session)))
  return { wire, strays, say, rows, text }
}
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1_000)

// ------------------------------------------------------------------ 取样器

describe('换了账号：记下上一次是谁、多大、隔多久、同不同家、思考状态带没带过去', () => {
  it.each([
    ['两个 Command Code', 'cmd-1', 'cmd-2', 1, 1],
    ['两个 Ollama', 'ol-1', 'ol-2', 1, 1],
    ['两个 Go（两号共用缓存，思考状态原样带过去）', 'go-1', 'go-2', 1, 0],
    ['Go 换到 Ollama', 'go-1', 'ol-1', 0, 1],
    ['Ollama 换到 Command Code', 'ol-1', 'cmd-1', 0, 1],
    ['Command Code 换到 Go', 'cmd-1', 'go-1', 0, 1],
  ] as const)('%s', async (_name, from, to, sameRoute, stripped) => {
    const h = await open()
    await h.say('talk', from)
    await pass(300)
    await h.say('talk', to)
    const [first, second, ...more] = await h.rows()
    expect(more).toEqual([])
    expect(first).toMatchObject({ ep: from, res: 'ok', in: 1_000 })
    expect(sampleOf(first), '第一句没有“上一次”').toEqual({})
    expect(second).toMatchObject({ ep: to, res: 'ok', in: 2_000, cr: 900 })
    expect(sampleOf(second)).toEqual({ prevEp: from, prevIn: 1_000, prevGapS: 300, sameRoute, stripped })
    // 记录说的和真正发出去的对得上：没剥就还带着那段思考，剥了就没有。
    const sent = h.wire[1]!.messages.find(m => m.role === 'assistant')!
    expect(sent.reasoning_content === SECRET.thought).toBe(stripped === 0)
    expect(h.wire[0]!.auth, '真的是两把钥匙').not.toBe(h.wire[1]!.auth)
    // 只搭车记账：两句话就是两个请求，没有第三个。
    expect(h.wire).toHaveLength(2)
    expect(h.strays).toEqual([])
  })

  it('记录里没有聊天内容、会话名、钥匙和网址，也不会悄悄多出别的字段', async () => {
    const h = await open()
    await h.say('private-session-name', 'go-1')
    await h.say('private-session-name', 'cmd-1')
    await h.say('private-session-name', 'cmd-2')
    const text = await h.text()
    for (const leak of [...Object.values(SECRET), 'private-session-name', 'https:', 'opencode.ai', 'commandcode.ai', 'F2_CMD', 'Bearer', 'reasoning_content', 'replayState']) {
      expect(text).not.toContain(leak)
    }
    const known = new Set(['t', 'k', 's', 'who', 'route', 'ep', 'waitMs', 'res', 'ttftMs', 'totalMs', 'in', 'out', 'cr', ...SAMPLE])
    const rows = await h.rows()
    expect(rows).toHaveLength(3)
    for (const row of rows) expect(Object.keys(row).filter(k => !known.has(k))).toEqual([])
    for (const row of rows.slice(1)) for (const k of SAMPLE.slice(1)) expect(row[k], k).toEqual(expect.any(Number))
  })
})

describe('“上一次”认的是谁', () => {
  it('没换号不写；换号时比的是最近答完的那一句，不是第一句', async () => {
    const h = await open()
    await h.say('talk', 'cmd-1')
    await pass(60)
    await h.say('talk', 'cmd-1')
    await pass(45)
    await h.say('talk', 'cmd-2')
    const rows = await h.rows()
    expect(sampleOf(rows[1])).toEqual({})
    expect(sampleOf(rows[2])).toEqual({ prevEp: 'cmd-1', prevIn: 2_000, prevGapS: 45, sameRoute: 1, stripped: 2 })
  })

  it('换过一圈再回到共用缓存的另一个 Go：只有 Ollama 写的那条算被剥', async () => {
    const h = await open()
    for (const ep of ['go-1', 'ol-1', 'go-2']) { await h.say('talk', ep); await pass(10) }
    expect((await h.rows()).map(sampleOf)).toEqual([
      {}, { prevEp: 'go-1', prevIn: 1_000, prevGapS: 10, sameRoute: 0, stripped: 1 },
      { prevEp: 'ol-1', prevIn: 2_000, prevGapS: 10, sameRoute: 0, stripped: 1 },
    ])
  })

  it('同一句里被拒后换号：被拒的那笔不写，答完的那笔写，也不会为取样多发', async () => {
    const h = await open((call, i, model) => i === 1 ? refuse(429) : thinks(call, i, model))
    await h.say('talk', 'cmd-1')
    await pass(20)
    await h.say('talk', ['cmd-1', 'cmd-2'])
    await pass(61)
    const rows = await h.rows()
    expect(rows.filter(r => r.res === 'fail').map(sampleOf)).toEqual([{}])
    expect(sampleOf(rows.find(r => r.ep === 'cmd-2'))).toEqual({ prevEp: 'cmd-1', prevIn: 1_000, prevGapS: 20, sameRoute: 1, stripped: 1 })
    expect(h.wire).toHaveLength(3)
  })

  it('起标题和答到一半被停的都不算“上一次”', async () => {
    const h = await open()
    await h.say('talk', 'cmd-1')
    await h.say('talk', 'ol-1', { purpose: 'session-title' })
    await h.say('talk', 'go-1', { leave: true })
    await pass(30)
    await h.say('talk', 'cmd-2')
    const rows = await h.rows()
    expect(rows.map(r => r.res)).toEqual(['ok', 'ok', 'cancel', 'ok'])
    expect(rows.slice(1, 3).map(sampleOf), '它们自己那一行也不写').toEqual([{}, {}])
    expect(sampleOf(rows[3])).toEqual({ prevEp: 'cmd-1', prevIn: 1_000, prevGapS: 30, sameRoute: 1, stripped: 1 })
  })

  it('两个会话穿插着说，各比各的', async () => {
    const h = await open()
    await h.say('a', 'go-1')
    await h.say('b', 'ol-1')
    await pass(5)
    await h.say('a', 'go-2')
    await h.say('b', 'ol-1')
    expect((await h.rows('a')).map(sampleOf)).toEqual([{}, { prevEp: 'go-1', prevIn: 1_000, prevGapS: 5, sameRoute: 1, stripped: 0 }])
    expect((await h.rows('b')).map(sampleOf)).toEqual([{}, {}])
  })
})

it('整个插件走一遍：会话从 Go 改选 Ollama，日志文件里那一行带着取样，对话请求只有两笔', async () => {
  const host = await hostFixture(({ body }) => textReply(body.model, SECRET.answer))
  closers.push(() => host.close())
  const plugin = await host.ctx.plugin(Flash), sid = 'sampler-plugin-session'
  await host.create(sid)
  const service = host.ctx.get('smartFlashSubscriptions')!
  let history: RequestMessage[] = []
  for (const route of ['go', 'ollama']) {
    service.pick(sid, route)
    const messages = [...history, createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: SECRET.prompt }] })]
    const parts = new BlockAssembler()
    let end: StreamChunk | undefined
    for await (const chunk of host.ctx.llm.stream({ provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(sid), messages } as GenerateOptions)) { parts.push(chunk); end = chunk }
    expect(end).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    const replayState = end?.type === 'finish' ? end.replayState : undefined
    history = [...messages, createAssistantMessage({ content: parts.blocks(), source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, replayState } as never })]
    await pass(90)
  }
  await plugin.dispose()
  const dir = join(host.home, 'state', 'smart-flash-subscriptions', LOG_DIR)
  expect(existsSync(dir)).toBe(true)
  const text = readdirSync(dir).map(n => readFileSync(join(dir, n), 'utf8')).join('')
  const rows = text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Row).filter(r => r.k === 'req')
  expect(rows.map(r => r.route)).toEqual(['go', 'ollama'])
  expect(sampleOf(rows[0])).toEqual({})
  expect(sampleOf(rows[1])).toEqual({ prevEp: rows[0]!.ep, prevIn: 12, prevGapS: 90, sameRoute: 0, stripped: 1 })
  expect(host.requests).toHaveLength(2)
  for (const leak of [SECRET.prompt, SECRET.answer, sid]) expect(text).not.toContain(leak)
})

// ------------------------------------------------------------------ F2 守门题：send.ts

type Script = (signal: AbortSignal) => AsyncIterable<StreamChunk>
const usage = { type: 'usage', usage: { inputTokens: 40, outputTokens: 0 } } as StreamChunk
const word = { type: 'text-delta', index: 0, text: 'first' } as StreamChunk
const done = { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
const down = { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: '503: overloaded' } } } as StreamChunk
const never: Script = async function* (signal) { await new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) }
const script = (...chunks: StreamChunk[]): Script => async function* () { yield* chunks }
const SUB = { endpointId: 'go-1', route: 'go', provider: 'opencode-go', model: GO_MODEL, baseURL: GO_URL, billing: 'subscription' } as const
const PAID = { endpointId: 'ds-1', route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1', billing: 'payg', paidApproved: true } as const

/** send.ts 的一次发送，别的都是替身。`paused` 照 index.ts：开始时停下保温，席位还回去时恢复。 */
function one(stream: Script, o: { lease?: typeof SUB | typeof PAID; admit?: boolean; prepare?: () => never; hooks?: LiveAdapterHooks; silence?: boolean; stop?: AbortSignal } = {}) {
  const paused = new Set<string>(), events: string[] = []
  const lease: LiveLease = {
    ...o.lease ?? SUB, admit: () => o.admit !== false,
    finish: r => { events.push(`finish:${r.state}`); paused.delete('talk') },
  }
  const llm = {
    prepareCall: async (config: object) => {
      o.prepare?.()
      return {
        config, adapterDefaults: {}, context: { contextWindow: 1_000_000 }, inputModalities: ['text'],
        stream: (request: GenerateOptions) => {
          const attempt = live.context.getStore()!
          if (!attempt.lease.admit()) attempt.gate = { code: 'SMART_FLASH_LIVE_NOT_ADMITTED', message: 'withdrawn' }
          else Object.assign(attempt, { approved: true, sentAt: performance.now() })
          return attempt.approved ? stream(request.signal!) : script({ type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN', message: 'withdrawn' } } } as StreamChunk)(request.signal!)
        },
      }
    },
  }
  const live = createLive({ llm, get: () => undefined, logger: { warn() {} } } as never, DEFAULT_REGISTRY, {
    ...o.hooks, onRequestStart: id => { events.push('start'); paused.add(id) }, onRequestSuccess: () => { events.push(`success${paused.size ? ' while paused' : ''}`) },
  })
  const gate = { gateFailure: (a: { gate?: object }) => a.gate, gateStopped: () => false, gateFinish: () => down } as never
  const outer = { provider: LIVE_PROVIDER, model: LIVE_MODEL, messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })] } as unknown as GenerateOptions
  const run = sendOnce(live, gate, new CallScope(o.stop ?? new AbortController().signal), outer, { maxTokens: 1_000 }, lease, 'talk',
    { key: 'step', ...o.silence ? { silence: { since: Date.now(), by: Date.now() + 12_000 } } : {} })
  const read = async () => {
    const seen: StreamChunk[] = []
    for (let step = await run.next(); ; step = await run.next()) { if (step.done) return { seen, deferred: step.value }; seen.push(step.value) }
  }
  return { run, read, paused, events }
}

describe('发送：每条路都还席位、不丢字、不重复扣钱', () => {
  const stopped = new AbortController()
  stopped.abort(Error('stopped'))
  it.each([
    ['答完', script(word, usage, done), {}, 'ok'],
    ['被拒（503）', script(down), {}, 'refused'],
    ['字出来以后断', async function* () { yield word; throw Error('ECONNRESET') } as Script, {}, 'unknown'],
    ['没有结尾就结束', script(word), {}, 'unknown'],
    ['准备时出错', never, { prepare: () => { throw Error('no such provider') } }, 'unsent'],
    ['还没发就停了', never, { stop: stopped.signal }, 'unsent'],
    ['最后一关不放行', never, { admit: false }, 'unsent'],
    ['一直不回答', never, { hooks: { firstTokenTimeoutMs: 5_000 } }, 'unknown'],
  ] as const)('%s：保温停一次、恢复一次', async (_name, stream, o, state) => {
    const s = one(stream, o), reading = s.read()
    await pass(6)
    await reading
    expect(s.events).toEqual(['start', `finish:${state}`, ...state === 'ok' ? ['success'] : []])
    expect(s.paused.size, '保温没有被永远停住').toBe(0)
  })
  it('读的人中途走了：也恢复', async () => {
    const s = one(async function* (signal) { yield word; yield* never(signal) })
    await s.run.next()
    await s.run.return(undefined)
    expect(s.events).toEqual(['start', 'finish:cancelled'])
    expect(s.paused.size).toBe(0)
  })

  it('第一个字和“等太久”撞在同一刻：字不丢', async () => {
    // 直接交块的来源：中间没有别的异步层替它拖时间。
    let reads = 0
    const late: Script = () => ({ [Symbol.asyncIterator]: () => ({
      next: () => new Promise(r => setTimeout(() => r({ done: false, value: reads++ ? done : word }), reads ? 0 : 8_000)),
    }) })
    const s = one(late, { silence: true, hooks: { reachable: async () => true } }), reading = s.read()
    await pass(0)
    // 一口气拨过 6 秒的看门狗和 8 秒的第一个字，中间不让别的代码插进来。
    vi.advanceTimersByTime(8_000)
    await pass(1)
    expect((await reading).seen.map(c => c.type)).toEqual(['text-delta', 'finish'])
  })

  it('官方报过用量以后才说 503：不当成“没接单”，付费记号留着；没报用量的 503 照旧能再去', async () => {
    const failureOf = async (...chunks: StreamChunk[]) => {
      const { deferred } = await one(script(...chunks), { lease: PAID }).read()
      if (deferred?.finish.reason.kind !== 'error') throw Error('没有交回失败')
      return deferred.finish.reason.failure
    }
    expect(notTaken(await failureOf(usage, down)), '可能已经扣了钱').toBe(false)
    expect(notTaken(await failureOf(down)), '确实没接').toBe(true)
  })
})

// ------------------------------------------------------------------ F2 守门题：lines.ts、failures.ts

describe('INV-04.3：T3 的会话在选路这一层也不付费', () => {
  function lines(official = 4) {
    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'g', route: 'go', label: 'Go', limit: 1 }, { id: 'd', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: official }],
      endpoints: [
        { id: 'go-1', label: 'Go', route: 'go', group: 'g', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'd', limit: official, enabled: true, paidApproved: true, providerRef: 'deepseek' },
      ],
    }
    const store = { read: () => structuredClone(plan), save: (p: EndpointPlan) => p } as unknown as EndpointStore
    const l = new Lines({ store, registry: DEFAULT_REGISTRY, target: ep => (ep.route === 'go' ? SUB : PAID) as unknown as Target })
    closers.push(() => l.dispose())
    const ask = (id: string, options = {}) => {
      const got: { seat?: Seat } = {}
      l.acquire(id, new AbortController().signal, undefined, undefined, options).then(seat => { got.seat = seat }, () => {})
      return got
    }
    return { l, ask }
  }

  it.each([['T3 的会话', 't3-work'], ['桥接标记过的普通会话', 'followed']])('%s：订阅占满时，传了旧的 sending 也只等订阅', async (_name, id) => {
    const { l, ask } = lines()
    l.requireSubscription(id)
    const holder = ask('owner')
    await pass(0)
    const t3 = ask(id, { background: true, sending: true }), both = ask(id, { sending: true, subscriptionOnly: true }), user = ask('owner-2')
    await pass(1)
    expect(user.seat?.route, '对照：官方开着，用户自己的会话能用').toBe(OFFICIAL_BALANCE_ROUTE)
    expect([t3.seat, both.seat]).toEqual([undefined, undefined])
    holder.seat!.finish({ state: 'ok' })
    await pass(1)
    expect((t3.seat ?? both.seat)?.route).toBe('go')
  })

  it('先拿到付费位子或先排着队，后来才被标记：都不再付费', async () => {
    const { l, ask } = lines(1)
    const holder = ask('owner')
    await pass(0)
    const taken = ask('followed')
    await pass(1)
    expect(taken.seat?.route).toBe(OFFICIAL_BALANCE_ROUTE)
    const queued = ask('followed-2')
    await pass(1)
    l.requireSubscription('followed')
    l.requireSubscription('followed-2')
    expect(taken.seat!.admit(), '没发出去的付费位子当场作废').toBe(false)
    taken.seat!.finish({ state: 'unsent' })
    await pass(1)
    expect(queued.seat, '官方空出来了也不去').toBe(undefined)
    holder.seat!.finish({ state: 'ok' })
    await pass(1)
    expect(queued.seat?.route).toBe('go')
  })
})

it('报错里按位置认密钥：纯字母、很短、装在数组里的也盖住，平常的话一个字不少', () => {
  const said = (message: string) => safeFailure({ code: 'SERVER', status: 500, message } as never).message
  const key = 'abcdefghijkl'
  for (const text of [
    `Authorization: Bearer ${key}`, `{"authorization":["Bearer ${key}"]}`, `["authorization","${key}"]`, `authorization: ${key}${key}`,
    `x-api-key: ${key}`, `{"x-api-key":["${key}"]}`, `["x-api-key","${key}"]`, `\\"x-api-key\\":[\\"${key}\\"]`,
    ...['key', 'api_key', 'access_token', 'client_secret', 'sig', 'X-Amz-Signature', 'auth', 'password'].map(n => `GET https://h.example/v1?a=1&${n}=${key}&page=2`),
    `https://h.example/v1?key=${key}`, `https://h.example/v1%3Fkey%3D${key}`,
  ]) expect(said(text), text).not.toContain(key)
  for (const text of ['password: field required', 'x-api-key header is missing', 'Authorization header required', 'token limit exceeded: 128000 tokens',
    'https://h.example/v1?page=2&model=deepseek-v4.1-flash&max_tokens=100', 'https://h.example/v1?key=public&page=2']) expect(said(text)).toContain(text)
})
