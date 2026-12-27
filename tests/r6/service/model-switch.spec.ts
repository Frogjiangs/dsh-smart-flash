/**
 * 同一会话来回换模型与设置（Smart Flash / Direct Go / Direct Ollama / DeepSeek Pro）：
 * 1. 历史带思考、工具调用、图片、别家专有字段时来回切换，含中途换模型与失败后换模型重试；
 * 2. 携带 reasoningEffort 切到 Smart Flash：如实转给接单线路，线路没有的档换成最接近的一档，不报错；
 * 3. Smart Flash 会话派子智能体（默认跟随、显式指定 Go / Ollama / 别家模型）的选路继承与铁律；
 * 4. 手动选线后换走再换回、侧边分支会话（origin: 'side'）面板操作；
 * 5. 编辑排队消息、重试（含 NO_ROUTE 可续性检查）、从中间分叉（完整轮次 & 未闭环工具步）。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import RemoteAccess from '@deepseek-ai/dsh-api-remote-access'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import {
  LlmAdapter, createUserMessage,
  type ContentBlock, type GenerateOptions, type LlmModelInfo, type LlmResolvedModelInfo,
  type ReasoningEffortId, type StreamChunk, type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId, SessionSeq, buildForkSeed } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { request as remoteRequest } from '../../../src/client/remote.ts'
import { LIVE_CODES } from '../../../subscription/failures.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { GO_MODEL, OLLAMA_MODEL, chatReply, textReply } from './host-fixture.ts'

const GO_ROOT = 'https://opencode.ai/inference/go'
const GO_OAI_WIRE = GO_ROOT + '/openai/v1/chat/completions'
const GO_ANTHROPIC_WIRE = GO_ROOT + '/anthropic/v1/messages'
const GO_RESPONSES_WIRE = GO_ROOT + '/openai/v1/responses'
const OLLAMA_ROOT = 'https://ollama.com'
const OLLAMA_WIRE = OLLAMA_ROOT + '/v1/chat/completions'

/** The testkit types `create` with three parameters; a fork passes its seed as the fourth. */
const forkInto = (loop: { create: unknown }) => (loop.create as (...args: unknown[]) => Promise<Agent>).bind(loop)

interface RecordedWire {
  readonly target: 'go-oai' | 'go-anthropic' | 'go-responses' | 'ollama' | 'deepseek-pro'
  readonly url: string
  readonly body: Record<string, unknown>
}

/** 模拟 DeepSeek Pro 官方账号适配器（deepseek-account/deepseek-pro），支持图片、4 档思考与 deepseek-messages 回放态。 */
class FakeDeepSeekProAdapter extends LlmAdapter {
  readonly calls: GenerateOptions[] = []
  constructor(
    private readonly reply: (options: GenerateOptions, index: number) => StreamChunk[],
  ) { super() }

  override providerInfo(provider: string) {
    return { id: provider, name: 'DeepSeek Account' }
  }
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([{
      provider, id: 'deepseek-pro', name: 'DeepSeek Pro', inputModalities: ['text', 'image'],
    }])
  }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: 'DeepSeek Pro',
      inputModalities: ['text', 'image'],
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 256_000,
      reasoning: {
        efforts: [
          { id: 'off' as ReasoningEffortId, name: 'Off' },
          { id: 'low' as ReasoningEffortId, name: 'Low' },
          { id: 'high' as ReasoningEffortId, name: 'High' },
          { id: 'max' as ReasoningEffortId, name: 'Max' },
        ],
        defaultEffort: 'high' as ReasoningEffortId,
      },
    })
  }
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const idx = this.calls.length
    this.calls.push(options)
    yield* this.reply(options, idx)
  }
}

function dsText(text: string, reasoning = 'DS-PRO-THINKING'): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: reasoning },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text },
    { type: 'block-end', index: 1, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 } },
    {
      type: 'finish', reason: { kind: 'stop' },
      replayState: {
        response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-pro' },
        blocks: [{ type: 'reasoning', signature: 'ds-sig-private-999' }, { type: 'text' }],
      },
    },
  ]
}

