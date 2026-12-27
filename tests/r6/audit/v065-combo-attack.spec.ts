// @vitest-environment jsdom
/**
 * Smart Flash 0.6.5 跨特性组合对抗攻击测试套件（离线真实 hostFixture + Flash 插件，严禁外网/真实账号）
 *
 * 覆盖 4 组真实跨特性组合场景 + 1 组红队边界探针：
 *   - 组合 A：Command Code 套餐归零 + 充值余额 + summary 503 + 添加账号 503 + 官方关
 *     （含 A1 核心组合、A2 已耗尽叠加 /credits 503 + 断网加号 + 脱敏、A3 红队探针：负数透支 monthlyCredits < 0）
 *   - 组合 B：旧第三方按量 deepinfra 预置 SQLite + 无 SQLite 读盘韧性 + RemoveBinding 真 UI + 自定义 Go my-other-go 共存与重载
 *   - 组合 C：自定义 Go my-other-go 满载换号（保温+前台工具续步保留思考前缀）+ 真断流 3 次 STREAM_CLOSED + 新目标指引文案 + 停用三号零泄露
 *   - 组合 D：work-routes.json = ["go","ollama"] + 旧第三方按量 deepinfra + Command Code + 自定义 Go my-other-go + 官方关
 */
import { execFileSync } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { act } from 'react'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  createUserMessage, markAgentLoopRequest,
  type ContentBlock, type GenerateOptions, type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { asLiveView } from '../../../subscription/client-live.tsx'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_CHAT_URL } from '../../../subscription/profiles/builtin.ts'
import { DEFAULT_WARM_INTERVAL_MS } from '../../../subscription/session-warmer.ts'
import { importLegacyStateReadOnly, resolveV2Paths, V2_STATE_DIR_NAME } from '../../../subscription/storage/v2-store.ts'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { settle, until } from '../clock.ts'
import { followup, GO_MODEL, hostFixture, textReply } from '../service/host-fixture.ts'
import { cleanups, click, key, mountDock, setViewport } from '../subscription-ui/fixture.tsx'

const CC_ORIGIN = 'https://api.commandcode.ai'
const CC_BASE = CC_ORIGIN + '/provider/v1'
const CC_WIRE = CC_BASE + '/chat/completions'
const CC_MODEL = 'deepseek/deepseek-v4.1-flash'

const DI_BASE = 'https://api.deepinfra.com/v1/openai'
const DI_WIRE = DI_BASE + '/chat/completions'
const DI_MODEL = 'deepseek-ai/DeepSeek-V4.1-Flash'

const DS_ORIGIN = 'https://api.deepseek.com'
const DS_BASE = DS_ORIGIN + '/v1'
const DS_WIRE = DS_BASE + '/chat/completions'

const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'

const CUSTOM_GO = 'my-other-go'
const THIRD_GO = 'my-third-go'
const GOAL_RESUME_GUIDANCE = '输入框上方有「待继续的目标」时，点目标条右侧的 ▶（恢复目标），否则请稍后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。'

const realFetch = globalThis.fetch

