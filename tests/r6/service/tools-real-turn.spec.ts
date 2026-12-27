/** Real-host multi-step tool-calling scenario verification (tools walk-through).
 * Runs real DSH AgentLoop + real dsh-llm-pi-ai + real Smart Flash plugin against
 * in-memory mock upstreams (zero network, zero real credentials, zero live DSH). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { createUserMessage, type ContentBlock, type GenerateOptions, type ToolSchema } from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { request as remoteRequest } from '../../../src/client/remote.ts'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { planAccount, runAccountCommand, type AccountSource, type CatalogModel } from '../../../subscription/accounts.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'

const GO_MODEL = 'deepseek-v4.1-flash'
const OLLAMA_MODEL = 'deepseek-v4.1-flash:1214'
const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'

interface WireCall {
  readonly url: string
  readonly auth: string | null
  readonly headers: Readonly<Record<string, string>>
  readonly body: {
    model: string
    messages: Array<Record<string, unknown>>
    tools?: unknown[]
    max_tokens?: number
    max_completion_tokens?: number
    thinking?: unknown
    reasoning_effort?: unknown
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
  usage: { prompt: number; completion: number } | null = { prompt: 120, completion: 24 },
): Response {
  const data = frames.map(({ delta, finish }, i) => `data: ${JSON.stringify({
    id: `tools-${model}-${i}`, object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(i === frames.length - 1 && usage !== null
      ? { usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, total_tokens: usage.prompt + usage.completion } }
      : {}),
  })}\n\n`).join('') + 'data: [DONE]\n\n'
  return new Response(data, { headers: { 'content-type': 'text/event-stream' } })
}

function textSse(model: string, text: string, reasoning?: string): Response {
  return sseFrames(model, [
    ...(reasoning === undefined ? [] : [{ delta: { role: 'assistant', reasoning_content: reasoning } }]),
    { delta: { role: 'assistant', content: text } },
    { delta: {}, finish: 'stop' },
  ])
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
        index, id: c.id, type: 'function', function: { name: c.name, arguments: c.args },
      })),
    },
  })
  frames.push({ delta: {}, finish: options.finish ?? 'tool_calls' })
  return sseFrames(model, frames)
}

function brokenSse(model: string, frames: readonly { delta: object }[]): Response {
  const encoder = new TextEncoder()
  const pending = frames.map(({ delta }, i) => encoder.encode(`data: ${JSON.stringify({
    id: `tools-broken-${i}`, object: 'chat.completion.chunk', created: 1, model,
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

async function bootRealHost(
  reply: (call: WireCall, index: number) => Response | Promise<Response>,
  options: {
    providers?: Record<string, PiAi.PiAiProviderProfile>
    credentials?: Record<string, string>
    bindGo2?: boolean
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-tools-real-'))
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': { apiKeyEnv: 'TOOLS_GO_1', models: [{ id: GO_MODEL }] },
    'ollama-cloud': {
      apiKeyEnv: 'TOOLS_OLLAMA', api: 'openai-completions', baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
    ...options.providers,
  }
  const credentials = new Map(Object.entries({
    TOOLS_GO_1: 'tools-offline-key-go-1',
    TOOLS_GO_2: 'tools-offline-key-go-2',
    TOOLS_OLLAMA: 'tools-offline-key-ollama',
    ...options.credentials,
  }))
  const requests: WireCall[] = []
  const logical: GenerateOptions[] = []
  const physical: GenerateOptions[] = []
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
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
    if (req.method !== 'POST' || (req.url !== GO_WIRE && req.url !== OLLAMA_WIRE)) {
      throw new Error(`Unexpected offline request: ${req.method} ${req.url}`)
    }
    const call: WireCall = {
      url: req.url,
      auth: req.headers.get('authorization'),
      headers: Object.fromEntries(req.headers),
      body: await req.json() as WireCall['body'],
    }
    requests.push(call)
    return reply(call, requests.length - 1)
  })

  const ctx = new Context()
  const clientCtx = new Context()
  const close = async () => {
    try { await clientCtx.fiber.dispose() } catch { /* ignore */ }
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(home, { recursive: true, force: true })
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

    ctx.on('llm/stream', (opts, next) => {
      if (opts.provider === LIVE_PROVIDER) logical.push(opts)
      else physical.push(opts)
      return next()
    })

    const loop = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(Flash)

    const conn = ctx.get('connection')!
    const api = conn.createSharedFetchHandler('/api')
    await clientCtx.plugin(TypertRegistry)
    await clientCtx.plugin((c: Context) => installConnection(c, {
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

    const sf = ctx.get('smartFlashSubscriptions')!
    const rpc = (sessionId: string, command: unknown) =>
      remoteRequest(panel.ctx, sessionId, command) as Promise<LiveView>

    if (options.bindGo2) {
      const setupAgent = await loop.create(SessionId('setup-go2'), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home })
      await rpc(setupAgent.session.id, {
        kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'OpenCode Go 2', source: 'opencode-go', share: false,
      })
    }

    const tools = ctx.get('tools') as ToolRegistry
    return {
      ctx, sf, rpc, requests, logical, physical, tools, close,
      create: (id: string) => loop.create(SessionId(id), { provider: LIVE_PROVIDER, model: LIVE_MODEL }, { cwd: home }),
      async sendUser(agent: Agent, text: string) {
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
        await agent.whenIdle()
      },
      async sendRetry(agent: Agent, rpcId = 'rpc-retry-1') {
        // Exact message shape DSH session controller emits on UI Retry button click
        // (dsh-api-session-controller/src/commands.ts:357 + index.ts:300).
        agent.followup(createUserMessage({ source: { kind: 'retry', rpcId } as never, content: [] }))
        await agent.whenIdle()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

describe('Scenario 1 · Mid-turn 429, 503, stream drop, retry & no duplicate tool execution', () => {
  it('Fix 1 (red -> green): mid-turn HTTP 429 on Step 1 line hands over immediately to a backup line, does NOT re-execute Step 1 tool, and Step 3 continues without bricking', async () => {
    const executed: string[] = []
    let step1Auth: string | null = null
    let step2Refused = false
    const host = await bootRealHost((call) => {
      const step = executed.length
      if (step === 0) {
        step1Auth = call.auth
        // Step 1: reasoning + tool call 1
        return toolSse(call.body.model, [{ id: 'call_step1', name: 'run_cmd', args: '{"cmd":"step1"}' }], {
          reasoning: 'LINE1-STEP1-THINKING',
        })
      }
      if (step === 1 && call.auth === step1Auth && !step2Refused) {
        // Step 2 hits 429 (long Retry-After > queue wait) on the Step 1 line
        step2Refused = true
        return jsonStatus(429, { error: { message: 'Endpoint is unavailable: rate limit exceeded' } }, { 'retry-after': '180' })
      }
      if (step === 1) {
        // Handover succeeded on a backup line! Emit reasoning + tool call 2 to prove Step 3 also continues!
        return toolSse(call.body.model, [{ id: 'call_step2', name: 'run_cmd', args: '{"cmd":"step2"}' }], {
          reasoning: 'BACKUP-STEP2-THINKING',
        })
      }
      return textSse(call.body.model, 'ALL-3-STEPS-DONE', 'BACKUP-STEP3-THINKING')
    }, {
      providers: {
        'opencode-go-2': {
          apiKeyEnv: 'TOOLS_GO_2',
          api: 'openai-completions',
          baseURL: GO_ROOT + '/openai/v1',
          models: [{
            id: GO_MODEL,
            contextWindow: 1_000_000,
            maxTokens: 384_000,
            reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
            compat: {
              supportsStore: false,
              supportsStrictMode: true,
              maxTokensField: 'max_tokens',
              requiresReasoningContentOnAssistantMessages: true,
              thinkingFormat: 'deepseek',
            },
          }],
        },
      },
      bindGo2: true,
    })

    try {
      host.tools.register({
        name: 'run_cmd',
        description: 'Run a test command',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
        host: 'independent',
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const cmd = String((args as { cmd: string }).cmd)
          executed.push(cmd)
          return `OK:${cmd}`
        },
      })

      const agent = await host.create('tools-midturn-429')
      await host.sendUser(agent, 'Do a 3-step coding task')

      // All 3 steps must finish cleanly without re-executing step1
      expect(step2Refused).toBe(true)
      expect(executed).toEqual(['step1', 'step2'])
      const events = await agent.session.readEvents()
      const lastEnd = events.filter(e => e.type === 'turn/end').at(-1)
      expect(lastEnd?.data.reason.kind).toBe('completed')
      const assistantTexts = agent.session.deriveMessages()
        .filter(m => m.role === 'assistant')
        .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
      expect(assistantTexts).toContain('ALL-3-STEPS-DONE')

      // Step 2 handed over to a different route/account (NOT blocked on Step 1 line), preserving tool_calls & tool_call_id
      expect(host.requests).toHaveLength(4) // step1(line1), step2-429(line1), step2-handover(backup), step3(backup)
      expect(host.requests[2]!.auth).not.toBe(step1Auth)
      const handoverMsgs = host.requests[2]!.body.messages
      expect(handoverMsgs.find(m => m.role === 'assistant')).toMatchObject({
        tool_calls: [{ id: 'call_step1', function: { name: 'run_cmd' } }],
      })
      expect(handoverMsgs.find(m => m.role === 'tool')).toMatchObject({ tool_call_id: 'call_step1', content: 'OK:step1' })
      // Line 1's foreign reasoning must NOT leak verbatim into the backup line's wire payload
      expect(JSON.stringify(handoverMsgs)).not.toContain('LINE1-STEP1-THINKING')
    } finally {
      await host.close()
    }
  })

  it('Unified tools + errors: mid-turn HTTP 503 on Go platform fails over to Ollama without re-running Step 1 tool, and Step 3 continues', async () => {
    const executed: string[] = []
    const host = await bootRealHost((call) => {
      const isGo = call.url === GO_WIRE
      if (executed.length === 0) {
        return toolSse(call.body.model, [{ id: 'call_503_s1', name: 'run_cmd', args: '{"cmd":"step1"}' }], {
          reasoning: 'GO-STEP1-THINKING',
        })
      }
      if (isGo) {
        return jsonStatus(503, { error: { message: 'Inference admission is unavailable' } })
      }
      if (executed.length === 1) {
        return toolSse(call.body.model, [{ id: 'call_503_s2', name: 'run_cmd', args: '{"cmd":"step2"}' }], {
          reasoning: 'OLLAMA-STEP2-THINKING',
        })
      }
      return textSse(call.body.model, 'RESCUED-503-3-STEPS', 'OLLAMA-STEP3-THINKING')
    }, {
      providers: {
        'opencode-go-2': {
          apiKeyEnv: 'TOOLS_GO_2',
          api: 'openai-completions',
          baseURL: GO_ROOT + '/openai/v1',
          models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 384_000 }],
        },
      },
      bindGo2: true,
    })

    try {
      host.tools.register({
        name: 'run_cmd',
        description: 'Run a test command',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] },
        host: 'independent',
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const cmd = String((args as { cmd: string }).cmd)
          executed.push(cmd)
          return `OK:${cmd}`
        },
      })

      const agent = await host.create('tools-midturn-503')
      await host.rpc(agent.session.id, { kind: 'refresh' })
      await host.sendUser(agent, 'Run 3 steps across a Go 503 outage')

      expect(executed).toEqual(['step1', 'step2'])
      const events = await agent.session.readEvents()
      expect(events.filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind).toBe('completed')
      expect(host.requests.map(r => r.url)).toEqual([GO_WIRE, GO_WIRE, OLLAMA_WIRE, OLLAMA_WIRE])
      const handoverMsgs = host.requests[2]!.body.messages
      expect(handoverMsgs.find(m => m.role === 'assistant')).toMatchObject({
        tool_calls: [{ id: 'call_503_s1', function: { name: 'run_cmd' } }],
      })
      expect(JSON.stringify(handoverMsgs)).not.toContain('GO-STEP1-THINKING')
    } finally {
      await host.close()
    }
  })

  it('Fix 1 (red -> green): mid-stream drop keeps partial output out of model history, never re-runs Step 1 tool, and DSH Retry honors manual switch to Ollama', async () => {
    const executed: string[] = []
    let droppedOnce = false
    const host = await bootRealHost((call) => {
      const isGo = call.url === GO_WIRE
      if (executed.length === 0) {
        return toolSse(call.body.model, [{ id: 'call_drop_1', name: 'edit_code', args: '{"file":"a.ts"}' }], {
          reasoning: 'GO-BEFORE-DROP',
        })
      }
      if (isGo && !droppedOnce) {
        droppedOnce = true
        return brokenSse(call.body.model, [
          { delta: { role: 'assistant', content: '半截还没说完的回答...' } },
        ])
      }
      if (isGo) {
        return jsonStatus(503, { error: { message: 'Go still down' } })
      }
      return textSse(call.body.model, 'RECOVERED-ON-OLLAMA')
    })

    try {
      host.tools.register({
        name: 'edit_code',
        description: 'Edit a file',
        parameters: { type: 'object', properties: { file: { type: 'string' } }, required: ['file'] },
        host: 'independent',
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(args) {
          const file = String((args as { file: string }).file)
          executed.push(file)
          return `EDITED:${file}`
        },
      })

      const agent = await host.create('tools-drop-retry')
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Edit a.ts and summarize')

      // After mid-stream drop: turn ended in error, Step 1 tool ran once, partial output is ONLY in assistant/attempt
      expect(executed).toEqual(['a.ts'])
      expect(droppedOnce).toBe(true)
      const eventsBefore = await agent.session.readEvents()
      expect(eventsBefore.filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind).toBe('error')
      const attempts = eventsBefore.filter(e => e.type === 'assistant/attempt')
      expect(attempts.length).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(attempts)).toContain('半截还没说完的回答...')
      // Critical: partial text does NOT enter canonical model messages
      expect(JSON.stringify(agent.session.deriveMessages())).not.toContain('半截还没说完的回答...')

      // User manually switches line to Ollama and clicks DSH Retry button
      host.sf.pick(agent.session.id, 'ollama')
      const retryDone = host.sendRetry(agent, 'rpc-retry-after-drop')
      const raced = await Promise.race([
        retryDone.then(() => 'done' as const),
        new Promise<'stalled'>(resolve => setTimeout(() => resolve('stalled'), 2_000)),
      ])
      expect(raced, 'Retry after manual switch to Ollama must not stall waiting on cooled-down Go 1').toBe('done')

      const eventsAfter = await agent.session.readEvents()
      expect(eventsAfter.filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind).toBe('completed')
      expect(executed).toEqual(['a.ts']) // Step 1 tool was NEVER re-executed
      const retryReq = host.requests.at(-1)!
      expect(retryReq.url).toBe(OLLAMA_WIRE)
      expect(JSON.stringify(retryReq.body.messages)).not.toContain('半截还没说完的回答...')
      expect(retryReq.body.messages.find(m => m.role === 'assistant')).toMatchObject({
        tool_calls: [{ id: 'call_drop_1', function: { name: 'edit_code' } }],
      })
      expect(retryReq.body.messages.find(m => m.role === 'tool')).toMatchObject({
        tool_call_id: 'call_drop_1', content: 'EDITED:a.ts',
      })
    } finally {
      await host.close()
    }
  })
})