function dsToolCall(callId: string, name: string, args: object, reasoning = 'DS-PRO-TOOL-THINKING'): StreamChunk[] {
  const argStr = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: reasoning },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } },
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId as never, name, arguments: argStr } },
    { type: 'usage', usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } },
    {
      type: 'finish', reason: { kind: 'tool-calls' },
      replayState: {
        response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-pro' },
        blocks: [{ type: 'reasoning', signature: 'ds-sig-tool-888' }, { type: 'tool-call' }],
      },
    },
  ]
}

function oaiToolCall(model: string, callId: string, name: string, args: object, reasoning = 'GO-THINKING'): Response {
  return chatReply(model, [
    { delta: { role: 'assistant', reasoning_content: reasoning } },
    { delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } },
    { delta: {}, finish: 'tool_calls' },
  ])
}

/** 构造 Anthropic Messages SSE（含 thinking + signature + redacted_thinking + text）。 */
function anthropicReply(model: string, text: string): Response {
  const events: Array<[string, object]> = [
    ['message_start', { type: 'message_start', message: { id: 'msg_anth_1', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 15, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'CLAUDE-THINKING' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'anth-sig-secret-123' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'anth-redacted-opaque-payload' } }],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    ['content_block_start', { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 2 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 6 } }],
    ['message_stop', { type: 'message_stop' }],
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

/** 构造 OpenAI Responses SSE（带 `|` 管道复合 tool call id，验证跨模型回放规范化）。 */
function responsesToolThenText(model: string, callId: string, itemId: string, toolName: string, args: object): Response {
  const argStr = JSON.stringify(args)
  const events: Array<[string, object]> = [
    ['response.created', { type: 'response.created', response: { id: 'resp_gpt_1', status: 'in_progress', model, output: [] } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: itemId, call_id: callId, name: toolName, arguments: '' } }],
    ['response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: itemId, delta: argStr }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: itemId, call_id: callId, name: toolName, arguments: argStr } }],
    ['response.completed', { type: 'response.completed', response: { id: 'resp_gpt_1', status: 'completed', model, output: [{ type: 'function_call', id: itemId, call_id: callId, name: toolName, arguments: argStr }], usage: { input_tokens: 15, output_tokens: 8, total_tokens: 23 } } }],
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

function responsesText(model: string, text: string): Response {
  const events: Array<[string, object]> = [
    ['response.created', { type: 'response.created', response: { id: 'resp_gpt_2', status: 'in_progress', model, output: [] } }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg_gpt_2', role: 'assistant', status: 'in_progress', content: [] } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: text }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'msg_gpt_2', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] } }],
    ['response.completed', { type: 'response.completed', response: { id: 'resp_gpt_2', status: 'completed', model, output: [], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } }],
  ]
  const body = events.map(([ev, data]) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

interface SwitchHostOptions {
  readonly oaiReply?: (call: RecordedWire, index: number) => Response | Promise<Response>
  readonly dsReply?: (options: GenerateOptions, index: number) => StreamChunk[]
  readonly extraProviders?: Record<string, PiAi.PiAiProviderProfile>
  readonly goProfileOverride?: Partial<PiAi.PiAiProviderProfile>
  readonly goUsagePercent?: number
}

const openHosts: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => {
  await Promise.all(openHosts.splice(0).map(h => h.close()))
})

async function createSwitchHost(options: SwitchHostOptions = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-switch-'))
  const wires: RecordedWire[] = []
  const providers: Record<string, PiAi.PiAiProviderProfile> = {
    'opencode-go': {
      apiKeyEnv: 'SW_KEY_GO',
      models: [
        { id: GO_MODEL },
        { id: 'deepseek-v4-pro' },
        { id: 'claude-haiku-5-5' },
        { id: 'gpt-6-luna' },
      ],
      ...options.goProfileOverride,
    } as PiAi.PiAiProviderProfile,
    'ollama-cloud': {
      apiKeyEnv: 'SW_KEY_OLLAMA',
      api: 'openai-completions',
      baseURL: OLLAMA_ROOT + '/v1',
      models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
    },
    ...options.extraProviders,
  }
  const credentials = new Map<string, string>([
    ['SW_KEY_GO', 'sw-offline-go-key'],
    ['SW_KEY_OLLAMA', 'sw-offline-ollama-key'],
    ['SW_KEY_PAYG', 'sw-offline-payg-key'],
  ])
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/models') {
      return Response.json({ data: [{ id: GO_MODEL, canonical_id: 'deepseek/deepseek-v4.1-flash-1214' }] })
    }
    if (req.method === 'GET' && req.url === GO_ROOT + '/v1/usage') {
      const pct = options.goUsagePercent ?? 0
      return Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(k => [k, {
          percent: pct, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      })
    }
    if (req.method === 'GET' && req.url === OLLAMA_ROOT + '/api/balance') {
      return Response.json({ included: { balance_usd: 12, allowance_usd: 14 } })
    }
    if (req.method !== 'POST') throw new Error(`Unexpected GET/other offline request: ${req.method} ${req.url}`)
    const body = await req.json() as Record<string, unknown>
    const target: RecordedWire['target'] | undefined =
      req.url.startsWith(GO_OAI_WIRE) ? 'go-oai'
        : req.url.startsWith(GO_ANTHROPIC_WIRE) ? 'go-anthropic'
          : req.url.startsWith(GO_RESPONSES_WIRE) ? 'go-responses'
            : req.url.startsWith(OLLAMA_WIRE) ? 'ollama'
              : undefined
    if (target === undefined) throw new Error(`Unexpected offline POST: ${req.url}`)
    const call: RecordedWire = { target, url: req.url, body }
    wires.push(call)
    if (options.oaiReply) return options.oaiReply(call, wires.length - 1)
    if (target === 'go-anthropic') return anthropicReply(String(body.model), 'ANTH-ANSWER')
    if (target === 'go-responses') return responsesText(String(body.model), 'GPT-ANSWER')
    return textReply(String(body.model), `${target.toUpperCase()}-ANSWER`)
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
    // 最小附件服务：让图片跨模型切换在离线环境下完整走过 PiAiAdapter / DeepSeekPro。
    const png1x1 = Uint8Array.from(Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ))
    ctx.provide('attachments' as never, {
      imageLimits: { maxMessageImageBytes: 256 * 1024 },
      readImageRequest: async () => ({ mediaType: 'image/png', data: png1x1, bytes: png1x1.length, width: 1, height: 1 }),
      imageHostPath: () => undefined,
      fileHostPath: () => undefined,
    } as never)
    await ctx.plugin(JsonlPersistence, { root: join(home, 'sessions'), compression: 'none' })
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { includeHarnessIdentity: false, includeRuntimeContext: false, persona: '' },
    })
    provideWorkingDirectoryFixture(ctx, home)
    await ctx.plugin(TypertRegistry)
    await ctx.plugin(HostConnection, { trustedHosts: [], maxRequestBodyBytes: 4 * 1024 * 1024 })
    await ctx.plugin(RemoteAccess)
    await ctx.plugin(TypertGateway)
    await ctx.plugin(PiAi, { providers })
    const dsAdapter = new FakeDeepSeekProAdapter(options.dsReply ?? (() => dsText('DS-PRO-ANSWER')))
    ctx.llm.registerAdapter(['deepseek-account'], dsAdapter)
    await ctx.plugin(Flash)
    const loop = await mountAgentLoopTestHarness(ctx)

    // 注册远端 RPC 客户端，与面板走同一条路。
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

    const rpc = (sessionId: string, command: LiveCommand) =>
      remoteRequest(panel.ctx, sessionId, command) as Promise<LiveView>

    const create = async (
      id: string,
      selection: { provider: string; model: string; reasoningEffort?: ReasoningEffortId } = { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      meta: Record<string, unknown> = {},
    ) => {
      const agent = await loop.create(SessionId(id), selection, { cwd: home, ...meta })
      installModelSelection(agent.ctx)
      return agent
    }

    const tool = (name: string, execute: (args: unknown) => Promise<string | ContentBlock[]>) =>
      (ctx.get('tools') as { register(def: unknown): () => void }).register({
        name,
        description: `switch test tool ${name}`,
        parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
        host: 'independent',
        output: {
          schema: { type: 'string' },
          render: (_args: unknown, value: string | ContentBlock[]) =>
            typeof value === 'string' ? [{ type: 'text', text: value }] : value,
        },
        execute,
      } satisfies Partial<ToolSchema> & Record<string, unknown>)

    const host = {
      ctx, home, wires, dsAdapter, rpc, create, tool, loop, close,
      service: ctx.get('smartFlashSubscriptions')!,
    }
    openHosts.push(host)
    return host
  } catch (err) {
    await close()
    throw err
  }
}

async function send(agent: Agent, content: string | ContentBlock[]) {
  const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: blocks }))
  await agent.whenIdle()
}

