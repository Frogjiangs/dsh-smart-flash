/** 0.6.13 第一组：DSH 0.4 的新错误码和输出上限、官方余额的付费来源、报错里的密钥、没出字的线、缓存保温。
 * 全部离线：真实的发送关卡和步骤循环，上游、账号、密钥都是假的。 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createUserMessage, LlmError, type GenerateOptions, type PreparedAdapterCall, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate, officialProvider } from '../../../subscription/account-line.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease } from '../../../subscription/contracts.ts'
import { LIVE_CODES, safeFailure, tell } from '../../../subscription/failures.ts'
import { hideKeys } from '../../../subscription/hide-keys.ts'
import type { LiveAdapterHooks } from '../../../subscription/live-state.ts'
import { PAID_STEPS_FILE, openPaidStepsFile } from '../../../subscription/paid-steps.ts'
import { SessionWarmer, type WarmTarget } from '../../../subscription/session-warmer.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { FakeRouter, GO, text, type Plan } from '../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesText, wireCounter, type MessagesDoubleOptions, type WireCallRecord,
} from '../official-balance/messages-double.ts'
import { MIN, SEC, world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined; vi.useRealTimers() })

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`, GO_WIRE = `${GO.baseURL}/chat/completions`, GO_REF = 'TEST_ONLY_T1_GO'
const NO_MORE = new Error('TEST_ONLY no more leases')
const official = (endpointId = 'official-1') => ({
  route: 'deepseek-api' as const, endpointId, provider: ACCOUNT_PROVIDER, model: ACCOUNT_MODEL, baseURL: ACCOUNT_URL,
  billing: 'payg' as const, paidApproved: true as const,
})
const thenGo: Plan = (_call, index) => index === 0 ? official() : { route: 'go' }
const alone: Plan = (_call, index) => index === 0 ? official() : NO_MORE
const prompt = (value: string): RequestMessage => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] })
const said = (chunks: readonly StreamChunk[]) => chunks.flatMap(c => c.type === 'text-delta' ? [c.text] : []).join('')
const failure = (chunks: readonly StreamChunk[]) => {
  const last = chunks.at(-1)
  return last?.type === 'finish' && (last.reason.kind === 'error' || last.reason.kind === 'aborted') ? last.reason.failure : undefined
}
/** 用户读到的话要守的规矩，同 not-sent.spec.ts 的 plain()。 */
function plain(message: string): void {
  const [ours, ...quoted] = message.split(/服务商原文：|技术细节：/)
  expect(quoted.length, message).toBeLessThanOrEqual(1)
  expect(ours, message).toMatch(/^(?:[\p{Script=Han}\d]|DeepSeek 官方)/u)
  expect(ours!.split('。').filter(Boolean).length, `最多两句：${message}`).toBeLessThanOrEqual(2)
  expect(ours, message).toMatch(/。$/)
  expect(quoted.join(''), message).not.toMatch(/\p{Script=Han}/u)
  expect(ours!.replace(/DSH|API 密钥|DeepSeek|OpenCode Go|Ollama Cloud|\/compact/g, ''), message).not.toMatch(/[A-Za-z]{2,}/)
  expect(ours, message).not.toMatch(/上游|宿主|路由|席位|额度组|都在歇|掐断/)
}

