import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { createSystemMessage, type GenerateOptions, type LlmRequestPurpose, type RequestMessage, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { vi } from 'vitest'
import { request as remoteRequest } from '../../../../src/client/remote.ts'
import * as Flash from '../../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../../subscription/contracts.ts'
import { GO_MODEL, hostFixture } from '../../service/host-fixture.ts'

// Synthetic keys containing '+', '/', '=' so URL-encoding, Base64, Bearer, and half-truncation are all distinct.
// Ollama and Qwen deliberately avoid the 'sk-' prefix to verify credential-aware redaction (not just sk- regex).
export const N19_KEYS = {
  GO: 'sk-n19GoSecret+Key/9911=AlphaEnd',
  OLLAMA: 'ol-n19Ollama+Secret/8822=BetaEnd',
  QWEN: 'qw-n19Qwen+Secret/7733=GammaEnd!',
  CUSTOM_OAI: 'sk-n19DynOai+Secret/4411=ZetaEnd',
  RESPONSES: 'sk-n19Resp+Secret/6644=DeltaEnd!',
  ANTHROPIC: 'sk-n19Anth+Secret/5555=EpsilEnd!',
} as const

export const N19_PROVIDERS: Record<string, PiAiProviderProfile> = {
  'qwen-token-plan': {
    displayName: 'Qwen Token Plan',
    apiKeyEnv: 'N19_KEY_QWEN',
    api: 'openai-completions',
    baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
  },
  'n19-custom-oai': {
    displayName: 'N19 Custom OAI',
    apiKeyEnv: 'N19_KEY_CUSTOM_OAI',
    api: 'openai-completions',
    baseURL: 'https://oai-proxy.n19.example/v1',
    models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
  },
  'n19-responses': {
    displayName: 'N19 Responses Proxy',
    apiKeyEnv: 'N19_KEY_RESPONSES',
    api: 'openai-responses',
    baseURL: 'https://resp-proxy.n19.example/v1',
    models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
  },
  'fireworks': {
    displayName: 'Fireworks Anthropic',
    apiKeyEnv: 'N19_KEY_ANTHROPIC',
    api: 'anthropic-messages',
    baseURL: 'https://api.fireworks.ai/inference',
    models: [{ id: 'accounts/fireworks/models/deepseek-v4p1-flash-1214', contextWindow: 128_000, maxTokens: 65_536 }],
  },
}

export const N19_CREDENTIALS: Record<string, string> = {
  A10_FIXTURE_GO: N19_KEYS.GO,
  A10_FIXTURE_OLLAMA: N19_KEYS.OLLAMA,
  N19_KEY_QWEN: N19_KEYS.QWEN,
  N19_KEY_CUSTOM_OAI: N19_KEYS.CUSTOM_OAI,
  N19_KEY_RESPONSES: N19_KEYS.RESPONSES,
  N19_KEY_ANTHROPIC: N19_KEYS.ANTHROPIC,
}

export interface RecordedWireRequest {
  index: number
  method: string
  origUrl: string
  path: string
  headers: Record<string, string | string[] | undefined>
  rawBody: string
  body: Record<string, unknown>
  abortedByClient: boolean
}

export type ServerHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  info: RecordedWireRequest,
) => void | Promise<void>

export interface HarnessOptions {
  providers?: Record<string, PiAiProviderProfile>
  credentials?: Record<string, string>
  goUsage?: () => Response
  ollamaBalance?: () => Response
  /** Optional custom fetch override before forwarding to local HTTP server (e.g. simulate ECONNREFUSED). */
  beforeForward?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined
  /** Add the configured third subscription lines (Qwen Token Plan) to the plan, as the owner does in 「管理线路和账号」.
   * Default true. 0.3.0 no longer enrolls a discovered subscription by itself (lite/a DESIGN「没有自动登记新发现的订阅
   * 供应商；只用计划里已有的线」), so the scenarios written for the 0.2.x auto-enrolled line add it the 0.3.0 way. */
  enroll?: boolean
}

/** Third subscriptions these scenarios use, shaped as 0.2.27's auto overlay made them (`<route>-main` / `<route>-1`,
 * the channel's default limit, enabled, bound to its DSH provider). */
const ENROLL: readonly { route: string; providerId: string; name: string; limit: number }[] = [
  { route: 'qwen-token-plan', providerId: 'qwen-token-plan', name: 'Qwen Token Plan', limit: 2 },
]