function lastTurnEnd(agent: Agent) {
  const events = agent.session.snapshotEvents()
  return [...events].reverse().find(e => e.type === 'turn/end')
}

function lastAssistantText(agent: Agent): string {
  const events = agent.session.snapshotEvents()
  const msg = [...events].reverse().find(e => e.type === 'assistant/message')
  if (!msg || msg.type !== 'assistant/message') return ''
  return msg.data.message.content.flatMap(b => b.type === 'text' ? [b.text] : []).join('')
}

// =========================================================================
// 场景 1：同一会话来回换模型（含思考、工具、图片、别家专有字段、中途换模型）
// =========================================================================
describe('场景 1 · 同会话来回切换模型与历史兼容', () => {

  it('1b. 从 DeepSeek Pro 工具执行中途切换到 Smart Flash，下一步正常续完且不泄露私有签名', async () => {
    const host = await createSwitchHost({
      dsReply: () => dsToolCall('call_ds_mid', 'sw_mid_tool', { value: 'x' }),
    })
    const agent = await host.create('sw-1b', {
      provider: 'deepseek-account', model: 'deepseek-pro', reasoningEffort: 'high' as ReasoningEffortId,
    })
    host.tool('sw_mid_tool', async () => {
      // 用户在工具执行期间把模型切到 Smart Flash
      agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
      return 'mid-tool-result'
    })

    await send(agent, '先用 DeepSeek Pro 跑工具，中途切 Smart Flash')
    const end = lastTurnEnd(agent)
    expect(end?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(host.wires.length).toBeGreaterThanOrEqual(1)
    expect(JSON.stringify(host.wires.at(-1)!.body)).not.toContain('ds-sig-tool-888')
  })

  it('1c. 从直连 OpenCode Go 其它模型（deepseek-v4-pro 与 Responses gpt-6-luna）工具中途切到 Smart Flash，均可正常续完', async () => {
    const host = await createSwitchHost({
      oaiReply: (call, idx) => {
        if (idx === 0) return oaiToolCall(String(call.body.model), 'call_gopro_mid', 'sw_gopro_tool', { value: 'y' }, 'GOPRO-THINK')
        if (call.target === 'go-responses') return responsesToolThenText(String(call.body.model), 'call_resp_mid', 'fc_resp_mid', 'sw_resp_tool', { value: 'r' })
        return textReply(String(call.body.model), `FLASH-CONTINUED-${idx}`)
      },
    })
    const agent = await host.create('sw-1c', { provider: 'opencode-go', model: 'deepseek-v4-pro' })
    host.tool('sw_gopro_tool', async () => {
      agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
      return 'gopro-tool-result'
    })
    host.tool('sw_resp_tool', async () => {
      agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
      return 'resp-tool-result'
    })

    await send(agent, '从 Go V4 Pro 中途切到 Smart Flash')
    expect(lastTurnEnd(agent)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(lastAssistantText(agent)).toBe('FLASH-CONTINUED-1')

    // 再切到 Responses API 的 gpt-6-luna（带 call|fc 复合 ID），工具中途切回 Smart Flash
    agent.model.select({ provider: 'opencode-go', model: 'gpt-6-luna' })
    await send(agent, '从 GPT-6 Luna Responses 工具中途切回 Smart Flash')
    expect(lastTurnEnd(agent)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(lastAssistantText(agent)).toBe('FLASH-CONTINUED-3')
  })

})

// =========================================================================
// 场景 2：会话带 reasoningEffort 切到 Smart Flash
// =========================================================================
describe('场景 2 · 携带思考强度切换 Smart Flash', () => {
  it('2a. 经 UI/不带 effort 切换时自动清空旧 effort，可正常发请求', async () => {
    const host = await createSwitchHost()
    const agent = await host.create('sw-2a', {
      provider: 'deepseek-account', model: 'deepseek-pro', reasoningEffort: 'max' as ReasoningEffortId,
    })
    await send(agent, '用 DeepSeek Pro Max')
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    await send(agent, '换 Smart Flash')
    expect(lastTurnEnd(agent)?.data).toMatchObject({ reason: { kind: 'completed' } })
  })

  it('2b. 直接带 reasoningEffort 发往 Smart Flash：如实转给 Go；不认识的档才拒绝，并说清怎么办', async () => {
    const host = await createSwitchHost()
    await host.create('sw-2b')
    await host.rpc('sw-2b', { kind: 'pick', value: 'go' })
    const call = async (effort: string) => {
      const chunks: StreamChunk[] = []
      for await (const chunk of host.ctx.llm.stream({
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        reasoningEffort: effort as ReasoningEffortId,
        sessionId: SessionId('sw-2b'),
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })],
      })) {
        chunks.push(chunk)
      }
      return chunks.at(-1)
    }
    expect(await call('max')).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.wires).toHaveLength(1)
    expect(host.wires[0]!.body).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })

    const last = await call('turbo')
    expect(last?.type === 'finish' && last.reason.kind === 'error' ? last.reason.failure.code : '').toBe(LIVE_CODES.CAPABILITY)
    const msg = last?.type === 'finish' && last.reason.kind === 'error' ? last.reason.failure.message : ''
    // 直接说，不当成内部出错，也不带技术细节。
    expect(msg).toBe('这个模型没有你选的这一档思考强度。请在模型菜单里重新选一档。')
    expect(host.wires).toHaveLength(1)
  })

  it('2c. DSH 模型菜单列出线路都有的档（Go 的 Low/High/Max），默认 Max；别家带来的档在发送时照样接受', async () => {
    const host = await createSwitchHost()
    const info = await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
    expect(info.reasoning).toEqual({ efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' })
    await expect(host.ctx.llm.resolveCallConfig({
      provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'high' as ReasoningEffortId,
    })).resolves.toMatchObject({ reasoningEffort: 'high' })
    const prepared = await host.ctx.llm.prepareCall({
      provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'xhigh' as ReasoningEffortId,
    })
    expect(prepared.config.reasoningEffort).toBe('xhigh')
  })

  it('2d. Go 供应商默认配置 reasoning=medium（deepseek-v4.1-flash 不支持）时，Smart Flash 明确要最高档，照常发出', async () => {
    const host = await createSwitchHost({
      goProfileOverride: { reasoning: 'medium' as never },
    })
    const agent = await host.create('sw-2d')
    await host.rpc('sw-2d', { kind: 'pick', value: 'go' })
    await send(agent, '测试 Go 不支持的默认思考档')
    expect(lastTurnEnd(agent)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(host.wires).toHaveLength(1)
    expect(host.wires[0]!.body).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })
  })
})

