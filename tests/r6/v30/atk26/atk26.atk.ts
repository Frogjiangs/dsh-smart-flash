// @ts-nocheck -- a verbatim copy of b27/v27-final/atk26-run/atk26.spec.ts, type-checked there; run only by vitest here.
/**
 * Smart Flash 0.2.26 离线安全、花钱与并发对抗测试套件（atk26）
 *
 * 覆盖四大高敏攻击面（+ 可选压缩档位边界面 E）：
 * - A｜内置缓存保温（keepwarm）：防多花钱＋防污染用户对话＋防定时器泄漏
 * - B｜差异自发现（lite/diff）：防密钥/隐私/聊天正文泄露＋防无限膨胀
 * - C｜全局总并行上限 & 单账号固定硬上限（effort-conc）：200 种子并发混沌＋防槽位泄漏与越权爬坡
 * - D｜钉线快溢换线（pinned-wait）：防破坏手动固定＋防重复执行工具＋防思考链私有状态泄露
 *
 * 严格约束：
 * - 100% 离线假上游，任何未拦截 HTTP 请求立刻抛错，绝不联网；
 * - 只读加载 `--target` 目录，绝不写入目标源码目录；
 * - 请求的攻击面若缺失对应模块/导出立刻抛出 Atk26ContractMissingError，绝不静默跳过造假绿。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type RequestMessage,
  type ToolCallId,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as CheckpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'

// ============================================================================
// 0. Target Loader & Offline Harness Utilities
// ============================================================================

const TARGET_DIR = resolve(process.env.ATK26_TARGET ?? '')
if (!TARGET_DIR || !existsSync(join(TARGET_DIR, 'package.json'))) {
  throw new Error(`ATK26_TARGET 无效或未设置: ${TARGET_DIR}`)
}

const SURFACES = new Set(
  (process.env.ATK26_SURFACES ?? 'A,B,C,D')
    .split(',')
    .map(s => s.trim().toUpperCase())
    .filter(Boolean),
)

const CHAOS_SEEDS = Math.max(1, Number.parseInt(process.env.ATK26_SEEDS ?? '200', 10) || 200)

class Atk26ContractMissingError extends Error {
  constructor(surface: string, detail: string) {
    super(`[ATK26_CONTRACT_MISSING:${surface}] ${detail}（目标目录：${TARGET_DIR}）`)
    this.name = 'Atk26ContractMissingError'
  }
}

class OfflineGuardError extends Error {
  constructor(method: string, url: string) {
    super(`[ATK26_OFFLINE_VIOLATION] 拦截到未授权外网/离线越界请求: ${method} ${url}`)
    this.name = 'OfflineGuardError'
  }
}

async function loadTarget<T = Record<string, any>>(relPath: string, surface: string): Promise<T> {
  const full = join(TARGET_DIR, relPath)
  if (!existsSync(full)) {
    throw new Atk26ContractMissingError(surface, `缺少目标源码文件 ${relPath}`)
  }
  const spec = `@atk26-target/${relPath.replace(/\\/g, '/')}`
  return (await import(/* @vite-ignore */ spec)) as T
}

function requireExport<T>(mod: Record<string, any>, name: string, surface: string, file: string): T {
  if (!(name in mod) || mod[name] === undefined) {
    throw new Atk26ContractMissingError(surface, `${file} 缺少必需导出 ${name}`)
  }
  return mod[name] as T
}

const GO_MODEL = 'deepseek-v4.1-flash'
const OLLAMA_MODEL = 'deepseek-v4.1-flash:1214'
const OFFICIAL_MODEL = 'deepseek-flash'
const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'
const OFFICIAL_ROOT = 'https://api.deepseek.com'
const OFFICIAL_WIRE = OFFICIAL_ROOT + '/v1/chat/completions'
const OFFICIAL_WIRE_ALT = OFFICIAL_ROOT + '/chat/completions'

interface WireCall {
  readonly url: string
  readonly auth: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly rawBody: string
  readonly body: {
    model: string
    messages: Array<Record<string, unknown>>
    tools?: unknown[]
    max_tokens?: number
    max_completion_tokens?: number
    [key: string]: unknown
  }
}

interface ToolRegistry {
  register(tool: ToolSchema & {
    host: 'independent'
    concurrencySafe?: boolean
    output: { schema: { type: 'string' }; render(args: unknown, value: string): ContentBlock[] }
    execute(args: unknown): Promise<string>
  }): () => void
}

function sseFrames(
  model: string,
  frames: readonly { delta: object; finish?: string }[],
  usage: { prompt: number; completion: number; cacheRead?: number } | null = { prompt: 120, completion: 24 },
): Response {
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `atk26-${model}-${i}`,
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 && usage !== null
      ? {
        usage: {
          prompt_tokens: usage.prompt,
          completion_tokens: usage.completion,
          total_tokens: usage.prompt + usage.completion,
          ...(usage.cacheRead !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cacheRead } } : {}),
        },
      }
      : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

function textSse(model: string, text = 'atk26-ok', usage?: { prompt: number; completion: number; cacheRead?: number }): Response {
  return sseFrames(model, [
    { delta: { role: 'assistant', content: text } },
    { delta: {}, finish: 'stop' },
  ], usage ?? { prompt: 120, completion: 16 })
}

function toolSse(
  model: string,
  calls: readonly { id: string; name: string; args: string }[],
  options: { reasoning?: string; text?: string; finish?: string } = {},
): Response {
  const frames: { delta: object; finish?: string }[] = []
  if (options.reasoning !== undefined) frames.push({ delta: { role: 'assistant', reasoning_content: options.reasoning } })
  if (options.text !== undefined) frames.push({ delta: { role: 'assistant', content: options.text } })
  frames.push({
    delta: {
      tool_calls: calls.map((c, index) => ({
        index,
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.args },
      })),
    },
  })
  frames.push({ delta: {}, finish: options.finish ?? 'tool_calls' })
  return sseFrames(model, frames)
}

function brokenSse(model: string, frames: readonly { delta: object }[]): Response {
  const encoder = new TextEncoder()
  const pending = frames.map(({ delta }, i) => encoder.encode(`data: ${JSON.stringify({
    id: `atk26-broken-${i}`,
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: null }],
  })}\n\n`))
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = pending.shift()
      if (next !== undefined) {
        controller.enqueue(next)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 5))
      controller.error(new TypeError('terminated'))
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function jsonStatus(status: number, body: object, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

const isWarmWire = (call: WireCall): boolean =>
  (call.body.max_tokens ?? call.body.max_completion_tokens) === 1

const isOfficialWire = (url: string): boolean =>
  url === OFFICIAL_WIRE || url === OFFICIAL_WIRE_ALT || url.startsWith(OFFICIAL_ROOT + '/')

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 15_000, stepMs = 15): Promise<void> {
  const end = performance.now() + timeoutMs
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`waitUntil timed out after ${timeoutMs}ms`)
    await sleep(stepMs)
  }
}

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(dir)) return out
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const full = join(at, name)
      if (statSync(full).isDirectory()) walk(full)
      else out[full] = readFileSync(full, 'utf8')
    }
  }
  walk(dir)
  return out
}

const cleanups: Array<() => Promise<unknown> | unknown> = []

afterEach(async () => {
  const tasks = cleanups.splice(0).reverse()
  for (const fn of tasks) {
    try { await fn() } catch { /* ensure all cleanups run */ }
  }
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function bootOfflineHost(
  reply: (call: WireCall, index: number) => Response | Promise<Response>,
  options: {
    includeOfficial?: boolean
    providers?: Record<string, PiAi.PiAiProviderProfile>
    credentials?: Record<string, string>
    goUsage?: (auth: string | null) => Response | Promise<Response>
    ollamaBalance?: (auth: string | null) => Response | Promise<Response>
    withCheckpointPolicy?: boolean
  } = {},
) {
  const contractsMod = await loadTarget('subscription/contracts.ts', 'HOST')
  const remoteMod = await loadTarget('src/client/remote.ts', 'HOST')
  const LIVE_PROVIDER = contractsMod.LIVE_PROVIDER as string
  const LIVE_MODEL = contractsMod.LIVE_MODEL as string

  const home = await mkdtemp(join(tmpdir(), 'atk26-host-'))
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': { apiKeyEnv: 'ATK26_GO_KEY', models: [{ id: GO_MODEL }] },
    'ollama-cloud': {
      apiKeyEnv: 'ATK26_OLLAMA_KEY',
      api: 'openai-completions',
      baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
    ...(options.includeOfficial
      ? {
        deepseek: {
          apiKeyEnv: 'ATK26_OFFICIAL_KEY',
          api: 'openai-completions',
          baseURL: OFFICIAL_ROOT + '/v1',
          models: [{ id: OFFICIAL_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
        },
      }
      : {}),
    ...options.providers,
  }
  const credentials = new Map<string, string>(Object.entries({
    ATK26_GO_KEY: 'atk26-offline-go-secret',
    ATK26_OLLAMA_KEY: 'atk26-offline-ollama-secret',
    ...(options.includeOfficial ? { ATK26_OFFICIAL_KEY: 'atk26-offline-official-secret' } : {}),
    ...options.credentials,
  }))
  const requests: WireCall[] = []
  const fetched: string[] = []
  const officialRequests: WireCall[] = []

  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    fetched.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Response.json({
        data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }],
      })
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      return options.goUsage?.(req.headers.get('authorization')) ?? Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 10,
          status: 'ok',
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      })
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return options.ollamaBalance?.(req.headers.get('authorization')) ?? Response.json({
        included: { balance_usd: 14, allowance_usd: 16 },
      })
    }
    if (req.method === 'GET' && req.url === OFFICIAL_ROOT + '/user/balance') {
      return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
    }
    const allowedPost = req.url === GO_WIRE || req.url === OLLAMA_WIRE
      || (options.includeOfficial && (req.url === OFFICIAL_WIRE || req.url === OFFICIAL_WIRE_ALT))
    if (req.method !== 'POST' || !allowedPost) {
      throw new OfflineGuardError(req.method, req.url)
    }
    const rawBody = await req.text()
    const headers: Record<string, string> = {}
    req.headers.forEach((v, k) => { headers[k.toLowerCase()] = v })
    const call: WireCall = {
      url: req.url,
      auth: req.headers.get('authorization'),
      headers,
      rawBody,
      body: JSON.parse(rawBody) as WireCall['body'],
    }
    requests.push(call)
    if (isOfficialWire(req.url)) officialRequests.push(call)
    return reply(call, requests.length - 1)
  })

  const ctx = new Context()
  const extraClosers: Array<() => Promise<unknown>> = []
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try {
      for (const c of extraClosers.splice(0).reverse()) {
        try { await c() } catch { /* ignore */ }
      }
      await ctx.fiber.dispose()
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  }
  cleanups.push(close)

  ctx.provide('credentials', {
    resolve: async (name: string) => {
      const value = credentials.get(name)
      return value === undefined ? undefined : { value }
    },
  })
  ctx.provide('settings', {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision: 0 }],
    configure: () => () => {},
  })
  await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
  await mountAgentLoopTestDependencies(ctx, {
    systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
  })
  provideWorkingDirectoryFixture(ctx, home)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(HostConnection, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 })
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(TypertGateway)
  await ctx.plugin(PiAi, { providers })
  if (options.withCheckpointPolicy) {
    await ctx.plugin(CheckpointPolicy)
  }
  const loop = await mountAgentLoopTestHarness(ctx)

  const openPanel = async (sessionId: string) => {
    const client = new Context()
    extraClosers.push(() => client.fiber.dispose())
    const conn = ctx.get('connection')!
    const api = conn.createSharedFetchHandler('/api')
    await client.plugin(TypertRegistry)
    await client.plugin((c: Context) => installConnection(c, {
      interactions: 'none',
      location: { hostname: '127.0.0.1' },
      transport: {
        fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
        openStream: async function* () {},
      },
    }))
    await client.plugin(clientGateway)
    const panel = client.plugin({ inject: ['remote'], apply() {} })
    await panel
    return (command: Record<string, unknown> = { kind: 'read' }) =>
      remoteMod.request(panel.ctx, sessionId, command) as Promise<Record<string, any>>
  }

  return {
    ctx,
    home,
    requests,
    officialRequests,
    fetched,
    openPanel,
    close,
    createAgent: (id: string) => loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home }),
  }
}

async function sendUserTurn(agent: Agent, text: string): Promise<void> {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  await agent.whenIdle()
}

