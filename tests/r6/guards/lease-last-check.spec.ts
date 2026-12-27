/** 发送前最后一道检查：选路那边万一交来一张不该用的座位（没批准的付费线、别家的地址、不认识的线），
 * 发送这边自己拒绝，一个字节都不发，座位原样还回去。真的 Cordis + LlmRuntime + pi-ai，全程离线。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease } from '../../../subscription/contracts.ts'
import { LIVE_CODES } from '../../../subscription/failures.ts'
import { billingOf, type Live, type LiveAttempt } from '../../../subscription/live-state.ts'
import { gateKey, installSendGate } from '../../../subscription/send-gate.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { adapterHost, DEEPSEEK, FakeRouter, GO, OLLAMA, text } from '../history/fixture.ts'

type Closable = { close(): Promise<void> }
const open: Closable[] = []
afterEach(async () => { for (const host of open.splice(0)) await host.close() })

/** 交出一张指定的座位；再来要就说没有了。 */
class Handing extends FakeRouter {
  readonly returned: string[] = []
  private handed = false
  constructor(private readonly lease: Partial<LiveLease>) { super() }
  override acquire(): Promise<LiveLease> {
    if (this.handed) return Promise.reject(Error('没有别的座位了'))
    this.handed = true
    return Promise.resolve({
      endpointId: 'row', route: 'go', ...GO, billing: 'subscription',
      admit: () => true, finish: ({ state }: { state: string }) => { this.returned.push(state) }, ...this.lease,
    } as LiveLease)
  }
}
async function ask(lease: Partial<LiveLease>) {
  const router = new Handing(lease), host = await adapterHost(call => text(call.body.model), router)
  open.push(host)
  const chunks: StreamChunk[] = await host.run({ messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] })] })
  const last = chunks.at(-1)
  return { sent: host.wire.calls.length, returned: router.returned, code: last?.type === 'finish' && last.reason.kind === 'error' ? last.reason.failure.code : last?.type === 'finish' ? last.reason.kind : undefined }
}
const official = { ...DEEPSEEK, route: 'deepseek-api', billing: 'payg' } as const
const refused = { sent: 0, returned: ['unsent'], code: 'SMART_FLASH_LIVE_ENDPOINT' }

describe('选路交来不该用的座位：发送前拒绝，什么都不发', () => {
  it('对照：正常的订阅座位、开着的官方余额，照常发一次', async () => {
    expect(await ask({})).toEqual({ sent: 1, returned: ['ok'], code: 'stop' })
    expect(await ask({ ...official, paidApproved: true })).toEqual({ sent: 1, returned: ['ok'], code: 'stop' })
  })

  it.each<[string, Partial<LiveLease>]>([
    ['官方余额没有打开', official],
    ['订阅线路，座位上却写着按量付费', { billing: 'payg' }],
    ['订阅线路，座位上写着计费不明', { billing: 'unknown' }],
    ['订阅线路写着按量付费，还带着“已批准”', { billing: 'payg', paidApproved: true }],
    ['订阅线路，供应商却是 DeepSeek 官方', { provider: 'deepseek' }],
    ['官方余额那条线，写着订阅，没有打开', { ...official, billing: 'subscription' }],
    ['没登记过的线路', { route: 'some-relay' }],
    ['不成样子的线路名', { route: 'Not A Route' }],
    ['供应商填成了智能订阅自己', { provider: LIVE_PROVIDER }],
    ['Go 的座位，地址是 Ollama 的', { baseURL: OLLAMA.baseURL }],
    ['Go 的座位，地址不是 https', { baseURL: GO.baseURL.replace('https:', 'http:') }],
  ])('%s', async (_name, lease) => {
    expect(await ask(lease)).toEqual(refused)
  })

  it('座位批准的地址，和 DSH 里这个供应商现在填的不一样：不发', async () => {
    // 两个都是官方认可的写法，但真正要发去的地址不是批准的那一个。
    expect(await ask({ ...official, paidApproved: true, baseURL: 'https://api.deepseek.com' })).toMatchObject({ sent: 0, returned: ['refused'] })
  })

  it.each<[string, Partial<Record<keyof LiveLease, unknown>>]>([
    ['没有供应商名', { provider: '' }], ['没有模型名', { model: undefined }], ['没有地址', { baseURL: '' }],
    ['还不了座位', { finish: undefined }], ['没有最后确认', { admit: undefined }],
  ])('座位缺东西（%s）：不发', async (_name, lease) => {
    expect(await ask(lease as Partial<LiveLease>)).toMatchObject({ sent: 0, code: 'SMART_FLASH_LIVE_NO_ROUTE' })
  })
})

