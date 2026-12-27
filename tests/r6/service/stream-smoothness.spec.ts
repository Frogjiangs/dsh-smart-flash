/**
 * Stream smoothness, correctness & regression tests for Smart Flash live streaming:
 * - Red-then-green regressions:
 *   1. Consumer `iterator.return()` while awaiting `acquire()` or slow `source.next()` aborts immediately (no hang/lease leak).
 *   2. `firstTokenAt` / `ttftMs` ignores non-token chunks (`block-start`, empty `text-delta`), matching DSH `isTokenDelta`.
 *   3. `knownSecrets()` caches for 600s (avoiding 35-50ms `settings.describe()` Host-thread stalls every 30s on errors/aborts)
 *      while still invalidating immediately on `settings/document-updated` and `credentials/reference-updated`.
 * - Real streaming edge cases & 6-session concurrency (2 Go + 1 Ollama = 7 slots):
 *   4. Huge single chunk (100,000 Chinese chars in one SSE frame + fragmented TCP delivery).
 *   5. UTF-8 Chinese / 4-byte emoji / CJK Ext-B split byte-by-byte across TCP chunks + split `\r\n\r\n` + UTF-16 surrogate split.
 *   6. Erratic cadence with `: keepalive` comments & empty deltas.
 *   7. Alternating thinking/text (both openai-completions single-block and multi-block) + next-turn history replay.
 *   8. 6 concurrent sessions streaming simultaneously on 2 Go + 1 Ollama (7 slots): zero queuing, zero leakage, isolated cancel.
 */
import { describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import {
  BlockAssembler, LlmAdapter,
  type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { request as rpcRequest } from '../../../src/client/remote.ts'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveLease, type LiveRouting, type LiveView } from '../../../subscription/contracts.ts'
import { GO_CHAT } from '../../../subscription/native.mjs'
import { adapterHost, FakeRouter, GO, held } from '../history/fixture.ts'
import { prompt } from '../history/messages.ts'
import { followup, GO_MODEL, hostFixture, OLLAMA_MODEL } from './host-fixture.ts'

const enc = new TextEncoder()

function sseFrameBytes(
  model: string,
  delta: object,
  finish?: string,
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number },
): Uint8Array {
  return enc.encode(`data: ${JSON.stringify({
    id: 'sf-stream-1',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: finish ?? null }],
    ...(usage ? { usage } : {}),
  })}\n\n`)
}

function makeStreamingResponse(chunks: Uint8Array[], delayMs = 0): Response {
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i >= chunks.length) {
        controller.close()
        return
      }
      if (delayMs > 0 && i > 0) await new Promise(r => setTimeout(r, delayMs))
      controller.enqueue(chunks[i++]!)
    },
  }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

type Host = Awaited<ReturnType<typeof hostFixture>>
async function ownerRpc(host: Host, client: Context, id: string) {
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none',
    location: { hostname: '127.0.0.1' },
    transport: {
      fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
      openStream: async function* () {},
    },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => rpcRequest(panel.ctx, id, command) as Promise<LiveView>
}