/** DSH 的 LlmRuntime、pi-ai 和本插件的发送层，路由器照 `plan` 给席位。 */
async function host(o: {
  plan: Plan; reply?: (call: WireCallRecord, index: number) => Response; hooks?: Partial<LiveAdapterHooks>
  double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'>; make?: (options: MessagesDoubleOptions) => MessagesDouble
}) {
  const home = await mkdtemp(join(tmpdir(), 't1-safety-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', { resolve: async (name: string) => name === GO_REF ? { value: 'TEST_ONLY_placeholder' } : undefined })
  const wire = wireCounter({ reply: o.reply, allow: { [GO_WIRE]: (call: WireCallRecord) => text(String(call.body['model']), 'FROM-GO') } })
  wire.install()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: { [GO.provider]: { apiKeyEnv: GO_REF, models: [{ id: GO.model }] } } })
  await ctx.plugin(FakeExtensionRegistry)
  const router = new FakeRouter(o.plan), options = { ctx, ...o.double }
  ctx.llm.registerAdapter([ACCOUNT_PROVIDER], o.make?.(options) ?? new MessagesDouble(options))
  await ctx.plugin({
    name: 't1-live-adapter', inject: ['llm'],
    apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, { messagesGate: new MessagesGate(), ...o.hooks }),
  })
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
  return {
    ctx, router, wire, sent: () => wire.fetches.filter(url => url === MESSAGES_URL).length,
    ended: () => router.finished.map(f => [f.route, f.result.state, f.result.reason]),
    run: async (extra: Partial<GenerateOptions> = {}) => {
      const chunks: StreamChunk[] = []
      for await (const chunk of ctx.llm.stream({
        provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('t1-session'), messages: [prompt('TEST_ONLY question')], ...extra,
      } as GenerateOptions)) chunks.push(chunk)
      return chunks
    },
    close: async () => {
      try { await ctx.fiber.dispose() } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }) }
    },
  }
}
async function using<T>(options: Parameters<typeof host>[0], work: (h: Awaited<ReturnType<typeof host>>) => Promise<T>): Promise<T> {
  const h = await host(options)
  try { return await work(h) } finally { await h.close() }
}