/** Add each listed subscription line to the saved plan through the panel's own `saveEndpoints` (no back door). */
export async function enrollSubscriptions(rpc: (sessionId: string, command: LiveCommand) => Promise<LiveView>, sessionId: string,
  providers: Record<string, unknown>): Promise<LiveView | undefined> {
  const plan = structuredClone((await rpc(sessionId, { kind: 'read' })).endpointPlan)
  let added = 0
  for (const item of ENROLL) {
    if (!Object.hasOwn(providers, item.providerId) || plan.endpoints.some(e => e.route === item.route)) continue
    plan.groups.push({ id: `${item.route}-main`, route: item.route, label: '默认账号', limit: item.limit, limitSource: 'default' })
    plan.endpoints.push({ id: `${item.route}-1`, label: item.name, route: item.route, group: `${item.route}-main`, limit: item.limit,
      limitSource: 'default', enabled: true, providerRef: item.providerId })
    added++
  }
  if (!added) return undefined
  const saved = await rpc(sessionId, { kind: 'saveEndpoints', plan })
  for (const item of ENROLL) {
    if (Object.hasOwn(providers, item.providerId) && !saved.endpoints.some(e => e.route === item.route && e.enabled)) {
      throw Error(`n19 harness: ${item.route} was not enrolled`)
    }
  }
  return saved
}

const GO_ROOT = 'https://opencode.ai/inference/go'
const OLLAMA_ROOT = 'https://ollama.com'