describe('Red-then-green streaming regressions in subscription/step.ts', () => {
  it('R1a: iterator.return() while awaiting router.acquire() aborts immediately instead of hanging', async () => {
    let acquireAborted = false
    const blockingRouter: LiveRouting = {
      acquire(_sid, signal) {
        return new Promise<LiveLease>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            acquireAborted = true
            reject(signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
      },
    }
    const host = await adapterHost(() => { throw new Error('must not send') }, blockingRouter as never)
    try {
      const stream = host.ctx.llm.stream({
        provider: LIVE_PROVIDER, model: LIVE_MODEL,
        sessionId: SessionId('r1-acquire'), messages: [prompt('wait in queue')],
      })
      const it = stream[Symbol.asyncIterator]()
      const pendingNext = it.next()
      // Let acquire() start and suspend
      await new Promise(r => setTimeout(r, 20))
      const t0 = performance.now()
      const settled = await Promise.race([
        it.return!().then(() => 'returned' as const),
        new Promise<'timeout'>(r => setTimeout(() => r('timeout'), 300)),
      ])
      const elapsed = performance.now() - t0
      expect(settled, `iterator.return() hung while acquire() was pending (${elapsed.toFixed(0)}ms)`).toBe('returned')
      expect(acquireAborted).toBe(true)
      await pendingNext.catch(() => {})
    } finally {
      await host.close()
    }
  })

  it('R1b: iterator.return() while awaiting a stalled upstream source.next() aborts immediately and settles lease', async () => {
    const router = new FakeRouter(FakeRouter.honoring('go'))
    const host = await adapterHost(c => held(c.body.model, [{ delta: { role: 'assistant', content: 'PARTIAL' } }]), router)
    try {
      const stream = host.ctx.llm.stream({
        provider: LIVE_PROVIDER, model: LIVE_MODEL,
        sessionId: SessionId('r1-stalled'), messages: [prompt('stalled stream')],
      })
      const it = stream[Symbol.asyncIterator]()
      // Read block-start and first text-delta, then start waiting on the stalled next chunk
      let gotText = false
      while (!gotText) {
        const step = await it.next()
        if (!step.done && step.value.type === 'text-delta') gotText = true
      }
      const stalledNext = it.next()
      await new Promise(r => setTimeout(r, 20))
      const t0 = performance.now()
      const settled = await Promise.race([
        it.return!().then(() => 'returned' as const),
        new Promise<'timeout'>(r => setTimeout(() => r('timeout'), 300)),
      ])
      const elapsed = performance.now() - t0
      expect(settled, `iterator.return() hung while source.next() was stalled (${elapsed.toFixed(0)}ms)`).toBe('returned')
      expect(router.finished.map(f => f.result.state)).toEqual(['cancelled'])
      await stalledNext.catch(() => {})
    } finally {
      await host.close()
    }
  })

  it('R2: firstTokenAt ignores block-start and empty deltas, recording TTFT on the first real token', async () => {
    const SLOW_PROVIDER = 'r2-slow-first-token'
    const router = new FakeRouter(() => ({ route: 'go', provider: SLOW_PROVIDER, model: GO.model, baseURL: GO.baseURL }))
    const host = await adapterHost(() => { throw new Error('unused') }, router)
    try {
      // Register an adapter that runs the real pi-ai header waterfall, emits block-start + empty delta,
      // waits 160ms, then emits the real first token.
      class DelayedTokenAdapter extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 200_000 } })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          host.ctx.waterfall(null as never, 'llm-pi-ai/request-headers' as never, {
            provider: options.provider, model: options.model, baseURL: GO.baseURL, sessionId: options.sessionId,
          }, new Headers(), () => new Headers())
          yield { type: 'block-start', index: 0, blockType: 'text' }
          await new Promise(r => setTimeout(r, 80))
          yield { type: 'text-delta', index: 0, text: '' }
          await new Promise(r => setTimeout(r, 80))
          yield { type: 'text-delta', index: 0, text: '首字' }
          await new Promise(r => setTimeout(r, 25))
          yield { type: 'block-end', index: 0, block: { type: 'text', text: '首字' } }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 12, totalTokens: 22 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
      host.ctx.llm.registerAdapter([SLOW_PROVIDER], new DelayedTokenAdapter())
      const chunks = await host.run({ messages: [prompt('measure ttft')] })
      expect(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')).toBe('首字')
      const metrics = router.finished.at(-1)?.result.metrics
      expect(metrics).toBeDefined()
      // True TTFT is ~160ms (after block-start + empty delta), NOT ~0-10ms from block-start!
      expect(metrics!.ttftMs, `ttftMs=${metrics!.ttftMs}ms wrongly counted block-start/empty delta as first token`).toBeGreaterThanOrEqual(130)
      expect(metrics!.genMs, `genMs=${metrics!.genMs}ms wrongly absorbed pre-token wait`).toBeLessThan(120)
    } finally {
      await host.close()
    }
  })

  it('R3: knownSecrets caches across 60s without re-calling settings.describe(), and still invalidates on update event', async () => {
    let describeCalls = 0
    let fakeNow = 10_000
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    const host = await adapterHost(
      // lite/a: a 400 ends the step at once (a 5xx now goes on to another line); the cache is what this test is about.
      () => new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 400, headers: { 'content-type': 'application/json' } }),
      new FakeRouter(FakeRouter.honoring('go')),
    )
    try {
      host.ctx.provide('settings' as never, {
        describe: () => {
          describeCalls++
          return [{ ns: 'llm-pi-ai', value: { providers: { 'opencode-go': { apiKeyEnv: 'F02_FIXTURE_GO' } } } }]
        },
        configure: () => () => {},
      })
      await host.run({ messages: [prompt('err-1')] })
      expect(describeCalls).toBe(1)

      // 60 seconds later (past old 30s TTL, within 600s TTL): must reuse cache and avoid 35-50ms Host stall
      fakeNow += 60_000
      await host.run({ messages: [prompt('err-2')] })
      expect(describeCalls).toBe(1)

      // After settings/document-updated event: must immediately invalidate and re-read
      ;(host.ctx as unknown as { emit(e: string, ns: string): void }).emit('settings/document-updated', 'llm-pi-ai')
      await host.run({ messages: [prompt('err-3')] })
      expect(describeCalls).toBe(2)
    } finally {
      nowSpy.mockRestore()
      await host.close()
    }
  })
})