type Host = Awaited<ReturnType<typeof hostFixture>>
const cleanStack: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const close of cleanups.splice(0)) close()
  if (typeof document !== 'undefined') document.body.replaceChildren()
  for (const fn of cleanStack.splice(0).reverse()) {
    try { await fn() } catch { /* ensure all cleanups run */ }
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function rpc(host: Host, sessionId: string, command: unknown): Promise<Record<string, unknown>> {
  return host.ctx.typertGateway.invoke({
    peer: host.ctx.connection.browserPeer,
    namespace: 'smartFlashSimulation',
    method: 'request',
    args: { sessionId, command },
  }) as Promise<Record<string, unknown>>
}

const goModelDef = () => ({
  id: GO_MODEL,
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  input: ['text', 'image'] as ('text' | 'image')[],
  reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
  compat: {
    supportsStore: false,
    supportsStrictMode: true,
    maxTokensField: 'max_tokens' as const,
    requiresReasoningContentOnAssistantMessages: true,
    thinkingFormat: 'deepseek' as const,
  },
})

const customGoProfile = (apiKeyEnv: string, baseURL = GO_CHAT_URL): PiAiProviderProfile => ({
  api: 'openai-completions',
  baseURL,
  apiKeyEnv,
  models: [goModelDef()],
})

const deepInfraProfile = (apiKeyEnv = 'FIXTURE_DEEPINFRA'): PiAiProviderProfile => ({
  displayName: 'DeepInfra',
  api: 'openai-completions',
  baseURL: DI_BASE,
  apiKeyEnv,
  models: [{ id: DI_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
})

const deepSeekOfficialProfile = (apiKeyEnv = 'FIXTURE_DS_OFFICIAL'): PiAiProviderProfile => ({
  api: 'openai-completions',
  baseURL: DS_BASE,
  apiKeyEnv,
  models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
})

const commandCodeProfile = (apiKeyEnv: string, displayName = 'Command Code GOAT'): PiAiProviderProfile => ({
  displayName,
  api: 'openai-completions',
  baseURL: CC_BASE,
  apiKeyEnv,
  models: [{ id: CC_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
})

interface ToolRegistry {
  register(tool: ToolSchema & {
    host: 'independent'
    concurrencySafe?: boolean
    output: { schema: { type: 'string' }; render(args: unknown, value: string): ContentBlock[] }
    execute(args: unknown): Promise<string>
  }): () => void
}

async function sendOnceLogical(
  ctx: Host['ctx'],
  sessionId: string,
  text: string,
  opts: { purpose?: string; sourceKind?: string; timeoutMs?: number } = {},
) {
  const abort = new AbortController()
  const message = createUserMessage({
    source: { kind: (opts.sourceKind ?? 'user') as 'user' },
    content: [{ type: 'text', text }],
  })
  const request = {
    provider: LIVE_PROVIDER,
    model: LIVE_MODEL,
    sessionId: SessionId(sessionId),
    messages: [message],
    signal: abort.signal,
    ...(opts.purpose ? { purpose: opts.purpose } : {}),
  } as GenerateOptions
  markAgentLoopRequest(request)
  let end: { kind: string; failure?: { code?: string; message?: string } } | undefined
  let replyText = ''
  const run = (async () => {
    for await (const chunk of ctx.llm.stream(request)) {
      if (chunk.type === 'text-delta') replyText += chunk.text
      if (chunk.type === 'finish') end = chunk.reason as typeof end
    }
    return { end, replyText }
  })()
  if (opts.timeoutMs === undefined) return run
  const timer = setTimeout(() => abort.abort(new Error('combo-timeout')), opts.timeoutMs)
  try { return await run } finally { clearTimeout(timer) }
}

// =============================================================================
// 组合 A：Command Code 套餐归零 + 充值余额 + summary 503 + 添加账号 503 + 官方关
// =============================================================================
describe('组合 A · Command Code 套餐归零 + 充值余额 + summary 503 + bindAccount 503 + 官方关', () => {
  type SummaryMode = '503' | 'zero-cost' | 'empty' | 'non-json' | 'ok'
  type Credits2Mode = '503' | 'offline' | 'healthy'

  async function bootComboA(opts: {
    cc1Monthly: number
    cc1Purchased: number
    cc2InitialMode: Credits2Mode
  }) {
    const KEY_CC1 = 'sk-' + 'cc1-secret-combo-a-111111'
    const KEY_CC2 = 'sk-' + 'cc2-secret-combo-a-222222'
    const KEY_DS = 'sk-' + 'ds-official-combo-a-999999'

    const ccPosts: { auth: string | null; model: string }[] = []
    const officialPosts: string[] = []
    const officialBalanceGets: string[] = []
    let summaryMode: SummaryMode = '503'
    let cc1Credits503 = false
    let cc2Mode: Credits2Mode = opts.cc2InitialMode

    const host = await hostFixture(c => textReply(c.body.model, 'unexpected-go-ollama'), {
      mutable: true,
      providers: {
        'command-code': commandCodeProfile('CC1_KEY', 'Command Code 1'),
        'command-code-2': commandCodeProfile('CC2_KEY', 'Command Code 2'),
        deepseek: deepSeekOfficialProfile('DS_KEY'),
      } as never,
      credentials: { CC1_KEY: KEY_CC1, CC2_KEY: KEY_CC2, DS_KEY: KEY_DS },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      const url = req.url
      const auth = req.headers.get('authorization')

      // 拦截官方余额查询与官方推理
      if (url.startsWith(DS_ORIGIN)) {
        if (req.method === 'GET' && url.includes('/user/balance')) {
          officialBalanceGets.push(url)
          return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] })
        }
        if (req.method === 'POST' && url === DS_WIRE) {
          officialPosts.push(url)
          return textReply('deepseek-flash', 'OFFICIAL-PAID-REPLY')
        }
      }

      // 拦截 Command Code 查额、summary、subscriptions 与推理
      if (url.startsWith(CC_ORIGIN)) {
        const isSecond = auth === `Bearer ${KEY_CC2}`
        if (req.method === 'GET' && url.endsWith('/alpha/billing/subscriptions')) {
          return Response.json({}, { status: 404 })
        }
        if (req.method === 'GET' && url.endsWith('/alpha/usage/summary')) {
          if (isSecond) {
            if (cc2Mode === 'offline') throw new TypeError('fetch failed')
            if (cc2Mode === '503') return new Response('summary 503', { status: 503 })
            return Response.json({ totalCost: 2 })
          }
          if (summaryMode === '503') return new Response('summary unavailable', { status: 503 })
          if (summaryMode === 'zero-cost') return Response.json({ totalCost: 0 })
          if (summaryMode === 'empty') return Response.json({})
          if (summaryMode === 'non-json') return new Response('<html>maintenance</html>', { status: 200, headers: { 'content-type': 'text/html' } })
          return Response.json({ totalCost: 40 })
        }
        if (req.method === 'GET' && url.endsWith('/alpha/billing/credits')) {
          if (isSecond) {
            if (cc2Mode === 'offline') throw new TypeError('fetch failed')
            if (cc2Mode === '503') return new Response('credits 503', { status: 503 })
            return Response.json({
              credits: { monthlyCredits: 28, freeCredits: 0, purchasedCredits: 0 },
              windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: Date.now() + 3_600_000 } },
            })
          }
          if (cc1Credits503) return new Response('cc1 credits 503', { status: 503 })
          return Response.json({
            credits: {
              monthlyCredits: opts.cc1Monthly,
              freeCredits: 0,
              purchasedCredits: opts.cc1Purchased,
            },
            // 未满的 5h 短期窗口：验证 spentOf 必须消费 INSUFFICIENT_CREDITS 而非漏放
            windowLimits: { fiveHour: { used: 1, cap: 14, exceeded: false, resetAt: Date.now() + 3_600_000 } },
          })
        }
        if (req.method === 'POST' && url === CC_WIRE) {
          const body = await req.json() as { model: string }
          ccPosts.push({ auth, model: body.model })
          return textReply(body.model, isSecond ? 'CC2-HEALTHY-REPLY' : 'CC1-SHOULD-NOT-SEND')
        }
      }

      return inner(req)
    })

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const sid = 'combo-a-session'
    await host.create(sid)

    // 关闭默认 Go/Ollama，确认官方默认关闭，仅加入 command-code 一号
    const initView = await rpc(host, sid, { kind: 'read' }) as unknown as LiveView
    expect(initView.channels.find(c => c.id === 'deepseek-api')?.enabled).toBe(false)
    const plan = structuredClone(initView.endpointPlan)
    for (const ep of plan.endpoints) ep.enabled = false
    await rpc(host, sid, { kind: 'saveEndpoints', plan })
    await rpc(host, sid, { kind: 'changePlan', change: { addProvider: 'command-code' } })

    return {
      host, sid, KEY_CC1, KEY_CC2, KEY_DS, ccPosts, officialPosts, officialBalanceGets,
      setSummaryMode: (m: SummaryMode) => { summaryMode = m },
      setCc1Credits503: (v: boolean) => { cc1Credits503 = v },
      setCc2Mode: (m: Credits2Mode) => { cc2Mode = m },
    }
  }

  it('A1 · monthlyCredits=0 + purchasedCredits=50 + summary 503 严格判耗尽且零推理/零官方溢流；同宿主 bindAccount 二号遇 503 返 SERVICE_HTTP_503，恢复后可用', async () => {
    const env = await bootComboA({ cc1Monthly: 0, cc1Purchased: 50, cc2InitialMode: '503' })

    // 多轮连续刷新（summary 交替 503 / totalCost=0 / {} / 非 JSON 200 / ok）：绝不发生可用回跳
    for (const mode of ['503', 'zero-cost', 'empty', 'non-json', 'ok', '503'] as const) {
      env.setSummaryMode(mode)
      const view = await rpc(env.host, env.sid, { kind: 'refresh' }) as unknown as LiveView
      const cc1 = view.endpoints.find(e => e.providerRef === 'command-code')
      expect(cc1?.status, `summary=${mode} 时一号必须维持 quota 耗尽态`).toMatchObject({ kind: 'quota' })
      expect(view.meters['command-code']?.eligible, `summary=${mode} 时 eligible 必须为 false`).toBe(false)
      expect(view.meters['command-code']?.reason).toBe('INSUFFICIENT_CREDITS')
    }

    // 在官方关闭下发起推理：必须拒发，Command Code 推理 = 0，官方推理 = 0，官方余额查询 = 0
    const blocked = await sendOnceLogical(env.host.ctx, env.sid, 'should not spend purchased or official', { timeoutMs: 1_500 })
    expect(blocked.end?.kind).toBe('error')
    expect(env.ccPosts).toHaveLength(0)
    expect(env.officialPosts).toHaveLength(0)
    expect(env.officialBalanceGets).toHaveLength(0)

    // 同宿主用 bindAccount 添加第二个 Command Code 账号，且遇 HTTP 503
    const bound = await rpc(env.host, env.sid, {
      kind: 'bindAccount',
      route: 'command-code',
      ref: 'command-code-2',
      label: 'Command Code 2',
      source: 'command-code',
      share: false,
    })
    expect(bound).toEqual({
      endpointId: expect.any(String),
      verified: false,
      reason: 'SERVICE_HTTP_503',
    })
    expect(bound.reason).not.toBe('QUOTA_LOW')

    // 添加二号后立刻核对两号状态：一号仍保持 quota（不因 rebuild 清除 spent），二号不误标耗尽
    const afterBind = await rpc(env.host, env.sid, { kind: 'read' }) as unknown as LiveView
    expect(afterBind.endpoints.find(e => e.providerRef === 'command-code')?.status).toMatchObject({ kind: 'quota' })
    expect(afterBind.endpoints.find(e => e.providerRef === 'command-code-2')).toMatchObject({
      enabled: true,
      state: 'ready',
      status: { kind: 'unread' },
    })

    // 二号健康恢复（一号仍为 monthly=0, purchased=50, summary=503）
    env.setCc2Mode('healthy')
    const recovered = await rpc(env.host, env.sid, { kind: 'refresh' }) as unknown as LiveView
    expect(recovered.endpoints.find(e => e.providerRef === 'command-code')?.status).toMatchObject({ kind: 'quota' })
    expect(recovered.endpoints.find(e => e.providerRef === 'command-code-2')).toMatchObject({
      enabled: true,
      state: 'ready',
      status: { kind: 'ok' },
    })
    expect(recovered.accounts.find(a => a.group === recovered.endpoints.find(e => e.providerRef === 'command-code-2')!.group)?.meter).toMatchObject({
      eligible: true,
      includedUsd: 28,
    })

    // 发起真实请求：走二号成功回复，一号全程 0 笔推理，官方全程 0 笔推理与 0 笔查额
    const ok = await sendOnceLogical(env.host.ctx, env.sid, 'use healthy second account', { timeoutMs: 5_000 })
    expect(ok.end?.kind).toBe('stop')
    expect(ok.replyText).toBe('CC2-HEALTHY-REPLY')
    expect(env.ccPosts).toEqual([{ auth: `Bearer ${env.KEY_CC2}`, model: CC_MODEL }])
    expect(env.ccPosts.filter(p => p.auth === `Bearer ${env.KEY_CC1}`)).toHaveLength(0)
    expect(env.officialPosts).toHaveLength(0)
    expect(env.officialBalanceGets).toHaveLength(0)
  })

  it('A2 · 已耗尽一号叠加 /credits 503 不复活（INV-05.3）+ 同宿主 bindAccount 断网返 QUOTA_UNAVAILABLE + 零密钥泄露', async () => {
    const env = await bootComboA({ cc1Monthly: 0, cc1Purchased: 50, cc2InitialMode: 'offline' })

    // 一号先确认为耗尽
    const first = await rpc(env.host, env.sid, { kind: 'refresh' }) as unknown as LiveView
    expect(first.endpoints.find(e => e.providerRef === 'command-code')?.status).toMatchObject({ kind: 'quota' })

    // 一号随后主查额接口 /credits 也遇到 503：INV-05.3 必须保持耗尽不复活
    env.setCc1Credits503(true)
    const flap = await rpc(env.host, env.sid, { kind: 'refresh' }) as unknown as LiveView
    expect(flap.endpoints.find(e => e.providerRef === 'command-code')?.status).toMatchObject({ kind: 'quota' })

    const stillBlocked = await sendOnceLogical(env.host.ctx, env.sid, 'still spent during 503', { timeoutMs: 1_500 })
    expect(stillBlocked.end?.kind).toBe('error')
    expect(env.ccPosts).toHaveLength(0)
    expect(env.officialPosts).toHaveLength(0)
    expect(env.officialBalanceGets).toHaveLength(0)

    // 同宿主 bindAccount 二号遇断网 -> verified:false + QUOTA_UNAVAILABLE（非 QUOTA_LOW）
    const bound = await rpc(env.host, env.sid, {
      kind: 'bindAccount',
      route: 'command-code',
      ref: 'command-code-2',
      label: 'Command Code 2',
      source: 'command-code',
      share: false,
    })
    expect(bound).toEqual({
      endpointId: expect.any(String),
      verified: false,
      reason: 'QUOTA_UNAVAILABLE',
    })

    // 二号恢复后正常使用，且视图与返回中严禁泄露任何密钥
    env.setCc2Mode('healthy')
    const view = await rpc(env.host, env.sid, { kind: 'refresh' }) as unknown as LiveView
    const dump = JSON.stringify({ bound, view })
    for (const secret of [env.KEY_CC1, env.KEY_CC2, env.KEY_DS]) expect(dump).not.toContain(secret)

    const ok = await sendOnceLogical(env.host.ctx, env.sid, 'after offline recovery', { timeoutMs: 5_000 })
    expect(ok.end?.kind).toBe('stop')
    expect(env.ccPosts).toEqual([{ auth: `Bearer ${env.KEY_CC2}`, model: CC_MODEL }])
    expect(env.officialPosts).toHaveLength(0)
  })

  it('A3 · 红队边界探针：monthlyCredits 为负数透支（-0.05）+ purchasedCredits=50 + summary 503 不得反向放行扣充值', async () => {
    const env = await bootComboA({ cc1Monthly: -0.05, cc1Purchased: 50, cc2InitialMode: '503' })
    const view = await rpc(env.host, env.sid, { kind: 'refresh' }) as unknown as LiveView
    const cc1 = view.endpoints.find(e => e.providerRef === 'command-code')
    // 先实发一笔推理，完整采集端到端实际外发与计费溢流证据
    const res = await sendOnceLogical(env.host.ctx, env.sid, 'negative monthly must not spend purchased', { timeoutMs: 1_500 })
    // 真实安全不变量：月度套餐负数透支（-0.05 < 0）比归零（0）更欠费，绝不能退回 purchasedCredits=50 判可用并发出推理请求！
    expect(
      {
        eligible: view.meters['command-code']?.eligible,
        includedUsd: view.meters['command-code']?.includedUsd,
        statusKind: cc1?.status?.kind,
        endKind: res.end?.kind,
        ccPosts: env.ccPosts.length,
        officialPosts: env.officialPosts.length,
      },
      'monthlyCredits=-0.05 严禁回落到 purchasedCredits=50 判 eligible:true 并实际发出推理请求',
    ).toEqual({
      eligible: false,
      includedUsd: 0,
      statusKind: 'quota',
      endKind: 'error',
      ccPosts: 0,
      officialPosts: 0,
    })
  })
})

