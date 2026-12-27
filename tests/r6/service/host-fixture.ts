import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import SettingsForms from '@deepseek-ai/dsh-settings'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { vi } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'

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
  ollamaBalance?: (authorization: string | null) => Response | Promise<Response>
  /** Ollama's own list of models, as DSH's settings page asks for it. */
  ollamaModels?: (authorization: string | null) => Response | Promise<Response>
  defaultModel?: unknown
  /** Accept settings.mutate on llm-pi-ai like DSH does: apply the edits, then reload pi-ai with them. */
  mutable?: boolean
  /** DSH's own settings service (its path edits, revisions and checks) over the real pi-ai, in place of the stand-in above. Only the file is not written. */
  realSettings?: boolean
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-a10-'))
  let providers: Record<string, unknown> = { ...defaultProviders, ...options.providers }
  let revision = 0
  const mutations: { ops: { op: string; path: string[]; value?: unknown }[]; revision?: number }[] = []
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
  const hooks: { beforePhysical?: (options: GenerateOptions) => void; beforeWrite?: () => void | Promise<void> } = {}
  let defaultModel: unknown = options.defaultModel
  let settingsUnavailable = false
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
      return options.ollamaBalance?.(req.headers.get('authorization')) ?? Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }
    if (options.ollamaModels && req.method === 'GET' && req.url === OLLAMA_ROOT + '/v1/models') return options.ollamaModels(req.headers.get('authorization'))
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
    if (!options.realSettings) ctx.provide('settings', {
      describe: () => {
        if (settingsUnavailable) throw new Error('settings unavailable')
        const rows: { ns: string; value: unknown; user?: unknown; revision?: number }[] = [{ ns: 'llm-pi-ai', value: { providers }, user: { providers }, revision }]
        if (defaultModel !== undefined) rows.push({ ns: 'agent-default-model', value: defaultModel })
        return rows
      },
      configure: () => () => {},
      ...options.mutable ? { mutate: async (ns: string, ops: { op: string; path: string[]; value?: unknown }[], expected?: number) => {
        if (ns !== 'llm-pi-ai' || (expected !== undefined && expected !== revision)) throw new Error('settings conflict')
        mutations.push({ ops: structuredClone(ops), ...expected === undefined ? {} : { revision: expected } })
        const next = structuredClone({ providers }) as Record<string, unknown>
        for (const op of ops) {
          let node = next as Record<string, unknown>
          for (const key of op.path.slice(0, -1)) node = node[key] as Record<string, unknown>
          if (op.op === 'set') node[op.path.at(-1)!] = structuredClone(op.value)
          else delete node[op.path.at(-1)!]
        }
        providers = next.providers as Record<string, unknown>
        revision++
        await piAi.dispose()
        piAi = await ctx.plugin(PiAi, { providers: providers as Record<string, PiAi.PiAiProviderProfile> })
        ctx.emit('settings/document-updated', 'llm-pi-ai' as never, revision as never)
      } } : {},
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
    let piAi = await ctx.plugin(PiAi, { providers: providers as Record<string, PiAi.PiAiProviderProfile> })
    if (options.realSettings) {
      const near = createRequire(realpathSync(createRequire(import.meta.url).resolve('@deepseek-ai/cordis')))
      const { updateVolatile } = await import(pathToFileURL(near.resolve('@deepseek-ai/cosmokit')).href) as { updateVolatile(target: never, source: never): void }
      const entry = { id: 'llm-pi-ai', options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers } }, fiber: piAi }
      let writing: Promise<unknown> = Promise.resolve()
      ctx.provide('loader', { await: async () => {} } as never)
      ctx.provide('profileContext', { home, dir: home, name: 'fixture' } as never)
      ctx.provide('configEditor', {
        documentPath: join(home, 'cordis.patch.yml'), entries: () => [entry],
        configuration: () => [{ entry, inherited: {}, override: structuredClone(entry.options.config), inserted: false }],
        edit: (_entry: unknown, change: (now: object, inherited: object) => object) => {
          const run = writing.then(async () => {
            const next = change(structuredClone(entry.options.config), {}) as typeof entry.options.config
            const candidate = piAi.resolveConfig(next) as { providers: never }
            await hooks.beforeWrite?.()
            // As DSH's loader does: the running adapter gets the new values in place and is not started again.
            updateVolatile((piAi.effectiveConfig as { providers: never }).providers, candidate.providers)
            entry.options.config = next
            providers = next.providers
            ctx.emit(Object.assign(Object.create(piAi.ctx), { [Context.filter]: (owner: Context) => owner.fiber === piAi.ctx.fiber }), 'loader/volatile-update' as never, [['providers']] as never)
          })
          writing = run.catch(() => {})
          return run
        },
      } as never)
      await ctx.plugin(SettingsForms)
      const forms = ctx.settings, mutate = forms.mutate.bind(forms)
      vi.spyOn(SettingsForms.prototype, 'mutate').mockImplementation(async (ns, ops, expected) => {
        await mutate(ns, ops, expected)
        mutations.push({ ops: structuredClone(ops) as never, ...expected === undefined ? {} : { revision: expected } })
      })
    }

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
      ctx, home, fetched, resolved, requests, logical, prepared, hooks, close, mutations,
      providers: () => providers,
      changeCredential(ref: string, value?: string) {
        if (value === undefined) credentials.delete(ref)
        else credentials.set(ref, value)
        ctx.emit('credentials/reference-updated', ref as Parameters<typeof ctx.credentials.resolve>[0])
      },
      setDefaultModel(value: unknown, unavailable = false) {
        defaultModel = value
        settingsUnavailable = unavailable
        ctx.emit('settings/document-updated', 'agent-default-model' as never, 1)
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
