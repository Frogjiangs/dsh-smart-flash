/**
 * 思考强度：真的 DSH 会话循环 + 真的 pi-ai + 假上游，直接看发出去的请求体。
 * - 不选档：主回答在每条订阅线路上用它的最高档；老会话照常接着聊。
 * - 选了档：如实转给接单线路；线路没有的档用最接近且不低于的，只有更低的就用最高那档，并在面板这次请求里写明。
 * - 别的模型带来的档（xhigh、medium）不报错，换成最接近的一档；一次回答中途换线，档位不变。
 * - 标题用最低档，压缩照旧不指定；线路不能指定思考强度时什么都不发，面板写明。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import * as LlmRetry from '@deepseek-ai/dsh-llm-retry'
import type { LlmRequestPurpose, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { OLLAMA_MODEL, followup, hostFixture, textReply, type WireCall } from './host-fixture.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface LlmRequestPurposeMap {
    'session-title': true
    'compaction': true
  }
}

const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const OLLAMA_WIRE = 'https://ollama.com/v1/chat/completions'

/** An Ollama account whose profile declares two thinking levels, the way a user would. */
const ollamaWithLevels = {
  'ollama-cloud': {
    apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
    models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536, reasoningEfforts: { low: 'low', high: 'high' } }],
  },
}

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close())) })

async function boot(reply: (call: WireCall, index: number) => Response | Promise<Response> = call => textReply(call.body.model, 'ok'),
  providers?: Parameters<typeof hostFixture>[1] extends infer O ? O extends { providers?: infer P } ? P : never : never) {
  const host = await hostFixture(reply, providers === undefined ? {} : { providers })
  open.push(host)
  await host.ctx.plugin(Flash)
  const service = host.ctx.get('smartFlashSubscriptions')!
  const create = async (id: string) => {
    const agent = await host.create(id)
    installModelSelection(agent.ctx)
    return agent
  }
  return { ...host, service, create }
}

type Body = Record<string, unknown>
const body = (call: WireCall | undefined): Body => (call?.body ?? {}) as unknown as Body
const thinkingOf = (call: WireCall | undefined) => ({ thinking: body(call).thinking, reasoning_effort: body(call).reasoning_effort })