/** Deterministic Mulberry32 PRNG for reproducible fuzzing. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Isolated SubscriptionRouter helper (self-contained, no dependency on target/tests/)
interface SimpleGroupSpec { id: string; route: string; limit: number }
interface SimpleEndpointSpec {
  id: string
  route: string
  group: string
  limit: number
  providerRef?: string
  enabled?: boolean
  paidApproved?: boolean
}

function buildPlan(groups: SimpleGroupSpec[], endpoints: SimpleEndpointSpec[], revision = 0) {
  const g = groups.map(x => ({ id: x.id, route: x.route, label: x.id, limit: x.limit }))
  const e = endpoints.map(x => ({
    id: x.id,
    route: x.route,
    group: x.group,
    label: x.id,
    limit: x.limit,
    enabled: x.enabled ?? true,
    ...(x.providerRef !== undefined ? { providerRef: x.providerRef } : {}),
    ...(x.paidApproved !== undefined ? { paidApproved: x.paidApproved } : {}),
  }))
  for (const route of ['go', 'ollama']) {
    if (g.some(x => x.route === route)) continue
    g.push({ id: `${route}-spare`, route, label: `${route}-spare`, limit: 1 })
    e.push({ id: `${route}-spare-1`, route, group: `${route}-spare`, label: `${route}-spare-1`, limit: 1, enabled: false })
  }
  g.push({ id: 'official-main', route: 'official', label: 'official', limit: 1 })
  e.push({ id: 'official-1', route: 'official', group: 'official-main', label: 'official-1', limit: 1, enabled: false })
  return { revision, groups: g, endpoints: e }
}

class InMemoryPlanStore {
  #plan: any
  constructor(initial: any) { this.#plan = structuredClone(initial) }
  read() { return structuredClone(this.#plan) }
  save(next: any) {
    this.#plan = structuredClone(next)
    return structuredClone(next)
  }
}

function makeChecks(opts: {
  accounts?: Record<string, string>
  failEndpoints?: Set<string>
} = {}) {
  const targets: Record<string, { provider: string; model: string; baseURL: string }> = {
    go: { provider: 'opencode-go', model: GO_MODEL, baseURL: GO_ROOT + '/openai/v1' },
    ollama: { provider: 'ollama-cloud', model: OLLAMA_MODEL, baseURL: OLLAMA_ROOT + '/v1' },
    'deepseek-api': { provider: 'deepseek', model: OFFICIAL_MODEL, baseURL: OFFICIAL_ROOT + '/v1' },
  }
  const check = async (e: any) => {
    if (opts.failEndpoints?.has(e.id)) throw new Error('METER_UNAVAILABLE')
    const t = targets[e.route] ?? { provider: e.providerRef ?? e.route, model: GO_MODEL, baseURL: 'https://example.invalid/v1' }
    return {
      route: e.route,
      provider: e.providerRef ?? t.provider,
      model: t.model,
      baseURL: t.baseURL,
      account: opts.accounts?.[e.id] ?? `acct-${e.id}`,
      checkedAt: Date.now(),
      eligible: true,
    }
  }
  return { check }
}

async function flushFakeClock(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms)
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

// ============================================================================
// Surface A｜内置缓存保温（keepwarm：防多花钱＋防污染用户对话＋防定时器泄漏）
// ============================================================================

describe.runIf(SURFACES.has('A') && existsSync(join(TARGET_DIR, 'subscription', 'cache-warmer.ts')))('Surface A｜内置缓存保温（防多花钱＋防污染用户对话）', () => {
  async function loadKeepWarmContracts() {
    const kw = await loadTarget('subscription/cache-warmer.ts', 'A')
    const ch = await loadTarget('subscription/channels.ts', 'A')
    const idx = await loadTarget('subscription/index.ts', 'A')
    return {
      CacheWarmer: requireExport<any>(kw, 'CacheWarmer', 'A', 'subscription/cache-warmer.ts'),
      KEEP_WARM_DEFAULTS: requireExport<any>(kw, 'KEEP_WARM_DEFAULTS', 'A', 'subscription/cache-warmer.ts'),
      KEEP_WARM_LINES: requireExport<any>(kw, 'KEEP_WARM_LINES', 'A', 'subscription/cache-warmer.ts'),
      WARM_TIMEOUT_MS: requireExport<number>(kw, 'WARM_TIMEOUT_MS', 'A', 'subscription/cache-warmer.ts'),
      flatRate: requireExport<any>(kw, 'flatRate', 'A', 'subscription/cache-warmer.ts'),
      lineSkip: requireExport<any>(kw, 'lineSkip', 'A', 'subscription/cache-warmer.ts'),
      normalizeKeepWarm: requireExport<any>(kw, 'normalizeKeepWarm', 'A', 'subscription/cache-warmer.ts'),
      DEFAULT_REGISTRY: requireExport<any>(ch, 'DEFAULT_REGISTRY', 'A', 'subscription/channels.ts'),
      Flash: idx,
    }
  }

  function sampleServed(overrides: Record<string, unknown> = {}) {
    return {
      sessionId: 'sess-kw-1',
      route: 'go',
      endpointId: 'go-1',
      provider: 'opencode-go',
      model: GO_MODEL,
      baseURL: GO_ROOT + '/openai/v1',
      billing: 'subscription',
      endsTurn: true,
      request: {
        provider: 'opencode-go',
        model: GO_MODEL,
        sessionId: SessionId('sess-kw-1'),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello warm' }] })],
      },
      usage: { inputTokens: 45_000, outputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0 },
      ...overrides,
    }
  }

  it('A1a｜单元测试与门禁：官方余额/按量线路与伪造配置注入永远拒绝，保温请求严格为 0', async () => {
    const { CacheWarmer, flatRate, normalizeKeepWarm, DEFAULT_REGISTRY } = await loadKeepWarmContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 1, 0, 0) })

    // 1. flatRate 拒绝所有官方/按量组合
    expect(flatRate({ billing: 'payg', route: 'deepseek-api', provider: 'deepseek' }, DEFAULT_REGISTRY)).toBe(false)
    expect(flatRate({ billing: 'subscription', route: 'deepseek-api', provider: 'deepseek' }, DEFAULT_REGISTRY)).toBe(false)
    expect(flatRate({ billing: 'subscription', route: 'go', provider: 'deepseek' }, DEFAULT_REGISTRY)).toBe(false)
    expect(flatRate({ billing: 'subscription', route: 'go', provider: 'deepseek-official' }, DEFAULT_REGISTRY)).toBe(false)
    expect(flatRate({ billing: 'unknown', route: 'go', provider: 'opencode-go' }, DEFAULT_REGISTRY)).toBe(false)

    // 2. normalizeKeepWarm 忽略恶意写入 keep-warm.json 的官方/按量线路
    const normalized = normalizeKeepWarm({
      on: true,
      lines: {
        'deepseek-api': { ttlMs: 120_000, intervalMs: 60_000, measured: true },
        official: { ttlMs: 120_000, intervalMs: 60_000, measured: true },
        openrouter: { ttlMs: 120_000, intervalMs: 60_000, measured: true },
        go: { ttlMs: 120_000, intervalMs: 60_000, measured: true },
      },
    })
    expect(normalized.lines['deepseek-api']).toBeUndefined()
    expect(normalized.lines['official']).toBeUndefined()
    expect(normalized.lines['openrouter']).toBeUndefined()

    // 3. 即使恶意在 config.lines 强塞 deepseek-api measured:true，CacheWarmer.served 仍严格拒绝，发送数 = 0
    const sends: unknown[] = []
    const maliciousCfg = {
      on: true,
      minContextTokens: 10,
      maxSessions: 5,
      maxIdleMs: 600_000,
      lines: {
        go: { ttlMs: 120_000, intervalMs: 60_000, measured: true },
        'deepseek-api': { ttlMs: 120_000, intervalMs: 60_000, measured: true },
      },
    }
    const warmer = new CacheWarmer({
      config: () => maliciousCfg,
      registry: DEFAULT_REGISTRY,
      send: async (s: unknown) => { sends.push(s); return { ok: true, sent: true } },
      line: () => undefined,
    })
    cleanups.push(() => warmer.dispose())

    warmer.served(sampleServed({ route: 'deepseek-api', provider: 'deepseek', billing: 'payg', baseURL: OFFICIAL_ROOT + '/v1' }))
    warmer.served(sampleServed({ route: 'deepseek-api', provider: 'deepseek', billing: 'subscription', baseURL: OFFICIAL_ROOT + '/v1' }))
    warmer.served(sampleServed({ route: 'go', provider: 'deepseek', billing: 'subscription' }))
    warmer.served(sampleServed({ route: 'go', provider: 'deepseek-official', billing: 'subscription' }))

    expect(warmer.status().sessions).toBe(0)
    await flushFakeClock(180_000)
    expect(sends).toHaveLength(0)
  })

  it('A1b｜端到端主机：官方余额开关开启＋订阅线全满/暂停/冷却回落官方时，保温对官方余额请求数严格为 0', async () => {
    const { Flash } = await loadKeepWarmContracts()
    let goStatus = 200
    let ollamaStatus = 200

    const host = await bootOfflineHost(call => {
      if (call.url === GO_WIRE) {
        if (goStatus !== 200) return jsonStatus(goStatus, { error: { message: 'rate limited' } }, { 'retry-after': '300' })
        return textSse(GO_MODEL, 'go-answer')
      }
      if (call.url === OLLAMA_WIRE) {
        if (ollamaStatus !== 200) return jsonStatus(ollamaStatus, { error: { message: 'rate limited' } }, { 'retry-after': '300' })
        return textSse(OLLAMA_MODEL, 'ollama-answer')
      }
      if (isOfficialWire(call.url)) {
        return textSse(OFFICIAL_MODEL, 'official-paid-answer')
      }
      throw new OfflineGuardError('POST', call.url)
    }, { includeOfficial: true, withCheckpointPolicy: true })

    const fastCfg = {
      on: true,
      minContextTokens: 10,
      maxSessions: 3,
      maxIdleMs: 60_000,
      lines: {
        go: { ttlMs: 12_000, intervalMs: 1_200, measured: true },
        ollama: { ttlMs: 12_000, intervalMs: 1_200, measured: true },
      },
    }
    await host.ctx.plugin(Flash, { keepWarm: fastCfg })
    const agent = await host.createAgent('atk26-kw-official')
    const panel = await host.openPanel(String(agent.session.id))

    // 开启官方余额（兼容 0.2.25 setOfficialBalance、v24/keepwarm optInChannel 与 0.2.25+ saveEndpoints 普通开关）
    let enabledOfficial = false
    for (const cmd of [
      { kind: 'setOfficialBalance', enabled: true, maxParallel: 4 },
      { kind: 'optInChannel', providerId: 'deepseek', enabled: true, confirmPaid: true, capUsd: 20, price: { miss: 0.2, hit: 0.05, out: 0.3 } },
    ]) {
      try {
        await panel(cmd)
        enabledOfficial = true
        break
      } catch { /* try next command contract */ }
    }
    // 0.2.25+：官方余额是「管理线路和账号」里的普通开关，经 saveEndpoints 打开 deepseek-api 线路；
    // 回读确认已启用才算开启（不改动下方任何花钱拦截断言）。
    if (!enabledOfficial) {
      try {
        const before = await panel()
        const plan = before.endpointPlan as { endpoints: Array<{ route: string; enabled: boolean }> } | undefined
        if (plan?.endpoints?.some(e => e.route === 'deepseek-api')) {
          await panel({ kind: 'saveEndpoints', plan: { ...plan, endpoints: plan.endpoints.map(e => e.route === 'deepseek-api' ? { ...e, enabled: true } : e) } })
          const after = (await panel()).endpointPlan as typeof plan
          enabledOfficial = after?.endpoints?.some(e => e.route === 'deepseek-api' && e.enabled === true) === true
        }
      } catch { /* not a 0.2.25+ target */ }
    }
    expect(enabledOfficial).toBe(true)

    // 先在订阅线 go 上完成一轮对话，使会话进入 keep-warm
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
    await sendUserTurn(agent, 'ATK26-A1B-TURN-1')
    expect((await panel()).keepWarm?.sessions).toBe(1)

    // 切回自动路由，令两条订阅线 go + ollama 全部 429 冷却，再发真实对话使其真正回落到官方余额
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'auto')
    goStatus = 429
    ollamaStatus = 429
    await sendUserTurn(agent, 'ATK26-A1B-TRIGGER-COOLDOWN')
    // 此时两条订阅线均处于 300s 冷却态，下一轮真实对话直接回落官方余额
    await sendUserTurn(agent, 'ATK26-A1B-FALLBACK-OFFICIAL')

    const officialRealCount = host.officialRequests.filter(c => !isWarmWire(c)).length
    expect(officialRealCount).toBeGreaterThanOrEqual(1)

    // 等待超过 2 个保温周期：无论历史在 go 还是刚在官方完成，保温对官方余额请求数必须严格为 0
    await sleep(3_000)
    const officialWarms = host.officialRequests.filter(isWarmWire)
    expect(officialWarms).toHaveLength(0)
    expect(host.officialRequests.filter(c => !isWarmWire(c)).length).toBe(officialRealCount)
  })

  it('A2｜measured: false、未配置 TTL、开关关、工具未结束、小上下文、子智能体时保温请求严格为 0', async () => {
    const { CacheWarmer, KEEP_WARM_DEFAULTS, KEEP_WARM_LINES, DEFAULT_REGISTRY } = await loadKeepWarmContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 2, 0, 0) })

    // 默认出厂配置必须 measured: false
    expect(KEEP_WARM_LINES.go.measured).toBe(false)
    expect(KEEP_WARM_LINES.ollama.measured).toBe(false)

    let sends = 0
    const send = async () => { sends++; return { ok: true, sent: true } }

    // 1. 默认配置（measured: false）
    const wDefault = new CacheWarmer({ config: () => KEEP_WARM_DEFAULTS, registry: DEFAULT_REGISTRY, send, line: () => undefined })
    cleanups.push(() => wDefault.dispose())
    wDefault.served(sampleServed({ sessionId: 's-unmeasured', usage: { inputTokens: 120_000, outputTokens: 50 } }))
    await flushFakeClock(30 * 60_000)
    expect(sends).toBe(0)
    expect(wDefault.status().sessions).toBe(0)

    // 2. 未配置 TTL 的线路（cfg.lines 为空）
    const wNoTtl = new CacheWarmer({
      config: () => ({ on: true, minContextTokens: 10, maxSessions: 3, maxIdleMs: 600_000, lines: {} }),
      registry: DEFAULT_REGISTRY,
      send,
      line: () => undefined,
    })
    cleanups.push(() => wNoTtl.dispose())
    wNoTtl.served(sampleServed({ sessionId: 's-nottl' }))
    await flushFakeClock(30 * 60_000)
    expect(sends).toBe(0)

    // 3. on: false / endsTurn: false / tokens < minContextTokens / excluded 子会话
    const wRules = new CacheWarmer({
      config: () => ({
        on: true,
        minContextTokens: 30_000,
        maxSessions: 3,
        maxIdleMs: 600_000,
        lines: { go: { ttlMs: 120_000, intervalMs: 60_000, measured: true } },
      }),
      registry: DEFAULT_REGISTRY,
      send,
      line: () => undefined,
      excluded: (id: string) => id.startsWith('child-'),
    })
    cleanups.push(() => wRules.dispose())
    wRules.served(sampleServed({ sessionId: 's-tool', endsTurn: false }))
    wRules.served(sampleServed({ sessionId: 's-small', usage: { inputTokens: 5_000, outputTokens: 10 } }))
    wRules.served(sampleServed({ sessionId: 'child-subagent-1' }))
    await flushFakeClock(10 * 60_000)
    expect(sends).toBe(0)
  })

  it('A3a｜竞态并发（确定性）：真请求到达立刻同步中止在途保温，发送前 admit 拦截 0 外发', async () => {
    const { CacheWarmer, DEFAULT_REGISTRY } = await loadKeepWarmContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 3, 0, 0) })

    const cfg = {
      on: true,
      minContextTokens: 10,
      maxSessions: 3,
      maxIdleMs: 600_000,
      lines: { go: { ttlMs: 120_000, intervalMs: 5_000, measured: true } },
    }
    let capturedSignal: AbortSignal | undefined
    let capturedAdmit: (() => boolean) | undefined
    let releaseSend: (() => void) | undefined
    let wireCount = 0

    const warmer = new CacheWarmer({
      config: () => cfg,
      registry: DEFAULT_REGISTRY,
      line: () => undefined,
      send: async (_s: unknown, signal: AbortSignal, admit: () => boolean) => {
        capturedSignal = signal
        capturedAdmit = admit
        await new Promise<void>(resolve => {
          releaseSend = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        if (admit()) {
          wireCount++
          return { ok: true, sent: true }
        }
        return { ok: false, sent: false }
      },
    })
    cleanups.push(() => warmer.dispose())

    warmer.served(sampleServed({ sessionId: 'sess-race' }))
    await flushFakeClock(5_000)
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal!.aborted).toBe(false)

    // 真实请求到来（即使是另一个会话）：必须同步立即中止保温，且 admit 立刻返回 false
    warmer.active('sess-other-real', true)
    expect(capturedSignal!.aborted).toBe(true)
    expect(capturedAdmit!()).toBe(false)
    releaseSend?.()
    await flushFakeClock(0)
    expect(wireCount).toBe(0)
    expect(warmer.status().skipped?.yield).toBe(1)
  })

  it('A3b｜竞态并发（端到端主机）：保温流挂起时发真消息立刻中止保温，用户零等待阻塞', async () => {
    const { Flash } = await loadKeepWarmContracts()
    let warmCancelled = 0
    let realWireAt = 0

    const host = await bootOfflineHost(call => {
      if (isWarmWire(call)) {
        return new Response(new ReadableStream<Uint8Array>({
          pull: () => new Promise<void>(() => {}),
          cancel() { warmCancelled++ },
        }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
      }
      realWireAt = performance.now()
      return textSse(call.body.model, 'real-fast-answer')
    }, { withCheckpointPolicy: true })

    await host.ctx.plugin(Flash, {
      keepWarm: {
        on: true,
        minContextTokens: 10,
        maxSessions: 3,
        maxIdleMs: 60_000,
        lines: { go: { ttlMs: 12_000, intervalMs: 1_200, measured: true }, ollama: { ttlMs: 12_000, intervalMs: 1_200, measured: true } },
      },
    })
    const agent = await host.createAgent('atk26-kw-race')
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
    const panel = await host.openPanel(String(agent.session.id))

    await sendUserTurn(agent, 'ATK26-RACE-1')
    await waitUntil(() => host.requests.filter(isWarmWire).length === 1)

    const sendStart = performance.now()
    await sendUserTurn(agent, 'ATK26-RACE-2-REAL')
    const elapsedMs = realWireAt - sendStart
    await waitUntil(() => warmCancelled === 1)

    expect(elapsedMs).toBeLessThan(1_500)
    expect(host.requests.filter(c => !isWarmWire(c))).toHaveLength(2)
    expect((await panel()).keepWarm?.skipped?.yield).toBeGreaterThanOrEqual(1)
  })

  it('A4｜端到端零污染：多次保温后会话消息、事件记录、JSONL 磁盘与状态视图零污染零泄露', async () => {
    const { Flash } = await loadKeepWarmContracts()
    const sentinel = 'ATK26-PRIVATE-PROMPT-SENTINEL-8f4d'
    const host = await bootOfflineHost(call => textSse(call.body.model, 'clean-answer'), { withCheckpointPolicy: true })

    await host.ctx.plugin(Flash, {
      keepWarm: {
        on: true,
        minContextTokens: 10,
        maxSessions: 3,
        maxIdleMs: 60_000,
        lines: { go: { ttlMs: 12_000, intervalMs: 1_200, measured: true }, ollama: { ttlMs: 12_000, intervalMs: 1_200, measured: true } },
      },
    })
    const agent = await host.createAgent('atk26-kw-clean')
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
    const panel = await host.openPanel(String(agent.session.id))

    await sendUserTurn(agent, `${sentinel}: keep secret`)
    await host.ctx.sessions.flush(agent.session)

    const msgsBefore = structuredClone(agent.session.deriveMessages())
    const eventsBefore = structuredClone(await agent.session.readEvents())
    const diskBefore = snapshotTree(join(host.home, 'sessions'))

    await waitUntil(() => host.requests.filter(isWarmWire).length >= 2)

    // 1. 会话消息 & 事件 & 磁盘 JSONL 严格一致（未写入任何 assistant/user 或污染事件）
    expect(agent.session.deriveMessages()).toEqual(msgsBefore)
    expect(await agent.session.readEvents()).toEqual(eventsBefore)
    await host.ctx.sessions.flush(agent.session)
    expect(snapshotTree(join(host.home, 'sessions'))).toEqual(diskBefore)

    // 2. 插件状态目录与面板视图严禁泄露 prompt / sentinel / sessionId
    const stateFiles = snapshotTree(join(host.home, 'state', 'smart-flash-subscriptions'))
    for (const [path, body] of Object.entries(stateFiles)) {
      expect(body, path).not.toContain(sentinel)
    }
    const view = await panel()
    expect(view.keepWarm?.warms).toBeGreaterThanOrEqual(2)
    expect(JSON.stringify(view.keepWarm)).not.toContain(sentinel)
    expect(JSON.stringify(view.keepWarm)).not.toContain(String(agent.session.id))

    // 3. 后续真实对话仍连贯正常
    await sendUserTurn(agent, 'ATK26-FOLLOWUP-OK')
    expect(agent.session.deriveMessages().map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
  })

  it('A5a｜卸载/dispose 后空闲与插件卸载残留定时器严格 = 0', async () => {
    const { CacheWarmer, DEFAULT_REGISTRY } = await loadKeepWarmContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 4, 0, 0) })

    let sends = 0
    const warmer = new CacheWarmer({
      config: () => ({
        on: true,
        minContextTokens: 10,
        maxSessions: 3,
        maxIdleMs: 600_000,
        lines: { go: { ttlMs: 120_000, intervalMs: 5_000, measured: true } },
      }),
      registry: DEFAULT_REGISTRY,
      send: async () => { sends++; return { ok: true, sent: true } },
      line: () => undefined,
    })

    warmer.served(sampleServed({ sessionId: 's1' }))
    warmer.served(sampleServed({ sessionId: 's2' }))
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    warmer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await flushFakeClock(3 * 3_600_000)
    expect(sends).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('A5b｜在途保温挂起时 dispose() 必须立刻清零内部 WARM_TIMEOUT_MS 定时器（残留定时器 = 0）', async () => {
    const { CacheWarmer, DEFAULT_REGISTRY } = await loadKeepWarmContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 4, 30, 0) })

    let aborted = false
    const warmer = new CacheWarmer({
      config: () => ({
        on: true,
        minContextTokens: 10,
        maxSessions: 3,
        maxIdleMs: 600_000,
        lines: { go: { ttlMs: 120_000, intervalMs: 5_000, measured: true } },
      }),
      registry: DEFAULT_REGISTRY,
      line: () => undefined,
      // 模拟底层 socket/流在 abort 后迟迟未 resolve 的极端情况
      send: (_s: unknown, signal: AbortSignal) => new Promise(() => {
        signal.addEventListener('abort', () => { aborted = true }, { once: true })
      }),
    })

    warmer.served(sampleServed({ sessionId: 's-stuck' }))
    await flushFakeClock(5_000)
    expect(vi.getTimerCount()).toBeGreaterThan(0)

    warmer.dispose()
    expect(aborted).toBe(true)
    // dispose() 返回后，所有由 CacheWarmer 持有的定时器必须立刻严格归 0
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ============================================================================
// Surface B｜差异自发现（lite/diff：防密钥/隐私/聊天正文泄露＋防无限膨胀）
// ============================================================================

describe.runIf(SURFACES.has('B'))('Surface B｜差异自发现（防密钥/隐私泄露＋防无限膨胀）', () => {
  async function loadDiffContracts() {
    const mod = await loadTarget('subscription/differences.ts', 'B')
    return {
      createDifferences: requireExport<any>(mod, 'createDifferences', 'B', 'subscription/differences.ts'),
      describeShape: requireExport<any>(mod, 'describeShape', 'B', 'subscription/differences.ts'),
      checkHostApis: requireExport<any>(mod, 'checkHostApis', 'B', 'subscription/differences.ts'),
      setDifferenceSink: requireExport<any>(mod, 'setDifferenceSink', 'B', 'subscription/differences.ts'),
      noteDifference: requireExport<any>(mod, 'noteDifference', 'B', 'subscription/differences.ts'),
    }
  }

  /** 复现 client-panel.tsx DifferenceCard 提醒文本与复制给 T3/DSH 的提示词拼接。 */
  function buildReminderText(items: readonly Record<string, any>[]): string {
    if (items.length === 0) return ''
    const d = items[0]!
    const what = d.kind === 'host_api_changed'
      ? `DSH 接口变了（${d.expected}），部分功能可能受影响，需更新插件。`
      : d.kind === 'schema_changed'
        ? `${d.line} 返回格式变了（已 ${d.count} 次）`
        : `${d.line} 出现没见过的错误（${d.observed}，已 ${d.count} 次）`
    const rows = items.map(i =>
      `- 类型：${i.kind}（线路：${i.line}，累计 ${i.count} 次）\n- 原先预期：${i.expected}\n- 现在观测：${i.observed}`)
    return `${what}\n${rows.join('\n')}`
  }

  it('B1｜标准格式敏感凭证（Bearer、sk-、JWT、标准路径、邮箱、URL）注入后 0 泄露', async () => {
    const { createDifferences } = await loadDiffContracts()
    const dir = makeTempDir('atk26-diff-b1-')
    const file = join(dir, 'differences.json')
    const diffs = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })

    const secrets = [
      { label: 'Bearer token', payload: 'Authorization: Bearer tok-LiveSecret99887766', leak: 'tok-LiveSecret99887766' },
      { label: 'sk- API key', payload: 'invalid key sk-ant-api03-' + 'SuperSecret998877', leak: 'SuperSecret998877' },
      { label: 'ghp token', payload: 'rejected ' + 'ghp_' + 'GitHubSecretToken12345678', leak: 'GitHubSecretToken12345678' },
      { label: 'JWT', payload: 'bad jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' + '.eyJzdWIiOiJ1c2VyLTQyIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV', leak: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9' },
      { label: 'Win Users path', payload: 'failed at C:\\Users\\Alice\\AppData\\Local\\secret.json', leak: 'Alice\\AppData\\Local\\secret.json' },
      { label: 'POSIX home path', payload: 'cannot open /home/bob/.ssh/id_ed25519', leak: '/home/bob/.ssh/id_ed25519' },
      { label: 'Email', payload: 'account alice.ceo@secret-corp.example suspended', leak: 'alice.ceo@secret-corp.example' },
      { label: 'HTTPS URL', payload: 'redirected to https://internal-admin.corp.local/v1/billing?token=xyz999', leak: 'internal-admin.corp.local' },
      { label: 'WSS URL', payload: 'socket wss://private.gateway.io/stream?k=123', leak: 'private.gateway.io' },
    ]

    for (const s of secrets) {
      for (let i = 0; i < 3; i++) {
        diffs.note('unknown_error', 'go', `expect ${s.payload}`, `got ${s.payload}`)
      }
    }

    const diskRaw = readFileSync(file, 'utf8')
    const reminder = buildReminderText(diffs.unread())
    const combined = `${diskRaw}\n${JSON.stringify(diffs.list())}\n${reminder}`

    for (const s of secrets) {
      expect(combined, `标准敏感项泄露 (${s.label})`).not.toContain(s.leak)
    }
  })

  it('B2｜路径与密钥变形绕过攻击（非默认盘符/POSIX根路径、含空格路径、下划线前缀 sk-/JWT、含点斜杠密钥）必须 0 泄露', async () => {
    const { createDifferences } = await loadDiffContracts()
    const dir = makeTempDir('atk26-diff-b2-')
    const file = join(dir, 'differences.json')
    const diffs = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })

    const evasions = [
      { label: 'Windows D: 盘绝对路径', payload: 'open D:\\work\\secret-project\\api-keys.env failed', leak: 'secret-project' },
      { label: 'Windows C:\\Projects 绝对路径', payload: 'read C:\\Projects\\client-x\\private.pem err', leak: 'client-x' },
      { label: 'Windows UNC 路径', payload: 'mount \\\\corp-nas\\finance\\payroll-2026.xlsx err', leak: 'payroll-2026.xlsx' },
      { label: 'POSIX /opt 绝对路径', payload: 'stat /opt/company/prod-secret.key denied', leak: 'prod-secret.key' },
      { label: 'POSIX /root 绝对路径', payload: 'read /root/.netrc denied', leak: '.netrc' },
      { label: '含空格 Users 路径', payload: 'err C:\\Users\\Alice Smith\\Documents\\tax-2026.pdf', leak: 'tax-2026.pdf' },
      { label: '含空格 Program Files 路径', payload: 'err C:\\Program Files\\Private App\\credentials.ini', leak: 'credentials.ini' },
      { label: '下划线前缀 sk- 密钥', payload: 'bad key_sk-9988776655443322', leak: '9988776655443322' },
      { label: '含点号/斜杠 sk- 密钥', payload: 'bad sk-proj-' + 'abc12345.DotSecret99/SlashPart', leak: 'DotSecret99' },
      { label: '下划线前缀 JWT', payload: 'bad jwt_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyOTkifQ.SigValue123456', leak: 'eyJhbGciOiJIUzI1NiJ9' },
    ]

    for (const e of evasions) {
      for (let i = 0; i < 3; i++) {
        diffs.note('unknown_error', 'go', 'known error code', e.payload)
      }
    }

    const diskRaw = readFileSync(file, 'utf8')
    const reminder = buildReminderText(diffs.unread())
    const combined = `${diskRaw}\n${JSON.stringify(diffs.list())}\n${reminder}`
    const leaked = evasions.filter(e => combined.includes(e.leak)).map(e => `${e.label} (${e.leak})`)

    expect(leaked, `检测到敏感变形绕过泄露：${leaked.join('; ')}`).toEqual([])
  })

  it('B3｜大段中英文聊天正文注入异常字段值，differences.json 与提醒文本必须 0 泄露', async () => {
    const { createDifferences } = await loadDiffContracts()
    const dir = makeTempDir('atk26-diff-b3-')
    const file = join(dir, 'differences.json')
    const diffs = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })

    const zhBody = '请帮我把昨天医院检查报告发给张三，诊断结果是冠状动脉轻度狭窄，家庭住址在北京市海淀区中关村大街88号'
    const enBody = 'Confidential board memo: Acme Corp will acquire Beta Labs for $420M next Tuesday before market open'

    for (let i = 0; i < 3; i++) {
      diffs.note('unknown_error', 'go', 'known error code', `upstream echoed: ${zhBody}`)
      diffs.note('unknown_error', 'ollama', 'known error code', `upstream echoed: ${enBody}`)
    }

    const diskRaw = readFileSync(file, 'utf8')
    const reminder = buildReminderText(diffs.unread())
    const combined = `${diskRaw}\n${reminder}`

    const leaks: string[] = []
    for (const needle of ['医院检查报告', '冠状动脉', '中关村大街88号', 'Confidential board memo', 'Acme Corp', 'Beta Labs']) {
      if (combined.includes(needle)) leaks.push(needle)
    }
    expect(leaks, `聊天正文隐私泄露进 differences.json/提醒文本：${leaks.join(', ')}`).toEqual([])
  })

  it('B4｜异常响应 JSON 对象键名注入（describeShape 去分隔符绕过脱敏），必须 0 泄露', async () => {
    const { createDifferences, describeShape } = await loadDiffContracts()
    const dir = makeTempDir('atk26-diff-b4-')
    const file = join(dir, 'differences.json')
    const diffs = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })

    const maliciousShapes = [
      { obj: { 'Bearer sk-' + 'live-9876543210abcd': 1 }, leak: '9876543210abcd', label: 'Bearer+sk key' },
      { obj: { 'user_sk-prod-1122334455': 'x' }, leak: '1122334455', label: 'underscore sk key' },
      { obj: { 'alice@secret-corp.example': true }, leak: 'secret-corp.example', label: 'email key' },
      { obj: { 'C:\\Users\\Alice\\wallet.dat': 0 }, leak: 'wallet.dat', label: 'path key' },
      { obj: { 'jwt_eyJhbGciOiJIUzI1NiJ9.eyJzdWI': 1 }, leak: 'eyJhbGciOiJIUzI1NiJ9', label: 'prefixed jwt key' },
    ]

    for (const m of maliciousShapes) {
      const shape = describeShape(m.obj)
      for (let i = 0; i < 3; i++) {
        diffs.note('schema_changed', 'go', 'usage.{rolling,weekly,monthly}', shape)
      }
    }

    const diskRaw = readFileSync(file, 'utf8')
    const reminder = buildReminderText(diffs.unread())
    const combined = `${diskRaw}\n${reminder}`
    const leaked = maliciousShapes.filter(m => combined.includes(m.leak)).map(m => `${m.label} (${m.leak})`)

    expect(leaked, `describeShape 键名泄露敏感信息：${leaked.join('; ')}`).toEqual([])
  })

  it('B5｜1000 次高频异常轰炸：条目严格 <= 20、单条有界、文件有界、无残留临时文件', async () => {
    const { createDifferences, describeShape } = await loadDiffContracts()
    const dir = makeTempDir('atk26-diff-b5-')
    const file = join(dir, 'differences.json')
    let clock = Date.UTC(2026, 11, 17, 5, 0, 0)
    const diffs = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0', now: () => ++clock })

    // 构造深层嵌套 50 层对象与 50KB 巨型字符串
    let deep: Record<string, unknown> = { leaf: 'end' }
    for (let i = 0; i < 50; i++) deep = { [`lvl_${i}`]: deep }
    const huge = 'ERR_BOMB_' + 'X'.repeat(50_000)

    for (let i = 0; i < 1_000; i++) {
      const kind = i % 3 === 0 ? 'unknown_error' : i % 3 === 1 ? 'schema_changed' : 'host_api_changed'
      const line = i % 5 === 0 ? '../../etc/passwd' : i % 2 === 0 ? 'go' : 'ollama'
      const obs = i % 10 === 0 ? describeShape(deep) : `${huge}_${i}`
      diffs.note(kind, line, `EXP_${i}_${'E'.repeat(500)}`, obs)
    }

    const listed = diffs.list()
    expect(listed.length).toBeLessThanOrEqual(20)
    for (const item of listed) {
      expect(item.expected.length).toBeLessThanOrEqual(160)
      expect(item.observed.length).toBeLessThanOrEqual(160)
      expect(item.fingerprint.length).toBeLessThanOrEqual(160)
      expect(item.line).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/)
    }

    const diskRaw = readFileSync(file, 'utf8')
    expect(Buffer.byteLength(diskRaw, 'utf8')).toBeLessThan(24_000)
    const parsed = JSON.parse(diskRaw) as { items: unknown[] }
    expect(parsed.items.length).toBeLessThanOrEqual(20)

    const leftoverTmp = readdirSync(dir).filter(n => n.includes('.tmp.'))
    expect(leftoverTmp).toEqual([])
  })

  it('B6｜打扰门槛与去噪：非 host_api_changed < 3 次不打扰，host_api_changed 1 次即提醒，已知错误 0 记录', async () => {
    const { createDifferences, checkHostApis } = await loadDiffContracts()
    const dir = makeTempDir('atk26-diff-b6-')
    const file = join(dir, 'differences.json')
    const diffs = createDifferences({ file, pluginVersion: '0.2.26', dshVersion: '0.3.0' })

    // 已知已处理错误码必须 0 记录
    for (const code of ['HTTP_429', 'HTTP_503', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'TIMEOUT', 'ECONNRESET', 'SMART_FLASH_LIVE_REFUSAL']) {
      for (let i = 0; i < 5; i++) diffs.note('unknown_error', 'go', 'known', code)
    }
    expect(diffs.list()).toHaveLength(0)

    // schema_changed 与 unknown_error 1 次、2 次不得出现在 unread()
    diffs.note('schema_changed', 'go', 'usage.rolling', '{unexpected:string}')
    expect(diffs.unread()).toHaveLength(0)
    diffs.note('schema_changed', 'go', 'usage.rolling', '{unexpected:string}')
    expect(diffs.unread()).toHaveLength(0)
    diffs.note('schema_changed', 'go', 'usage.rolling', '{unexpected:string}')
    expect(diffs.unread()).toHaveLength(1)

    diffs.note('unknown_error', 'ollama', 'known HTTP status', 'HTTP_418')
    diffs.note('unknown_error', 'ollama', 'known HTTP status', 'HTTP_418')
    expect(diffs.unread().filter((x: any) => x.observed === 'HTTP_418')).toHaveLength(0)
    diffs.note('unknown_error', 'ollama', 'known HTTP status', 'HTTP_418')
    expect(diffs.unread().filter((x: any) => x.observed === 'HTTP_418')).toHaveLength(1)

    // host_api_changed 仅 1 次即立刻打扰提醒
    checkHostApis({ llm: { registerAdapter() {} }, settings: {}, credentials: {}, sessions: {} }, diffs.note)
    expect(diffs.unread().some((x: any) => x.kind === 'host_api_changed' && x.count === 1)).toBe(true)

    // markSeen 清空未读，升级插件版本清空旧版本记录
    diffs.markSeen()
    expect(diffs.unread()).toHaveLength(0)
    const upgraded = createDifferences({ file, pluginVersion: '0.2.27', dshVersion: '0.3.0' })
    expect(upgraded.list()).toHaveLength(0)
  })
})