/** DSH 0.4 的 DeepSeek 适配器：先照常回答，`keep` 留下哪些块，到结尾时抛出没有状态码的错误（translate.ts、account index.ts）。 */
class ThrowsAtEnd extends MessagesDouble {
  readonly #error: () => LlmError
  readonly #keep: (chunk: StreamChunk) => boolean
  constructor(options: MessagesDoubleOptions, error: () => LlmError, keep: (chunk: StreamChunk) => boolean) { super(options); this.#error = error; this.#keep = keep }
  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    for await (const chunk of super.stream(options)) {
      if (chunk.type === 'finish') throw this.#error()
      if (this.#keep(chunk)) yield chunk
    }
  }
}
/** DSH 0.4 的 listed-catalog.ts：账号的模型列表不让这个版本用它，prepareCall 就抛错，什么都没发。 */
class RefusesModel extends MessagesDouble {
  readonly #error: () => LlmError
  readonly #before?: () => void
  constructor(options: MessagesDoubleOptions, error: () => LlmError, before?: () => void) { super(options); this.#error = error; this.#before = before }
  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    await super.prepareCall(provider, model, signal)
    this.#before?.()
    throw this.#error()
  }
}

const REFUSED_TEXT = 'DeepSeek refused to answer under its content safety review: blocked images'
const contentRefused = () => new LlmError(REFUSED_TEXT, 'CONTENT_REFUSED')
const SIGNED_OUT_TEXT = 'The DeepSeek account signed out before this request finished. Sign in to DeepSeek to use the account provider.'
const signedOut = () => new LlmError(SIGNED_OUT_TEXT, 'ACCOUNT_SIGN_IN_REQUIRED')
const upgrade = () => new LlmError('DeepSeek model "deepseek-flash" requires DeepSeek Harness 0.5.0 or later; current version is 0.4.0', 'CLIENT_UPGRADE_REQUIRED')
const unsupported = () => new LlmError('DeepSeek model "deepseek-flash" is not supported by DeepSeek Harness; current version is 0.4.0', 'MODEL_UNSUPPORTED')
const unknownModel = () => new LlmError('DeepSeek model "deepseek-flash" is not in the account model list', 'UNKNOWN_MODEL')

describe('1 · DSH 0.4 把输出上限调小：放行；只要不比批准的大', () => {
  it('调小到 32000：照发一次', () => using({ plan: () => official(), double: { mutateBody: body => { body['max_tokens'] = 32_000 } } }, async h => {
    expect(said(await h.run())).toBe('double answer')
    expect(h.sent()).toBe(1)
    expect(h.wire.messages[0]!.body['max_tokens']).toBe(32_000)
  }))
  it.each([999_999, 65_537, 0, -1, 12.5, Number.NaN, '32000', undefined])('%s：一笔都不发', value => using({
    plan: alone, double: { mutateBody: body => { if (value === undefined) delete body['max_tokens']; else body['max_tokens'] = value } },
  }, async h => {
    expect(failure(await h.run())?.code).toBe(LIVE_CODES.CAPABILITY)
    expect(h.wire.fetches).toEqual([])
  }))
})

describe('2 · 他同意用登录账号付费，之后加的 API 密钥不接着扣', () => {
  it('锁在登录账号上：登录着就用它，退出了就谁也不用', () => {
    const rows = { deepseek: {}, 'my-deepseek': {} }
    for (const ref of [undefined, 'deepseek', 'deepseek-official', 'my-deepseek', ACCOUNT_PROVIDER]) {
      expect(officialProvider(ref, rows, true, ACCOUNT_PROVIDER), String(ref)).toBe(ACCOUNT_PROVIDER)
      expect(officialProvider(ref, rows, false, ACCOUNT_PROVIDER), String(ref)).toBeUndefined()
    }
  })
  it('没锁、或锁在密钥上：和以前一样', () => {
    expect(officialProvider('deepseek', { deepseek: {} }, true)).toBe('deepseek')
    expect(officialProvider('deepseek', { deepseek: {} }, true, 'deepseek')).toBe('deepseek')
    expect(officialProvider('deepseek', {}, true, 'deepseek')).toBeUndefined()
  })
  it('真实插件入口：打开时用的是登录账号，加了 deepseek 密钥以后还是它', async () => {
    w = await world({ lines: { pay: 1 }, login: true })
    const to: string[] = []
    w.wire.serve = (_post, req) => { to.push(req.provider); return undefined }
    await w.say('me')
    await w.last('me').ok()
    w.providers['deepseek'] = { apiKeyEnv: 'KEY_pay', api: 'openai-completions', baseURL: 'https://api.deepseek.com', models: [{ id: 'deepseek-flash', contextWindow: 1_000_000, maxTokens: 65_536 }] }
    w.ctx.emit('settings/document-updated', 'llm-pi-ai')
    await w.pass(SEC)
    await w.say('me')
    await w.last('me').ok()
    expect(to).toEqual([ACCOUNT_PROVIDER, ACCOUNT_PROVIDER])
  })
})

describe('3 · 单独一行配置里的密钥，也不能出现在报错里', () => {
  const OLD = 'fixture-go-work-99887766', NEW = 'fixture-go-next-55443322', DICT = 'fixture-go-base-11223344', OTHER = 'fixture-not-ours-66778899'
  /** 真实的 Cordis 事件；设置、密钥和供应商名单是假的。 */
  async function secrets() {
    const ctx = new Context(), row: { value: Record<string, unknown> } = { value: { apiKeyEnv: 'WORK' } }
    const directory = [
      { provider: 'opencode-go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'] },
      { provider: 'opencode-go', settingsNs: 'work-go-account', settingsPath: [] },
      { provider: 'someone-else', settingsNs: 'other-row', settingsPath: ['nested', 'profile'] },
    ]
    const reads = { settings: 0, keys: [] as string[] }, broken = { directory: false }
    ctx.provide('settings', { describe: () => {
      reads.settings++
      return [
        { ns: 'llm-pi-ai', value: { providers: { 'opencode-go': { apiKeyEnv: 'BASE' } } } },
        { ns: 'work-go-account', value: row.value },
        { ns: 'other-row', value: { nested: { profile: { apiKeyEnv: 'OTHER', baseURL: 'https://example.invalid/v1' } } } },
      ]
    } })
    ctx.provide('credentials', { resolve: async (ref: string) => { reads.keys.push(ref); return { value: { WORK: OLD, NEXT: NEW, BASE: DICT, OTHER }[ref] } } })
    ctx.provide('llm', { listConfigurableProviders: () => { if (broken.directory) throw Error('no directory'); return directory } })
    let hidden!: ReturnType<typeof hideKeys>, message = ''
    const mine = await ctx.plugin({ name: 't1-hide-keys', apply: (scoped: Context) => {
      hidden = hideKeys({ ctx: scoped, registry: DEFAULT_REGISTRY, hooks: undefined } as never, async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 500, message } } } as StreamChunk
      })
    } })
    const elsewhere = await ctx.plugin({ name: 't1-provider-row', apply: () => {} })
    return {
      ctx, row, reads, broken, mine,
      /** 只通知那一行自己，像 DSH 的 loader 一样；不加 global 的监听收不到。 */
      volatile: () => { ctx.emit(Object.assign(Object.create(elsewhere.ctx), { [Context.filter]: (owner: Context) => owner.fiber === elsewhere.ctx.fiber }), 'loader/volatile-update' as never, [['apiKeyEnv']] as never) },
      say: async (value: string) => {
        message = value
        const chunks: StreamChunk[] = []
        for await (const chunk of hidden.redacted({ sessionId: 's' } as unknown as GenerateOptions)) chunks.push(chunk)
        return failure(chunks)!.message
      },
    }
  }
  /** 整把、去掉头尾的、Base64 的。 */
  const echo = (key: string) => `rejected ${key} tail ${key.slice(-14)} base64 ${Buffer.from(key).toString('base64')} end`
  const leaks = (message: string, key: string) => Array.from({ length: key.length - 9 }, (_, i) => key.slice(i, i + 10)).filter(piece => message.includes(piece))

  it('单独一行的和被它盖过的那把都遮住；不是我们线路的密钥不去读；设置只读一次', async () => {
    const s = await secrets(), message = await s.say(`${echo(OLD)} ${echo(DICT)}`)
    expect([...leaks(message, OLD), ...leaks(message, DICT)]).toEqual([])
    expect(message).not.toContain(Buffer.from(OLD).toString('base64'))
    expect(message).toContain('rejected ***')
    expect([...s.reads.keys].sort()).toEqual(['BASE', 'WORK'])
    expect(s.reads.settings).toBe(1)
    await s.say(echo(OLD))
    expect(s.reads.settings, '记住的，不重读').toBe(1)
    await s.ctx.fiber.dispose()
  })
  it.each(['loader/volatile-update', 'llm/adapters-updated'] as const)('只来了 %s：新密钥马上也遮住', async event => {
    const s = await secrets()
    await s.say('first')
    s.row.value = { apiKeyEnv: 'NEXT' }
    if (event === 'loader/volatile-update') s.volatile()
    else s.ctx.emit(event as never)
    expect(leaks(await s.say(echo(NEW)), NEW)).toEqual([])
    await s.ctx.fiber.dispose()
  })
  it('供应商名单读不到：原来那把照样遮住', async () => {
    const s = await secrets()
    s.broken.directory = true
    expect(leaks(await s.say(echo(DICT)), DICT)).toEqual([])
    await s.ctx.fiber.dispose()
  })
})