const CUSTOM_MODEL = 'deepseek/deepseek-v4.1-flash-1214'
const RELAY_BASE = 'https://relay.example/v1'
const CC_BASE = 'https://api.commandcode.ai/provider/v1'
const CUSTOM_PROVIDERS = {
  relay: {
    api: 'openai-completions', baseURL: RELAY_BASE, apiKeyEnv: 'GUARD_RELAY_KEY',
    models: [{ id: CUSTOM_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
  },
  'command-code': {
    api: 'openai-completions', baseURL: CC_BASE, apiKeyEnv: 'GUARD_CC_KEY',
    models: [{ id: CUSTOM_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
  },
} as const

async function askCustom(lease: Partial<LiveLease>) {
  const registry = createChannelRegistry(() => CUSTOM_PROVIDERS)
  const router = new Handing(lease)
  const home = await mkdtemp(join(tmpdir(), 'dsh-guard-custom-'))
  const ctx = new Context()
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    calls.push(req.url)
    const body = await req.json() as { model: string }
    return text(body.model)
  })
  const close = async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  }
  open.push({ close })
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  ctx.provide('credentials', { resolve: async () => ({ value: 'offline-custom-placeholder' }) })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(PiAi, { providers: CUSTOM_PROVIDERS })
  await ctx.plugin({ name: 'guard-custom-adapter', inject: ['llm'], apply: (scoped: Context) => installLiveAdapter(scoped, router, registry) })
  const chunks: StreamChunk[] = []
  const request = {
    provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('guard-custom-session'),
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] })],
  } as GenerateOptions
  for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
  const last = chunks.at(-1)
  return {
    sent: calls.length, returned: router.returned,
    code: last?.type === 'finish' && last.reason.kind === 'error' ? last.reason.failure.code : last?.type === 'finish' ? last.reason.kind : undefined,
  }
}