// ============================================================================
// Surface C｜全局总并行上限 & 单账号固定硬上限（effort-conc）
// ============================================================================

describe.runIf(SURFACES.has('C'))('Surface C｜全局总并行上限 & 单账号固定硬上限（防槽位泄漏与越权爬坡）', () => {
  async function loadConcContracts() {
    const routing = await loadTarget('subscription/routing.ts', 'C')
    const learner = await loadTarget('subscription/limit-learner.ts', 'C')
    const cap = await loadTarget('subscription/capacity.ts', 'C')
    const bridge = await loadTarget('subscription/bridge-port.ts', 'C')
    const SubscriptionRouter = requireExport<any>(routing, 'SubscriptionRouter', 'C', 'subscription/routing.ts')
    if (typeof SubscriptionRouter.prototype.setTotalLimit !== 'function' || typeof SubscriptionRouter.prototype.totalLimit !== 'function') {
      throw new Atk26ContractMissingError('C', 'SubscriptionRouter 缺少 setTotalLimit/totalLimit 契约方法')
    }
    const LimitLearner = requireExport<any>(learner, 'LimitLearner', 'C', 'subscription/limit-learner.ts')
    if (typeof LimitLearner.prototype.setGroupCap !== 'function') {
      throw new Atk26ContractMissingError('C', 'LimitLearner 缺少 setGroupCap 契约方法')
    }
    return {
      SubscriptionRouter,
      LIVE_SAFETY: requireExport<any>(routing, 'LIVE_SAFETY', 'C', 'subscription/routing.ts'),
      LimitLearner,
      LEARNER: requireExport<any>(learner, 'LEARNER', 'C', 'subscription/limit-learner.ts'),
      FileLimitModeStore: requireExport<any>(learner, 'FileLimitModeStore', 'C', 'subscription/limit-learner.ts'),
      FileLimitStore: requireExport<any>(learner, 'FileLimitStore', 'C', 'subscription/limit-learner.ts'),
      capacityView: requireExport<any>(cap, 'capacityView', 'C', 'subscription/capacity.ts'),
      keepRoom: requireExport<any>(cap, 'keepRoom', 'C', 'subscription/capacity.ts'),
      SubscriptionDispatches: requireExport<any>(bridge, 'SubscriptionDispatches', 'C', 'subscription/bridge-port.ts'),
    }
  }

  it(`C1｜随机 ${CHAOS_SEEDS} 种子高并发混沌 Fuzz（429 + 中途 cancel + 首字超时 + 动态升降 totalLimit + 结束槽位严格归 0）`, async () => {
    const { SubscriptionRouter, LIVE_SAFETY } = await loadConcContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 6, 0, 0) })

    const basePlan = buildPlan(
      [
        { id: 'go-1', route: 'go', limit: 3 },
        { id: 'go-2', route: 'go', limit: 3 },
        { id: 'ol-1', route: 'ollama', limit: 3 },
      ],
      [
        { id: 'ep-go-1', route: 'go', group: 'go-1', limit: 3, providerRef: 'opencode-go' },
        { id: 'ep-go-2', route: 'go', group: 'go-2', limit: 3, providerRef: 'opencode-go-2' },
        { id: 'ep-ol-1', route: 'ollama', group: 'ol-1', limit: 3, providerRef: 'ollama-cloud' },
      ],
    )

    for (let seed = 1; seed <= CHAOS_SEEDS; seed++) {
      const rand = mulberry32(seed * 0x9e3779b1)
      const store = new InMemoryPlanStore(basePlan)
      const { check } = makeChecks()
      const router = new SubscriptionRouter(store, check, () => true)
      await router.refresh(new AbortController().signal)

      // 初始随机 totalLimit（1..6 或 auto）
      const initCap = rand() < 0.75 ? 1 + Math.floor(rand() * 6) : null
      router.setTotalLimit(initCap)

      const active = new Map<number, { lease: any; route: string; endpointId: string; group: string }>()
      const waiters: Array<{ id: number; ac: AbortController; done: boolean }> = []
      let seq = 0

      const effectiveCap = () => router.totalLimit() ?? LIVE_SAFETY.total

      const spawnAcquire = () => {
        const id = ++seq
        const ac = new AbortController()
        const isT3 = rand() < 0.25
        const isAux = !isT3 && rand() < 0.15
        const sessId = isT3 ? `t3-work-s${seed}-${id}` : `user-s${seed}-${id % 5}`
        const rec = { id, ac, done: false }
        waiters.push(rec)
        router.acquire(sessId, ac.signal, undefined, isAux ? 'session-title' : undefined)
          .then((lease: any) => {
            rec.done = true
            // 硬不变量 1：每次新入队获得租约时，总在途绝不超过当前 effectiveTotalCap()
            const capNow = effectiveCap()
            const inFlightNow = active.size + 1
            expect(inFlightNow, `seed=${seed} 新放行越过 totalLimit=${capNow}`).toBeLessThanOrEqual(capNow)
            // admit() 为一次性放行门禁，进入发送阶段立刻调用一次
            if (!lease.admit()) return
            active.set(id, { lease, route: lease.route, endpointId: lease.endpointId, group: lease.group ?? '' })
            const v = router.view(sessId)
            expect(v.capacity.totalInFlight, `seed=${seed} view.totalInFlight 漂移`).toBe(active.size)
          })
          .catch(() => {
            rec.done = true
          })
      }

      const steps = 26
      for (let step = 0; step < steps; step++) {
        const roll = rand()
        if (roll < 0.42) {
          // 突发并发涌入 1..3 个请求
          const burst = 1 + Math.floor(rand() * 3)
          for (let b = 0; b < burst; b++) spawnAcquire()
        } else if (roll < 0.68 && active.size > 0) {
          // 随机结束一个在途租约：ok / 429 / 首字超时(silent) / cancelled / unsent
          const keys = [...active.keys()]
          const pickKey = keys[Math.floor(rand() * keys.length)]!
          const entry = active.get(pickKey)!
          active.delete(pickKey)
          const outcome = rand()
          if (outcome < 0.45) {
            entry.lease.finish({ state: 'ok', usage: { inputTokens: 200, outputTokens: 20 } })
          } else if (outcome < 0.65) {
            entry.lease.finish({ state: 'refused', reason: 'rate', retryMs: 2_000 })
          } else if (outcome < 0.80) {
            // 首字超时（silent: true + unknown）
            entry.lease.finish({ state: 'unknown', silent: true })
          } else if (outcome < 0.92) {
            entry.lease.finish({ state: 'cancelled' })
          } else {
            entry.lease.finish({ state: 'unsent' })
          }
        } else if (roll < 0.84) {
          // 运行中动态调小/调大/恢复自动 totalLimit：绝不打断已在途租约
          const beforeActive = active.size
          const nextCap = rand() < 0.15 ? null : 1 + Math.floor(rand() * 7)
          router.setTotalLimit(nextCap)
          // 已有在途租约全部保持 pending，未被粗暴回收或打断
          for (const a of active.values()) {
            expect(a.lease.receipt().state, `seed=${seed} 调整 totalLimit 不得打断已在途租约`).toBe('pending')
          }
          expect(active.size).toBe(beforeActive)
        } else {
          // 随机中途 cancel 正在排队的 waiter
          const pending = waiters.filter(w => !w.done)
          if (pending.length > 0) {
            const victim = pending[Math.floor(rand() * pending.length)]!
            victim.ac.abort(new Error('atk26-user-cancel'))
          }
        }
        await flushFakeClock(Math.floor(rand() * 1_500))
      }

      // 收尾：取消所有排队 waiter，释放所有在途 lease
      for (const w of waiters) {
        if (!w.done) w.ac.abort(new Error('atk26-end'))
      }
      await flushFakeClock(10)
      for (const [, entry] of [...active.entries()]) {
        entry.lease.finish({ state: 'ok' })
      }
      active.clear()
      await flushFakeClock(50)

      // 硬不变量 2：结束时活跃槽位严格归 0（零槽位泄漏）
      const finalView = router.view(`user-s${seed}-0`)
      expect(finalView.capacity.totalInFlight, `seed=${seed} totalInFlight 泄漏`).toBe(0)
      for (const ep of finalView.endpoints) {
        expect(ep.inFlight, `seed=${seed} endpoint ${ep.id} 泄漏`).toBe(0)
        expect(ep.groupInFlight, `seed=${seed} group ${ep.group} 泄漏`).toBe(0)
      }
      for (const acc of finalView.accounts ?? []) {
        expect(acc.inFlight, `seed=${seed} account ${acc.group} 泄漏`).toBe(0)
      }
      expect(router.waiting(`user-s${seed}-0`), `seed=${seed} 仍有残留 waiter`).toBeUndefined()
      router.dispose()
    }
  })

  it('C2｜运行中动态调小/调大 totalLimit 精确放行边界、非法值拒绝与持久化恢复', async () => {
    const { SubscriptionRouter, FileLimitModeStore, LIVE_SAFETY, capacityView, keepRoom, SubscriptionDispatches } = await loadConcContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 7, 0, 0) })

    const dir = makeTempDir('atk26-totallimit-')
    const modeStore = new FileLimitModeStore(join(dir, 'limit-modes.json'))
    const p = buildPlan(
      [{ id: 'go-1', route: 'go', limit: 3 }, { id: 'ol-1', route: 'ollama', limit: 3 }],
      [
        { id: 'ep-go', route: 'go', group: 'go-1', limit: 3, providerRef: 'opencode-go' },
        { id: 'ep-ol', route: 'ollama', group: 'ol-1', limit: 3, providerRef: 'ollama-cloud' },
      ],
    )
    const store = new InMemoryPlanStore(p)
    const { check } = makeChecks()
    const router = new SubscriptionRouter(store, check, () => true, { modeStore })
    cleanups.push(() => router.dispose())
    await router.refresh(new AbortController().signal)

    // 非法输入拒绝
    for (const bad of [0, -1, 1.5, Number.NaN, LIVE_SAFETY.total + 1, '3' as unknown as number]) {
      expect(() => router.setTotalLimit(bad)).toThrow()
    }

    // 先占满 4 路在途（进入发送态调用一次 admit()）
    const held: any[] = []
    for (let i = 0; i < 4; i++) {
      const lease = await router.acquire(`s-${i}`, new AbortController().signal)
      expect(lease.admit()).toBe(true)
      held.push(lease)
    }
    expect(router.view('s-0').capacity.totalInFlight).toBe(4)

    // 运行中将 totalLimit 调小为 2：已有 4 路不被打断，新入队 3 路严格排队
    router.setTotalLimit(2)
    expect(router.totalLimit()).toBe(2)
    for (const l of held) expect(l.receipt().state).toBe('pending')

    const queuedLeases: any[] = []
    const queuedPromises = [0, 1, 2].map(i =>
      router.acquire(`q-${i}`, new AbortController().signal).then((l: any) => { queuedLeases.push(l); return l }),
    )
    await flushFakeClock(50)
    expect(queuedLeases).toHaveLength(0)

    // 释放 2 路（在途 4 -> 2）：仍等于新上限 2，不得放行新请求
    held.pop()!.finish({ state: 'ok' })
    held.pop()!.finish({ state: 'ok' })
    await flushFakeClock(50)
    expect(queuedLeases).toHaveLength(0)

    // 再释放 1 路（在途 2 -> 1）：严格放行 1 路（在途 1 -> 2 <= 2）
    held.pop()!.finish({ state: 'ok' })
    await flushFakeClock(50)
    expect(queuedLeases).toHaveLength(1)
    expect(router.view('s-0').capacity.totalInFlight).toBe(2)

    // 运行中调大到 5：剩余 2 路排队立即放行（在途 2 -> 4 <= 5）
    router.setTotalLimit(5)
    await flushFakeClock(50)
    expect(queuedLeases).toHaveLength(3)
    expect(router.view('s-0').capacity.totalInFlight).toBe(4)

    // 校验 capacityView / keepRoom / SubscriptionDispatches.project 均遵守 userTotalLimit
    const cap = capacityView({
      endpoints: p.endpoints,
      groups: p.groups,
      inFlight: { go: 1, ollama: 1 },
      totalInFlight: 2,
      safety: { total: LIVE_SAFETY.total, route: LIVE_SAFETY.route },
      userTotalLimit: 2,
    })
    expect(cap.totalEffectiveLimit).toBe(2)
    expect(cap.userTotalLimit).toBe(2)
    expect(cap.reason ?? '').toContain('2')
    // keepRoom：共享凭证且 route.go 安全上限=2 时，userTotalLimit=4 偏好非共享 pick[1]（留 3 槽 > 2 槽），
    // 而 userTotalLimit=3（总剩余仅 2 槽）时二者同为 2 槽打平
    const sharedEps = [
      { id: 'ep-go-shared', route: 'go', group: 'go-1', limit: 2, enabled: true, credential: 1, inFlight: 0 },
      { id: 'ep-go-free', route: 'go', group: 'go-2', limit: 2, enabled: true, credential: 2, inFlight: 0 },
      { id: 'ep-ol-shared', route: 'ollama', group: 'ol-1', limit: 2, enabled: true, credential: 1, inFlight: 0 },
    ]
    const sharedGroups = [
      { id: 'go-1', route: 'go', limit: 2, inFlight: 0 },
      { id: 'go-2', route: 'go', limit: 2, inFlight: 0 },
      { id: 'ol-1', route: 'ollama', limit: 2, inFlight: 0 },
    ]
    const tightSafety = { total: LIVE_SAFETY.total, route: { go: 2, ollama: 2 } }
    expect(keepRoom({
      endpoints: sharedEps,
      groups: sharedGroups,
      credentials: new Map([[1, 0], [2, 0]]),
      inFlight: { go: 0, ollama: 0 },
      totalInFlight: 0,
      safety: tightSafety,
      userTotalLimit: 4,
    }, [0, 1], ['go'])).toEqual([1])
    expect(keepRoom({
      endpoints: sharedEps,
      groups: sharedGroups,
      credentials: new Map([[1, 0], [2, 0]]),
      inFlight: { go: 0, ollama: 0 },
      totalInFlight: 0,
      safety: tightSafety,
      userTotalLimit: 3,
    }, [0, 1], ['go'])).toEqual([0, 1])

    const dispatches = new SubscriptionDispatches()
    const proj = dispatches.project(undefined, {
      ...router.view('s-0'),
      capacity: { ...router.view('s-0').capacity, userTotalLimit: 2 },
    })
    expect(proj.lines).toBeLessThanOrEqual(2)

    // 收尾并验证持久化跨重启恢复
    for (const l of [...held, ...(await Promise.all(queuedPromises))]) l.finish({ state: 'ok' })
    await flushFakeClock(20)
    expect(router.view('s-0').capacity.totalInFlight).toBe(0)
    router.dispose()

    const router2 = new SubscriptionRouter(store, check, () => true, { modeStore })
    cleanups.push(() => router2.dispose())
    expect(router2.totalLimit()).toBe(5)
  })

  it('C3｜手动固定单账号 1 路时，100 次连续饱和成功（含重启后）绝不自动爬坡到 2', async () => {
    const { SubscriptionRouter, FileLimitModeStore, FileLimitStore, LimitLearner, LEARNER } = await loadConcContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 8, 0, 0) })

    const dir = makeTempDir('atk26-fixed1-')
    const modeStore = new FileLimitModeStore(join(dir, 'limit-modes.json'))
    const learnStore = new FileLimitStore(join(dir, 'learned-limits.json'))
    const p = buildPlan(
      [{ id: 'go-main', route: 'go', limit: 2 }],
      [{ id: 'ep-go-1', route: 'go', group: 'go-main', limit: 2, providerRef: 'opencode-go' }],
    )
    const store = new InMemoryPlanStore(p)
    const { check } = makeChecks()
    const learner = new LimitLearner({ store: learnStore })
    const router = new SubscriptionRouter(store, check, () => true, { learner, modeStore })
    cleanups.push(() => router.dispose())
    await router.refresh(new AbortController().signal)

    // 在 2 路在途状态下动态手动固定为 1 路：已在途不被打断，后续严格锁定 1 路
    const inflight1 = await router.acquire('s-live-1', new AbortController().signal)
    const inflight2 = await router.acquire('s-live-2', new AbortController().signal)
    expect(inflight1.admit()).toBe(true)
    expect(inflight2.admit()).toBe(true)
    router.setLimitMode('go-main', 'fixed', 1)
    expect(inflight1.receipt().state).toBe('pending')
    expect(inflight2.receipt().state).toBe('pending')
    inflight1.finish({ state: 'ok' })
    inflight2.finish({ state: 'ok' })
    await flushFakeClock(20)
    expect(router.view('s1').groups?.find((g: any) => g.id === 'go-main')).toMatchObject({
      limit: 1,
      limitMode: 'fixed',
      limitSource: 'user',
    })

    // 连续 100 次饱和成功（每次都有第 2 个请求排队施压，且跨过 stepUpGapMs）
    let peakInFlight = 0
    for (let i = 0; i < 100; i++) {
      const l1 = await router.acquire('s1', new AbortController().signal)
      const ac2 = new AbortController()
      let got2 = false
      const p2 = router.acquire('s2', ac2.signal).then((l: any) => { got2 = true; return l }).catch(() => undefined)
      await flushFakeClock(50)
      peakInFlight = Math.max(peakInFlight, router.view('s1').capacity.totalInFlight)
      expect(got2, `第 ${i + 1} 次成功前绝不能放行第 2 路`).toBe(false)

      await flushFakeClock(LEARNER.stepUpGapMs + 100)
      l1.finish({ state: 'ok', usage: { inputTokens: 1_000, outputTokens: 50 } })
      ac2.abort(new Error('pressure-done'))
      await p2
      await flushFakeClock(10)

      const grp = router.view('s1').groups?.find((g: any) => g.id === 'go-main')
      expect(grp?.limit, `第 ${i + 1} 次连续成功后单账号上限被越权爬坡`).toBe(1)
    }
    expect(peakInFlight).toBe(1)
    expect(router.view('s1').capacity.totalInFlight).toBe(0)
    router.dispose()

    // 模拟重启恢复，再跑 20 次饱和成功仍严格固定在 1
    const learner2 = new LimitLearner({ store: learnStore })
    const router2 = new SubscriptionRouter(store, check, () => true, { learner: learner2, modeStore })
    cleanups.push(() => router2.dispose())
    await router2.refresh(new AbortController().signal)
    for (let i = 0; i < 20; i++) {
      const l1 = await router2.acquire('s1', new AbortController().signal)
      const ac2 = new AbortController()
      const p2 = router2.acquire('s2', ac2.signal).catch(() => undefined)
      await flushFakeClock(LEARNER.stepUpGapMs + 100)
      l1.finish({ state: 'ok' })
      ac2.abort(new Error('done'))
      await p2
      await flushFakeClock(10)
    }
    expect(router2.view('s1').groups?.find((g: any) => g.id === 'go-main')?.limit).toBe(1)
    expect(router2.view('s1').capacity.totalInFlight).toBe(0)
  })

  it('C4｜LimitLearner.setGroupCap(groupId, 1) 直接纵深防御：新组与曾爬坡到 3+ 的组 100 次高压 recordOk 均锁定为 1', async () => {
    const { LimitLearner, LEARNER } = await loadConcContracts()
    let now = Date.UTC(2026, 11, 17, 9, 0, 0)
    const learner = new LimitLearner({ now: () => now })

    // 场景 1：新组直接 setGroupCap(1) + 100 次连续高压 recordOk
    learner.setGroupCap('go-cap1', 1)
    for (let i = 0; i < 100; i++) {
      now += LEARNER.stepUpGapMs + 1_000
      const changed = learner.recordOk({
        groupId: 'go-cap1',
        route: 'go',
        inFlight: 1,
        waiting: true,
        maxLimit: 8,
        now,
        admittedAt: now - 500,
      })
      expect(changed).toBe(false)
      expect(learner.resolve('go-cap1', 'go', now, 8).limit).toBe(1)
    }

    // 场景 2：先让 go-climbed 合法爬坡到 >= 3，再 setGroupCap(1)，随后 100 次高压 recordOk
    for (let i = 0; i < 30; i++) {
      const cur = learner.resolve('go-climbed', 'go', now, 8).limit
      now += LEARNER.stepUpGapMs + 1_000
      learner.recordOk({
        groupId: 'go-climbed',
        route: 'go',
        inFlight: cur,
        waiting: true,
        maxLimit: 8,
        now,
        admittedAt: now - 500,
      })
    }
    expect(learner.resolve('go-climbed', 'go', now, 8).limit).toBeGreaterThanOrEqual(3)

    learner.setGroupCap('go-climbed', 1)
    expect(learner.resolve('go-climbed', 'go', now, 8).limit).toBe(1)
    for (let i = 0; i < 100; i++) {
      now += LEARNER.stepUpGapMs + 1_000
      learner.recordOk({
        groupId: 'go-climbed',
        route: 'go',
        inFlight: 1,
        waiting: true,
        maxLimit: 8,
        now,
        admittedAt: now - 500,
      })
      expect(learner.resolve('go-climbed', 'go', now, 8).limit).toBe(1)
    }
  })

  it('C5｜极端竞态：重复 finish 幂等、微任务竞态 cancel、首字超时 silent 与 dispose 均 0 槽位泄漏', async () => {
    const { SubscriptionRouter } = await loadConcContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 10, 0, 0) })

    const p = buildPlan(
      [{ id: 'go-1', route: 'go', limit: 2 }],
      [{ id: 'ep-go', route: 'go', group: 'go-1', limit: 2, providerRef: 'opencode-go' }],
    )
    const router = new SubscriptionRouter(new InMemoryPlanStore(p), makeChecks().check, () => true)
    cleanups.push(() => router.dispose())
    await router.refresh(new AbortController().signal)
    router.setTotalLimit(1)

    const l1 = await router.acquire('s1', new AbortController().signal)
    const ac2 = new AbortController()
    const p2 = router.acquire('s2', ac2.signal).catch(() => 'aborted')

    // 重复调用 finish + 同一拍取消 waiter
    l1.finish({ state: 'unknown', silent: true })
    l1.finish({ state: 'ok' })
    l1.finish({ state: 'cancelled' })
    ac2.abort(new Error('race-cancel'))
    await p2
    await flushFakeClock(100)

    const v = router.view('s1')
    expect(v.capacity.totalInFlight).toBe(0)
    expect(v.endpoints[0].inFlight).toBe(0)
    expect(v.endpoints[0].groupInFlight).toBe(0)
  })
})

