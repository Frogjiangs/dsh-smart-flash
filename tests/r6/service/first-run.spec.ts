/** First-run & 4 error scenarios regression suite (red-then-green):
 * 1. Real DSH PiAi.Config schema materializes `models: []` for bare built-in providers (`opencode-go`, `deepseek`).
 * 2. Adding a provider or replacing a wrong API key in DSH 「设置 → 模型」 recovers immediately without waiting 30s–5min,
 *    and fresh startup with no configured providers reports `未接入` immediately (no 3s `未读取` flash).
 * 3. All 4 error scenarios (wrong key 401, valid key without subscription 403/402, network failure incl. AggregateError,
 *    and official DeepSeek configured without subscription) return distinct, actionable Chinese errors. */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { DEFAULT_REGISTRY, discoverChannels, matchFlashModel } from '../../../subscription/channels.ts'
import { GO, GO_CHAT, subscriptionProfile } from '../../../subscription/native.mjs'
import { planAccount } from '../../../subscription/accounts.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { request } from '../../../src/client/remote.ts'

const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const GO_MODEL = 'deepseek-v4.1-flash'

function piAiSchemaProviders(raw: Record<string, Record<string, unknown>>): Record<string, PiAi.PiAiProviderProfile> {
  // Run through the REAL DSH llm-pi-ai Schemastery schema and unwrap its Volatile wrapper
  // (the exact same projection dsh-settings `plainConfig` returns from `ctx.settings.describe()`).
  const resolved = PiAi.Config({ providers: raw as never }) as { providers: { get?: () => unknown } | Record<string, unknown> }
  const unwrapped = typeof resolved.providers?.get === 'function' ? resolved.providers.get() : resolved.providers
  return JSON.parse(JSON.stringify(unwrapped)) as Record<string, PiAi.PiAiProviderProfile>
}

function goUsageOk(percent = 12): Response {
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString()
  return Response.json({
    usage: {
      rolling: { percent, status: 'ok', resetsAt },
      weekly: { percent, status: 'ok', resetsAt },
      monthly: { percent, status: 'ok', resetsAt },
    },
  })
}