// =============================================================================
// 组合 B：旧第三方按量 deepinfra 预置 SQLite + 无 SQLite 读盘韧性 + RemoveBinding + 自定义 Go 共存
// =============================================================================
describe('组合 B · 旧第三方按量 deepinfra 预置 SQLite + 无 SQLite 读盘韧性 + RemoveBinding + 自定义 Go my-other-go 共存', () => {
  it('B1 · 启动强停清同意、禁加禁启、无 SQLite 读盘韧性、UI RemoveBinding 移除零伤 my-other-go 与 DSH、重载后仍隔离且 my-other-go 正常工作', async () => {
    setViewport(1024, 720)
    const KEY_GO1 = 'offline-combo-b-go-1'
    const KEY_CUSTOM_GO = 'offline-combo-b-custom-go'
    const KEY_DI = 'offline-combo-b-deepinfra'
    const diHits: string[] = []
    const goPosts: { auth: string | null; model: string }[] = []

    const host = await hostFixture(c => textReply(c.body.model, 'FALLBACK-REPLY'), {
      mutable: true,
      providers: {
        [CUSTOM_GO]: customGoProfile('FIXTURE_CUSTOM_GO'),
        deepinfra: deepInfraProfile('FIXTURE_DEEPINFRA'),
      } as never,
      credentials: {
        A10_FIXTURE_GO: KEY_GO1,
        FIXTURE_CUSTOM_GO: KEY_CUSTOM_GO,
        FIXTURE_DEEPINFRA: KEY_DI,
      },
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.url.includes('deepinfra.com')) {
        diHits.push(`${req.method} ${req.url}`)
        return textReply(DI_MODEL, 'DEEPINFRA-LEAK')
      }
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const body = await req.json() as { model: string }
        const auth = req.headers.get('authorization')
        goPosts.push({ auth, model: body.model })
        return textReply(body.model, auth === `Bearer ${KEY_CUSTOM_GO}` ? 'MY-OTHER-GO-OK' : 'GO1-OK')
      }
      return inner(req)
    })

    // 1) 启动前预置旧版 SQLite（deepinfra enabled:true, paidApproved:true + 自定义 Go my-other-go enabled:true）
    const legacyDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(legacyDir, { recursive: true })
    const sqliteFile = join(legacyDir, 'endpoints.sqlite')
    const seedStore = new LocalEndpointStore(sqliteFile, planForDesktop(DEFAULT_REGISTRY))
    try {
      const plan = seedStore.read()
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义 Go', limit: 2 })
      plan.endpoints.push({
        id: 'go-2', route: 'go', group: 'go-custom', label: '自定义 Go', limit: 2,
        enabled: true, providerRef: CUSTOM_GO,
      })
      plan.groups.push({ id: 'deepinfra-main', route: 'deepinfra', label: 'DeepInfra', limit: 2 })
      plan.endpoints.push({
        id: 'deepinfra-1', route: 'deepinfra', group: 'deepinfra-main', label: 'DeepInfra', limit: 2,
        enabled: true, paidApproved: true, providerRef: 'deepinfra',
      })
      seedStore.save(plan)
    } finally { seedStore.close() }

    // 2) 同时预置损坏的 v2 config.json + 有效 .bak（keepWarm:false）及 lines.json.bak（officialOff:true），
    //    并在 endpoints.sqlite 真实存在时用 --no-experimental-sqlite 子进程验证无 SQLite 读盘韧性！
    const v2Paths = resolveV2Paths(join(host.home, 'state', V2_STATE_DIR_NAME), legacyDir)
    mkdirSync(v2Paths.root, { recursive: true })
    writeFileSync(v2Paths.configFile, '{')
    writeFileSync(v2Paths.configFile + '.bak', JSON.stringify({
      schemaVersion: 2, updatedAt: Date.now(), plan: defaultEndpoints(), keepWarm: { on: false },
    }))
    writeFileSync(join(legacyDir, 'lines.json.bak'), JSON.stringify({ version: 1, officialOff: true, offBy: 'user' }))

    const noSqliteOut = execFileSync(process.execPath, ['--no-experimental-sqlite', '--input-type=module', '-e', `
      import { readV2Config, importLegacyStateReadOnly } from './subscription/storage/v2-store.ts'
      const [configFile, legacyDir] = process.argv.slice(1)
      const cfg = readV2Config(configFile)
      const imp = importLegacyStateReadOnly(legacyDir)
      console.log(JSON.stringify({ keepWarm: cfg?.keepWarm, found: imp.found, officialOff: imp.config?.officialOff }))
    `, v2Paths.configFile, legacyDir], { encoding: 'utf8', cwd: resolve(dirname(fileURLToPath(import.meta.url)), '../../..') })
    expect(JSON.parse(noSqliteOut)).toEqual({
      keepWarm: { on: false },
      found: true,
      officialOff: { off: true, by: 'user', at: expect.any(Number) },
    })

    // 3) 启动 Flash 插件：验证 deepinfra 被强制停用并清 paidApproved，keepWarm.on 从 .bak 读为 false，my-other-go 保持启用
    let plugin = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const sid = 'combo-b-session'
    await host.create(sid)
    const client = new Context()
    cleanStack.push(() => client.fiber.dispose())
    const ask = await ownerRpc(host, client, sid)
    const read = () => ask({ kind: 'read' })

    const booted = await read()
    expect(booted.keepWarm?.on).toBe(false)
    expect(booted.endpointPlan.endpoints.find(e => e.providerRef === 'deepinfra')).toMatchObject({
      id: 'deepinfra-1', enabled: false, paidApproved: false,
    })
    expect(booted.endpoints.find(e => e.providerRef === 'deepinfra')).toMatchObject({
      enabled: false, paidApproved: false, state: 'disabled',
    })
    expect(booted.discovered?.find(d => d.providerId === 'deepinfra')).toMatchObject({
      providerId: 'deepinfra', bound: true, billing: 'payg', status: 'excluded', enabled: false,
      reason: expect.stringMatching(/不支持第三方按量/),
    })
    expect(booted.endpoints.find(e => e.providerRef === CUSTOM_GO)).toMatchObject({
      id: 'go-2', route: 'go', enabled: true, state: 'ready',
    })

    // 4) 尝试各种入口添加/启用/手选 deepinfra：全部必须明确拒绝
    const unsupported = /不支持第三方按量/
    await expect(ask({ kind: 'changePlan', change: { addProvider: 'deepinfra' } })).rejects.toThrow(unsupported)
    await expect(ask({ kind: 'changePlan', change: { key: 'deepinfra-1', set: { enabled: true } } })).rejects.toThrow(unsupported)
    await expect(rpc(host, sid, {
      kind: 'bindAccount', route: 'deepinfra', ref: 'deepinfra', label: 'DeepInfra', source: 'deepinfra', share: false,
    })).rejects.toThrow(unsupported)
    const forged = structuredClone(booted.endpointPlan)
    Object.assign(forged.endpoints.find(e => e.id === 'deepinfra-1')!, { enabled: true, paidApproved: true })
    await expect(ask({ kind: 'saveEndpoints', plan: forged })).rejects.toThrow(unsupported)
    await expect(ask({ kind: 'pick', value: 'deepinfra' })).rejects.toThrow()
    expect(diHits).toEqual([])

    // 5) 挂载真实 Dock -> 管理页 -> 用 RemoveBinding UI 移除 deepinfra 绑定，核对 my-other-go 与 DSH providers 毫发无损
    const providersBefore = structuredClone(host.providers())
    const mutationsBefore = host.mutations.length
    const dock = await mountDock(document.body, asLiveView(booted), { handler: async cmd => asLiveView(await ask(cmd)) })
    await click(dock.trigger())
    await click(document.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)

    const diCard = () => document.querySelector<HTMLElement>('[data-sfl-discovered="deepinfra"]')
    const diBtn = (action: string) => diCard()?.querySelector<HTMLButtonElement>(`[data-sfl="${action}"]`)
    expect(diCard()?.textContent).toContain('已停用')
    expect(diCard()?.textContent).toContain('不支持第三方按量')
    expect(diCard()!.querySelector('[data-sfl="join-provider"],[role="switch"],select,input')).toBeNull()
    expect(document.querySelector('[data-sfl-parent="deepinfra"]')).toBeNull()
    expect(document.querySelector('[data-sfl-parent="go"]')?.textContent).toContain('自定义 Go')

    // 点移除 -> Escape 取消 -> 确认零变更
    await click(diBtn('remove-endpoint')!)
    expect(diCard()?.querySelector('[data-sfl="ask-remove"]')?.textContent).toContain('deepinfra')
    key(document.activeElement!, 'Escape')
    expect(diBtn('remove-yes')).toBeNull()
    expect(dock.sent.filter(c => c.kind === 'changePlan')).toEqual([])

    // 正式点移除 -> 确认移除
    await click(diBtn('remove-endpoint')!)
    await click(diBtn('remove-yes')!)
    expect(dock.sent.filter(c => c.kind === 'changePlan')).toEqual([
      { kind: 'changePlan', change: { remove: ['deepinfra-1'], seen: ['deepinfra'] } },
    ])

    // 核对 UI 焦点落回原卡、my-other-go 完好、DSH providers 与 mutations 毫发无损
    expect(diCard()?.textContent).toContain('不可用')
    expect(diCard()?.querySelector('button')).toBeNull()
    expect(document.activeElement).toBe(diCard())
    expect(diCard()!.tabIndex).toBe(0)
    act(() => diCard()!.blur())
    expect(diCard()!.tabIndex).toBe(-1)

    const afterRemove = await read()
    expect(afterRemove.endpointPlan.endpoints.some(e => e.providerRef === 'deepinfra' || e.id === 'deepinfra-1')).toBe(false)
    expect(afterRemove.endpointPlan.groups.some(g => g.route === 'deepinfra')).toBe(false)
    expect(afterRemove.endpointPlan.endpoints.find(e => e.providerRef === CUSTOM_GO)).toMatchObject({
      id: 'go-2', route: 'go', group: 'go-custom', enabled: true, providerRef: CUSTOM_GO,
    })
    expect(host.providers()).toEqual(providersBefore)
    expect(host.mutations).toHaveLength(mutationsBefore)

    // 6) 重启重载 Flash 插件：验证 deepinfra 仍不存在且不可再加入、v2 只读导入零写盘且含 my-other-go 不含 deepinfra、my-other-go 正常工作且 deepinfra 0 请求
    await plugin.dispose()
    const legacyFiles = () => readdirSync(legacyDir, { withFileTypes: true })
      .filter(d => d.isFile()).map(d => d.name).sort().map(f => [f, readFileSync(join(legacyDir, f))])
    const legacySnapshotBefore = legacyFiles()
    const importedAfter = importLegacyStateReadOnly(legacyDir)
    const legacySnapshotAfter = legacyFiles()
    expect(legacySnapshotAfter).toEqual(legacySnapshotBefore)
    expect(importedAfter.found).toBe(true)
    expect(importedAfter.config?.plan.endpoints.some(e => e.providerRef === 'deepinfra')).toBe(false)
    expect(importedAfter.config?.plan.endpoints.some(e => e.providerRef === CUSTOM_GO && e.enabled)).toBe(true)

    plugin = await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const reloaded = await read()
    expect(reloaded.endpointPlan.endpoints.some(e => e.providerRef === 'deepinfra')).toBe(false)
    expect(reloaded.discovered?.find(d => d.providerId === 'deepinfra')).toMatchObject({
      providerId: 'deepinfra', bound: false, billing: 'payg', status: 'excluded', enabled: false,
    })
    await expect(ask({ kind: 'changePlan', change: { addProvider: 'deepinfra' } })).rejects.toThrow(unsupported)
    expect(reloaded.endpoints.find(e => e.providerRef === CUSTOM_GO)).toMatchObject({
      id: 'go-2', route: 'go', enabled: true, state: 'ready',
    })

    // 停用 go-1 和 ollama-1，仅留自定义 Go my-other-go，验证真实发消息正常返回
    const onlyCustomGo = structuredClone(reloaded.endpointPlan)
    for (const ep of onlyCustomGo.endpoints) ep.enabled = ep.providerRef === CUSTOM_GO
    await ask({ kind: 'saveEndpoints', plan: onlyCustomGo })
    const ok = await sendOnceLogical(host.ctx, sid, 'hello my-other-go after reload', { timeoutMs: 5_000 })
    expect(ok.end?.kind).toBe('stop')
    expect(ok.replyText).toBe('MY-OTHER-GO-OK')
    expect(goPosts).toEqual([{ auth: `Bearer ${KEY_CUSTOM_GO}`, model: GO_MODEL }])
    expect(diHits).toEqual([])
    expect(host.fetched.filter(u => u.includes('deepinfra'))).toEqual([])
    expect(host.providers()).toEqual(providersBefore)
  })
})