describe('4 · 发送关卡说不行的线路，这一步不再撞它', () => {
  it('付费记录写不进磁盘、只有官方：试一次就说，不排几小时', async () => {
    w = await world({ lines: { pay: 1 } })
    mkdirSync(join(w.home, 'state', 'smart-flash-subscriptions', PAID_STEPS_FILE), { recursive: true })
    let tries = 0
    w.wire.beforeGate = () => { tries++ }
    const job = await w.say('me')
    await w.pass(10 * MIN)
    expect([job.end, job.code, tries, w.posts.length]).toEqual(['error', LIVE_CODES.UNVERIFIED, 1, 0])
    expect(job.endMs! - job.from).toBeLessThan(SEC)
    expect(await w.afterStop()).toEqual([])
  })
  it('有别的线路：照旧换过去', () => using({ plan: thenGo, double: { baseURL: 'https://evil.example/anthropic' } }, async h => {
    expect(said(await h.run())).toBe('FROM-GO')
    expect(h.sent()).toBe(0)
    expect(h.router.calls[1]!.options).toMatchObject({ excludeEndpoints: ['official-1'] })
  }))
  it('只是席位被收回：不算它的错，还能再找它', () => using({
    plan: (_call, index) => index === 0 ? { ...official(), admit: () => false } : official(),
  }, async h => {
    expect(said(await h.run())).toBe('double answer')
    expect(h.router.calls[1]!.options?.excludeEndpoints).toBeUndefined()
  }))
})