describe('Scenario 2 · Cross-line opencode-go-2 profile (compat, reasoning_content, reasoning: "max")', () => {
  it('Fix 3 (red -> green): second OpenCode Go account preserves reasoningEfforts & compat from pi-ai catalog, works with reasoning:"max", sends max_tokens and reasoning_content:"" on cross-line handoff', async () => {
    const catResult = await runAccountCommand(
      { kind: 'accountCatalog', provider: 'opencode-go' },
      { read: defaultEndpoints, check: () => {}, save: () => {} },
    ) as { models: CatalogModel[] | null }
    expect(catResult.models).not.toBeNull()

    const source: AccountSource = {
      route: 'opencode-go',
      displayName: 'OpenCode Go',
      subscription: 'go',
      profile: { apiKeyEnv: 'TOOLS_GO_1' },
    }
    const plan = planAccount(source, { name: 'OpenCode Go 2', route: 'opencode-go-2' }, catResult.models ?? undefined)

    let ollamaCalls = 0
    // Mount real dsh-llm-pi-ai with reasoning:"max" on BOTH opencode-go and opencode-go-2 (user's real daily config!)
    const host = await bootRealHost((call) => {
      if (call.url === OLLAMA_WIRE) {
        ollamaCalls++
        if (ollamaCalls === 1) {
          return toolSse(call.body.model, [{ id: 'call_ol_to_go2', name: 'check_file', args: '{"path":"src/app.ts"}' }], {
            reasoning: 'OLLAMA-THINKING-STEP1',
          })
        }
        return textSse(call.body.model, 'OLLAMA-DONE', 'OLLAMA-THINKING-STEP2')
      }
      return textSse(call.body.model, 'GO2-CONTINUED-OK', 'GO2-THINKING')
    }, {
      providers: {
        'opencode-go': { apiKeyEnv: 'TOOLS_GO_1', reasoning: 'max', models: [{ id: GO_MODEL }] },
        'opencode-go-2': {
          ...(plan.profile as unknown as PiAi.PiAiProviderProfile),
          apiKeyEnv: 'TOOLS_GO_2',
          reasoning: 'max',
        },
      },
      bindGo2: true,
    })

    try {
      host.tools.register({
        name: 'check_file',
        description: 'Check file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        host: 'independent',
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() { return 'export const ok = true' },
      })

      // Step 1 on Ollama (tool call), then disable Go 1 and switch to Go 2 via Retry / failover
      const agent = await host.create('tools-go2-compat')
      // Confirm opencode-go-2 accepts reasoning:"max" cleanly in real prepareCall!
      const preparedGo2 = await host.ctx.llm.prepareCall({ provider: 'opencode-go-2', model: GO_MODEL, maxTokens: 16_000 })
      expect(preparedGo2.config.reasoningEffort).toBe('max')

      // Direct cross-line wire check: Ollama step 1 -> switch to Go 2 on step 2 (via Retry or unpinned)
      host.sf.pick(agent.session.id, 'ollama')
      await host.sendUser(agent, 'Check src/app.ts')
      // Next prompt on Go 2 (disable go-1 so pick:'go' routes straight to opencode-go-2)
      const readRes = await host.rpc(agent.session.id, { kind: 'read' })
      const epPlan = structuredClone(readRes.endpointPlan)
      epPlan.endpoints.find(e => e.providerRef === 'opencode-go')!.enabled = false
      await host.rpc(agent.session.id, { kind: 'saveEndpoints', plan: epPlan })
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Now explain what you saw')

      const go2Req = host.requests.find(r => r.auth === 'Bearer tools-offline-key-go-2')
      expect(go2Req).toBeDefined()
      // Go 2 must send max_tokens (NOT max_completion_tokens) and DeepSeek thinking format
      expect(go2Req!.body.max_tokens).toBeTypeOf('number')
      expect(go2Req!.body.max_completion_tokens).toBeUndefined()
      expect(go2Req!.body.thinking).toEqual({ type: 'enabled' })
      // Foreign Ollama assistant tool-call message MUST carry reasoning_content: "" for DeepSeek/Go endpoints
      const replayedAssistant = go2Req!.body.messages.find(m => m.role === 'assistant' && Array.isArray(m.tool_calls))
      expect(replayedAssistant).toMatchObject({
        reasoning_content: '',
        tool_calls: [{ id: 'call_ol_to_go2', function: { name: 'check_file' } }],
      })
    } finally {
      await host.close()
    }
  })
})