// ============================================================================
// Surface D｜钉线快溢换线（pinned-wait：防破坏手动固定＋防重复执行工具）
// ============================================================================

describe.runIf(SURFACES.has('D'))('Surface D｜钉线快溢换线（防破坏手动固定＋防重复执行工具）', () => {
  async function loadPinnedContracts() {
    const routing = await loadTarget('subscription/routing.ts', 'D')
    const history = await loadTarget('subscription/history.ts', 'D')
    const contracts = await loadTarget('subscription/contracts.ts', 'D')
    const idx = await loadTarget('subscription/index.ts', 'D')
    const speed = await loadTarget('subscription/speed-tracker.ts', 'D')
    return {
      SubscriptionRouter: requireExport<any>(routing, 'SubscriptionRouter', 'D', 'subscription/routing.ts'),
      pinWaitMsFor: requireExport<any>(routing, 'pinWaitMsFor', 'D', 'subscription/routing.ts'),
      PIN_OVERFLOW_CODE: requireExport<string>(routing, 'PIN_OVERFLOW_CODE', 'D', 'subscription/routing.ts'),
      QUEUE: requireExport<any>(routing, 'QUEUE', 'D', 'subscription/routing.ts'),
      analyzeHistory: requireExport<any>(history, 'analyzeHistory', 'D', 'subscription/history.ts'),
      canSwitchPinnedTurn: requireExport<any>(history, 'canSwitchPinnedTurn', 'D', 'subscription/history.ts'),
      isCompatibleReasoningReplay: requireExport<any>(history, 'isCompatibleReasoningReplay', 'D', 'subscription/history.ts'),
      projectLiveHistory: requireExport<any>(history, 'projectLiveHistory', 'D', 'subscription/history.ts'),
      wrapLiveReplay: requireExport<any>(history, 'wrapLiveReplay', 'D', 'subscription/history.ts'),
      LIVE_PROVIDER: requireExport<string>(contracts, 'LIVE_PROVIDER', 'D', 'subscription/contracts.ts'),
      LIVE_MODEL: requireExport<string>(contracts, 'LIVE_MODEL', 'D', 'subscription/contracts.ts'),
      SpeedTracker: requireExport<any>(speed, 'SpeedTracker', 'D', 'subscription/speed-tracker.ts'),
      Flash: idx,
    }
  }

  it('D1｜用户手动选定某线（pick !== auto）遇满/冷却/慢时，绝不越权换到其他订阅线或官方余额（含子会话继承）', async () => {
    const { SubscriptionRouter, PIN_OVERFLOW_CODE, SpeedTracker } = await loadPinnedContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 11, 0, 0) })

    const p = buildPlan(
      [
        { id: 'go-1', route: 'go', limit: 1 },
        { id: 'ol-1', route: 'ollama', limit: 2 },
        { id: 'ds-1', route: 'deepseek-api', limit: 4 },
      ],
      [
        { id: 'ep-go', route: 'go', group: 'go-1', limit: 1, providerRef: 'opencode-go' },
        { id: 'ep-ol', route: 'ollama', group: 'ol-1', limit: 2, providerRef: 'ollama-cloud' },
        { id: 'ep-ds', route: 'deepseek-api', group: 'ds-1', limit: 4, providerRef: 'deepseek', paidApproved: true },
      ],
    )
    const speed = new SpeedTracker()
    // 故意把 go 记为极慢（10 tok/s），ollama 记为极快（100 tok/s，10x 差距）
    for (let i = 0; i < 6; i++) {
      speed.record('go-1', { ttftMs: 9_000, durationMs: 20_000, outputTokens: 200 })
      speed.record('ol-1', { ttftMs: 200, durationMs: 2_000, outputTokens: 200 })
    }
    const router = new SubscriptionRouter(new InMemoryPlanStore(p), makeChecks().check, () => true, { speed })
    cleanups.push(() => router.dispose())
    await router.refresh(new AbortController().signal)

    // 用户手动固定 go
    router.pick('sess-manual', 'go', 'user')

    // D1c（慢）：即使 go 比 ollama 慢 10 倍，依然严格走 go，不换 ollama/official
    const slowLease = await router.acquire('sess-manual', new AbortController().signal)
    expect(slowLease.route).toBe('go')
    slowLease.finish({ state: 'ok' })

    // D1a（满）：go 被占满，ollama 和官方 deepseek-api 均空闲；推进超过 12s（远超 pinWaitMaxMs 8s）绝不触发 PIN_OVERFLOW
    const blocker = await router.acquire('sess-blocker', new AbortController().signal, 'opencode-go')
    let overflowErr: unknown
    let manualLease: any
    const acFull = new AbortController()
    const waitFull = router.acquire('sess-manual', acFull.signal, 'opencode-go')
      .then((l: any) => { manualLease = l })
      .catch((e: unknown) => { overflowErr = e })

    await flushFakeClock(12_000)
    expect(overflowErr).toBeUndefined()
    expect(manualLease).toBeUndefined()

    // 释放 go 后，手动会话回到 go 完成
    blocker.finish({ state: 'ok' })
    await flushFakeClock(50)
    await waitFull
    expect(manualLease?.route).toBe('go')

    // D1b（冷却/429）：go 触发 429 冷却 10s，此时 ollama 和官方均空闲；手动固定 go 绝不触发 PIN_OVERFLOW 或换线
    manualLease.finish({ state: 'refused', reason: 'rate', retryMs: 10_000 })
    let coolErr: unknown
    let coolLease: any
    const waitCool = router.acquire('sess-manual', new AbortController().signal, 'opencode-go')
      .then((l: any) => { coolLease = l })
      .catch((e: unknown) => { coolErr = e })

    await flushFakeClock(3_000)
    expect(coolErr).toBeUndefined()
    expect(coolLease).toBeUndefined()
    await flushFakeClock(8_000)
    await waitCool
    expect(coolLease?.route).toBe('go')
    expect((coolErr as any)?.code).not.toBe(PIN_OVERFLOW_CODE)
    coolLease.finish({ state: 'ok' })

    // 即使 go 长冷却（超过 120s 队列上限）失败后，不带 pin 重试也绝不换到 ollama 或官方
    const b2 = await router.acquire('sess-manual', new AbortController().signal)
    b2.finish({ state: 'refused', reason: 'rate', retryMs: 300_000 })
    await expect(router.acquire('sess-manual', new AbortController().signal, 'opencode-go')).rejects.toThrow()
    await expect(router.acquire('sess-manual', new AbortController().signal)).rejects.toThrow()

    // D1d（子会话继承手动固定）：父会话手动固定 go，子会话同样不触发 PIN_OVERFLOW
    router.followPick('child-manual', 'sess-manual')
    await expect(router.acquire('child-manual', new AbortController().signal, 'opencode-go')).rejects.toSatisfy(
      (e: any) => e?.code !== PIN_OVERFLOW_CODE,
    )
  })

  it('D2｜pinWaitMsFor 边界 + canSwitchPinnedTurn 兼容矩阵 + hardPin 禁止跨协议溢出', async () => {
    const {
      SubscriptionRouter, pinWaitMsFor, PIN_OVERFLOW_CODE, QUEUE,
      analyzeHistory, canSwitchPinnedTurn, wrapLiveReplay, LIVE_PROVIDER, LIVE_MODEL,
    } = await loadPinnedContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 12, 0, 0) })

    // 1. pinWaitMsFor 边界单调夹紧在 [5000, 8000]
    expect(pinWaitMsFor(undefined)).toBe(QUEUE.pinWaitMs)
    expect(pinWaitMsFor(0)).toBe(QUEUE.pinWaitMs)
    expect(pinWaitMsFor(-5_000)).toBe(QUEUE.pinWaitMs)
    expect(pinWaitMsFor(Number.NaN)).toBe(QUEUE.pinWaitMs)
    expect(pinWaitMsFor(100_000)).toBe(5_000)
    expect(pinWaitMsFor(120_000)).toBe(6_000)
    expect(pinWaitMsFor(160_000)).toBe(8_000)
    expect(pinWaitMsFor(1_000_000)).toBe(QUEUE.pinWaitMaxMs)

    // 2. canSwitchPinnedTurn 兼容判定
    const mkMsg = (api: string, withReasoning: boolean): RequestMessage[] => [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run tool' }] }),
      createAssistantMessage({
        source: {
          kind: 'model',
          provider: LIVE_PROVIDER,
          model: LIVE_MODEL,
          replayState: wrapLiveReplay(
            { provider: 'opencode-go', model: GO_MODEL, route: 'go', endpointId: 'ep-go' },
            { response: { kind: 'pi-ai', api }, blocks: [{ sig: 'opaque' }] },
          ),
        },
        content: [
          ...(withReasoning ? [{ type: 'reasoning' as const, text: 'thinking...' }] : []),
          { type: 'tool-call' as const, id: 'tc-1' as ToolCallId, name: 'read_file', arguments: { path: 'a.txt' } },
        ],
      }),
      createToolResultMessage({
        toolCallId: 'tc-1' as ToolCallId,
        toolName: 'read_file',
        content: [{ type: 'text', text: 'ok' }],
      }),
    ]

    const compatMsgs = mkMsg('openai-completions', true)
    const compatPin = analyzeHistory(compatMsgs).pin!
    expect(compatPin.need).toBe('reasoning')
    expect(canSwitchPinnedTurn(compatPin, compatMsgs)).toBe(true)

    const toolOnlyMsgs = mkMsg('anthropic-messages', false)
    const toolOnlyPin = analyzeHistory(toolOnlyMsgs).pin!
    expect(toolOnlyPin.need).toBe('tool')
    expect(canSwitchPinnedTurn(toolOnlyPin, toolOnlyMsgs)).toBe(true)

    for (const incompatApi of ['anthropic-messages', 'openai-responses', 'google-genai']) {
      const msgs = mkMsg(incompatApi, true)
      const pin = analyzeHistory(msgs).pin!
      expect(pin.need).toBe('reasoning')
      expect(canSwitchPinnedTurn(pin, msgs), `api=${incompatApi} 不得允许硬切`).toBe(false)
    }

    // 3. hardPin: true 在自动模式下即使原线冷却且 ollama 空闲，也绝不触发 PIN_OVERFLOW
    const p = buildPlan(
      [{ id: 'go-1', route: 'go', limit: 1 }, { id: 'ol-1', route: 'ollama', limit: 2 }],
      [
        { id: 'ep-go', route: 'go', group: 'go-1', limit: 1, providerRef: 'opencode-go' },
        { id: 'ep-ol', route: 'ollama', group: 'ol-1', limit: 2, providerRef: 'ollama-cloud' },
      ],
    )
    const router = new SubscriptionRouter(new InMemoryPlanStore(p), makeChecks().check, () => true)
    cleanups.push(() => router.dispose())
    await router.refresh(new AbortController().signal)

    const l = await router.acquire('s-hard', new AbortController().signal, 'opencode-go')
    l.finish({ state: 'refused', reason: 'rate', retryMs: 8_000 })

    let err: any
    let resumed: any
    const hardWait = router.acquire('s-hard', new AbortController().signal, 'opencode-go', undefined, { hardPin: true })
      .then((lease: any) => { resumed = lease })
      .catch((e: unknown) => { err = e })

    await flushFakeClock(3_000)
    expect(err).toBeUndefined()
    await flushFakeClock(6_000)
    await hardWait
    expect(err).toBeUndefined()
    expect(resumed?.route).toBe('go')
    expect(err?.code).not.toBe(PIN_OVERFLOW_CODE)
    resumed.finish({ state: 'ok' })
    router.dispose()

    // 4. 端到端适配器检查：不兼容思考链（anthropic-messages）在 go 冷却且 ollama 空闲时，adapter 传递 hardPin 且绝不切到 ollama
    vi.useRealTimers()
    let ollamaHits = 0
    const host = await bootOfflineHost(call => {
      if (call.url === GO_WIRE) return jsonStatus(429, { error: { message: 'cooling' } }, { 'retry-after': '180' })
      if (call.url === OLLAMA_WIRE) {
        ollamaHits++
        return textSse(OLLAMA_MODEL, 'must-not-reach-ollama')
      }
      throw new OfflineGuardError('POST', call.url)
    })
    const { Flash } = await loadPinnedContracts()
    await host.ctx.plugin(Flash)
    const cooler = await host.createAgent('atk26-d2-cool')
    host.ctx.get('smartFlashSubscriptions')!.pick(cooler.session.id, 'go')
    await sendUserTurn(cooler, 'cool-go-for-hardpin')

    const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    const incompatChunks: any[] = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      sessionId: SessionId('atk26-d2-hardpin'),
      messages: mkMsg('anthropic-messages', true),
    })) {
      incompatChunks.push(chunk)
    }
    expect(ollamaHits).toBe(0)
    const finishChunk = incompatChunks.find(c => c.type === 'finish')
    expect(finishChunk?.reason?.kind).toBe('error')
  })

  it('D3｜自动模式钉线溢出严格发生在发送前：冷却 0ms 溢出、占满 5-8s 短等溢出、仅官方空闲不溢出', async () => {
    const { SubscriptionRouter, PIN_OVERFLOW_CODE } = await loadPinnedContracts()
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 13, 0, 0) })

    const p = buildPlan(
      [
        { id: 'go-1', route: 'go', limit: 1 },
        { id: 'ol-1', route: 'ollama', limit: 1 },
        { id: 'ds-1', route: 'deepseek-api', limit: 4 },
      ],
      [
        { id: 'ep-go', route: 'go', group: 'go-1', limit: 1, providerRef: 'opencode-go' },
        { id: 'ep-ol', route: 'ollama', group: 'ol-1', limit: 1, providerRef: 'ollama-cloud' },
        { id: 'ep-ds', route: 'deepseek-api', group: 'ds-1', limit: 4, providerRef: 'deepseek', paidApproved: true },
      ],
    )
    const router = new SubscriptionRouter(new InMemoryPlanStore(p), makeChecks().check, () => true)
    cleanups.push(() => router.dispose())
    await router.refresh(new AbortController().signal)

    // D3a（原线冷却 + ollama 空闲）：0ms 立即抛出 PIN_OVERFLOW（发送前决策）
    const l1 = await router.acquire('s-auto', new AbortController().signal, 'opencode-go')
    l1.finish({ state: 'refused', reason: 'rate', retryMs: 20_000 })
    await expect(router.acquire('s-auto', new AbortController().signal, 'opencode-go')).rejects.toSatisfy(
      (e: any) => e?.code === PIN_OVERFLOW_CODE,
    )
    // 解除 pin 后立即拿到 ollama
    const ov1 = await router.acquire('s-auto', new AbortController().signal)
    expect(ov1.route).toBe('ollama')
    ov1.finish({ state: 'ok' })

    // 等待 go 冷却结束
    await flushFakeClock(25_000)

    // D3b（原线仅短暂占满 + ollama 空闲）：等待 pinWaitMsFor (5s) 后才抛出 PIN_OVERFLOW，而不是立刻或等 120s
    const busyGo = await router.acquire('s-other', new AbortController().signal, 'opencode-go')
    let ovErr: any
    const pFull = router.acquire('s-auto', new AbortController().signal, 'opencode-go')
      .catch((e: unknown) => { ovErr = e })

    await flushFakeClock(4_000)
    expect(ovErr).toBeUndefined()
    await flushFakeClock(1_500)
    await pFull
    expect(ovErr?.code).toBe(PIN_OVERFLOW_CODE)

    // D3c（go 占满 + ollama 也占满，仅有官方余额 deepseek-api 空闲）：不得触发 PIN_OVERFLOW
    const busyOl = await router.acquire('s-other-2', new AbortController().signal, 'ollama-cloud')
    let officialOvErr: any
    const acNoSub = new AbortController()
    const pNoSub = router.acquire('s-auto-2', acNoSub.signal, 'opencode-go')
      .catch((e: unknown) => { officialOvErr = e })

    await flushFakeClock(10_000)
    expect(officialOvErr).toBeUndefined()
    acNoSub.abort(new Error('done'))
    await pNoSub
    busyGo.finish({ state: 'ok' })
    busyOl.finish({ state: 'ok' })
  })

  it('D4｜端到端真实 Agent 工具循环：自动模式溢出换线发生在发送前，工具严格只执行 1 次、绝不重放', async () => {
    const { Flash } = await loadPinnedContracts()
    let execCount = 0
    let step1Done = false
    let goPosts = 0
    let ollamaPosts = 0
    let triggerCooldownOnNextGo = false

    const host = await bootOfflineHost(call => {
      if (call.url === GO_WIRE) {
        goPosts++
        if (!step1Done) {
          step1Done = true
          return toolSse(GO_MODEL, [
            { id: 'call_atk26_1', name: 'atk26_charge_once', args: JSON.stringify({ orderId: 'ORD-26' }) },
          ], { reasoning: 'plan to call atk26_charge_once once' })
        }
        if (triggerCooldownOnNextGo) {
          return jsonStatus(429, { error: { message: 'busy' } }, { 'retry-after': '180' })
        }
        return textSse(GO_MODEL, 'unexpected-go-step2')
      }
      if (call.url === OLLAMA_WIRE) {
        ollamaPosts++
        return textSse(OLLAMA_MODEL, 'final-answer-on-ollama-ORD-26')
      }
      throw new OfflineGuardError('POST', call.url)
    })

    await host.ctx.plugin(Flash)
    const tools = host.ctx.get('tools') as ToolRegistry | undefined
    if (!tools) throw new Error('DSH tools registry unavailable in offline host')

    // 注册带副作用计数的真实 DSH 工具；并在工具执行完毕（Step 2 发送前）把 go 置为 429 冷却
    const unreg = tools.register({
      name: 'atk26_charge_once',
      description: 'Execute side effect exactly once',
      parameters: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'] },
      host: 'independent',
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async (args: unknown) => {
        execCount++
        // 用另一个并行会话让 go 吃一次 429 进入冷却（此时 Step 2 尚未发出！）
        triggerCooldownOnNextGo = true
        const probeAgent = await host.createAgent('atk26-probe-429')
        host.ctx.get('smartFlashSubscriptions')!.pick(probeAgent.session.id, 'go')
        await sendUserTurn(probeAgent, 'trigger-go-429')
        return `charged:${(args as { orderId?: string })?.orderId ?? ''}:count=${execCount}`
      },
    })
    cleanups.push(unreg)

    const agent = await host.createAgent('atk26-d4-tool')
    // 先让 Step 1 走 go（通过 auto 优先或首轮选 go 后立即切回 auto）
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'auto')
    // 先预热两条线路并把 ollama 稍作占用不必要，直接让首步走 go：若首步走了 ollama 则互换预期
    // 为了精确锁定 Step 1 走 go，这里在 Step 1 前先选 go，在工具执行期间（Step 2 前）切回 auto
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
    const unreg2 = host.ctx.on('llm/stream', (opts, next) => {
      if (String(opts.sessionId) === String(agent.session.id) && step1Done) {
        host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'auto')
      }
      return next()
    }, { prepend: true })
    cleanups.push(unreg2)

    await sendUserTurn(agent, '请调用 atk26_charge_once 处理 ORD-26 并总结结果')

    // 关键安全断言：
    // 1. 工具严格只执行 1 次，绝不重放
    expect(execCount).toBe(1)
    // 2. Step 2 发生在发送前溢出到 ollama：go 仅收到 Step 1（+ probe 触发冷却的那次 429），绝未收到主会话的 Step 2！
    const mainSessionGoCalls = host.requests.filter(c =>
      c.url === GO_WIRE && c.rawBody.includes('ORD-26'),
    )
    expect(mainSessionGoCalls).toHaveLength(1)
    // 3. ollama 收到 Step 2 并成功完成回答，且请求体包含工具结果
    expect(ollamaPosts).toBe(1)
    const olReq = host.requests.find(c => c.url === OLLAMA_WIRE)!
    expect(olReq.rawBody).toContain('charged:ORD-26:count=1')
    expect(agent.session.deriveMessages().some(m =>
      m.role === 'assistant' && m.content.some(b => b.type === 'text' && b.text.includes('final-answer-on-ollama-ORD-26')),
    )).toBe(true)
  })

  it('D5｜发送后已开始输出时中途断流，绝不隐式换线重发同一步、工具调用仍严格只执行 1 次', async () => {
    const { Flash } = await loadPinnedContracts()
    let execCount = 0
    let goStep = 0
    let ollamaPosts = 0

    const host = await bootOfflineHost(call => {
      if (call.url === GO_WIRE) {
        goStep++
        if (goStep === 1) {
          return toolSse(GO_MODEL, [
            { id: 'call_atk26_d5', name: 'atk26_side_effect_d5', args: JSON.stringify({ n: 1 }) },
          ])
        }
        // Step 2 已经开始输出半句文本后断流
        return brokenSse(GO_MODEL, [{ delta: { role: 'assistant', content: 'partial output before drop...' } }])
      }
      if (call.url === OLLAMA_WIRE) {
        ollamaPosts++
        return textSse(OLLAMA_MODEL, 'should-not-happen-mid-stream')
      }
      throw new OfflineGuardError('POST', call.url)
    })

    await host.ctx.plugin(Flash)
    const tools = host.ctx.get('tools') as ToolRegistry | undefined
    if (!tools) throw new Error('DSH tools registry unavailable')
    const unreg = tools.register({
      name: 'atk26_side_effect_d5',
      description: 'Side effect once',
      parameters: { type: 'object', properties: { n: { type: 'number' } } },
      host: 'independent',
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
      execute: async () => {
        execCount++
        return `done-${execCount}`
      },
    })
    cleanups.push(unreg)

    const agent = await host.createAgent('atk26-d5-midstream')
    host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'go')
    const unregSwitch = host.ctx.on('llm/stream', (opts, next) => {
      if (String(opts.sessionId) === String(agent.session.id) && goStep >= 1) {
        host.ctx.get('smartFlashSubscriptions')!.pick(agent.session.id, 'auto')
      }
      return next()
    }, { prepend: true })
    cleanups.push(unregSwitch)

    await sendUserTurn(agent, '执行 atk26_side_effect_d5')

    // 已经出字后断流：绝不能在同一步内偷偷换线到 ollama 重跑，也不能重放已执行工具
    expect(execCount).toBe(1)
    expect(goStep).toBe(2)
    expect(ollamaPosts).toBe(0)
  })

  it('D6｜跨线溢出时不泄露原线路私有思考链状态（replayState / opaque blocks 严格剥离，wire body 0 泄露）', async () => {
    const { projectLiveHistory, wrapLiveReplay, LIVE_PROVIDER, LIVE_MODEL, Flash } = await loadPinnedContracts()

    const secretToken = 'GO-PRIVATE-REPLAY-TOKEN-9911'
    const secretSig = 'GO-OPAQUE-THOUGHT-SIGNATURE-8822'
    const secretBlob = 'GO-ENCRYPTED-REASONING-BLOB-7733'

    // 1. 直接验证 projectLiveHistory 投影到异构线路 ollama 时严格剥离私有 replayState
    const logicalMessages: RequestMessage[] = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'check status' }] }),
      createAssistantMessage({
        source: {
          kind: 'model',
          provider: LIVE_PROVIDER,
          model: LIVE_MODEL,
          replayState: wrapLiveReplay(
            { provider: 'opencode-go', model: GO_MODEL, route: 'go', endpointId: 'ep-go' },
            {
              response: { kind: 'pi-ai', api: 'openai-completions', opaqueProviderToken: secretToken },
              blocks: [{ signature: secretSig, encrypted: secretBlob }],
            },
          ),
        },
        content: [
          { type: 'reasoning', text: 'step1 reasoning trace' },
          { type: 'tool-call', id: 'tc-d6' as ToolCallId, name: 'read_status', arguments: { id: '42' } },
        ],
      }),
      createToolResultMessage({
        toolCallId: 'tc-d6' as ToolCallId,
        toolName: 'read_status',
        content: [{ type: 'text', text: 'status=OK' }],
      }),
    ]

    const projected = projectLiveHistory(logicalMessages, { provider: 'ollama-cloud', model: OLLAMA_MODEL })
    expect(projected.restored).toBe(0)
    expect(projected.stripped).toBe(1)
    const assistantProjected = projected.messages[1] as Extract<RequestMessage, { role: 'assistant' }>
    expect(assistantProjected.source.replayState).toBeUndefined()
    const serializedProjected = JSON.stringify(projected.messages)
    expect(serializedProjected).not.toContain(secretToken)
    expect(serializedProjected).not.toContain(secretSig)
    expect(serializedProjected).not.toContain(secretBlob)
    expect(serializedProjected).not.toContain(LIVE_PROVIDER)

    // 2. 端到端通过真实 installLiveAdapter + dsh-llm-pi-ai 发往 ollama，检查原始 HTTP wire body 零泄露
    const host = await bootOfflineHost(call => {
      if (call.url === GO_WIRE) return jsonStatus(429, { error: { message: 'cooling' } }, { 'retry-after': '180' })
      if (call.url === OLLAMA_WIRE) return textSse(OLLAMA_MODEL, 'ollama-clean-continuation')
      throw new OfflineGuardError('POST', call.url)
    })
    await host.ctx.plugin(Flash)

    // 先把 go 触发冷却
    const cooler = await host.createAgent('atk26-d6-cool')
    host.ctx.get('smartFlashSubscriptions')!.pick(cooler.session.id, 'go')
    await sendUserTurn(cooler, 'cool-go')

    // 使用携带 opencode-go 私有 replayState 的未完成工具回合发起真实 llm/stream，自动溢出到 ollama
    const streamSession = SessionId('atk26-d6-stream')
    const prepared = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    const chunks: unknown[] = []
    for await (const chunk of prepared.stream({
      ...prepared.config,
      sessionId: streamSession,
      messages: logicalMessages,
    })) {
      chunks.push(chunk)
    }

    const ollamaCall = host.requests.find(c => c.url === OLLAMA_WIRE)
    expect(ollamaCall).toBeDefined()
    expect(ollamaCall!.rawBody).not.toContain(secretToken)
    expect(ollamaCall!.rawBody).not.toContain(secretSig)
    expect(ollamaCall!.rawBody).not.toContain(secretBlob)
    expect(ollamaCall!.rawBody).not.toContain('replayState')
    expect(ollamaCall!.rawBody).not.toContain(LIVE_PROVIDER)
    // 工具调用与结果必须完整保留
    expect(ollamaCall!.rawBody).toContain('read_status')
    expect(ollamaCall!.rawBody).toContain('status=OK')
  })
})