export async function createN19Harness(handler: ServerHandler, options: HarnessOptions = {}) {
  const realFetch = globalThis.fetch
  const recorded: RecordedWireRequest[] = []
  const logs: { level: string; args: unknown[] }[] = []

  const urlTable = new Map<string, string>()
  let reqSeq = 0
  const server = http.createServer(async (req, res) => {
    const id = String(req.headers['x-n19-id'] ?? '')
    const origUrl = urlTable.get(id) ?? `http://127.0.0.1${req.url ?? ''}`
    urlTable.delete(id)
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const rawBody = Buffer.concat(chunks).toString('utf8')
    let body: Record<string, unknown> = {}
    try { body = rawBody ? JSON.parse(rawBody) as Record<string, unknown> : {} } catch { /* non-json */ }
    const headersCopy = { ...req.headers }
    delete headersCopy['x-n19-id']
    const info: RecordedWireRequest = {
      index: recorded.length,
      method: req.method ?? 'POST',
      origUrl,
      path: req.url ?? '',
      headers: headersCopy,
      rawBody,
      body,
      abortedByClient: false,
    }
    recorded.push(info)
    req.on('aborted', () => { info.abortedByClient = true })
    res.on('close', () => { if (!res.writableEnded) info.abortedByClient = true })
    try {
      await handler(req, res, info)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(err) } }))
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port

  const host = await hostFixture(
    () => { throw new Error('stubbed fetch should be replaced by n19 harness') },
    {
      providers: { ...N19_PROVIDERS, ...options.providers },
      credentials: { ...N19_CREDENTIALS, ...options.credentials },
    },
  )

  // Provide confined sandbox policy if absent so Bridge liveDesktopAgent can execute in the same real runtime.
  if (!host.ctx.get('sandboxPolicy')) {
    host.ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  }

  // Capture all logger levels on ctx to verify zero key leakage in DSH logs.
  const logger = host.ctx.logger as unknown as Record<string, (...args: unknown[]) => unknown>
  for (const level of ['debug', 'info', 'warn', 'error'] as const) {
    const orig = logger[level]?.bind(logger)
    if (orig) {
      logger[level] = (...args: unknown[]) => {
        logs.push({ level, args })
        return orig(...args)
      }
    }
  }

  const fetched: string[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    fetched.push(`${req.method} ${req.url}`)

    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      return options.goUsage?.() ?? Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 0, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      })
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return options.ollamaBalance?.() ?? Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }

    // Its list of models, asked once for the panel: like the readings above, not one of the requests counted here.
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/v1/models') return Response.json({ data: [] })

    const intercepted = await options.beforeForward?.(req.url, init)
    if (intercepted !== undefined) return intercepted

    const parsed = new URL(req.url)
    const id = String(++reqSeq)
    urlTable.set(id, req.url)
    const forwardHeaders = new Headers(req.headers)
    forwardHeaders.set('x-n19-id', id)
    forwardHeaders.delete('host')
    const localUrl = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`
    const bodyBuf = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()
    return realFetch(localUrl, {
      method: req.method,
      headers: forwardHeaders,
      ...(bodyBuf !== undefined ? { body: bodyBuf } : {}),
      ...(init?.signal ? { signal: init.signal } : req.signal ? { signal: req.signal } : {}),
    })
  })

  await host.ctx.plugin(Flash)

  const clientCtx = new Context()
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await clientCtx.plugin(TypertRegistry)
  await clientCtx.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none',
    location: { hostname: '127.0.0.1' },
    transport: {
      fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
      openStream: async function* () {},
    },
  }))
  await clientCtx.plugin(clientGateway)
  const panel = clientCtx.plugin({ inject: ['remote'], apply() {} })
  await panel

  const rpc = (sessionId: string, command: LiveCommand) =>
    remoteRequest(panel.ctx, sessionId, command) as Promise<LiveView>

  if (options.enroll !== false) {
    await host.create('n19-enroll')
    await enrollSubscriptions(rpc, 'n19-enroll', { ...N19_PROVIDERS, ...options.providers })
  }

  const close = async () => {
    try { await clientCtx.fiber.dispose() } catch { /* ignore */ }
    try { await host.close() } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  return {
    host,
    ctx: host.ctx,
    port,
    recorded,
    fetched,
    logs,
    rpc,
    service: host.ctx.get('smartFlashSubscriptions')!,
    create: host.create,
    close,
  }
}

export async function streamCall(
  ctx: Context,
  sessionId: string,
  options: {
    messages?: RequestMessage[]
    text?: string
    system?: string
    tools?: ToolSchema[]
    maxTokens?: number
    temperature?: number
    signal?: AbortSignal
    purpose?: LlmRequestPurpose
  } = {},
) {
  const call = await ctx.llm.prepareCall({
    provider: LIVE_PROVIDER,
    model: LIVE_MODEL,
    maxTokens: options.maxTokens ?? 1024,
    ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
  })
  const messages: RequestMessage[] = options.messages ?? [
    ...(options.system ? [createSystemMessage(options.system)] : []),
    { role: 'user' as const, content: [{ type: 'text' as const, text: options.text ?? 'hello' }] },
  ]
  const chunks: StreamChunk[] = []
  let text = ''
  let reasoning = ''
  const toolCalls: { id: string; name: string; arguments: string }[] = []
  let usage: Extract<StreamChunk, { type: 'usage' }>['usage'] | undefined
  let finish: Extract<StreamChunk, { type: 'finish' }> | undefined

  const genOpts: GenerateOptions = {
    ...call.config,
    sessionId: SessionId(sessionId),
    messages,
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.purpose ? { purpose: options.purpose } : {}),
  }

  for await (const chunk of call.stream(genOpts)) {
    chunks.push(chunk)
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'reasoning-delta') reasoning += chunk.text
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      toolCalls.push({ id: chunk.block.id, name: chunk.block.name, arguments: chunk.block.arguments })
    }
    if (chunk.type === 'usage') usage = chunk.usage
    if (chunk.type === 'finish') finish = chunk
  }
  return { chunks, text, reasoning, toolCalls, usage, finish }
}

/** Generate all adversarial echo variants for a given API key. */
export function keyVariants(key: string) {
  const half = Math.floor(key.length / 2)
  return {
    raw: key,
    urlEncoded: encodeURIComponent(key),
    base64: Buffer.from(key, 'utf8').toString('base64'),
    base64url: Buffer.from(key, 'utf8').toString('base64url'),
    bearer: `Bearer ${key}`,
    firstHalf: key.slice(0, half),
    secondHalf: key.slice(half),
  } as const
}

/** Check whether any synthetic API key (raw, URL-encoded, Base64, Bearer, or half-truncated) appears in payload. */
export function findLeakedKeys(
  payload: unknown,
  keys: Record<string, string> = N19_KEYS,
): string[] {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const lower = serialized.toLowerCase()
  const hits: string[] = []
  for (const [name, key] of Object.entries(keys)) {
    const v = keyVariants(key)
    if (serialized.includes(v.raw)) hits.push(`${name}:raw`)
    if (lower.includes(v.urlEncoded.toLowerCase())) hits.push(`${name}:urlEncoded`)
    if (serialized.includes(v.base64)) hits.push(`${name}:base64`)
    if (serialized.includes(v.base64url)) hits.push(`${name}:base64url`)
    if (serialized.includes(v.firstHalf)) hits.push(`${name}:firstHalf`)
    if (serialized.includes(v.secondHalf)) hits.push(`${name}:secondHalf`)
  }
  return hits
}

/** Recursively collect file contents under a directory (for scanning JSONL session logs and SQLite files). */
export async function readAllFilesRecursive(rootDir: string): Promise<{ path: string; content: string }[]> {
  const out: { path: string; content: string }[] = []
  async function walk(dir: string) {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        await walk(full)
      } else if (ent.isFile()) {
        try {
          const buf = await readFile(full)
          out.push({ path: full, content: buf.toString('utf8') })
        } catch { /* ignore transiently locked files */ }
      }
    }
  }
  await walk(rootDir)
  return out
}

// ── SSE Helpers for all 3 wire protocols ─────────────────────────────────────────────────────────

export function writeOpenAICompletionsSSE(
  res: http.ServerResponse,
  model: string,
  frames: { delta: Record<string, unknown>; finish?: string | null; usage?: Record<string, unknown> }[],
) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const f of frames) {
    const payload: Record<string, unknown> = {
      id: `chatcmpl-${model}`,
      object: 'chat.completion.chunk',
      created: 1700000000,
      model,
      choices: [{ index: 0, delta: f.delta, finish_reason: f.finish ?? null }],
      ...(f.usage ? { usage: f.usage } : {}),
    }
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

export function writeOpenAIResponsesSSE(
  res: http.ServerResponse,
  events: Record<string, unknown>[],
) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const ev of events) {
    res.write(`event: ${String(ev.type)}\ndata: ${JSON.stringify(ev)}\n\n`)
  }
  res.end()
}

export function writeAnthropicSSE(
  res: http.ServerResponse,
  events: { event: string; data: Record<string, unknown> }[],
) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const ev of events) {
    res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`)
  }
  res.end()
}