async function logical(host: Awaited<ReturnType<typeof boot>>, sessionId: string, options: {
  effort?: string; purpose?: LlmRequestPurpose; lowest?: boolean
} = {}) {
  const prepared = await host.ctx.llm.prepareCall(
    { provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64, ...options.effort === undefined ? {} : { reasoningEffort: options.effort as ReasoningEffortId } },
    undefined,
    // DSH's title plugins ask for the route's least level this way.
    options.lowest ? (controls, model) => ({ ...controls, ...model.reasoning?.efforts[0] ? { reasoningEffort: model.reasoning.efforts[0].id } : {} }) : undefined,
  )
  const chunks: StreamChunk[] = []
  for await (const chunk of prepared.stream({
    ...prepared.config,
    sessionId: SessionId(sessionId),
    ...options.purpose === undefined ? {} : { purpose: options.purpose },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

const lastNote = (host: Awaited<ReturnType<typeof boot>>, id: string) =>
  (host.service.view(id).receipts.filter(r => !r.auxiliary).at(-1) as { effort?: string } | undefined)?.effort

describe('思考强度 · 默认最高，选了就如实发', () => {
  it('不选档：DSH 会话的每一步在 Go 上都明确要最高档（以前什么都不发，按上游默认跑）', async () => {
    const host = await boot()
    const agent = await host.create('e-default')
    host.service.pick('e-default', 'go')
    await followup(agent, '第一句')
    await followup(agent, '老会话接着聊')
    expect(host.requests).toHaveLength(2)
    for (const call of host.requests) {
      expect(call.url).toBe(GO_WIRE)
      expect(thinkingOf(call)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })
    }
    expect(lastNote(host, 'e-default')).toBe('思考：最高')
    // An older session that never picked a level keeps none; each step still asks the line's highest.
    expect(agent.model.current()).toEqual({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
  })

  it('DSH 模型菜单直接列 Low/High/Max、默认选中 Max（没有“Default”那一行）；从菜单选上就记下 Max 并如实发；Ollama 不能指定时不缩小菜单', async () => {
    const host = await boot()
    const info = await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)
    expect(info.reasoning).toEqual({ efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' })
    // DSH's menu records the model's default level when the model is picked from the list.
    const agent = await host.create('e-menu')
    host.service.pick('e-menu', 'go')
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: info.reasoning!.defaultEffort! })
    await followup(agent, '从菜单选上')
    expect(agent.model.current()).toEqual({ provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'max' })
    expect(thinkingOf(host.requests.at(-1)!)).toEqual({ thinking: { type: 'enabled' }, reasoning_effort: 'max' })
    expect(lastNote(host, 'e-menu')).toBe('思考：最高')
  })

  it('选了 Low：Go 收到 low；从别的模型带来的 xhigh、medium 不报错，换成最接近且不低于的 max、high', async () => {
    const host = await boot()
    const agent = await host.create('e-pick')
    host.service.pick('e-pick', 'go')
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'low' as ReasoningEffortId })
    await followup(agent, '低档')
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'xhigh' as ReasoningEffortId })
    await followup(agent, '别家带来的 xhigh')
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'medium' as ReasoningEffortId })
    await followup(agent, '别家带来的 medium')
    expect(host.requests.map(c => body(c).reasoning_effort)).toEqual(['low', 'max', 'high'])
    expect(lastNote(host, 'e-pick')).toBe('思考：高（这条线路没有“中”）')
    const ends = agent.session.snapshotEvents().filter(e => e.type === 'turn/end')
    expect(ends.map(e => (e.data as { reason: { kind: string } }).reason.kind)).toEqual(['completed', 'completed', 'completed'])
  })

  it('线路只有更低的档：用它最高的那档，面板这次请求写明降了；不能指定的线路什么都不发，也写明', async () => {
    const host = await boot(undefined, ollamaWithLevels)
    host.service.pick('e-lower', 'ollama')
    expect(await logical(host, 'e-lower', { effort: 'max' })).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.requests.at(-1)?.url).toBe(OLLAMA_WIRE)
    expect(body(host.requests.at(-1)).reasoning_effort).toBe('high')
    expect(lastNote(host, 'e-lower')).toBe('思考：降到高（你选的是“最高”，这条线路最高只有“高”）')

    const plain = await boot()
    plain.service.pick('e-none', 'ollama')
    expect(await logical(plain, 'e-none', { effort: 'max' })).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(plain.requests.at(-1)?.url).toBe(OLLAMA_WIRE)
    expect(thinkingOf(plain.requests.at(-1))).toEqual({ thinking: undefined, reasoning_effort: undefined })
    expect(lastNote(plain, 'e-none')).toBe('思考：这条线路不能选强度，用它的默认值')
  })

  it('一次回答中途换线（第一条线发出前 429，换到另一条），档位不变', async () => {
    const host = await boot((call, index) => index === 0
      ? new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '5' } })
      : textReply(call.body.model, 'ok'), ollamaWithLevels)
    expect(await logical(host, 'e-handover', { effort: 'low' })).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(host.requests).toHaveLength(2)
    expect(new Set(host.requests.map(c => c.url))).toEqual(new Set([GO_WIRE, OLLAMA_WIRE]))
    expect(host.requests.map(c => body(c).reasoning_effort)).toEqual(['low', 'low'])
  })

  it('想到一半断开、DSH 重做这一步：重做的请求档位不变', async () => {
    // The line streams some thinking, then the connection drops: the adapter hands the step back to DSH to redo.
    const dropAfterThinking = (model: string) => {
      let sent = false
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!sent) {
            sent = true
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
              id: 'res-drop', object: 'chat.completion.chunk', created: 1, model,
              choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '想到一半' }, finish_reason: null }],
            })}\n\n`))
            return
          }
          await new Promise(resolve => setTimeout(resolve, 10))
          controller.error(new TypeError('terminated'))
        },
      }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
    }
    const host = await boot((call, index) => index === 0 ? dropAfterThinking(call.body.model) : textReply(call.body.model, 'ok'), ollamaWithLevels)
    // DSH's own step retry, as the desktop app mounts it.
    await (host.ctx.plugin as unknown as (...args: unknown[]) => PromiseLike<unknown>).call(host.ctx, LlmRetry, {}, { random: () => 0.5 })
    const agent = await host.create('e-broken')
    host.service.pick('e-broken', 'go')
    agent.model.select({ provider: LIVE_PROVIDER, model: LIVE_MODEL, reasoningEffort: 'low' as ReasoningEffortId })
    await followup(agent, '断了重来')
    expect(host.requests).toHaveLength(2)
    expect(host.requests.map(c => body(c).reasoning_effort)).toEqual(['low', 'low'])
    const ends = agent.session.snapshotEvents().filter(e => e.type === 'turn/end')
    expect(ends.map(e => (e.data as { reason: { kind: string } }).reason.kind)).toEqual(['completed'])
  })

  it('标题用线路最低档，压缩照旧不指定思考强度', async () => {
    const host = await boot()
    host.service.pick('e-aux', 'go')
    expect(await logical(host, 'e-aux', { purpose: 'session-title', lowest: true })).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(body(host.requests.at(-1)).reasoning_effort).toBe('low')
    expect(await logical(host, 'e-aux', { purpose: 'compaction' })).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(thinkingOf(host.requests.at(-1))).toEqual({ thinking: undefined, reasoning_effort: undefined })
  })
})
