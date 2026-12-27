/** a-plus final rig (copied from internal-test-fixture import paths only): the real a-plus Smart Flash plugin (subscription/index.ts) on the real DSH loop, pi-ai and
 * typert gateway, with Go, Ollama and the DeepSeek official balance line behind an in-memory fetch. Nothing opens a
 * socket, reads a real credential, a user setting, a profile or a session path: DSH_HOME is a fresh temp dir. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { createUserMessage, type RequestMessage } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import * as SmartFlash from '../../../../subscription/index.ts'

export const GO_MODEL = 'deepseek-v4.1-flash'
export const OLLAMA_MODEL = 'deepseek-v4.1-flash:1214'
export const DS_MODEL = 'deepseek-flash'
const GO_ROOT = 'https://opencode.ai/inference/go'
export const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const OLLAMA_ROOT = 'https://ollama.com'
export const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'
const DS_ROOT = 'https://api.deepseek.com'
export const DS_WIRE = DS_ROOT + '/v1/chat/completions'

export type Line = 'go' | 'ollama' | 'deepseek'
export interface Call { line: Line; url: string; model: string; messages: Array<Record<string, unknown>>; signal?: AbortSignal; at: number }

const enc = new TextEncoder()
const frame = (model: string, delta: object, finish: string | null, usage: boolean) => `data: ${JSON.stringify({
  id: 'audit', object: 'chat.completion.chunk', created: 1, model,
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...usage ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } } : {},
})}\n\n`

export function text(model: string, value = 'ok'): Response {
  return new Response(frame(model, { role: 'assistant', content: value }, null, false) + frame(model, {}, 'stop', true) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
}
export function status(code: number, message = `fixture ${code}`): Response {
  return new Response(JSON.stringify({ error: { message } }), { status: code, headers: { 'content-type': 'application/json' } })
}
/** Output reaches DSH, then the socket drops before any terminal frame (a paid answer already billed). */
export function midDrop(model: string, partial = 'half an answer '): Response {
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    async pull(c) {
      if (!sent) { sent = true; c.enqueue(enc.encode(frame(model, { role: 'assistant', content: partial }, null, true))); return }
      await new Promise(r => setTimeout(r, 10))
      c.error(new TypeError('terminated'))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}
/** A stream that never ends and ignores its abort signal (half-open TCP). */
export function deaf(model: string, first?: string): Response {
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      if (!sent && first !== undefined) { sent = true; c.enqueue(enc.encode(frame(model, { role: 'assistant', content: first }, null, false))); return }
      return new Promise<void>(() => {})
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

/** Usage arrives before any text (some upstreams bill the prompt first), then the stream stalls. */
export function usageThenStall(model: string): Response {
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    pull(c) {
      if (!sent) { sent = true; c.enqueue(enc.encode(frame(model, {}, null, true))); return }
      return new Promise<void>(() => {})
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

export interface RigOptions {
  /** Provider profiles to drop (e.g. delete Go's provider in DSH Settings → Models). */
  drop?: string[]
  /** Go /v1/usage percent (100 = exhausted). */
  goPercent?: number
  /** The network is down for the quota readings too (a real outage reaches every endpoint, not only the chats). */
  quotaDown?: boolean
  /** DeepSeek /user/balance body. */
  dsBalance?: () => Response
  /** Hook to seed the state dir (DSH_HOME/state/smart-flash-subscriptions) before the plugin boots. */
  seed?: (stateDir: string) => void | Promise<void>
  runtimeContext?: boolean
  /** Mount DSH's llm-retry plugin so BROKEN steps are redone as in the product. */
  retry?: boolean
  /** Options passed to the Smart Flash plugin (firstTokenTimeoutMs, streamStallTimeoutMs). */
  sf?: Record<string, unknown>
  home?: string
}

export async function rig(handler: (call: Call, i: number) => Response | Promise<Response>, opts: RigOptions = {}) {
  const home = opts.home ?? await mkdtemp(join(tmpdir(), 'a-plus-final-rig-'))
  const stateDir = join(home, 'state', 'smart-flash-subscriptions')
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': { apiKeyEnv: 'AUDIT_GO', models: [{ id: GO_MODEL }] },
    'ollama-cloud': {
      apiKeyEnv: 'AUDIT_OLLAMA', api: 'openai-completions', baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
    deepseek: {
      apiKeyEnv: 'AUDIT_DS', api: 'openai-completions', baseURL: DS_ROOT + '/v1',
      models: [{ id: DS_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
  } as Record<string, PiAi.PiAiProviderProfile>
  for (const id of opts.drop ?? []) delete providers[id]
  const creds: Record<string, string> = { AUDIT_GO: 'audit-offline-go', AUDIT_OLLAMA: 'audit-offline-ollama', AUDIT_DS: 'audit-offline-ds' }
  const calls: Call[] = []
  const balanceReads: string[] = []
  const t0 = performance.now()
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    if (opts.quotaDown && req.method === 'GET' && (req.url === GO_ROOT + '/v1/usage' || req.url === OLLAMA_ROOT + '/api/balance')) {
      throw new TypeError('fetch failed')
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      const p = opts.goPercent ?? 5
      return Response.json({ usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, { percent: p, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString() }])) })
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    if (req.method === 'GET' && req.url === DS_ROOT + '/user/balance') {
      balanceReads.push(req.url)
      return opts.dsBalance?.() ?? Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] })
    }
    const line: Line | undefined = req.url === GO_WIRE ? 'go' : req.url === OLLAMA_WIRE ? 'ollama' : req.url === DS_WIRE ? 'deepseek' : undefined
    if (req.method !== 'POST' || line === undefined) throw new Error(`audit rig: unexpected ${req.method} ${req.url}`)
    const body = await req.json() as { model: string; messages: Array<Record<string, unknown>> }
    const call: Call = { line, url: req.url, model: body.model, messages: body.messages, signal: init?.signal ?? undefined, at: Math.round(performance.now() - t0) }
    calls.push(call)
    return handler(call, calls.length - 1)
  })
  if (opts.seed) await opts.seed(stateDir)
  const ctx = new Context()
  const close = async (keepHome = false) => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      if (!keepHome) await rm(home, { recursive: true, force: true })
    }
  }
  ctx.provide('credentials', { resolve: async (name: string) => creds[name] === undefined ? undefined : { value: creds[name] } })
  ctx.provide('settings', { describe: () => [{ ns: 'llm-pi-ai', value: { providers } }], configure: () => () => {} })
  await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: opts.runtimeContext ?? false, persona: '' } })
  provideWorkingDirectoryFixture(ctx, home)
  await ctx.plugin(TypertRegistry)
  await ctx.plugin(HostConnection, { trustedHosts: [], maxRequestBodyBytes: 1024 * 1024 })
  await ctx.plugin(RemoteAccess)
  await ctx.plugin(TypertGateway)
  await ctx.plugin(PiAi, { providers })
  const loop = await mountAgentLoopTestHarness(ctx)
  if (opts.retry) await (ctx.plugin as unknown as (...a: unknown[]) => PromiseLike<unknown>).call(ctx, LlmRetry, {}, { random: () => 0.5 })
  await ctx.plugin(SmartFlash, (opts.sf ?? {}) as never)

  const rpc = (sid: string, command: Record<string, unknown>) => ctx.typertGateway.invoke({
    peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: sid, command },
  }) as Promise<any>
  const service = () => (ctx as unknown as { get(n: string): any }).get('smartFlashSubscriptions')
  const create = (id: string, header?: Record<string, unknown>) =>
    loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home, ...header } as never)

  /** Turn the official balance switch on/off through the switch command (0.3.5: saveEndpoints no longer moves it). */
  const setOfficial = async (sid: string, on: boolean) => {
    return rpc(sid, { kind: 'setOfficial', on })
  }

  const turn = async (agent: Agent, value: string | RequestMessage) => {
    const events: any[] = []
    const stop = ctx.on('session/event', (s, e) => { if (s === agent.session) events.push(e) })
    try {
      agent.followup(typeof value === 'string' ? createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: value }] }) : value)
      await agent.whenIdle()
    } finally { stop() }
    const end = [...events].reverse().find(e => e.type === 'turn/end')
    return { events, end }
  }

  return { ctx, home, stateDir, calls, balanceReads, rpc, service, create, setOfficial, turn, close, providers }
}

export const byLine = (calls: readonly Call[], line: Line) => calls.filter(c => c.line === line).length