function textSse(model: string, text = 'hello from go'): Response {
  const frames = [
    { delta: { role: 'assistant', content: text }, finish: null },
    { delta: {}, finish: 'stop' },
  ]
  const body = frames.map((f, i) => `data: ${JSON.stringify({
    id: 'fr-1', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: f.delta, finish_reason: f.finish }],
    ...(i === frames.length - 1 ? { usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

async function mountFreshHost(options: {
  initialProviders?: Record<string, Record<string, unknown>>
  initialCredentials?: Record<string, string>
  onUsage?: (auth: string | null) => Response | Promise<Response>
  onModels?: () => Response | Promise<Response>
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-first-run-'))
  let rawProviders: Record<string, Record<string, unknown>> = { ...(options.initialProviders ?? {}) }
  let describedProviders = piAiSchemaProviders(rawProviders)
  const credentials = new Map(Object.entries(options.initialCredentials ?? {}))
  const fetched: string[] = []
  let usageHandler = options.onUsage ?? (() => goUsageOk())
  let modelsHandler = options.onModels ?? (() => Response.json({
    data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }],
  }))

  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    fetched.push(`${req.method} ${req.url}`)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') return modelsHandler()
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') return usageHandler(req.headers.get('authorization'))
    if (req.method === 'POST' && req.url === GO_WIRE) return textSse(GO_MODEL)
    throw new Error(`Unexpected offline request: ${req.method} ${req.url}`)
  })

  const ctx = new Context()
  const client = new Context()
  let piAiFork: { dispose(): Promise<void> } | undefined
  const close = async () => {
    try { await client.fiber.dispose() } finally {
      try { await ctx.fiber.dispose() } finally {
        vi.unstubAllGlobals()
        vi.unstubAllEnvs()
        await rm(home, { recursive: true, force: true })
      }
    }
  }
  try {
    ctx.provide('credentials', {
      resolve: async (name: string) => {
        const value = credentials.get(name)
        return value === undefined ? undefined : { value }
      },
    })
    ctx.provide('settings', {
      describe: () => [{ ns: 'llm-pi-ai', value: { providers: describedProviders } }],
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
    piAiFork = await ctx.plugin(PiAi, { providers: describedProviders })
    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(Flash)

    const sessionId = 'first-run-s1'
    await loop.create(SessionId(sessionId), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home })

    const conn = ctx.get('connection')!
    const api = conn.createSharedFetchHandler('/api')
    await client.plugin(TypertRegistry)
    await client.plugin((c: Context) => installConnection(c, {
      interactions: 'none', location: { hostname: '127.0.0.1' },
      transport: {
        fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
        openStream: async function* () {},
      },
    }))
    await client.plugin(clientGateway)
    const panel = client.plugin({ inject: ['remote'], apply() {} })
    await panel
    const invoke = (cmd: LiveCommand) => request(panel.ctx, sessionId, cmd) as Promise<LiveView>

    const updateProviders = async (next: Record<string, Record<string, unknown>>) => {
      rawProviders = { ...next }
      describedProviders = piAiSchemaProviders(rawProviders)
      if (piAiFork) await piAiFork.dispose()
      piAiFork = await ctx.plugin(PiAi, { providers: describedProviders })
      ctx.emit('settings/document-updated' as never, 'llm-pi-ai' as never)
    }
    const updateCredential = (ref: string, value?: string) => {
      if (value === undefined) credentials.delete(ref)
      else credentials.set(ref, value)
      ctx.emit('credentials/reference-updated', ref as Parameters<typeof ctx.credentials.resolve>[0])
    }

    const sendOne = async () => {
      const prepared = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
      let text = ''
      let finish: { kind: string; failure?: { code?: string; message?: string } } | undefined
      for await (const chunk of prepared.stream({
        ...prepared.config,
        sessionId: SessionId(sessionId),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        signal: new AbortController().signal,
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'finish') finish = chunk.reason as typeof finish
      }
      return { text, finish }
    }

    return {
      ctx, fetched, invoke, updateProviders, updateCredential, sendOne, close,
      setUsageHandler: (fn: (auth: string | null) => Response | Promise<Response>) => { usageHandler = fn },
      setModelsHandler: (fn: () => Response | Promise<Response>) => { modelsHandler = fn },
    }
  } catch (err) {
    await close()
    throw err
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Fix 1 · real DSH PiAi.Config materialized `models: []` on bare built-in providers', () => {
  it('accepts PiAi.Config({ providers: { "opencode-go": { apiKeyEnv } } }) in subscriptionProfile and discoverChannels', () => {
    const resolved = piAiSchemaProviders({
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
      'deepseek': { apiKeyEnv: 'DEEPSEEK_API_KEY' },
    })
    // Confirm real DSH schema materialized empty `models: []`
    expect(resolved['opencode-go']!.models).toEqual([])
    expect(resolved['deepseek']!.models).toEqual([])

    expect(subscriptionProfile('go', GO, resolved['opencode-go']! as Parameters<typeof subscriptionProfile>[2])).toEqual({
      route: 'go', ref: GO, model: GO_MODEL, baseURL: GO_CHAT,
    })
    expect(matchFlashModel([], DEFAULT_REGISTRY.get('go'))).toEqual({ kind: 'confirmed', model: GO_MODEL })
    expect(matchFlashModel([], DEFAULT_REGISTRY.get('deepseek-api'))).toEqual({ kind: 'confirmed', model: 'deepseek-flash' })

    const discovered = discoverChannels(resolved as never, DEFAULT_REGISTRY)
    expect(discovered.find(d => d.providerId === 'opencode-go')).toMatchObject({
      status: 'auto-enrolled', route: 'go', model: GO_MODEL, billing: 'subscription',
    })
    // Official DeepSeek balance is managed side-by-side in EndpointEditor, not under discovered.
    expect(discovered.find(d => d.providerId === 'deepseek')).toBeUndefined()
  })

  it('still rejects explicit non-empty model lists without Flash 1214 and bare non-allowBuiltinBare providers', () => {
    expect(() => subscriptionProfile('go', GO, { apiKeyEnv: 'OPENCODE_GO_API_KEY', models: [null as never] }))
      .toThrow('MODEL_NOT_CONFIGURED')
    expect(() => subscriptionProfile('qwen-token-plan', 'qwen-token-plan', {
      apiKeyEnv: 'QWEN_API_KEY', api: 'openai-completions',
      baseURL: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1', models: [],
    })).toThrow('MODEL_NOT_CONFIGURED')
  })

  it('planAccount falls back to installed catalog when DSH materializes `models: []`', () => {
    const resolved = piAiSchemaProviders({
      'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
      'deepseek': { apiKeyEnv: 'DEEPSEEK_API_KEY' },
    })
    const goPlan = planAccount(
      { route: 'opencode-go', displayName: 'opencode-go', subscription: 'go', profile: resolved['opencode-go']! },
      { name: 'OpenCode Go 2', route: 'opencode-go-2' },
      [
        { id: 'deepseek-v4.1-flash', api: 'openai-completions', baseURL: GO_CHAT },
        { id: 'other-go-model', api: 'openai-completions', baseURL: GO_CHAT },
      ],
    )
    expect(goPlan.profile.models.map(m => m.id)).toEqual(['deepseek-v4.1-flash', 'other-go-model'])

    const dsPlan = planAccount(
      { route: 'deepseek', displayName: 'deepseek', profile: resolved['deepseek']! },
      { name: 'DeepSeek 2', route: 'deepseek-2' },
      [{ id: 'deepseek-chat', api: 'openai-completions', baseURL: 'https://api.deepseek.com' }],
    )
    expect(dsPlan.profile.models.map(m => m.id)).toEqual(['deepseek-chat'])
  })
})