describe('Scenario 3 · Parallel multi-tool, huge args, Chinese/special chars, empty/error results & 400 overflow cooldown', () => {
  it('handles 4 parallel tool calls with 24KB args, Chinese/Windows paths/quotes, empty/whitespace/error results on BOTH Go and Ollama', async () => {
    const bigPayload = '中文路径C:\\Users\\someone\\项目\\"quoted"\\line1\nline2\t🚀' + 'x'.repeat(24_000)
    const bigOutput = '输出行: ' + '甲乙丙丁\n'.repeat(8_000)

    for (const line of ['go', 'ollama'] as const) {
      let callCount = 0
      const receivedArgs: Record<string, unknown> = {}
      const host = await bootRealHost((call) => {
        callCount++
        if (callCount === 1) {
          return toolSse(call.body.model, [
            { id: 'tc_empty', name: 'tool_empty', args: JSON.stringify({ note: '空结果测试' }) },
            { id: 'tc_ws', name: 'tool_ws', args: JSON.stringify({ note: '空白结果' }) },
            { id: 'tc_err', name: 'tool_err', args: JSON.stringify({ path: 'C:\\不存在\\文件.ts' }) },
            { id: 'tc_big', name: 'tool_big', args: JSON.stringify({ content: bigPayload, nested: '{"a":1,"b":"\\"c\\""}' }) },
          ])
        }
        return textSse(call.body.model, `DONE-${line}`)
      })

      try {
        host.tools.register({
          name: 'tool_empty', description: 'empty', host: 'independent', concurrencySafe: true,
          parameters: { type: 'object', properties: { note: { type: 'string' } } },
          output: { schema: { type: 'string' }, render: (_a, v) => v ? [{ type: 'text', text: v }] : [] },
          async execute(args) { receivedArgs['empty'] = args; return '' },
        })
        host.tools.register({
          name: 'tool_ws', description: 'ws', host: 'independent', concurrencySafe: true,
          parameters: { type: 'object', properties: { note: { type: 'string' } } },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) { receivedArgs['ws'] = args; return '   \n\t  ' },
        })
        host.tools.register({
          name: 'tool_err', description: 'err', host: 'independent', concurrencySafe: true,
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) { receivedArgs['err'] = args; throw new Error('ENOENT: 找不到文件 C:\\不存在\\文件.ts') },
        })
        host.tools.register({
          name: 'tool_big', description: 'big', host: 'independent', concurrencySafe: true,
          parameters: { type: 'object', properties: { content: { type: 'string' }, nested: { type: 'string' } } },
          output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
          async execute(args) { receivedArgs['big'] = args; return bigOutput },
        })

        const agent = await host.create(`tools-parallel-${line}`)
        host.sf.pick(agent.session.id, line)
        await host.sendUser(agent, 'Run 4 parallel tools')

        expect(callCount).toBe(2)
        expect((receivedArgs['big'] as { content: string }).content).toBe(bigPayload)
        expect((receivedArgs['big'] as { nested: string }).nested).toBe('{"a":1,"b":"\\"c\\""}')
        expect(receivedArgs['err']).toEqual({ path: 'C:\\不存在\\文件.ts' })

        const step2Msgs = host.requests[1]!.body.messages
        const toolMsgs = step2Msgs.filter(m => m.role === 'tool')
        expect(toolMsgs.map(m => m.tool_call_id)).toEqual(['tc_empty', 'tc_ws', 'tc_err', 'tc_big'])
        // Empty and whitespace tool results get safe non-empty placeholders on the wire
        expect(String(toolMsgs[0]!.content).trim().length).toBeGreaterThan(0)
        expect(String(toolMsgs[1]!.content).trim().length).toBeGreaterThan(0)
        // Error result text and huge output both reach the model intact
        expect(String(toolMsgs[2]!.content)).toContain('ENOENT: 找不到文件')
        expect(String(toolMsgs[3]!.content)).toBe(bigOutput)
      } finally {
        await host.close()
      }
    }
  })

  it('Fix 2 (red -> green): HTTP 400 CONTEXT_WINDOW_EXCEEDED does NOT put the healthy endpoint into 30s cooldown, so immediate compaction/retry succeeds', async () => {
    let calls = 0
    const host = await bootRealHost((call) => {
      calls++
      if (calls === 1) {
        return jsonStatus(400, {
          error: {
            message: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
            code: 'context_length_exceeded',
          },
        })
      }
      return textSse(call.body.model, 'COMPACTION-AND-RETRY-IMMEDIATE')
    })

    try {
      const agent = await host.create('tools-ctx-overflow')
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Huge prompt')

      const view = host.sf.view(agent.session.id)
      const goEp = view.endpoints.find(e => e.route === 'go')!
      // Endpoint is healthy: must NOT be cooled down for 30s!
      expect(goEp.checkState).not.toBe('cooldown')
      expect(goEp.retryAtMs).toBeUndefined()
      expect(view.message ?? '').not.toContain('暂停约 30 秒')

      // An immediate compaction / retry call on Go must succeed immediately without waiting 30s!
      const took = stopwatch()
      await host.sendRetry(agent, 'rpc-after-compact')
      const elapsedMs = took()
      expect(calls).toBe(2)
      expect(elapsedMs).toBeLessThan(3_000)
      const lastEnd = (await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)
      expect(lastEnd?.data.reason.kind).toBe('completed')
    } finally {
      await host.close()
    }
  })

  it('Fix 2 (red -> green): INVALID_TOOL_ARGUMENTS does NOT put the healthy endpoint into 30s cooldown', async () => {
    let calls = 0
    const host = await bootRealHost((call) => {
      calls++
      if (calls === 1) {
        return toolSse(call.body.model, [{ id: 'tc_bad', name: 'noop', args: '{"broken": [1, 2' }])
      }
      return textSse(call.body.model, 'RETRY-IMMEDIATE-OK')
    })

    try {
      host.tools.register({
        name: 'noop', description: 'noop', host: 'independent',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute() { return 'ok' },
      })

      const agent = await host.create('tools-bad-args')
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Call noop')

      const view = host.sf.view(agent.session.id)
      const goEp = view.endpoints.find(e => e.route === 'go')!
      expect(goEp.checkState).not.toBe('cooldown')
      expect(goEp.retryAtMs).toBeUndefined()

      const took = stopwatch()
      await host.sendRetry(agent, 'rpc-retry-bad-args')
      expect(calls).toBe(2)
      expect(took()).toBeLessThan(3_000)
    } finally {
      await host.close()
    }
  })
})