describe('5 · DSH 0.4 的新错误码', () => {
  it('内容审核没通过（先报了用量）：不当成断线，不重来，线路不歇', () => using({
    plan: thenGo, make: options => new ThrowsAtEnd(options, contentRefused, chunk => chunk.type === 'usage'),
  }, async h => {
    const fact = failure(await h.run())!
    expect(fact.code).toBe('CONTENT_REFUSED')
    expect(h.ended()).toEqual([['deepseek-api', 'refused', 'request']])
    expect(fact.message).toMatch(/内容审核/)
    expect(fact.message).toContain(`服务商原文：${REFUSED_TEXT}`)
    plain(fact.message)
  }))
  it('说到一半才没通过：也一样', () => using({
    plan: thenGo, make: options => new ThrowsAtEnd(options, contentRefused, chunk => chunk.type !== 'block-end'),
  }, async h => {
    const chunks = await h.run()
    expect(said(chunks)).toBe('double answer')
    expect(failure(chunks)!.code).toBe('CONTENT_REFUSED')
    expect(h.ended()).toEqual([['deepseek-api', 'refused', 'request']])
  }))
  it('服务商没说为什么：不贴一句空话', () => {
    const { message } = safeFailure({ code: 'CONTENT_REFUSED', message: 'DeepSeek refused to answer under its content safety review' })
    expect(message).not.toContain('服务商原文')
    plain(message)
  })
  it('回答到一半退出了登录：代码原样给 DSH，它才会弹登录；线路停在“登录已过期”', () => using({
    plan: thenGo, make: options => new ThrowsAtEnd(options, signedOut, () => true),
  }, async h => {
    const chunks = await h.run()
    expect(said(chunks)).toBe('double answer')
    expect(failure(chunks)!.code).toBe('ACCOUNT_SIGN_IN_REQUIRED')
    expect(failure(chunks)!.message).toMatch(/^DeepSeek 登录已过期，官方余额已暂停。/)
    expect(h.ended()).toEqual([['deepseek-api', 'refused', 'auth']])
  }))
  it('还没出字就退出了登录：交给别的线路答', () => using({
    plan: thenGo, make: options => new ThrowsAtEnd(options, signedOut, () => false),
  }, async h => {
    expect(said(await h.run())).toBe('FROM-GO')
    expect(h.ended()).toEqual([['deepseek-api', 'refused', 'auth'], ['go', 'ok', undefined]])
  }))
  it('真实线路：退出登录后官方那条停住，不是歇几秒再撞', async () => {
    w = await world({ lines: { pay: 1 }, login: true })
    const job = await w.say('me')
    await w.last('me').drop({ code: 'ACCOUNT_SIGN_IN_REQUIRED', message: SIGNED_OUT_TEXT })
    expect([job.end, job.code]).toEqual(['error', 'ACCOUNT_SIGN_IN_REQUIRED'])
    const row = (await w.panel('me')).endpoints.find(e => e.route === 'deepseek-api')!
    expect(row.reason).toMatch(/^登录已过期/)
    expect(w.posts.length).toBe(1)
    expect(await w.afterStop()).toEqual([])
  })
  it.each([
    ['CLIENT_UPGRADE_REQUIRED', upgrade, /更新 DSH/], ['MODEL_UNSUPPORTED', unsupported, /找不到模型/], ['UNKNOWN_MODEL', unknownModel, /找不到模型/],
  ] as const)('%s：一笔没发，停住这条，换别的答；没有别的就说清楚', async (code, error, words) => {
    await using({ plan: thenGo, make: options => new RefusesModel(options, error) }, async h => {
      expect(said(await h.run())).toBe('FROM-GO')
      expect(h.ended()).toEqual([['deepseek-api', 'refused', 'model'], ['go', 'ok', undefined]])
      expect(h.sent()).toBe(0)
      expect(h.router.calls[1]!.options).toMatchObject({ excludeEndpoints: ['official-1'] })
      expect(h.router.calls[1]!.options?.paidOnce, '没发出去，不算付过').toBeUndefined()
    })
    await using({ plan: alone, make: options => new RefusesModel(options, error) }, async h => {
      const fact = failure(await h.run())!
      expect(fact.code).toBe(code)
      expect(fact.message).toMatch(words)
      expect(fact.message).not.toMatch(/内部出错|重启 DSH|服务商原文/)
      plain(fact.message)
    })
  })
  it('别的准备错误照旧当场结束；停止时不换线路', async () => {
    await using({ plan: thenGo, make: options => new RefusesModel(options, () => new LlmError('odd', 'INVALID_PREPARED_CALL')) }, async h => {
      expect(failure(await h.run())!.code).toBe('INVALID_PREPARED_CALL')
      expect(h.ended()).toEqual([['deepseek-api', 'unsent', undefined]])
    })
    const stop = new AbortController()
    await using({ plan: thenGo, make: options => new RefusesModel(options, upgrade, () => stop.abort(new Error('TEST_ONLY stop'))) }, async h => {
      const chunks = await h.run({ signal: stop.signal })
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'aborted' } })
      expect(h.ended()).toEqual([['deepseek-api', 'unsent', undefined]])
    })
  })
})