describe('纵深防御：第三方按量座位直达 send-gate 与发送层一律拒绝', () => {
  it('第三方按量座位直接撞上 send-gate（无论 paidApproved 为 true/undefined/false）必须硬拒绝', () => {
    const registry = createChannelRegistry(() => CUSTOM_PROVIDERS)
    expect(registry.get('relay')).toMatchObject({ custom: true, billing: 'payg' })
    expect(registry.get('command-code')).toMatchObject({ custom: true, billing: 'subscription' })

    const context = new AsyncLocalStorage<LiveAttempt | undefined>()
    const attempts = new Set<LiveAttempt>()
    const ledgerAdd = vi.fn()
    let headerHook!: (request: { provider: string; model: string; sessionId?: string; baseURL: string }, headers: Headers, next: () => Headers) => Headers
    installSendGate({
      ctx: {
        logger: { warn: vi.fn() },
        on(ev: string, fn: typeof headerHook) { if (ev === 'llm-pi-ai/request-headers') headerHook = fn },
      },
      registry, context, attempts,
      isPaid: (lease: LiveLease) => billingOf(lease, registry) !== 'subscription',
      ledger: { has: () => false, add: ledgerAdd },
      disposed: false,
    } as unknown as Live)

    const runGate = (lease: Partial<LiveLease>, baseURL: string) => {
      const admit = vi.fn(() => true), next = vi.fn(() => new Headers())
      const full = {
        endpointId: 'ep-1', route: 'relay', provider: 'relay', model: CUSTOM_MODEL, baseURL,
        admit, finish: vi.fn(), ...lease,
      } as LiveLease
      const attempt = {
        lease: full, sessionId: 'sid-1', auxiliary: false,
        key: gateKey(full.provider, full.model, 'sid-1'),
        scope: { closed: false, signal: new AbortController().signal },
        stop: new AbortController(), signal: new AbortController().signal,
        headerCalls: 0, approved: false, settled: false, step: 'step-1',
      } as unknown as LiveAttempt
      attempts.add(attempt)
      try {
        let headers: Headers | undefined, thrown = false
        context.run(attempt, () => {
          try { headers = headerHook({ provider: full.provider, model: full.model, sessionId: 'sid-1', baseURL }, new Headers(), next) }
          catch { thrown = true }
        })
        return { thrown, headers, attempt, admit, next }
      } finally { attempts.delete(attempt) }
    }

    for (const paidApproved of [true, undefined, false] as const) {
      for (const billing of ['payg', undefined] as const) {
        const res = runGate({
          route: 'relay', provider: 'relay',
          ...(billing === undefined ? {} : { billing }),
          ...(paidApproved === undefined ? {} : { paidApproved }),
        }, RELAY_BASE)
        expect(res.thrown, `relay billing=${String(billing)} paidApproved=${String(paidApproved)}`).toBe(true)
        expect(res.attempt.gate?.code).toBe(LIVE_CODES.ENDPOINT)
        expect(res.attempt.approved).toBe(false)
        expect(res.admit).not.toHaveBeenCalled()
        expect(res.next).not.toHaveBeenCalled()
      }
    }
    expect(ledgerAdd).not.toHaveBeenCalled()

    // 对照 1：已识别自定义订阅（Command Code）仍正常通过 send-gate 并写入脱敏会话头
    const cc = runGate({ route: 'command-code', provider: 'command-code', billing: 'subscription' }, CC_BASE)
    expect(cc.thrown).toBe(false)
    expect(cc.attempt.approved).toBe(true)
    expect(cc.admit).toHaveBeenCalledTimes(1)
    expect(cc.headers?.get('CommandCode-Session-Id')).toMatch(/^dsh-[0-9a-f]{32}$/)

    // 对照 2：官方余额仅在 paidApproved === true 时通过，否则被拒
    const offDenied = runGate({ ...official, paidApproved: false }, official.baseURL)
    expect(offDenied.thrown).toBe(true)
    expect(offDenied.attempt.gate?.code).toBe(LIVE_CODES.ENDPOINT)
    expect(offDenied.admit).not.toHaveBeenCalled()

    const offOk = runGate({ ...official, paidApproved: true }, official.baseURL)
    expect(offOk.thrown).toBe(false)
    expect(offOk.attempt.approved).toBe(true)
    expect(offOk.admit).toHaveBeenCalledTimes(1)
    expect(ledgerAdd).toHaveBeenCalledTimes(1)
  })

  it('第三方按量座位交到发送层（send.ts + send-gate.ts）一律零发包拒绝；自定义订阅对照照常放行', async () => {
    const relayBase = { route: 'relay', provider: 'relay', model: CUSTOM_MODEL, baseURL: RELAY_BASE } as const
    expect(await askCustom({ ...relayBase, billing: 'payg', paidApproved: true })).toEqual(refused)
    expect(await askCustom({ ...relayBase, billing: 'payg' })).toEqual(refused)
    expect(await askCustom({ ...relayBase, billing: 'subscription', paidApproved: true })).toEqual(refused)

    expect(await askCustom({
      route: 'command-code', provider: 'command-code', model: CUSTOM_MODEL, baseURL: CC_BASE, billing: 'subscription',
    })).toEqual({ sent: 1, returned: ['ok'], code: 'stop' })
  })
})