describe('Scenario 4 · Tool-call-only, reasoning-only stop, and max-tokens truncation', () => {
  it('tool-call-only without text executes cleanly and finishes the turn', async () => {
    let calls = 0
    const ran: string[] = []
    const host = await bootRealHost((call) => {
      calls++
      if (calls === 1) {
        return toolSse(call.body.model, [{ id: 'tc_silent', name: 'read_it', args: '{"f":"x.ts"}' }])
      }
      return textSse(call.body.model, 'READ-DONE')
    })
    try {
      host.tools.register({
        name: 'read_it', description: 'read', host: 'independent',
        parameters: { type: 'object', properties: { f: { type: 'string' } } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(a) { ran.push(String((a as { f: string }).f)); return 'content' },
      })
      const agent = await host.create('tools-silent-call')
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Read x.ts')
      expect(ran).toEqual(['x.ts'])
      expect((await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)?.data.reason.kind).toBe('completed')
    } finally {
      await host.close()
    }
  })

  it('reasoning-only stop silently finishes turn as completed (DSH behavior) and pi-ai drops that empty assistant turn on the next request', async () => {
    let calls = 0
    const host = await bootRealHost((call) => {
      calls++
      if (calls === 1) {
        return sseFrames(call.body.model, [
          { delta: { role: 'assistant', reasoning_content: 'ONLY-THINKING-NO-ANSWER' } },
          { delta: {}, finish: 'stop' },
        ])
      }
      return textSse(call.body.model, 'NEXT-TURN-OK')
    })
    try {
      const agent = await host.create('tools-reasoning-only')
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Think and act')
      const end1 = (await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)
      expect(end1?.data.reason.kind).toBe('completed')

      // Next user message is NOT stuck, but openai-completions drops the textless/toolless assistant message
      await host.sendUser(agent, 'Continue please')
      expect(host.requests[1]!.body.messages.filter(m => m.role === 'assistant')).toEqual([])
    } finally {
      await host.close()
    }
  })

  it('max-tokens truncation mid-tool-call drops the partial tool call (never executes it) and user can continue cleanly', async () => {
    let calls = 0
    const ran: string[] = []
    const host = await bootRealHost((call) => {
      calls++
      if (calls === 1) {
        return toolSse(
          call.body.model,
          [{ id: 'tc_trunc', name: 'write_file', args: '{"path":"big.ts","content":"half-written' }],
          { text: 'Starting write...', finish: 'length' },
        )
      }
      return textSse(call.body.model, 'CONTINUED-AFTER-MAX-TOKENS')
    })
    try {
      host.tools.register({
        name: 'write_file', description: 'write', host: 'independent',
        parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(a) { ran.push(String((a as { path: string }).path)); return 'written' },
      })
      const agent = await host.create('tools-max-tokens')
      host.sf.pick(agent.session.id, 'go')
      await host.sendUser(agent, 'Write big.ts')

      // Truncated tool call was dropped and never executed; turn ended cleanly with max-tokens
      expect(ran).toEqual([])
      const end1 = (await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)
      expect(end1?.data.reason.kind).toBe('max-tokens')

      // User is not stuck: sending "继续" works cleanly
      await host.sendUser(agent, '继续')
      const end2 = (await agent.session.readEvents()).filter(e => e.type === 'turn/end').at(-1)
      expect(end2?.data.reason.kind).toBe('completed')
    } finally {
      await host.close()
    }
  })
})

describe('Scenario 5 · 30-step turn stickiness & speedProbe hijacking behavior', () => {
  it('a healthy 30-step single turn stays on one line for all 30 steps with zero bouncing', async () => {
    let step = 0
    const host = await bootRealHost((call) => {
      step++
      if (step < 30) {
        return toolSse(call.body.model, [{ id: `call_s${step}`, name: 'step_tool', args: JSON.stringify({ n: step }) }], {
          reasoning: `THINK-${step}`,
        })
      }
      return textSse(call.body.model, '30-STEPS-COMPLETE')
    })
    try {
      host.tools.register({
        name: 'step_tool', description: 'step', host: 'independent',
        parameters: { type: 'object', properties: { n: { type: 'number' } } },
        output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
        async execute(a) { return `STEP-OK-${(a as { n: number }).n}` },
      })

      const agent = await host.create('tools-30-steps')
      await host.sendUser(agent, 'Execute 30 steps')

      expect(host.requests).toHaveLength(30)
      const urls = new Set(host.requests.map(r => r.url))
      const auths = new Set(host.requests.map(r => r.auth))
      expect(urls.size).toBe(1)
      expect(auths.size).toBe(1)
    } finally {
      await host.close()
    }
  })

})
