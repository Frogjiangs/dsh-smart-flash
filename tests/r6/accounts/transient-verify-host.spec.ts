/** 0.6.5 · Command Code / Synthetic 添加账号遇断网或 5xx 临时错误时，runAccountCommand 与 Host RPC 核验契约。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { runAccountCommand, type AccountCommand } from '../../../subscription/accounts.ts'
import type { LiveView } from '../../../subscription/contracts.ts'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const CC_BASE = 'https://api.commandcode.ai/provider/v1'
const SYN_BASE = 'https://api.synthetic.new/openai/v1'
const CC_MODEL = 'deepseek/deepseek-v4.1-flash'
const SYN_MODEL = 'hf:deepseek-ai/DeepSeek-V4.1-Flash'

const bindGo2: AccountCommand = {
  kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false,
}

type Host = Awaited<ReturnType<typeof hostFixture>>
const opened: Host[] = []
afterEach(async () => {
  for (const h of opened.splice(0).reverse()) await h.close()
  vi.restoreAllMocks()
})

async function rpc(host: Host, id: string, command: unknown) {
  return host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation',
    method: 'request',
    args: { sessionId: id, command },
  }) as Promise<Record<string, unknown>>
}

describe('runAccountCommand · 临时读数失败与未知额度', () => {
  it.each([
    ['断网（QUOTA_UNAVAILABLE + transientError + quotaUnknown）', { eligible: false, quotaUnknown: true, transientError: true, reason: 'QUOTA_UNAVAILABLE' }, 'QUOTA_UNAVAILABLE'],
    ['HTTP 503（transientError + quotaUnknown）', { eligible: false, quotaUnknown: true, transientError: true, reason: 'SERVICE_HTTP_503' }, 'SERVICE_HTTP_503'],
    ['HTTP 500（transientError + quotaUnknown）', { eligible: false, quotaUnknown: true, transientError: true, reason: 'SERVICE_HTTP_500' }, 'SERVICE_HTTP_500'],
    ['HTTP 429（transientError + quotaUnknown）', { eligible: false, quotaUnknown: true, transientError: true, reason: 'SERVICE_HTTP_429' }, 'SERVICE_HTTP_429'],
    ['Host check 透传形态（仅 quotaUnknown + eligible:false）', { eligible: false, quotaUnknown: true, reason: 'SERVICE_HTTP_503' }, 'SERVICE_HTTP_503'],
    ['仅 transientError 且无 reason', { eligible: false, transientError: true }, 'QUOTA_UNAVAILABLE'],
    ['quotaUnknown 且 eligible:true（如无额度接口或 403/404 降级）', { eligible: true, quotaUnknown: true }, 'QUOTA_UNAVAILABLE'],
  ])('%s：不得误判为 verified:true / QUOTA_LOW，须如实返回 verified:false', async (_name, meter, expectedReason) => {
    const out = await runAccountCommand(bindGo2, {
      read: defaultEndpoints,
      check: vi.fn(),
      save: vi.fn(),
      verify: async () => meter,
    })
    expect(out).toEqual({ endpointId: 'go-2', verified: false, reason: expectedReason })
  })

  it('临时错误 reason 中若意外带密钥片段，须脱敏后再返回', async () => {
    const leak = 'sk-' + 'test-secret123456'
    const out = await runAccountCommand(bindGo2, {
      read: defaultEndpoints,
      check: vi.fn(),
      save: vi.fn(),
      verify: async () => ({ eligible: false, quotaUnknown: true, transientError: true, reason: `upstream ${leak}` }),
    }) as { verified?: boolean; reason?: string }
    expect(out.verified).toBe(false)
    expect(out.reason).not.toContain(leak)
  })

  it.each([
    ['Command Code 余额耗尽（INSUFFICIENT_CREDITS）', { eligible: false, reason: 'INSUFFICIENT_CREDITS' }],
    ['Go / Ollama / Synthetic 额度用完（无 quotaUnknown/transientError）', { eligible: false }],
  ])('%s：仍准确返回 verified:true + QUOTA_LOW', async (_name, meter) => {
    const out = await runAccountCommand(bindGo2, {
      read: defaultEndpoints,
      check: vi.fn(),
      save: vi.fn(),
      verify: async () => meter,
    })
    expect(out).toEqual({ endpointId: 'go-2', verified: true, reason: 'QUOTA_LOW' })
  })

  it('401 错密钥、402 订阅拒绝与正常可用契约保持不变', async () => {
    const r401 = await runAccountCommand(bindGo2, {
      read: defaultEndpoints, check: vi.fn(), save: vi.fn(),
      verify: async () => { throw Error('SERVICE_HTTP_401') },
    })
    expect(r401).toEqual({ endpointId: 'go-2', verified: false, reason: 'SERVICE_HTTP_401' })

    const r402 = await runAccountCommand(bindGo2, {
      read: defaultEndpoints, check: vi.fn(), save: vi.fn(),
      verify: async () => { throw Error('SERVICE_HTTP_402') },
    })
    expect(r402).toEqual({ endpointId: 'go-2', verified: false, reason: 'SERVICE_HTTP_402' })

    const ok = await runAccountCommand(bindGo2, {
      read: defaultEndpoints, check: vi.fn(), save: vi.fn(),
      verify: async () => ({ eligible: true }),
    })
    expect(ok).toEqual({ endpointId: 'go-2', verified: true })
  })
})

describe('bindAccount · Command Code / Synthetic 真实宿主端到端核验', () => {
  type Mode = 'offline' | '503' | 'exhausted' | '401' | '402' | 'ok'

  async function bootCustom(kind: 'command-code' | 'synthetic', mode: Mode) {
    const baseURL = kind === 'command-code' ? CC_BASE : SYN_BASE
    const model = kind === 'command-code' ? CC_MODEL : SYN_MODEL
    const origin = new URL(baseURL).origin
    const first = { api: 'openai-completions', baseURL, apiKeyEnv: 'FIXTURE_FIRST', models: [{ id: model }] }
    const second = { api: 'openai-completions', baseURL, apiKeyEnv: 'FIXTURE_SECOND', models: [{ id: model }] }
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      providers: { [kind]: first, [`${kind}-2`]: second } as never,
      credentials: { FIXTURE_FIRST: 'offline-first-key', FIXTURE_SECOND: 'offline-second-key' },
    })
    opened.push(host)

    let activeMode: Mode = 'ok'
    const upstream = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (new URL(req.url).origin !== origin) return upstream(req)
      if (req.url.endsWith('/subscriptions') || req.url.endsWith('/summary')) {
        if (activeMode === 'offline') throw new TypeError('fetch failed')
        return Response.json({}, { status: 404 })
      }
      if (activeMode === 'offline') throw new TypeError('fetch failed')
      if (activeMode === '503') return new Response('service unavailable', { status: 503 })
      if (activeMode === '401') return new Response('unauthorized', { status: 401 })
      if (activeMode === '402') return new Response('payment required', { status: 402 })
      if (activeMode === 'exhausted') {
        return kind === 'command-code'
          ? Response.json({ credits: { monthlyCredits: 0, freeCredits: 0, purchasedCredits: 0 } })
          : Response.json({ subscription: { limit: 135, requests: 135, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
      }
      return kind === 'command-code'
        ? Response.json({ credits: { monthlyCredits: 25 }, windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: 0 } } })
        : Response.json({ subscription: { limit: 135, requests: 12, renewsAt: new Date(Date.now() + 3_600_000).toISOString() } })
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('transient-s1')
    await rpc(host, 'transient-s1', { kind: 'changePlan', change: { addProvider: kind } })

    activeMode = mode
    const bound = await rpc(host, 'transient-s1', {
      kind: 'bindAccount', route: kind, ref: `${kind}-2`, label: `${kind} 2`, source: kind, share: false,
    })
    const view = await rpc(host, 'transient-s1', { kind: 'read' }) as unknown as LiveView
    return { bound, view, ep: view.endpoints.find(e => e.providerRef === `${kind}-2`) }
  }

  it.each(['command-code', 'synthetic'] as const)('%s 断网时返回 verified:false + QUOTA_UNAVAILABLE，标为待更新且不标额度用完、之后照常可用', async kind => {
    const { bound, ep } = await bootCustom(kind, 'offline')
    expect(bound).toEqual({ endpointId: expect.any(String), verified: false, reason: 'QUOTA_UNAVAILABLE' })
    expect(ep).toMatchObject({ enabled: true, state: 'ready', status: { kind: 'unread' } })
  })

  it.each(['command-code', 'synthetic'] as const)('%s 遇 503 时返回 verified:false + SERVICE_HTTP_503，标为待更新且不标额度用完、之后照常可用', async kind => {
    const { bound, ep } = await bootCustom(kind, '503')
    expect(bound).toEqual({ endpointId: expect.any(String), verified: false, reason: 'SERVICE_HTTP_503' })
    expect(ep).toMatchObject({ enabled: true, state: 'ready', status: { kind: 'unread' } })
  })

  it.each(['command-code', 'synthetic'] as const)('%s 真正额度用完时仍返回 verified:true + QUOTA_LOW 且线路标为额度用完', async kind => {
    const { bound, ep } = await bootCustom(kind, 'exhausted')
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true, reason: 'QUOTA_LOW' })
    expect(ep?.status).toMatchObject({ kind: 'quota' })
  })

  it.each(['command-code', 'synthetic'] as const)('%s 遇 401 错密钥时仍返回 verified:false + SERVICE_HTTP_401', async kind => {
    const { bound } = await bootCustom(kind, '401')
    expect(bound).toEqual({ endpointId: expect.any(String), verified: false, reason: 'SERVICE_HTTP_401' })
  })

  it.each(['command-code', 'synthetic'] as const)('%s 遇 402 时按 readers.mjs 契约归为 INSUFFICIENT_CREDITS -> QUOTA_LOW', async kind => {
    const { bound } = await bootCustom(kind, '402')
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true, reason: 'QUOTA_LOW' })
  })

  it.each(['command-code', 'synthetic'] as const)('%s 正常可用时返回 verified:true 且无 reason', async kind => {
    const { bound, ep } = await bootCustom(kind, 'ok')
    expect(bound).toEqual({ endpointId: expect.any(String), verified: true })
    expect(ep).toMatchObject({ enabled: true, state: 'ready', status: { kind: 'ok' } })
  })

  it('OpenCode Go 遇 402 时仍抛出 SERVICE_HTTP_402，返回 verified:false + SERVICE_HTTP_402', async () => {
    const host = await hostFixture(c => textReply(c.body.model, 'ok'), {
      mutable: true,
      goUsage: () => new Response('payment required', { status: 402 }),
      providers: {
        'opencode-go-2': {
          api: 'openai-completions',
          baseURL: 'https://opencode.ai/inference/go/openai/v1',
          apiKeyEnv: 'FIXTURE_GO_2',
          models: [{ id: 'deepseek-v4.1-flash' }],
        } as never,
      },
      credentials: { FIXTURE_GO_2: 'offline-go-2' },
    })
    opened.push(host)
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    await host.create('transient-go-402')
    const bound = await rpc(host, 'transient-go-402', {
      kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false,
    })
    expect(bound).toEqual({ endpointId: 'go-2', verified: false, reason: 'SERVICE_HTTP_402' })
  })
})