// =========================================================================
// 场景 3：Smart Flash 会话派子智能体
// =========================================================================
describe('场景 3 · Smart Flash 会话派子智能体', () => {
  it('3a. 默认跟随：子智能体与孙子智能体继承主会话的手动选线，并随主会话改线实时生效；面板仍禁改', async () => {
    const host = await createSwitchHost()
    await host.create('sw-3a-main')
    await host.rpc('sw-3a-main', { kind: 'pick', value: 'ollama' })

    const child = await host.create(
      'sw-3a-child',
      { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      { origin: 'subagent', parentSession: SessionId('sw-3a-main') },
    )
    const grand = await host.create(
      'sw-3a-grand',
      { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      { origin: 'subagent', parentSession: SessionId('sw-3a-child') },
    )

    // 读子会话面板：应如实显示继承的 ollama（不是 auto）
    const childView = await host.rpc('sw-3a-child', { kind: 'read' })
    expect(childView.pick).toBe('ollama')

    // 子会话面板修改线路仍被禁止
    await expect(host.rpc('sw-3a-child', { kind: 'pick', value: 'go' })).rejects.toThrow(/请从主会话修改线路/)

    // 子会话与孙子会话发请求应实际走 ollama
    await send(child, '子任务 1')
    expect(host.wires.at(-1)?.target).toBe('ollama')
    await send(grand, '孙任务 1')
    expect(host.wires.at(-1)?.target).toBe('ollama')

    // 主会话改选 go 后，子会话下一请求实时改走 go
    await host.rpc('sw-3a-main', { kind: 'pick', value: 'go' })
    expect((await host.rpc('sw-3a-child', { kind: 'read' })).pick).toBe('go')
    await send(child, '子任务 2')
    expect(host.wires.at(-1)?.target).toBe('go-oai')
  })


  it('3c. 显式指定直连 Go / 直连 Ollama / DeepSeek Pro 的子智能体正常工作，不受 Smart Flash 门控干扰', async () => {
    const host = await createSwitchHost()
    await host.create('sw-3c-main')
    const goChild = await host.create('sw-3c-go', { provider: 'opencode-go', model: GO_MODEL }, { origin: 'subagent', parentSession: SessionId('sw-3c-main') })
    const olChild = await host.create('sw-3c-ol', { provider: 'ollama-cloud', model: OLLAMA_MODEL }, { origin: 'subagent', parentSession: SessionId('sw-3c-main') })
    const dsChild = await host.create('sw-3c-ds', { provider: 'deepseek-account', model: 'deepseek-pro' }, { origin: 'subagent', parentSession: SessionId('sw-3c-main') })

    await Promise.all([send(goChild, 'go'), send(olChild, 'ol'), send(dsChild, 'ds')])
    expect(lastTurnEnd(goChild)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(lastTurnEnd(olChild)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(lastTurnEnd(dsChild)?.data).toMatchObject({ reason: { kind: 'completed' } })
  })
})

// =========================================================================
// 场景 4：手动指定线路 -> 换模型 -> 换回来；侧边分支会话
// =========================================================================
describe('场景 4 · 手动选线与模型来回切换、侧边分支会话', () => {
  it('4a. Smart Flash 手动选 ollama -> 切去 DeepSeek Pro 和直连 Go 跑几轮 -> 切回 Smart Flash，选择仍在且生效', async () => {
    const host = await createSwitchHost()
    const agent = await host.create('sw-4a')
    await host.rpc('sw-4a', { kind: 'pick', value: 'ollama' })
    await send(agent, '第 1 轮')
    expect(host.wires.at(-1)?.target).toBe('ollama')

    agent.model.select({ provider: 'deepseek-account', model: 'deepseek-pro' })
    await send(agent, '第 2 轮 DeepSeek Pro')
    agent.model.select({ provider: 'opencode-go', model: GO_MODEL })
    await send(agent, '第 3 轮 Direct Go')
    expect(host.wires.at(-1)?.target).toBe('go-oai')

    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    expect((await host.rpc('sw-4a', { kind: 'read' })).pick).toBe('ollama')
    await send(agent, '第 4 轮 切回 Smart Flash')
    expect(host.wires.at(-1)?.target).toBe('ollama')
  })

  it('4b. 侧边分支会话（origin: "side"）有 parentSession 但不是子智能体，允许独立选线与刷新，且其子智能体跟随侧边会话', async () => {
    const host = await createSwitchHost()
    await host.create('sw-4b-main')
    await host.rpc('sw-4b-main', { kind: 'pick', value: 'go' })
    const side = await host.create(
      'sw-4b-side',
      { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      { origin: 'side', parentSession: SessionId('sw-4b-main') },
    )
    // 面板上侧边会话是可编辑的，不应被 "请从主会话修改线路" 拦死
    const picked = await host.rpc('sw-4b-side', { kind: 'pick', value: 'ollama' })
    expect(picked.pick).toBe('ollama')
    await host.rpc('sw-4b-side', { kind: 'refresh' })
    await send(side, '侧边分支发消息')
    expect(host.wires.at(-1)?.target).toBe('ollama')

    // 侧边会话再派子智能体时，应跟随侧边会话（ollama），而不是跳去主会话（go）
    const sideChild = await host.create(
      'sw-4b-side-child',
      { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      { origin: 'subagent', parentSession: SessionId('sw-4b-side') },
    )
    expect((await host.rpc('sw-4b-side-child', { kind: 'read' })).pick).toBe('ollama')
    await send(sideChild, '侧边子任务')
    expect(host.wires.at(-1)?.target).toBe('ollama')
  })
})

// =========================================================================
// 场景 5：编辑排队消息、重试、从中间分叉
// =========================================================================
describe('场景 5 · 编辑排队消息、重试与中间分叉', () => {
  it('5a. 编辑排队中的下一条消息（inbox.replace）在 Smart Flash 下正常发出修改后的正文', async () => {
    let releaseFirst!: () => void
    const firstEntered = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    let allowFinish!: () => void
    const holdFirst = new Promise<void>(resolve => { allowFinish = resolve })

    const host = await createSwitchHost({
      oaiReply: async (call, idx) => {
        if (idx === 0) {
          releaseFirst()
          await holdFirst
        }
        return textReply(String(call.body.model), `REPLY-${idx}`)
      },
    })
    const agent = await host.create('sw-5a')
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一条' }] }))
    await firstEntered
    const queued = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '旧正文' }] })
    agent.followup(queued)
    agent.inbox.replace(queued.id, { ...queued, content: [{ type: 'text', text: '改后的新正文' }] })
    allowFinish()
    await agent.whenIdle()

    expect(host.wires).toHaveLength(2)
    expect(JSON.stringify(host.wires[1]!.body.messages)).toContain('改后的新正文')
    expect(JSON.stringify(host.wires[1]!.body.messages)).not.toContain('旧正文')
  })

  it('5b. DeepSeek Pro 工具后第 2 步失败 -> 切到 Smart Flash 点重试（source: retry）正常续跑', async () => {
    let dsStep = 0
    const host = await createSwitchHost({
      dsReply: () => {
        dsStep++
        if (dsStep === 1) return dsToolCall('call_ds_retry', 'sw_retry_tool', { value: 'r' })
        return [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'ds 429', status: 429 } } }]
      },
    })
    host.tool('sw_retry_tool', async () => 'retry-tool-ok')
    const agent = await host.create('sw-5b', { provider: 'deepseek-account', model: 'deepseek-pro' })

    await send(agent, '第一步成功，第二步 DeepSeek Pro 429')
    expect(lastTurnEnd(agent)?.data).toMatchObject({ reason: { kind: 'error' } })

    // 用户切到 Smart Flash 并点「重试」（空 content + source.kind = 'retry'）
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    agent.followup(createUserMessage({ source: { kind: 'retry' } as never, content: [] }))
    await agent.whenIdle()

    expect(lastTurnEnd(agent)?.data).toMatchObject({ reason: { kind: 'completed' } })
    expect(host.wires.length).toBeGreaterThanOrEqual(1)
  })


  it('5d. 从中间分叉（完整轮次 & 工具未闭环处 buildForkSeed）后在 Smart Flash 下正常续聊', async () => {
    const host = await createSwitchHost({
      oaiReply: (call, idx) => idx === 0
        ? oaiToolCall(String(call.body.model), 'call_fork_1', 'sw_fork_tool', { value: 'f' }, 'FORK-THINK')
        : textReply(String(call.body.model), `FORK-ANSWER-${idx}`),
    })
    host.tool('sw_fork_tool', async () => 'fork-tool-ok')
    const agent = await host.create('sw-5d-src')
    await send(agent, '第 1 轮（带工具）')
    await send(agent, '第 2 轮（纯文本）')
    const events = agent.session.snapshotEvents()

    // 1) 在第 1 轮 turn/end 处分叉
    const firstTurnEnd = events.find(e => e.type === 'turn/end')!
    const seedCompleted = buildForkSeed(events, firstTurnEnd.seq)
    const forkedCompleted = await forkInto(host.loop)(
      SessionId('sw-5d-fork-completed'),
      { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      { cwd: host.home },
      { seed: seedCompleted, inheritedEventCount: firstTurnEnd.seq + 1 },
    )
    installModelSelection(forkedCompleted.ctx)
    await send(forkedCompleted, '从第 1 轮分叉出来的新问题')
    expect(lastTurnEnd(forkedCompleted)?.data).toMatchObject({ reason: { kind: 'completed' } })

    // 2) 在第 1 轮工具调用刚发出（assistant/message 处，未闭环）分叉 -> buildForkSeed 补 forked tool_result
    const firstToolAssistant = events.find(e => e.type === 'assistant/message' && e.data.message.content.some(b => b.type === 'tool-call'))!
    const seedOpen = buildForkSeed(events, firstToolAssistant.seq)
    const forkedOpen = await forkInto(host.loop)(
      SessionId('sw-5d-fork-open'),
      { provider: LIVE_PROVIDER, model: LIVE_MODEL },
      { cwd: host.home },
      { seed: seedOpen, inheritedEventCount: firstToolAssistant.seq + 1 },
    )
    installModelSelection(forkedOpen.ctx)
    await send(forkedOpen, '从工具未闭环处分叉出来的新问题')
    expect(lastTurnEnd(forkedOpen)?.data).toMatchObject({ reason: { kind: 'completed' } })
  })
})
