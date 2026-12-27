import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import {
  createN19Harness,
  streamCall,
  writeAnthropicSSE,
  writeOpenAICompletionsSSE,
  writeOpenAIResponsesSSE,
} from './_harness.ts'

async function waitUntil(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const start = Date.now()
  while (!pred()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition')
    await new Promise(r => setTimeout(r, 15))
  }
}

describe('N19-3 & N19-4: user mid-flight cancellation & quotaUnknown channels', () => {
  it('mid-flight cancellation (before headers AND mid-stream) on openai-completions routes really aborts upstream and frees slot immediately', async () => {
    for (const route of ['qwen-token-plan'] as const) {
      for (const stage of ['before-headers', 'mid-stream'] as const) {
        const arrived = Promise.withResolvers<void>()
        const firstChunkSent = Promise.withResolvers<void>()
        let firstReqDone = false

        const h = await createN19Harness((_req, res, info) => {
          if (info.index === 0) {
            arrived.resolve()
            if (stage === 'before-headers') {
              const keep = setInterval(() => {
                if (info.abortedByClient) {
                  clearInterval(keep)
                  firstReqDone = true
                }
              }, 10)
              res.on('close', () => { clearInterval(keep); firstReqDone = true })
              return
            }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
            res.write(`data: ${JSON.stringify({ id: 'c_c', object: 'chat.completion.chunk', created: 1, model: String(info.body.model), choices: [{ index: 0, delta: { role: 'assistant', content: 'chunk1' }, finish_reason: null }] })}\n\n`)
            firstChunkSent.resolve()
            res.on('close', () => { firstReqDone = true })
            return
          }
          writeOpenAICompletionsSSE(res, String(info.body.model), [
            { delta: { role: 'assistant', content: 'recovered' } },
            { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
          ])
        })

        try {
          const sid = `n19-cancel-${route}-${stage}`
          await h.create(sid)
          await h.rpc(sid, { kind: 'pick', value: route })

          const ac = new AbortController()
          const pending = streamCall(h.ctx, sid, { text: 'hang me', signal: ac.signal })
          await (stage === 'before-headers' ? arrived.promise : firstChunkSent.promise)

          const during = h.service.view(sid)
          expect(during.endpoints.find(e => e.route === route)!.inFlight, `${route}/${stage} inFlight during`).toBe(1)

          ac.abort(new Error('user clicked stop'))
          const cancelled = await pending
          expect(cancelled.finish?.reason.kind, `${route}/${stage} finish aborted`).toBe('aborted')

          await waitUntil(() => firstReqDone || h.recorded[0]!.abortedByClient, 2_000)
          expect(h.recorded[0]!.abortedByClient || firstReqDone, `${route}/${stage} upstream aborted`).toBe(true)

          const after = h.service.view(sid)
          const ep = after.endpoints.find(e => e.route === route)!
          expect(ep.inFlight, `${route}/${stage} slot returned`).toBe(0)
          expect(ep.groupInFlight, `${route}/${stage} group slot returned`).toBe(0)
          expect(after.capacity?.totalInFlight, `${route}/${stage} totalInFlight=0`).toBe(0)
          expect(ep.checkState, `${route}/${stage} not paused on cancel`).toBe('ok')
          expect(after.receipts.at(-1)?.state).toBe('cancelled')

          const next = await streamCall(h.ctx, sid, { text: 'next turn' })
          expect(next.finish?.reason.kind, `${route}/${stage} next turn ok`).toBe('stop')
          expect(next.text).toBe('recovered')
        } finally {
          await h.close()
        }
      }
    }
  })

  it('consumer early break (without AbortSignal) also aborts upstream and frees slot', async () => {
    const firstChunkSent = Promise.withResolvers<void>()
    let closed = false
    const h = await createN19Harness((_req, res, info) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'c_brk', object: 'chat.completion.chunk', created: 1, model: String(info.body.model), choices: [{ index: 0, delta: { role: 'assistant', content: 'part1' }, finish_reason: null }] })}\n\n`)
      firstChunkSent.resolve()
      res.on('close', () => { closed = true })
    })
    try {
      const sid = 'n19-early-break'
      await h.create(sid)
      await h.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      const call = await h.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 128 })
      for await (const chunk of call.stream({
        ...call.config,
        sessionId: SessionId(sid),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'break early' }] }],
      })) {
        if (chunk.type === 'text-delta') break
      }
      await waitUntil(() => closed || h.recorded[0]!.abortedByClient, 2_000)
      const view = h.service.view(sid)
      expect(view.endpoints.find(e => e.route === 'qwen-token-plan')!.inFlight).toBe(0)
      expect(view.capacity?.totalInFlight).toBe(0)
    } finally {
      await h.close()
    }
  })

  it('quotaUnknown channel: concurrent saturation, queued cancellation, no slot leak, and meter after 429 cooldown is NOT mistaken for exhausted', async () => {
    const holds: PromiseWithResolvers<void>[] = [Promise.withResolvers(), Promise.withResolvers()]
    let callCount = 0
    let fail429 = false
    const h = await createN19Harness(async (_req, res, info) => {
      const idx = callCount++
      if (fail429) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
        res.end(JSON.stringify({ error: { message: 'rate limit' } }))
        return
      }
      if (idx < 2) await holds[idx]!.promise
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: `ok-${idx}` } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    })

    try {
      const s1 = 'n19-qu-1'
      const s2 = 'n19-qu-2'
      const s3 = 'n19-qu-3'
      await h.create(s1)
      await h.create(s2)
      await h.create(s3)
      await h.rpc(s1, { kind: 'pick', value: 'qwen-token-plan' })
      await h.rpc(s2, { kind: 'pick', value: 'qwen-token-plan' })
      await h.rpc(s3, { kind: 'pick', value: 'qwen-token-plan' })

      const p1 = streamCall(h.ctx, s1, { text: 'req1' })
      const p2 = streamCall(h.ctx, s2, { text: 'req2' })
      await waitUntil(() => h.recorded.length === 2, 2_000)

      const viewBusy = h.service.view(s1)
      const qepBusy = viewBusy.endpoints.find(e => e.route === 'qwen-token-plan')!
      expect(qepBusy.inFlight).toBe(2)
      expect(qepBusy.state).toBe('full')
      expect(viewBusy.meters['qwen-token-plan']?.quotaUnknown).toBe(true)
      expect(viewBusy.meters['qwen-token-plan']?.eligible).toBe(true)
      expect(viewBusy.meters['qwen-token-plan']?.windows).toBeUndefined()
      expect(viewBusy.meters['qwen-token-plan']?.includedUsd).toBeUndefined()

      // Queue 3rd request, cancel while queued
      const ac3 = new AbortController()
      const p3 = streamCall(h.ctx, s3, { text: 'req3-queued', signal: ac3.signal })
      await new Promise(r => setTimeout(r, 40))
      expect(h.recorded).toHaveLength(2)
      ac3.abort(new Error('cancel queued'))
      const r3 = await p3
      expect(r3.finish?.reason.kind).toBe('aborted')
      expect(h.recorded).toHaveLength(2)

      holds[0]!.resolve()
      holds[1]!.resolve()
      const [r1, r2] = await Promise.all([p1, p2])
      expect(r1.finish?.reason.kind).toBe('stop')
      expect(r2.finish?.reason.kind).toBe('stop')

      const viewFree = h.service.view(s1)
      expect(viewFree.endpoints.find(e => e.route === 'qwen-token-plan')!.inFlight).toBe(0)
      expect(viewFree.capacity?.totalInFlight).toBe(0)
      expect(viewFree.meters['qwen-token-plan']?.eligible).toBe(true)

      // Trigger 1s 429 cooldown, abort before retry so we inspect post-cooldown meter before any next send
      fail429 = true
      const ac429 = new AbortController()
      const t429 = setTimeout(() => ac429.abort(new Error('stop after 429')), 300)
      await streamCall(h.ctx, s1, { text: 'hit 429', signal: ac429.signal })
      clearTimeout(t429)
      expect(h.service.view(s1).endpoints.find(e => e.route === 'qwen-token-plan')!.inFlight).toBe(0)

      // Wait for 1s Retry-After cooldown to expire!
      fail429 = false
      await new Promise(r => setTimeout(r, 1_200))
      const afterMeter = h.service.view(s1).meters['qwen-token-plan']!
      expect(afterMeter.quotaUnknown).toBe(true)
      // Must NOT appear as fresh `eligible: false` without `stale: true` (which misleads Bridge exhaustedView)!
      expect(
        afterMeter.eligible === false && afterMeter.stale !== true,
        `After 429 cooldown expired, view.meters['qwen-token-plan'] was ${JSON.stringify(afterMeter)}`,
      ).toBe(false)
    } finally {
      await h.close()
    }
  })

  it('quotaUnknown auto-enrolled channel with exhausted Go & Ollama serves auto requests cleanly without touching un-opted-in payg', async () => {
    const h = await createN19Harness((_req, res, info) => {
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'qwen served when go+ollama exhausted' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      ])
    }, {
      goUsage: () => Response.json({
        usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
          percent: 100, status: 'rate-limited', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        }])),
      }),
      ollamaBalance: () => Response.json({ included: { balance_usd: 0, allowance_usd: 14 } }),
    })
    try {
      const sid = 'n19-qu-rescue'
      await h.create(sid)
      const res = await streamCall(h.ctx, sid, { text: 'rescue me' })
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('qwen served when go+ollama exhausted')
      expect(h.recorded).toHaveLength(1)
      expect(h.recorded[0]!.origUrl).toContain('qwencloudapi.com')
      const view = h.service.view(sid)
      expect(view.meters['qwen-token-plan']?.eligible).toBe(true)
      expect(view.meters['qwen-token-plan']?.quotaUnknown).toBe(true)
      expect(view.endpoints.find(e => e.route === 'qwen-token-plan')!.inFlight).toBe(0)
    } finally {
      await h.close()
    }
  })

  it.skip('[未来放开 anthropic-messages / openai-responses 时启用] mid-flight cancellation across anthropic-messages & openai-responses', async () => {
    for (const route of ['n19-responses', 'fireworks'] as const) {
      const firstChunk = Promise.withResolvers<void>()
      let closed = false
      const h = await createN19Harness((_req, res, info) => {
        if (info.index === 0) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          if (route === 'fireworks') {
            res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm_c', type: 'message', role: 'assistant', model: String(info.body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`)
            res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'chunk1' } })}\n\n`)
          } else {
            res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'r_c', status: 'in_progress' } })}\n\n`)
            res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'mc1', role: 'assistant', status: 'in_progress', content: [] } })}\n\n`)
            res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'chunk1' })}\n\n`)
          }
          firstChunk.resolve()
          res.on('close', () => { closed = true })
          return
        }
        if (route === 'fireworks') {
          writeAnthropicSSE(res, [
            { event: 'message_start', data: { type: 'message_start', message: { id: 'm_ok', type: 'message', role: 'assistant', model: String(info.body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } } },
            { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
            { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } } },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ])
        } else {
          writeOpenAIResponsesSSE(res, [
            { type: 'response.created', response: { id: 'r_ok', status: 'in_progress' } },
            { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'mo1', role: 'assistant', status: 'in_progress', content: [] } },
            { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ok' },
            { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'mo1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok' }] } },
            { type: 'response.completed', response: { id: 'r_ok', status: 'completed', usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
          ])
        }
      })
      try {
        const sid = `n19-future-cancel-${route}`
        await h.create(sid)
        await h.rpc(sid, { kind: 'optInChannel', providerId: route, enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
        await h.rpc(sid, { kind: 'pick', value: route })
        const ac = new AbortController()
        const pending = streamCall(h.ctx, sid, { text: 'hang', signal: ac.signal })
        await firstChunk.promise
        ac.abort(new Error('cancel'))
        expect((await pending).finish?.reason.kind).toBe('aborted')
        await waitUntil(() => closed || h.recorded[0]!.abortedByClient, 2_000)
        expect(h.service.view(sid).endpoints.find(e => e.route === route)!.inFlight).toBe(0)
      } finally {
        await h.close()
      }
    }
  })
})