describe('6 · 缓存保温', () => {
  const LONG = '这是一段很长的前文。'.repeat(500)
  it('保温那一笔写明 cache-warm：桥接器认得它是我们的，也认得走订阅', async () => {
    w = await world({ lines: { go: 1 } })
    const { access, message } = w, warm: unknown[] = []
    w.wire.serve = (post, req) => {
      if (post.warm) warm.push([req.purpose, access.owns(req.provider, req.model, String(req.sessionId), req.purpose), access.leaseBilling!(req.provider, req.model, String(req.sessionId), req.purpose)])
      return (async function* () {
        post.open = false
        yield { type: 'text-delta', index: 0, text: '答' } as StreamChunk
        yield { type: 'usage', usage: { inputTokens: 9_000, outputTokens: 1 } } as StreamChunk
        yield { type: 'finish', reason: { kind: 'stop' } } as StreamChunk
      })()
    }
    await w.ask('me', [{ ...message('user'), content: [{ type: 'text', text: LONG }] }])
    await w.pass(4 * MIN + SEC)
    expect(warm).toEqual([['cache-warm', true, 'subscription']])
  })

  const origin = { provider: GO.provider, model: GO.model, route: 'go', endpointId: 'go-9', replayEpoch: '1' }
  /** 一个登记在 go-1 上的会话；`lease` 改写每次保温拿到的席位。走 20 分钟。 */
  async function warmed(lease: Partial<LiveLease>, entry: Partial<WarmTarget> = {}) {
    vi.useFakeTimers()
    let asked = 0, sent = 0
    const ended: string[] = []
    const warmer = new SessionWarmer({
      registry: DEFAULT_REGISTRY, options: { minTokens: 0 },
      ctx: { llm: { prepareCall: async (config: object) => ({ config, stream: async function* () { sent++; yield { type: 'finish', reason: { kind: 'stop' } } } }) } } as never,
      acquire: async () => {
        asked++
        return { endpointId: 'go-1', provider: GO.provider, model: GO.model, route: 'go', baseURL: GO.baseURL, billing: 'subscription',
          admit: () => true, finish: (r: { state: string }) => { ended.push(r.state) }, canReplaySame: () => true, canReplayFrom: () => true, ...lease } as unknown as LiveLease
      },
    })
    warmer.touch({ sessionId: 's', endpointId: 'go-1', provider: GO.provider, model: GO.model, route: 'go', baseURL: GO.baseURL, billing: 'subscription', messages: [prompt(LONG)], inputTokens: 9_000, ...entry })
    await vi.advanceTimersByTimeAsync(21 * MIN)
    const { sessions, skipped } = warmer.status()
    warmer.dispose()
    return { asked, sent, sessions, skipped, ended }
  }
  it('照常：每 4 分钟一次', async () => { expect(await warmed({})).toMatchObject({ asked: 5, sent: 5, sessions: 1 }) })
  it.each<[string, Partial<LiveLease>, Partial<WarmTarget>?]>([
    ['原账号上模型变了（答到一半换了模型）', { model: 'glm-5' }],
    ['原账号上地址变了', { baseURL: 'https://ollama.com/v1' }],
    ['前文里有个账号换过密钥', { canReplayFrom: () => false, canReplaySame: () => false }, { replayOrigins: [origin] }],
  ])('%s：再也保不了，第一次发现就放下，不每 4 分钟白跑', async (_name, lease, entry) => {
    expect(await warmed(lease, entry)).toEqual({ asked: 1, sent: 0, sessions: 0, skipped: { line: 1 }, ended: ['unsent'] })
  })
  it('原账号正忙、给了个接不上的兄弟账号：只是这次不行，下次再来', async () => {
    expect(await warmed({ endpointId: 'go-2', canReplayFrom: () => false })).toMatchObject({ asked: 5, sent: 0, sessions: 1, skipped: { line: 5 } })
  })

  it('答完时带上发出那一刻用的模型，不是结束时菜单里选的', () => {
    const seen: unknown[] = []
    return using({
      plan: () => ({ route: 'go' }),
      hooks: { otherModels: () => [{ id: 'glm-5', name: 'GLM 5', output: 65_536 }], onRequestSuccess: info => { seen.push([info.model, info.logicalModel]) } },
    }, async h => {
      await h.run()
      await h.run({ model: 'glm-5' })
      expect(seen).toEqual([[GO.model, undefined], [GO.model, 'glm-5']])
    })
  })
})