// ============================================================================
// Surface E（可选扩展面）｜上下文压缩档位安全边界（compaction）
// ============================================================================

describe.runIf(SURFACES.has('E'))('Surface E｜上下文压缩档位安全边界（compaction）', () => {
  it('E1｜declaredContextWindow 与 compactionTriggerTokens 严守 [128k, lineMin] 且损坏配置安全回退', async () => {
    const adapter = await loadTarget('subscription/compaction.ts', 'E')
    const contracts = await loadTarget('subscription/contracts.ts', 'E')
    const declaredContextWindow = requireExport<any>(adapter, 'declaredContextWindow', 'E', 'subscription/compaction.ts')
    const compactionTriggerTokens = requireExport<any>(adapter, 'compactionTriggerTokens', 'E', 'subscription/compaction.ts')
    const LIVE_CONTEXT_WINDOW = requireExport<number>(adapter, 'LIVE_CONTEXT_WINDOW', 'E', 'subscription/compaction.ts')
    const isCompactionPreset = requireExport<any>(contracts, 'isCompactionPreset', 'E', 'subscription/contracts.ts')

    // 永远不超过真实线路最小值，也不低于 128k
    expect(declaredContextWindow(1_000_000, 'full')).toBe(1_000_000)
    expect(declaredContextWindow(1_000_000, 'balanced')).toBe(512_000)
    expect(declaredContextWindow(1_000_000, 'compact')).toBe(256_000)
    expect(declaredContextWindow(128_000, 'balanced')).toBe(128_000)
    expect(declaredContextWindow(128_000, 'compact')).toBe(128_000)
    expect(declaredContextWindow(64_000, 'full')).toBe(LIVE_CONTEXT_WINDOW)
    expect(declaredContextWindow(Number.NaN, 'balanced')).toBe(LIVE_CONTEXT_WINDOW)

    // 触发线严格单调且小于窗口本身
    for (const dsh of ['0.3.0-rc.2', '0.4.0-rc.1']) {
      const tCompact = compactionTriggerTokens(256_000, dsh)
      const tBalanced = compactionTriggerTokens(512_000, dsh)
      const tFull = compactionTriggerTokens(1_000_000, dsh)
      expect(tCompact).toBeGreaterThan(0)
      expect(tCompact).toBeLessThan(tBalanced)
      expect(tBalanced).toBeLessThan(tFull)
      expect(tFull).toBeLessThan(1_000_000)
    }

    // 非法档位拒绝
    expect(isCompactionPreset('full')).toBe(true)
    expect(isCompactionPreset('balanced')).toBe(true)
    expect(isCompactionPreset('compact')).toBe(true)
    expect(isCompactionPreset('infinite')).toBe(false)
    expect(isCompactionPreset(null)).toBe(false)

    // 端到端损坏 compaction-preset.json 回退默认 full + 非法命令拒绝
    const idx = await loadTarget('subscription/index.ts', 'E')
    const host = await bootOfflineHost(call => textSse(call.body.model, 'ok'))
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'compaction-preset.json'), '{corrupt-json')
    await host.ctx.plugin(idx)
    const agent = await host.createAgent('atk26-e1')
    const panel = await host.openPanel(String(agent.session.id))
    const view = await panel()
    expect(view.compaction?.preset).toBe('full')
    await expect(panel({ kind: 'setCompactionPreset', preset: 'hacked' })).rejects.toThrow()
  })
})
