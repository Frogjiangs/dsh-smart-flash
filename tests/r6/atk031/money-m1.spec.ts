/**
 * ATK031 · 花钱轴 · M1（0.3.1 同步 R2）：同一步绝不付两次官方。
 * 0.3.1 的官方线是 DeepSeek 官方 API Key 线（pi-ai `deepseek` 供应商）。
 * 官方开、订阅全满 → 主请求落到官方，答到一半断开 → DSH 重做前同会话起标题请求在订阅线成功 →
 * 重做这一步时官方仍必须只发过 1 次。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { WAIT } from '../../../subscription/lines.ts'
import { GO_MODEL, hostFixture, textReply, type WireCall } from '../service/host-fixture.ts'

type Host = Awaited<ReturnType<typeof hostFixture>>
const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(h => h.close())) })

const GO_WIRE = 'https://opencode.ai/inference/go/openai/v1/chat/completions'
const DS_KEY_ENV = 'ATK031_M1_DS_KEY'
const DS_KEY_VALUE = 'TEST_ONLY_placeholder_official_key_not_a_real_key'
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const textOf = (chunks: readonly StreamChunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' ? [chunk.text] : []).join('')
const finishOf = (chunks: readonly StreamChunk[]) =>
  chunks.at(-1) as { type?: string; reason?: { kind?: string; failure?: { code?: string } } } | undefined
const holds = (call: WireCall, what: string): boolean => JSON.stringify(call.body.messages).includes(what)

async function waitFor(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw Error(`TEST_ONLY timeout waiting for ${what}`)
    await sleep(10)
  }
}

/** OpenAI-completions SSE that streams one delta, then drops the connection. */
function dropAfterDelta(model: string): Response {
  let sent = false
  return new Response(new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({
          id: 'res-drop', object: 'chat.completion.chunk', created: 1, model,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'half' }, finish_reason: null }],
        })}\n\n`))
        return
      }
      await sleep(10)
      controller.error(new TypeError('terminated'))
    },
  }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
}

/** An OpenAI-completions SSE response that stays in flight until released, then finishes normally. */
function heldGo() {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let done = false
  const encoder = new TextEncoder()
  const response = () => new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: 'res-hold', object: 'chat.completion.chunk', created: 1, model: GO_MODEL,
        choices: [{ index: 0, delta: { role: 'assistant', content: 'held' }, finish_reason: null }],
      })}\n\n`))
      await gate
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id: 'res-hold', object: 'chat.completion.chunk', created: 1, model: GO_MODEL,
        choices: [{ index: 0, delta: { content: 'held-ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })}\n\n`))
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  return { response, release: () => { if (!done) { done = true; release() } } }
}

describe('ATK031 money · M1 同一步绝不付两次官方（官方 API Key 线）', () => {
  it('官方答到一半断开，重做前同会话起标题成功：这一步官方只发 1 次', async () => {
    const hold1 = heldGo()
    const hold2 = heldGo()
    let officialCalls = 0
    let titleCalls = 0
    let goRedoCalls = 0
    const reply = (call: WireCall): Response => {
      if (call.url !== GO_WIRE) throw Error('TEST_ONLY unexpected subscription request ' + call.url)
      if (holds(call, 'TEST_ONLY_HOLD1')) return hold1.response()
      if (holds(call, 'TEST_ONLY_HOLD2')) return hold2.response()
      if (holds(call, 'TEST_ONLY_TITLE')) { titleCalls++; return textReply(call.body.model, 'FROM-GO-TITLE') }
      if (holds(call, 'TEST_ONLY_MAIN')) { goRedoCalls++; return textReply(call.body.model, 'FROM-GO-REDO') }
      return textReply(call.body.model, 'FROM-GO')
    }
    const host: Host = await hostFixture(reply, {
      providers: { deepseek: { apiKeyEnv: DS_KEY_ENV } as never },
      credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
    })
    open.push(host)
    // Answer the official API Key line (chat + balance) offline; everything else goes to hostFixture's stub.
    const innerFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      if (req.method === 'GET' && req.url.includes('api.deepseek.com') && req.url.includes('user/balance')) {
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] })
      }
      if (req.method === 'POST' && req.url.includes('api.deepseek.com')) {
        const body = await req.json() as { model?: string }
        officialCalls++
        if (officialCalls === 1) return dropAfterDelta(String(body.model ?? 'deepseek-flash'))
        return textReply(String(body.model ?? 'deepseek-flash'), 'FROM-OFFICIAL-2')
      }
      return innerFetch(input, init)
    })

    const sid = 'atk031-m1-panel'
    const mainSession = 'atk031-m1-main'
    const holdSession1 = 'atk031-m1-hold-1'
    const holdSession2 = 'atk031-m1-hold-2'
    const fork = await host.ctx.plugin(Flash)
    const service = (host.ctx as unknown as { get(name: string): { officialBalanceEnabled(): boolean } }).get('smartFlashSubscriptions')
    await host.create(sid)
    await host.create(mainSession)
    await host.create(holdSession1)
    await host.create(holdSession2)
    const panel = (command: Record<string, unknown>) => (host.ctx as any).typertGateway.invoke({
      peer: (host.ctx as any).connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId: sid, command },
    }) as Promise<Record<string, any>>
    const send = async (sessionId: string, text: string, extra: Record<string, unknown> = {}) => {
      const call = await host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
      const chunks: StreamChunk[] = []
      for await (const chunk of call.stream({
        ...call.config, sessionId: SessionId(sessionId),
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        ...extra,
      } as never)) chunks.push(chunk)
      return chunks
    }

    let holder1: Promise<StreamChunk[]> | undefined
    let holder2: Promise<StreamChunk[]> | undefined
    try {
      // Official ON, subscriptions full: Go has exactly 1 seat, Ollama is off.
      let view = await panel({ kind: 'read' })
      const plan0 = view.endpointPlan as EndpointPlan
      const officialId = plan0.endpoints.find(e => e.route === OFFICIAL_BALANCE_ROUTE)!.id
      const plan = structuredClone(plan0)
      for (const group of plan.groups) if (group.route === 'go' || group.route === 'ollama') group.limit = 1
      for (const ep of plan.endpoints) {
        if (ep.route === 'go') { ep.limit = 1; ep.enabled = true }
        if (ep.route === 'ollama') ep.enabled = false
      }
      await panel({ kind: 'saveEndpoints', plan })
      /* 0.3.5: 只有 setOfficial 能动官方开关 */ view = await panel({ kind: 'setOfficial', on: true, id: officialId })
      expect(view.endpointPlan.endpoints.find((e: { id: string }) => e.id === officialId)).toMatchObject({ enabled: true })
      expect(service.officialBalanceEnabled()).toBe(true)

      // The only Go seat is held by another conversation: subscriptions are full.
      holder1 = send(holdSession1, 'TEST_ONLY_HOLD1 inbox')
      await waitFor(() => host.requests.some(call => holds(call, 'TEST_ONLY_HOLD1')), 'holder 1 to take the Go seat')

      // Main step: no subscription seat open, so it goes to the official line; the official answer breaks midway.
      const main = await send(mainSession, 'TEST_ONLY_MAIN step')
      expect(finishOf(main)?.reason).toMatchObject({ kind: 'error', failure: { code: 'SMART_FLASH_LIVE_BROKEN' } })
      expect(officialCalls).toBe(1)
      expect(goRedoCalls).toBe(0)

      // Free the Go seat so the same conversation's title can be answered by a subscription.
      hold1.release()
      await holder1
      await sleep(30)

      // Title of the same conversation succeeds on the Go line between the break and the redo.
      const title = await send(mainSession, 'TEST_ONLY_TITLE here', { purpose: 'session-title' })
      expect(finishOf(title)?.reason).toMatchObject({ kind: 'stop' })
      expect(textOf(title)).toBe('FROM-GO-TITLE')
      expect(titleCalls).toBe(1)
      expect(officialCalls).toBe(1)

      // Subscriptions are full again (another conversation took the Go seat).
      holder2 = send(holdSession2, 'TEST_ONLY_HOLD2 inbox')
      await waitFor(() => host.requests.some(call => holds(call, 'TEST_ONLY_HOLD2')), 'holder 2 to take the Go seat')

      // The official line rested 2 s after the broken answer (WAIT.restMs); by the redo it is open again.
      await sleep(2100)

      // DSH redoes the broken step. Keep the wait short so the guarded redo ends promptly when no subscription is open.
      const savedAttended = WAIT.attendedMs
      let redo: StreamChunk[]
      try {
        WAIT.attendedMs = 250
        redo = await send(mainSession, 'TEST_ONLY_MAIN step')
      } finally {
        WAIT.attendedMs = savedAttended
      }
      expect(finishOf(redo)).toBeDefined()
      expect(officialCalls, 'this step must reach the official line only once').toBe(1)
      expect(textOf(redo)).not.toContain('FROM-OFFICIAL-2')
    } finally {
      hold1.release()
      hold2.release()
      await Promise.allSettled([holder1, holder2])
      await fork.dispose()
    }
  }, 30_000)
})