describe('7 · 辅助请求不走付费线路', () => {
  it.each(['session-title', 'auto-review', 'compaction'])('%s：路由器给错了付费席位，也一笔不发；要席位时就说明只走订阅', purpose => using({ plan: () => official() }, async h => {
    expect(failure(await h.run({ purpose: purpose as GenerateOptions['purpose'] }))?.code).toBe(LIVE_CODES.ENDPOINT)
    expect(h.sent()).toBe(0)
    expect(h.ended()).toEqual([['deepseek-api', 'unsent', undefined]])
    expect(h.router.calls[0]!.options).toMatchObject({ subscriptionOnly: true })
  }))
  it('主对话照旧能用官方余额', () => using({ plan: () => official() }, async h => {
    expect(said(await h.run())).toBe('double answer')
    expect(h.router.calls[0]!.options?.subscriptionOnly).toBeUndefined()
  }))
})

describe('8 · 官方说“请求有误”之后，照旧提醒再发可能扣费', () => {
  it.each([405, 415, 451])('%i', async status => {
    w = await world({ lines: { go: 1, pay: 1 } })
    const job = await w.say('me')
    await w.last('me').refuse(401)
    expect(w.last('me').line).toBe('pay')
    await w.last('me').refuse(status)
    expect([job.end, w.posts.map(p => p.line)]).toEqual(['error', ['go', 'pay']])
    expect(job.text).toContain('再发一次可能扣费')
    expect(job.text).not.toContain('这家服务商没接受这个请求')
    plain(job.text!)
  })
  it('订阅说“请求有误”：还是 0.6.12 的说法', () => {
    const from = { code: 'INVALID_REQUEST', status: 400, message: 'bad' }
    const then = tell({ code: LIVE_CODES.NO_ROUTE, message: '' }, { noLine: { lines: 1, full: 1, out: [] } })
    expect(safeFailure(tell({ ...from }, { from, then })).message).toMatch(/^这家服务商没接受这个请求；/)
    expect(safeFailure(tell({ ...from }, { from, then, official: true })).message).toMatch(/再发一次可能扣费/)
  })
})