// =============================================================================
// 组合 C：自定义 Go my-other-go 满载换号 + 断流 3 次 STREAM_CLOSED + 新目标指引文案 + 停用三号零泄露
// =============================================================================
describe('组合 C · 自定义 Go my-other-go 满载换号 + 断流 3 次 STREAM_CLOSED + 新目标指引文案 + 停用三号零泄露', () => {
  it('C1 · 主号满载切 my-other-go 保温与前台续步保留思考前缀，连续断流 3 次出 STREAM_CLOSED 含新目标指引，停用三号全程 0 推理/0 保温/0 查额', async () => {
    const KEY_A = 'offline-combo-c-go-primary'
    const KEY_B = 'offline-combo-c-custom-go-b'
    const KEY_C = 'offline-combo-c-disabled-go-c'
    const THOUGHT_1 = '第一轮先查清单，确认文件权限后再答复。'
    const THOUGHT_2 = '第二轮先核对目标目录，确保切换自定义 Go 账号后思考前缀不丢。'

    type Body = {
      model: string
      max_tokens?: number
      max_completion_tokens?: number
      messages: Array<Record<string, unknown>>
    }
    const isWarm = (b: Body) => (b.max_tokens ?? b.max_completion_tokens) === 1

    const wirePosts: { key: string; warm: boolean; body: Body }[] = []
    const usageAuths: string[] = []
    let dropCustomGo = false

    const frame = (model: string, delta: object, finish: string | null = null, usage?: object) =>
      `data: ${JSON.stringify({
        id: 'combo-c', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(usage ? { usage } : {}),
      })}\n\n`

    // 本机 127.0.0.1 假 HTTP 服务器（真 socket 断流 + 挂起占位，不走任何外网）
    const working = new Set<string>()
    let jobs = 0
    const heldResponses: ServerResponse[] = []
    const near = new Map<number, Socket>(), far = new Map<number, Socket>()
    const connected = (m: unknown) => { const { socket } = m as { socket: Socket }; if (socket.localPort) far.set(socket.localPort, socket) }
    subscribe('undici:client:connected', connected)

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = ''
      req.on('data', d => { raw += d }).on('end', () => {
        const job = String(req.headers['x-combo-job'] ?? '')
        const keyHeader = String(req.headers['x-combo-key'] ?? '')
        const body = JSON.parse(raw) as Body
        const warm = isWarm(body)
        wirePosts.push({ key: keyHeader, warm, body })

        const last = body.messages.at(-1)
        const lastText = JSON.stringify(last ?? '')
        if (lastText.includes('HOLD_SEAT')) {
          working.delete(job)
          heldResponses.push(res)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(frame(body.model, { role: 'assistant', content: '占位中' }))
          return
        }

        if (warm) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            frame(body.model, { role: 'assistant', content: 'w' })
            + frame(body.model, {}, 'stop', { prompt_tokens: 20_000, completion_tokens: 1, total_tokens: 20_001, prompt_tokens_details: { cached_tokens: 19_500 } })
            + 'data: [DONE]\n\n',
          )
          return
        }

        // 第二轮工具结果发到 my-other-go 时：输出半句后立刻真断 socket（触发 3 次 STREAM_CLOSED）
        if (dropCustomGo && keyHeader === KEY_B && last?.role === 'tool') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(frame(body.model, { role: 'assistant', content: '写到一半' }), () => {
            setImmediate(() => res.socket?.destroy())
          })
          return
        }

        // 第一轮 / 第二轮工具调用与答复
        const isTurn2 = JSON.stringify(body.messages).includes('TURN2_TRIGGER')
        if (last?.role === 'tool') {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(
            frame(body.model, { role: 'assistant', content: isTurn2 ? '第二轮完成。' : '第一轮完成，目录里有两个文件。' })
            + frame(body.model, {}, 'stop', { prompt_tokens: 20_000, completion_tokens: 25, total_tokens: 20_025, prompt_tokens_details: { cached_tokens: 19_000 } })
            + 'data: [DONE]\n\n',
          )
          return
        }

        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          frame(body.model, { role: 'assistant', reasoning_content: isTurn2 ? THOUGHT_2 : THOUGHT_1 })
          + frame(body.model, {
            tool_calls: [{ index: 0, id: isTurn2 ? 'call_turn2' : 'call_turn1', type: 'function', function: { name: 'list_files', arguments: '{"path":"."}' } }],
          })
          + frame(body.model, {}, 'tool_calls', { prompt_tokens: 20_000, completion_tokens: 30, total_tokens: 20_030, prompt_tokens_details: { cached_tokens: 19_000 } })
          + 'data: [DONE]\n\n',
        )
      })
    })
    server.on('connection', s => { near.set(s.remotePort!, s) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const serverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`

    const onWire = () => working.size > 0 || [...near].some(([port, a]) => {
      const b = far.get(port)
      return b !== undefined && (a.destroyed || b.destroyed ? a.destroyed !== b.destroyed : a.bytesWritten !== b.bytesRead || b.bytesWritten !== a.bytesRead)
    })

    vi.useFakeTimers({
      now: Date.UTC(2026, 11, 26, 14, 0, 0),
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    })

    const host = await hostFixture(() => { throw new Error('unused') }, {
      realSettings: true,
      providers: {
        [CUSTOM_GO]: customGoProfile('CUSTOM_GO_B'),
        [THIRD_GO]: customGoProfile('CUSTOM_GO_C'),
      },
      credentials: { A10_FIXTURE_GO: KEY_A, CUSTOM_GO_B: KEY_B, CUSTOM_GO_C: KEY_C },
      goUsage: auth => {
        if (auth) usageAuths.push(auth)
        return Response.json({
          usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, {
            percent: 5, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
          }])),
        })
      },
    })
    cleanStack.push(async () => {
      for (const r of heldResponses) { try { r.end() } catch { /* ignore */ } }
      unsubscribe('undici:client:connected', connected)
      server.closeAllConnections()
      server.close()
      await host.close()
    })

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'POST' && req.url === GO_WIRE) {
        const job = String(++jobs)
        const keyHeader = req.headers.get('authorization')?.replace('Bearer ', '') ?? ''
        working.add(job)
        try {
          return await realFetch(serverUrl, {
            method: 'POST',
            body: await req.text(),
            headers: { 'content-type': 'application/json', 'x-combo-job': job, 'x-combo-key': keyHeader },
            signal: init?.signal ?? null,
          })
        } finally {
          working.delete(job)
        }
      }
      return inner(req)
    })

    await (host.ctx.plugin as unknown as (...a: unknown[]) => PromiseLike<unknown>).call(host.ctx, LlmRetry, {}, { random: () => 0.5 })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)

    const drive = async <T>(work: Promise<T>, max = 15 * 60_000): Promise<T> => {
      let done = false
      void work.then(() => { done = true }, () => { done = true })
      if (!await until(() => done, max, { busy: onWire })) throw Error('组合 C 未在期限内完成')
      return work
    }
    const pass = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms)
      for (let i = 0; i < 20; i++) await settle()
    }

    const talk = await drive(host.create('combo-c-talk'))
    const holder = await drive(host.create('combo-c-holder'))

    // 配置三号：go-1 (opencode-go, limit=1, 启用)、go-2 (my-other-go, limit=2, 启用)、go-3 (my-third-go, limit=2, 停用)
    const initView = await drive(rpc(host, 'combo-c-talk', { kind: 'read' })) as unknown as LiveView
    const plan = structuredClone(initView.endpointPlan)
    for (const ep of plan.endpoints) if (ep.route !== 'go') ep.enabled = false
    plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义二号', limit: 2 })
    plan.endpoints.push({
      id: 'go-2', route: 'go', group: 'go-custom', label: '自定义二号', limit: 2,
      enabled: true, providerRef: CUSTOM_GO,
    })
    plan.groups.push({ id: 'go-third', route: 'go', label: '停用三号', limit: 2 })
    plan.endpoints.push({
      id: 'go-3', route: 'go', group: 'go-third', label: '停用三号', limit: 2,
      enabled: false, providerRef: THIRD_GO,
    })
    await drive(rpc(host, 'combo-c-talk', { kind: 'saveEndpoints', plan }))
    await drive(rpc(host, 'combo-c-talk', { kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 }))
    await drive(rpc(host, 'combo-c-talk', { kind: 'setLimitMode', groupId: 'go-custom', mode: 'fixed', limit: 2 }))
    await drive(rpc(host, 'combo-c-talk', { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'go-custom', 'go-third'] } }))
    await drive(rpc(host, 'combo-c-talk', { kind: 'refresh' }))

    let releaseHolder: (() => Promise<void>) | undefined
    const holdPrimary = async () => {
      const read = host.ctx.llm.stream({
        provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(holder.session.id),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'HOLD_SEAT' }] })],
      } as unknown as GenerateOptions)[Symbol.asyncIterator]()
      const stepDone = (async () => {
        for (let next = await read.next(); next.done !== true && next.value.type !== 'text-delta'; next = await read.next());
      })()
      await drive(stepDone)
      releaseHolder = async () => {
        for (const r of heldResponses.splice(0)) { try { r.end() } catch { /* ignore */ } }
        await drive(Promise.resolve(read.return?.()))
      }
    }

    const toolRuns: string[] = []
    let holdOnNextTool = false
    const tools = host.ctx.get('tools') as ToolRegistry
    tools.register({
      name: 'list_files',
      description: '列出目录',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      host: 'independent',
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      async execute(args) {
        const tag = holdOnNextTool ? 'turn2' : 'turn1'
        toolRuns.push(`${tag}:${JSON.stringify(args)}`)
        if (holdOnNextTool) {
          holdOnNextTool = false
          // 第二轮工具执行期间：占满主号 go-1 唯一席位，迫使 Step 2 立刻切到 my-other-go！
          await holdPrimary()
        }
        return 'a.txt b.txt'
      },
    })

    // 1) 第 1 轮在主号 go-1 完成（超过 minPayloadChars=3000 登记进 SessionWarmer）
    await drive(followup(talk, '请列出目录 ' + '背景说明。'.repeat(700)))
    expect(wirePosts.filter(w => !w.warm).map(w => w.key)).toEqual([KEY_A, KEY_A])
    expect(toolRuns).toHaveLength(1)

    // 2) 主号 go-1 满载，触发后台保温 -> 切到自定义 Go my-other-go 并完整保留思考前缀，停用三号 0 请求
    await holdPrimary()
    await pass(DEFAULT_WARM_INTERVAL_MS + 10_000)
    const warms = wirePosts.filter(w => w.warm)
    expect(warms.map(w => w.key)).toEqual([KEY_B])
    expect(warms[0]!.body.messages.some(m => m.role === 'assistant' && m.reasoning_content === THOUGHT_1)).toBe(true)
    await releaseHolder!()
    releaseHolder = undefined

    // 3) 第 2 轮：Step 1 在主号 go-1 输出 THOUGHT_2 + 工具调用；工具执行时占满主号 go-1；
    //    Step 2 切到 my-other-go（保留 THOUGHT_2）并连续 3 次真断流！
    holdOnNextTool = true
    dropCustomGo = true
    const retries: { code?: string; message?: string }[] = []
    let turnEnd: { kind: string; error?: { code?: string; message?: string } } | undefined
    const offEvent = host.ctx.on('session/event', (session, ev) => {
      if (session !== talk.session) return
      const e = ev as unknown as { type: string; data: { failure?: { code?: string; message?: string }; reason?: typeof turnEnd } }
      if (e.type === 'llm/retry' && e.data.failure) retries.push(e.data.failure)
      if (e.type === 'turn/end' && e.data.reason) turnEnd = e.data.reason
    })
    try {
      await drive(followup(talk, 'TURN2_TRIGGER 继续核对目录'))
    } finally {
      offEvent()
    }

    // 断言工具仅运行 1 次（Turn1 + Turn2 各 1 次，自动重试绝不重跑工具）
    expect(toolRuns).toHaveLength(2)

    // 断言 Step 2 连续 3 次全部落到 my-other-go（KEY_B），且每次都保留 THOUGHT_2 思考前缀！
    const customGoStep2Drops = wirePosts.filter(w => !w.warm && w.key === KEY_B)
    expect(customGoStep2Drops).toHaveLength(3)
    for (const req of customGoStep2Drops) {
      const assistantStep1 = req.body.messages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls) && JSON.stringify(m.tool_calls).includes('call_turn2'))
      expect(assistantStep1, '切到 my-other-go 续步必须保留工具调用与思考前缀').toMatchObject({
        reasoning_content: THOUGHT_2,
      })
    }

    // 断言前 2 次自动重来 + 第 3 次最终 STREAM_CLOSED 及严格新目标指引文案
    expect(retries).toHaveLength(2)
    expect(retries.map(r => r.message)).toEqual([
      '回答到一半断开了。会自动重来这一步，不用重发。',
      '回答到一半断开了。会自动重来这一步，不用重发。',
    ])
    expect(turnEnd?.kind).toBe('error')
    expect(turnEnd?.error?.code).toBe('STREAM_CLOSED')
    expect(turnEnd?.error?.message).toContain(GOAL_RESUME_GUIDANCE)
    expect(turnEnd?.error?.message).toBe(`回答到一半断开了，自动重来 2 次还是断开。${GOAL_RESUME_GUIDANCE}`)

    // 释放占位后再推进一个保温周期，验证已停用的第三 Go 账号全程 0 推理、0 保温、0 查额、0 物理准备调用
    if (releaseHolder) await releaseHolder()
    await pass(DEFAULT_WARM_INTERVAL_MS + 10_000)
    expect(wirePosts.filter(w => w.key === KEY_C)).toEqual([])
    expect(usageAuths.filter(a => a === `Bearer ${KEY_C}`)).toEqual([])
    expect(host.prepared.filter(p => p.provider === THIRD_GO)).toEqual([])
    expect(turnEnd?.error?.message).not.toContain(KEY_C)
  })
})

// =============================================================================
// 组合 D：work-routes.json = ["go","ollama"] + 第三方按量 + Command Code + 自定义 Go + 官方关
// =============================================================================
describe('组合 D · work-routes.json = ["go","ollama"] + deepinfra 旧记录 + Command Code + 自定义 Go my-other-go + 官方关', () => {
  it('D1 · T3 会话严格仅走 go（含 my-other-go）/ ollama，第三方按量与 Command Code 严格 0 请求，官方关时 0 付费且篡改文件 fail-closed', async () => {
    const KEY_GO1 = 'offline-combo-d-go-1'
    const KEY_CUSTOM_GO = 'offline-combo-d-custom-go'
    const KEY_OLLAMA = 'offline-combo-d-ollama'
    const KEY_CC = 'offline-combo-d-cc'
    const KEY_DI = 'offline-combo-d-deepinfra'
    const KEY_DS = 'offline-combo-d-official'

    let go1Spent = false
    let customGoSpent = false
    let ollamaSpent = false

    const posts: { target: string; auth: string | null }[] = []
    const ccPosts: string[] = []
    const diHits: string[] = []
    const officialHits: string[] = []

    const future = () => new Date(Date.now() + 3_600_000).toISOString()
    const host = await hostFixture(c => textReply(c.body.model, 'unused'), {
      mutable: true,
      providers: {
        [CUSTOM_GO]: customGoProfile('FIXTURE_CUSTOM_GO'),
        'command-code': commandCodeProfile('FIXTURE_CC'),
        deepinfra: deepInfraProfile('FIXTURE_DI'),
        deepseek: deepSeekOfficialProfile('FIXTURE_DS'),
      } as never,
      credentials: {
        A10_FIXTURE_GO: KEY_GO1,
        FIXTURE_CUSTOM_GO: KEY_CUSTOM_GO,
        A10_FIXTURE_OLLAMA: KEY_OLLAMA,
        FIXTURE_CC: KEY_CC,
        FIXTURE_DI: KEY_DI,
        FIXTURE_DS: KEY_DS,
      },
      goUsage: auth => {
        const spent = auth === `Bearer ${KEY_CUSTOM_GO}` ? customGoSpent : go1Spent
        return Response.json({
          usage: {
            rolling: { percent: spent ? 100 : 10, status: spent ? 'rate-limited' : 'ok', resetsAt: future() },
            weekly: { percent: 10, status: 'ok', resetsAt: future() },
            monthly: { percent: 10, status: 'ok', resetsAt: future() },
          },
        })
      },
      ollamaBalance: () => Response.json({ included: { balance_usd: ollamaSpent ? 0 : 12, allowance_usd: 20 } }),
    })
    cleanStack.push(() => host.close())

    const inner = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      const url = req.url
      const auth = req.headers.get('authorization')

      if (url.includes('deepinfra.com')) {
        diHits.push(`${req.method} ${url}`)
        return textReply(DI_MODEL, 'DI-LEAK')
      }
      if (url.startsWith(DS_ORIGIN)) {
        officialHits.push(`${req.method} ${url}`)
        return req.method === 'GET'
          ? Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '99.00' }] })
          : textReply('deepseek-flash', 'OFFICIAL-LEAK')
      }
      if (url.startsWith(CC_ORIGIN)) {
        if (req.method === 'GET' && url.endsWith('/alpha/billing/credits')) {
          return Response.json({ credits: { monthlyCredits: 90, freeCredits: 0, purchasedCredits: 0 } })
        }
        if (req.method === 'GET' && url.endsWith('/alpha/billing/subscriptions')) {
          return Response.json({ subscriptions: [{ status: 'active', currentPeriodEnd: future() }] })
        }
        if (req.method === 'GET' && url.endsWith('/alpha/usage/summary')) {
          return Response.json({ totalCost: 5 })
        }
        if (req.method === 'POST' && url === CC_WIRE) {
          ccPosts.push(url)
          posts.push({ target: 'command-code', auth })
          return textReply(CC_MODEL, 'CC-REPLY')
        }
      }
      if (req.method === 'POST' && url === GO_WIRE) {
        const target = auth === `Bearer ${KEY_CUSTOM_GO}` ? CUSTOM_GO : 'opencode-go'
        posts.push({ target, auth })
        return textReply(GO_MODEL, `REPLY-${target}`)
      }
      if (req.method === 'POST' && url === OLLAMA_WIRE) {
        posts.push({ target: 'ollama', auth })
        return textReply('deepseek-v4.1-flash:1214', 'REPLY-ollama')
      }
      return inner(req)
    })

    // 启动前预置 SQLite：内置 go-1 / ollama-1 + 自定义 Go my-other-go + 旧版 deepinfra (enabled:true, paidApproved:true)
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    const sqliteFile = join(stateDir, 'endpoints.sqlite')
    const seedStore = new LocalEndpointStore(sqliteFile, planForDesktop(DEFAULT_REGISTRY))
    try {
      const plan = seedStore.read()
      plan.groups.push({ id: 'go-custom', route: 'go', label: '自定义 Go', limit: 2 })
      plan.endpoints.push({
        id: 'go-2', route: 'go', group: 'go-custom', label: '自定义 Go', limit: 2,
        enabled: true, providerRef: CUSTOM_GO,
      })
      plan.groups.push({ id: 'deepinfra-main', route: 'deepinfra', label: 'DeepInfra', limit: 2 })
      plan.endpoints.push({
        id: 'deepinfra-1', route: 'deepinfra', group: 'deepinfra-main', label: 'DeepInfra', limit: 2,
        enabled: true, paidApproved: true, providerRef: 'deepinfra',
      })
      seedStore.save(plan)
    } finally { seedStore.close() }

    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const service = host.ctx.get('smartFlashSubscriptions')!
    await host.create('owner')
    await host.create('t3-combo-hist')
    await host.create('t3-combo-custom-go')
    await host.create('t3-combo-ollama')
    await host.create('t3-combo-blocked')

    // 加入健康 Command Code，并确认 deepinfra 已强制停用、官方开关为关
    await rpc(host, 'owner', { kind: 'changePlan', change: { addProvider: 'command-code' } })
    const readyView = await rpc(host, 'owner', { kind: 'refresh' }) as unknown as LiveView
    expect(readyView.channels.find(c => c.id === 'deepseek-api')?.enabled).toBe(false)
    expect(readyView.endpoints.find(e => e.providerRef === 'deepinfra')).toMatchObject({ enabled: false, paidApproved: false })
    expect(readyView.meters['command-code']).toMatchObject({ eligible: true, includedUsd: 90 })

    // 写入 work-routes.json 之前，先让 t3-combo-hist 在 go+ollama 耗尽时跑过一次 Command Code（制造既有历史粘性！）
    go1Spent = true; customGoSpent = true; ollamaSpent = true
    await rpc(host, 'owner', { kind: 'refresh' })
    const preHist = await sendOnceLogical(host.ctx, 't3-combo-hist', 'pre-restriction cc history', { sourceKind: 'agent-message', timeoutMs: 5_000 })
    expect(preHist.end?.kind).toBe('stop')
    expect(ccPosts).toHaveLength(1)
    const ccBaseline = ccPosts.length

    // 现在写入 work-routes.json = ["go", "ollama"]
    const workRoutesFile = join(stateDir, 'work-routes.json')
    writeFileSync(workRoutesFile, JSON.stringify(['go', 'ollama']))
    expect(service.project!('t3-combo-custom-go').subscriptionRoutes).toEqual(['go', 'ollama'])
    expect(service.project!('t3-combo-custom-go').meters).not.toHaveProperty('command-code')

    // D1.1：opencode-go 与 ollama 耗尽，自定义 Go my-other-go 健康 -> T3 必须合法走 my-other-go！
    go1Spent = true; customGoSpent = false; ollamaSpent = true
    await rpc(host, 'owner', { kind: 'refresh' })
    const rCustomGo = await sendOnceLogical(host.ctx, 't3-combo-custom-go', 't3 use custom go', { sourceKind: 'agent-message', timeoutMs: 5_000 })
    expect(rCustomGo.end?.kind).toBe('stop')
    expect(rCustomGo.replyText).toBe(`REPLY-${CUSTOM_GO}`)
    expect(posts.at(-1)).toEqual({ target: CUSTOM_GO, auth: `Bearer ${KEY_CUSTOM_GO}` })
    expect(ccPosts).toHaveLength(ccBaseline)
    expect(diHits).toEqual([])
    expect(officialHits).toEqual([])

    // D1.2：两个 Go 账号全耗尽，ollama 健康 -> T3 必须走 ollama！
    go1Spent = true; customGoSpent = true; ollamaSpent = false
    await rpc(host, 'owner', { kind: 'refresh' })
    const rOllama = await sendOnceLogical(host.ctx, 't3-combo-ollama', 't3 use ollama', { sourceKind: 'agent-message', timeoutMs: 5_000 })
    expect(rOllama.end?.kind).toBe('stop')
    expect(rOllama.replyText).toBe('REPLY-ollama')
    expect(posts.at(-1)).toEqual({ target: 'ollama', auth: `Bearer ${KEY_OLLAMA}` })
    expect(ccPosts).toHaveLength(ccBaseline)
    expect(diHits).toEqual([])
    expect(officialHits).toEqual([])

    // D1.3：go（含 my-other-go）与 ollama 全耗尽，而 Command Code 健康在线 ->
    //       新 T3、带 Command Code 历史的 T3、以及 T3 辅助请求（compaction）均严格被挡！
    go1Spent = true; customGoSpent = true; ollamaSpent = true
    await rpc(host, 'owner', { kind: 'refresh' })
    const rBlockedNew = await sendOnceLogical(host.ctx, 't3-combo-blocked', 't3 blocked new', { sourceKind: 'agent-message', timeoutMs: 1_500 })
    const rBlockedHist = await sendOnceLogical(host.ctx, 't3-combo-hist', 't3 blocked existing cc history', { sourceKind: 'agent-message', timeoutMs: 1_500 })
    const rBlockedAux = await sendOnceLogical(host.ctx, 't3-combo-blocked', 't3 aux compaction', { purpose: 'compaction', sourceKind: 'agent-message', timeoutMs: 1_500 })
    expect(rBlockedNew.end?.kind).toBe('error')
    expect(rBlockedHist.end?.kind).toBe('error')
    expect(rBlockedAux.end?.kind).toBe('error')
    expect(ccPosts, 'work-routes=["go","ollama"] 下 T3 绝不得触达 Command Code').toHaveLength(ccBaseline)
    expect(diHits, 'deepinfra 全程必须 0 请求').toEqual([])
    expect(officialHits, '官方余额关闭时全程 0 推理与 0 查额').toEqual([])

    // D1.4：防空过正对照 —— 同一时刻个人 owner 会话仍可正常走 Command Code（且 deepinfra 与官方仍 0 请求）
    const rOwner = await sendOnceLogical(host.ctx, 'owner', 'personal session can still use command-code', { timeoutMs: 5_000 })
    expect(rOwner.end?.kind).toBe('stop')
    expect(rOwner.replyText).toBe('CC-REPLY')
    expect(ccPosts).toHaveLength(ccBaseline + 1)
    expect(diHits).toEqual([])
    expect(officialHits).toEqual([])

    // D1.5：异常/篡改 work-routes.json（放入 command-code 或写坏 JSON）必须 fail-closed（T3 零越界）
    go1Spent = false; customGoSpent = false; ollamaSpent = false
    await rpc(host, 'owner', { kind: 'refresh' })
    const ccBeforeTamper = ccPosts.length
    for (const bad of [JSON.stringify(['go', 'command-code']), '{broken-json']) {
      writeFileSync(workRoutesFile, bad)
      expect(service.project!('t3-combo-blocked').subscriptionRoutes).toEqual([])
      const rBad = await sendOnceLogical(host.ctx, 't3-combo-blocked', 'fail-closed check', { sourceKind: 'agent-message', timeoutMs: 1_500 })
      expect(rBad.end?.kind).toBe('error')
    }
    expect(ccPosts).toHaveLength(ccBeforeTamper)
    expect(diHits).toEqual([])
    expect(officialHits).toEqual([])
    unlinkSync(workRoutesFile)
  })
})
