import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { vi } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'

export const GO_MODEL = 'deepseek-v4.1-flash'
export const OLLAMA_MODEL = 'deepseek-v4.1-flash:1214'
const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'

const defaultProviders = {
  'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL }] },
  'ollama-cloud': {
    apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: OLLAMA_ROOT + '/v1',
    models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
  },
}

export type WireCall = {
  url: string
  body: { model: string; messages: Array<Record<string, unknown>>; tools?: unknown[] }
}

/** Give the real pi-ai adapter a complete, synthetic SSE response without opening sockets. */
export function chatReply(model: string, frames: { delta: object; finish?: string }[]): Response {
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `a10-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 ? { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

export const textReply = (model: string, text = 'fixture response') => chatReply(model, [
  { delta: { role: 'assistant', content: text } }, { delta: {}, finish: 'stop' },
])

export async function hostFixture(reply: (call: WireCall, index: number) => Response | Promise<Response>, options: {
  providers?: Record<string, PiAi.PiAiProviderProfile>
  credentials?: Record<string, string>
  goUsage?: (authorization: string | null) => Response | Promise<Response>
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-a10-'))
  const providers = { ...defaultProviders, ...options.providers }
  const credentials = new Map(Object.entries({
    A10_FIXTURE_GO: 'a10-offline-test-go',
    A10_FIXTURE_OLLAMA: 'a10-offline-test-ollama',
    ...options.credentials,
  }))
  const resolved: string[] = []
  const requests: WireCall[] = []
  const logical: GenerateOptions[] = []
  const prepared: GenerateOptions[] = []
  const fetched: string[] = []
  const hooks: { beforePhysical?: (options: GenerateOptions) => void } = {}
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    fetched.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') return Response.json({
      data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }],
    })
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') return options.goUsage?.(req.headers.get('authorization')) ?? Response.json({
      usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
        percent: 0, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      }])),
    })
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }
    if (req.method !== 'POST' || (req.url !== GO_WIRE && req.url !== OLLAMA_WIRE)) {
      throw new Error(`Unexpected offline request: ${req.method} ${req.url}`)
    }
    const call: WireCall = { url: req.url, body: await req.json() as WireCall['body'] }
    requests.push(call)
    return reply(call, requests.length - 1)
  })

  const ctx = new Context()
  const close = async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  }
  try {
    // Never use the user's settings, environment credentials, profiles or session paths.
    ctx.provide('credentials', { resolve: async (name: string) => {
      resolved.push(name)
      const value = credentials.get(name)
      return value === undefined ? undefined : { value }
    } })
    ctx.provide('settings', {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers } }], configure: () => () => {},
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

    ctx.on('llm/stream', (options, next) => {
      if (options.provider === LIVE_PROVIDER) logical.push(options)
      else {
        prepared.push(options)
        hooks.beforePhysical?.(options)
      }
      return next()
    })
    const loop = await mountAgentLoopTestHarness(ctx)
    return {
      ctx, home, fetched, resolved, requests, logical, prepared, hooks, close, providers,
      changeCredential(ref: string, value?: string) {
        if (value === undefined) credentials.delete(ref)
        else credentials.set(ref, value)
        ctx.emit('credentials/reference-updated', ref as Parameters<typeof ctx.credentials.resolve>[0])
      },
      create: (id: string) => loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home }),
    }
  } catch (error) {
    await close()
    throw error
  }
}

export async function followup(agent: Agent, text: string) {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  await agent.whenIdle()
}