describe('9 · 付费记录', () => {
  it('整理失败：记着没整理，下一次接着整理，坏行不留四千多步', () => {
    const dir = mkdtempSync(join(tmpdir(), 't1-paid-')), file = join(dir, PAID_STEPS_FILE), T = Date.UTC(2026, 11, 27)
    try {
      vi.useFakeTimers({ now: T, toFake: ['Date'] })
      writeFileSync(file, '{"op":"add","s":"old","k":"1","at":1}\n{"op":"add","s":"to')
      const steps = openPaidStepsFile(dir)
      // 整理先写到这个名字：占住它，写就失败。
      mkdirSync(`${file}.tmp.${process.pid}.${T}`)
      steps.add('s', 'k1')
      expect(readFileSync(file, 'utf8')).toContain('"s":"to')
      vi.setSystemTime(T + 1)
      steps.add('s', 'k2')
      const rows = readFileSync(file, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line) as { s: string; k: string })
      expect(rows.map(r => `${r.s}/${r.k}`)).toEqual(['old/1', 's/k1', 's/k2'])
      const again = openPaidStepsFile(dir)
      expect([again.has('old', '1'), again.has('s', 'k1'), again.has('s', 'k2'), again.has('s', 'k3')]).toEqual([true, true, true, false])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('10 · 没人盯着的步骤碰上不出字的线：隔 1、2、4 分钟再试，不隔几秒', () => {
  /** me 在 Go 上做到一半，下一步没人盯着。 */
  async function midway(lines: Parameters<typeof world>[0]['lines'], ready?: (w: World) => Promise<unknown>) {
    w = await world({ lines, watchdogs: true })
    await w.settle('me', 'go')
    await w.say('me')
    await w.last('me').tool()
    await ready?.(w)
    w.zero()
    return { w, job: await w.next('me') }
  }
  it('别家一直满着：1、2、4 分钟后各试一次；别家一空马上过去，不困在 45 秒里', async () => {
    const { w, job } = await midway({ go: 1, ol: 1 }, async w => {
      // Ollama 上那条一直在出字，3 分 20 秒后答完。
      w.wire.serve = (post, req) => post.line !== 'ol' || post.who !== 'x' ? undefined : (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' } as unknown as StreamChunk
        for (let i = 0; i < 20; i++) {
          yield { type: 'text-delta', index: 0, text: 'word ' } as unknown as StreamChunk
          await new Promise(done => setTimeout(done, 10 * SEC))
          if (req.signal?.aborted) throw req.signal.reason
        }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'word '.repeat(20) } } as unknown as StreamChunk
        yield { type: 'finish', reason: { kind: 'stop' } } as unknown as StreamChunk
      })()
      await w.hold('x', 'ol')
    })
    await w.pass(3 * MIN)
    expect(w.log('me')).toEqual(['me→go@0', 'me→go@105'])
    await w.pass(MIN)
    expect(w.log('me')).toEqual(['me→go@0', 'me→go@105', 'me→ol@200'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    expect(await w.afterStop()).toEqual([])
  })
  it('只有这一条线：排着等它，到时候再试，好了就接着做', async () => {
    const { w, job } = await midway({ go: 1 })
    await w.pass(50 * SEC)
    expect([job.running, w.log()]).toEqual([true, ['me→go@0']])
    expect(w.waiting('me'), '看得出在排队').toBeTruthy()
    await w.pass(4 * MIN)
    expect(w.log()).toEqual(['me→go@0', 'me→go@105', 'me→go@270'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    expect(await w.afterStop()).toEqual([])
  })
  it('先出一个空块再挂住：一样算没出字，到时候再试', async () => {
    const { w, job } = await midway({ go: 1 }, async w => {
      w.wire.serve = async function* (_post, req) {
        yield { type: 'block-start', index: 0, blockType: 'text' } as unknown as StreamChunk
        await new Promise<void>(done => { req.signal?.addEventListener('abort', () => done(), { once: true }) })
        throw req.signal!.reason
      }
    })
    await w.pass(2 * MIN)
    expect(w.log()).toEqual(['me→go@0', 'me→go@105'])
    w.wire.serve = undefined
    await w.pass(3 * MIN)
    expect(w.log()).toEqual(['me→go@0', 'me→go@105', 'me→go@270'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
  })
  it('等的时候打开了另一条线：马上用它', async () => {
    const { w, job } = await midway({ go: 1 })
    await w.pass(MIN)
    await w.edit(rows => { rows.get('ol')!.enabled = true })
    expect(w.log()).toEqual(['me→go@0', 'me→ol@60'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
  })
  it('等的时候停止：不再发', async () => {
    const { w, job } = await midway({ go: 1 })
    await w.pass(MIN)
    await job.stop()
    expect(job.end).toBe('aborted')
    expect(await w.afterStop()).toEqual([])
    expect(w.posts.length).toBe(1)
  })
  it('T3 派来的第一句只等两分钟：到头如实说，不多等', async () => {
    w = await world({ lines: { go: 1 }, watchdogs: true })
    w.t3('t3-task')
    w.zero()
    const job = await w.say('t3-task')
    await w.pass(10 * MIN)
    expect(w.log()).toEqual(['t3-task→go@0', 't3-task→go@105'])
    expect([job.end, Math.round(job.endMs! / SEC)]).toEqual(['error', 150])
    expect(job.text).toBe('这条线路连接后 45 秒没有开始回答，已经断开。请稍后再发。')
  })
  it('他自己刚发的话、只有这一条线：照旧 45 秒当场说', async () => {
    w = await world({ lines: { go: 1 }, watchdogs: true })
    const job = await w.say('me')
    await w.pass(50 * SEC)
    expect([job.end, w.posts.length]).toEqual(['error', 1])
  })
})

describe('官方 500 之后不再付第二次（这次改动没有放松它）', () => {
  it('第二个付费席位被关卡拦下，由订阅答', () => using({
    plan: (_call, index) => index < 2 ? official(`official-${index + 1}`) : { route: 'go' }, reply: () => messagesError(500, 'TEST_ONLY upstream 500'),
  }, async h => {
    expect(said(await h.run())).toBe('FROM-GO')
    expect(h.sent()).toBe(1)
  }))
  it('没有错误时官方照常答', () => using({ plan: () => official(), reply: () => messagesText('fine') }, async h => { expect(said(await h.run())).toBe('fine') }))
})
