/**
 * Regression suite for findings verified from the DeepSeek twins review:
 * 1. Pre-output headers timeout / socket reset (`UND_ERR_HEADERS_TIMEOUT`, `ECONNRESET`, `other side closed`)
 *    on flat-rate subscription lines fails over to another parent subscription route, while PAYG / unknown-billing
 *    lines and post-200 `terminated` drops never hand over (iron rules preserved).
 * 2. DSH `origin: 'rewind'` sessions carry `parentSession` but are ordinary user conversations, not subagents:
 *    they may pick routes / refresh independently, and subagents spawned under them follow the rewind session.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand } from '../../../subscription/contracts.ts'
import * as SmartFlash from '../../../subscription/index.ts'
import { adapterHost, broken, FakeRouter, text as fixtureText } from '../history/fixture.ts'
import { prompt } from '../history/messages.ts'
import { GO_MODEL, OLLAMA_MODEL } from './host-fixture.ts'

const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'

const KEY_GO_1 = 'sf-twins-go-1'
const KEY_GO_2 = 'sf-twins-go-2'
const KEY_OLLAMA = 'sf-twins-ollama'

type LineId = 'go-1' | 'go-2' | 'ollama-1'

function sseText(model: string, text = 'ok reply'): Response {
  const data = [
    { delta: { role: 'assistant', content: text }, finish: null },
    { delta: {}, finish: 'stop' },
  ].map((frame, i) => `data: ${JSON.stringify({
    id: `twins-${model}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: frame.delta, finish_reason: frame.finish }],
    ...(i === 1 ? { usage: { prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 } } : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

async function createThreeLineHost(handler: (line: LineId, idx: number) => Response | Promise<Response>) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-sf-twins-'))
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': { apiKeyEnv: 'TWINS_GO_1', models: [{ id: GO_MODEL }] },
    'opencode-go-2': {
      apiKeyEnv: 'TWINS_GO_2', api: 'openai-completions', baseURL: GO_ROOT + '/openai/v1',
      models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
    'ollama-cloud': {
      apiKeyEnv: 'TWINS_OLLAMA', api: 'openai-completions', baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
  }
  const creds: Record<string, string> = {
    TWINS_GO_1: KEY_GO_1,
    TWINS_GO_2: KEY_GO_2,
    TWINS_OLLAMA: KEY_OLLAMA,
  }
  const calls: LineId[] = []
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    const auth = req.headers.get('authorization') ?? ''
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      return Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 5, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      })
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }
    if (req.method === 'POST' && (req.url === GO_WIRE || req.url === OLLAMA_WIRE)) {
      const line: LineId = req.url === OLLAMA_WIRE ? 'ollama-1' : auth.includes(KEY_GO_2) ? 'go-2' : 'go-1'
      const idx = calls.length
      calls.push(line)
      return handler(line, idx)
    }
    throw Error(`unexpected fetch: ${req.method} ${req.url}`)
  })

  const ctx = new Context()
  const close = async () => {
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
    }
  }
  ctx.provide('credentials', {
    resolve: async (ref: string) => creds[ref] === undefined ? undefined : { value: creds[ref] },
  })
  ctx.provide('settings', {
    describe: () => [{ ns: 'llm-pi-ai', value: { providers } }],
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
  const loop = await mountAgentLoopTestHarness(ctx)
  await ctx.plugin(SmartFlash)

  const rpc = (sid: string, command: LiveCommand) =>
    ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId: sid, command },
    }) as Promise<any>

  const create = (id: string, meta?: Record<string, unknown>) =>
    loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home, ...meta })

  await create('setup')
  const cur = await rpc('setup', { kind: 'read' })
  const nextPlan = structuredClone(cur.endpointPlan)
  nextPlan.groups.push({ id: 'go-2', route: 'go', label: 'OpenCode Go #2', limit: 2 })
  nextPlan.endpoints.push({
    id: 'go-2', route: 'go', group: 'go-2', label: 'OpenCode Go #2', limit: 2, enabled: true, providerRef: 'opencode-go-2',
  })
  await rpc('setup', { kind: 'saveEndpoints', plan: nextPlan })
  await rpc('setup', { kind: 'refresh' })

  const ask = async (agent: Agent, text: string) => {
    let outcome: string | undefined
    const off = ctx.on('session/event', (session, ev: any) => {
      if (session === agent.session && ev.type === 'turn/end') outcome = ev.data?.reason?.kind
    })
    try {
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
      await agent.whenIdle()
      return outcome
    } finally {
      off()
    }
  }

  return { calls, rpc, create, ask, close }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('pre-output headers timeout and socket reset handover (subscription-only)', () => {
  it('hands over from Go #1 directly to Ollama on UND_ERR_HEADERS_TIMEOUT, ECONNRESET and UND_ERR_SOCKET', async () => {
    const errors = [
      () => {
        const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
        err.cause = Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' })
        return Promise.reject(err)
      },
      () => {
        const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
        err.cause = Object.assign(new Error('read ECONNRESET (socket hang up)'), { code: 'ECONNRESET' })
        return Promise.reject(err)
      },
      // What stopped two of the six long tasks on 0.2.23: "Connection error.: other side closed (UND_ERR_SOCKET)".
      () => {
        const err = new TypeError('fetch failed') as TypeError & { cause?: unknown }
        err.cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
        return Promise.reject(err)
      },
    ]

    for (let i = 0; i < errors.length; i++) {
      const rig = await createThreeLineHost((line) => {
        if (line === 'go-1' || line === 'go-2') return errors[i]!()
        return sseText(OLLAMA_MODEL, `rescued-${i}`)
      })
      try {
        const agent = await rig.create(`twins-net-${i}`)
        const end = await rig.ask(agent, `hello ${i}`)
        expect(end).toBe('completed')
        // Must skip go-2 (same parent) and fail over straight to ollama-1.
        expect(rig.calls).toEqual(['go-1', 'ollama-1'])
      } finally {
        await rig.close()
      }
    }
  }, 60_000)

})

describe('DSH rewind sessions are ordinary user conversations, not subagents', () => {
  it('allows independent pick and refresh on origin: "rewind", and subagents under it follow the rewind session', async () => {
    const rig = await createThreeLineHost((line) => sseText(line === 'ollama-1' ? OLLAMA_MODEL : GO_MODEL, 'ok'))
    try {
      await rig.create('rw-main')
      await rig.rpc('rw-main', { kind: 'pick', value: 'go' })
      const rewind = await rig.create('rw-child', { parentSession: SessionId('rw-main'), origin: 'rewind' })

      // Rewind child is an ordinary user session: must NOT fail with "请从主会话修改线路".
      const picked = await rig.rpc('rw-child', { kind: 'pick', value: 'ollama' })
      expect(picked.pick).toBe('ollama')
      await rig.rpc('rw-child', { kind: 'refresh' })

      const end = await rig.ask(rewind, 'rewind hello')
      expect(end).toBe('completed')
      expect(rig.calls.at(-1)).toBe('ollama-1')

      // A subagent spawned from the rewind session follows the rewind session ('ollama'), not rw-main ('go').
      await rig.create('rw-subagent', { parentSession: SessionId('rw-child'), origin: 'subagent' })
      expect((await rig.rpc('rw-subagent', { kind: 'read' })).pick).toBe('ollama')
      await expect(rig.rpc('rw-subagent', { kind: 'pick', value: 'go' })).rejects.toThrow('请从主会话修改线路')
    } finally {
      await rig.close()
    }
  }, 60_000)
})