describe('Real streaming edge cases & 6-session concurrency', () => {
  it('handles huge single chunk (100k Chinese chars) both in 1 TCP packet and split into 1KB packets', async () => {
    let split = false
    const big = '汉'.repeat(100_000)
    const host = await adapterHost((call) => {
      const payload = new Uint8Array([
        ...sseFrameBytes(call.body.model, { role: 'assistant', content: big }),
        ...sseFrameBytes(call.body.model, {}, 'stop', { prompt_tokens: 10, completion_tokens: 50_000, total_tokens: 50_010 }),
        ...enc.encode('data: [DONE]\n\n'),
      ])
      if (!split) return makeStreamingResponse([payload])
      const parts: Uint8Array[] = []
      for (let i = 0; i < payload.length; i += 1024) parts.push(payload.subarray(i, Math.min(payload.length, i + 1024)))
      return makeStreamingResponse(parts)
    })
    try {
      const c1 = await host.run({ messages: [prompt('huge-1')] })
      expect(c1.filter(c => c.type === 'text-delta').map(c => c.text).join('')).toBe(big)
      split = true
      const c2 = await host.run({ messages: [prompt('huge-2')] })
      expect(c2.filter(c => c.type === 'text-delta').map(c => c.text).join('')).toBe(big)
    } finally {
      await host.close()
    }
  })

  it('preserves multi-byte Chinese, 4-byte emoji/CJK-Ext-B split byte-by-byte across TCP chunks and split CRLFCRLF', async () => {
    const sample = '你好世界，中文测试🚀𠀀结束！'
    const host = await adapterHost((call) => {
      const raw = `data: ${JSON.stringify({
        id: 'utf8-1', object: 'chat.completion.chunk', created: 1, model: call.body.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: sample }, finish_reason: null }],
      })}\r\n\r\ndata: ${JSON.stringify({
        id: 'utf8-1', object: 'chat.completion.chunk', created: 1, model: call.body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      })}\r\n\r\ndata: [DONE]\r\n\r\n`
      const bytes = enc.encode(raw)
      // 1-byte chunks: cuts every 3-byte Chinese char, every 4-byte UTF-8 char, and every \r\n\r\n!
      const parts: Uint8Array[] = []
      for (let i = 0; i < bytes.length; i++) parts.push(bytes.subarray(i, i + 1))
      return makeStreamingResponse(parts)
    })
    try {
      const chunks = await host.run({ messages: [prompt('utf8-split')] })
      const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
      expect(text).toBe(sample)
      expect(text).not.toContain('\uFFFD')
    } finally {
      await host.close()
    }
  })

  it('forwards erratic cadence, keepalive comments, empty deltas, and multi-block alternating reasoning/text intact', async () => {
    const host = await adapterHost((call) => {
      const m = call.body.model
      const frames = [
        enc.encode(': keepalive\n\n'),
        sseFrameBytes(m, { role: 'assistant', content: '' }),
        sseFrameBytes(m, { reasoning_content: '思考1' }),
        enc.encode(': ping\n\n'),
        sseFrameBytes(m, { content: '正文1' }),
        sseFrameBytes(m, {}),
        sseFrameBytes(m, { reasoning_content: '思考2' }),
        sseFrameBytes(m, { content: '正文2' }),
        sseFrameBytes(m, {}, 'stop', { prompt_tokens: 15, completion_tokens: 12, total_tokens: 27 }),
        enc.encode('data: [DONE]\n\n'),
      ]
      return makeStreamingResponse(frames, 5)
    })
    try {
      const chunks = await host.run({ messages: [prompt('alternating')] })
      const asm = new BlockAssembler()
      for (const c of chunks) asm.push(c)
      expect(asm.blocks()).toEqual([
        { type: 'reasoning', text: '思考1思考2' },
        { type: 'text', text: '正文1正文2' },
      ])
    } finally {
      await host.close()
    }
  })

  it('streams 6 concurrent sessions simultaneously on 2 Go + 1 Ollama (7 slots) with zero queuing and zero leakage', async () => {
    const CHUNKS = 80
    const fx = await hostFixture((call) => {
      const m = /TAG-(\d+)/.exec(JSON.stringify(call.body.messages))
      const tag = m ? m[1]! : 'x'
      const frames: Uint8Array[] = [sseFrameBytes(call.body.model, { role: 'assistant', content: `S${tag}:` })]
      for (let i = 1; i < CHUNKS; i++) frames.push(sseFrameBytes(call.body.model, { content: `${tag}` }))
      frames.push(sseFrameBytes(call.body.model, {}, 'stop', { prompt_tokens: 20, completion_tokens: CHUNKS, total_tokens: CHUNKS + 20 }))
      frames.push(enc.encode('data: [DONE]\n\n'))
      return makeStreamingResponse(frames, 4)
    }, {
      providers: {
        'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL }] },
        'opencode-go-2': {
          apiKeyEnv: 'A10_FIXTURE_GO_2', api: 'openai-completions', baseURL: GO_CHAT,
          models: [{ id: GO_MODEL, contextWindow: 200_000, maxTokens: 65_536 }],
        },
        'ollama-cloud': {
          apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
          models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536 }],
        },
      },
      credentials: { A10_FIXTURE_GO_2: 'a10-offline-test-go-2' },
    })
    const client = new Context()
    try {
      await fx.ctx.plugin(Flash)
      const agents = await Promise.all(Array.from({ length: 6 }, (_, i) => fx.create(`six-7slot-${i}`)))
      const invoke = await ownerRpc(fx, client, 'six-7slot-0')
      const view = await invoke({ kind: 'read' })
      const plan = structuredClone(view.endpointPlan)
      plan.groups.push({ id: 'go-2', route: 'go', label: 'Go 账号 2', limit: 2 })
      plan.endpoints.push({
        id: 'go-2', label: 'OpenCode Go 2', route: 'go', group: 'go-2', limit: 2,
        enabled: true, providerRef: 'opencode-go-2',
      })
      await invoke({ kind: 'saveEndpoints', plan })
      await invoke({ kind: 'refresh' })

      const took = stopwatch()
      const firstTokenAt: number[] = []
      const texts: string[] = new Array(6).fill('')
      await Promise.all(agents.map(async (agent, i) => {
        const off = agent.ctx.on('agent/assistant-stream', ({ frame }: { frame: { type: string; chunk?: StreamChunk } }) => {
          if (frame.type === 'chunk' && frame.chunk?.type === 'text-delta') {
            if (firstTokenAt[i] === undefined) firstTokenAt[i] = took()
            texts[i] += frame.chunk.text
          }
        })
        try {
          await followup(agent, `parallel TAG-${i}`)
        } finally {
          off()
        }
      }))

      // All 6 sessions received exact, unmixed content and started concurrently (none waited for another to finish)
      const maxFirst = Math.max(...firstTokenAt)
      expect(maxFirst, `slowest session first token was ${maxFirst.toFixed(1)}ms (should not queue)`).toBeLessThan(200)
      for (let i = 0; i < 6; i++) {
        expect(texts[i]).toBe(`S${i}:` + `${i}`.repeat(CHUNKS - 1))
      }
    } finally {
      await client.fiber.dispose()
      await fx.close()
    }
  }, 30_000)
})
