import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch, until as clockUntil } from '../../clock.ts'
import { WAIT } from '../../../../subscription/lines.ts'
import {
  createN19Harness,
  findLeakedKeys,
  streamCall,
  writeAnthropicSSE,
  writeOpenAICompletionsSSE,
  writeOpenAIResponsesSSE,
} from './_harness.ts'

describe('N19-2: error handling matrix (openai-completions active; anthropic/responses & 200-JSON skipped per ruling)', () => {
  // 0.3.0 rules (lite/a DESIGN): a failure before any output moves the step to another subscription line (rule 2);
  // 401/403/404 pause the line until DSH's settings change or ↻ 刷新 (no timer); a subscription 402 / 余额不足 rests it
  // for the unattended span; the owner's new message keeps trying for WAIT.unattendedMs (6 h in use, 3 s where a test
  // says so), then says when a line is back. What never changes: no line gets a second send it was not due, nothing goes to a paid
  // line (the official balance is off here), every seat comes back, no key leaks.
  const SAVED_WAIT = { ...WAIT }
  const FAKE_CLOCK = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as ('setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date' | 'performance')[] }
  const realSetTimeout = globalThis.setTimeout
  const ioYield = (ms = 2) => new Promise<void>(r => { realSetTimeout(r, ms) })
  const driveStream = async <T>(work: Promise<T>, maxMs = 30_000, stepMs = 200): Promise<T> => {
    let done = false
    const p = work.finally(() => { done = true })
    await ioYield(5)
    let advanced = 0
    while (!done && advanced < maxMs) {
      await vi.advanceTimersByTimeAsync(stepMs)
      advanced += stepMs
      await ioYield(2)
    }
    return await p
  }
  const shortWait = () => { WAIT.unattendedMs = 3_000 }
  afterEach(() => { vi.useRealTimers(); Object.assign(WAIT, SAVED_WAIT); vi.restoreAllMocks() })
  const paid = (urls: readonly string[]) => urls.filter(u => u.includes('api.deepseek.com'))
  /** New work tries the lines in this order (「平时怎么分 → 按顺序」), the 0.3.0 way to put one line first. */
  const qwenFirst = (h: Awaited<ReturnType<typeof createN19Harness>>, sid: string) =>
    h.rpc(sid, { kind: 'setSharePolicy', policy: { mode: 'order', order: ['qwen-token-plan-main', 'go-main', 'ollama-main'] } })

  it('401/402/403 on openai-completions routes: the line is paused (403/401 until fixed, 402 for hours), each line sent once, no resend, slot freed', async () => {
    for (const status of [401, 402, 403] as const) {
      for (const route of ['qwen-token-plan'] as const) {
        const h = await createN19Harness((_req, res) => {
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            error: {
              type: status === 401 ? 'authentication_error' : status === 402 ? 'billing_error' : 'permission_error',
              message: `HTTP ${status} rejected request`,
            },
          }))
        })
        try {
          const sid = `n19-err-${status}-${route}`
          await h.create(sid)
          await h.rpc(sid, { kind: 'pick', value: route })
          const res = await streamCall(h.ctx, sid, { text: 'test' })
          expect(res.finish?.reason.kind, `${route} ${status}`).toBe('error')
          // Every line answers the same status: each subscription line is tried once, none twice, nothing paid.
          const urls = h.recorded.map(r => r.origUrl)
          expect(urls[0], `${route} ${status} the picked line first`).toContain('qwencloudapi.com')
          expect(new Set(urls).size, `${route} ${status} no line sent twice`).toBe(urls.length)
          expect(urls, `${route} ${status} each subscription line once`).toHaveLength(3)
          expect(paid(urls)).toEqual([])
          const view = h.service.view(sid)
          const ep = view.endpoints.find(e => e.route === route)!
          expect(ep.inFlight, `${route} ${status} slot released`).toBe(0)
          if (status === 402) {
            expect(ep.checkState, `${route} ${status} resting`).toBe('cooldown')
            expect(ep.retryAtMs, `${route} ${status} long billing rest (>5min)`).toBeGreaterThan(Date.now() + 300_000)
          } else {
            expect(ep.checkState, `${route} ${status} paused until fixed`).toBe('fail')
            expect(ep.retryAtMs, `${route} ${status} no timer brings it back`).toBeUndefined()
            expect(ep.reason).toContain(status === 401 ? '密钥无效' : '没权限')
          }
          expect(view.receipts.find(r => r.route === route)?.state).toBe('refused')
          expect(findLeakedKeys(view)).toEqual([])
          expect(findLeakedKeys(h.logs)).toEqual([])
        } finally {
          await h.close()
        }
      }
    }
  })

  it('404 on new openai-completions route: paused until fixed, sent once, the step moves to another subscription, no 重新核实额度', async () => {
    const h = await createN19Harness((_req, res, info) => {
      if (info.origUrl.includes('token-plan.maas.qwencloudapi.com')) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'The model deepseek-v4.1-flash-1214 does not exist', code: 'model_not_found' } }))
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'from go' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    })
    try {
      const sid = 'n19-err-404'
      await h.create(sid)
      await h.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      const res = await streamCall(h.ctx, sid, { text: 'test 404' })
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('from go')
      expect(h.recorded).toHaveLength(2)
      expect(h.recorded[0]!.origUrl).toContain('qwencloudapi.com')
      expect(h.recorded[1]!.origUrl).not.toContain('qwencloudapi.com')
      expect(paid(h.recorded.map(r => r.origUrl))).toEqual([])
      const view = h.service.view(sid)
      const ep = view.endpoints.find(e => e.route === 'qwen-token-plan')!
      expect(ep.inFlight).toBe(0)
      expect(ep.checkState).toBe('fail')
      expect(ep.retryAtMs).toBeUndefined()
      expect(ep.reason).toContain('找不到模型')
      expect(view.message ?? '').not.toContain('重新核实额度')
      expect(ep.reason ?? '').not.toContain('重新核实额度')
    } finally {
      await h.close()
    }
  })

  it('429 with Retry-After and without Retry-After (multi-route auto): rests qwen, hands over once to Go, zero resend to qwen', async () => {
    for (const withRetryAfter of [true, false]) {
      const h = await createN19Harness((_req, res, info) => {
        if (info.origUrl.includes('token-plan.maas.qwencloudapi.com')) {
          const headers: Record<string, string> = { 'content-type': 'application/json' }
          if (withRetryAfter) headers['retry-after'] = '12'
          res.writeHead(429, headers)
          res.end(JSON.stringify({ error: { message: 'Rate limit exceeded: too many concurrent requests' } }))
          return
        }
        writeOpenAICompletionsSSE(res, String(info.body.model), [
          { delta: { role: 'assistant', content: 'handed over ok' } },
          { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } },
        ])
      })
      try {
        const sid = `n19-429-${withRetryAfter ? 'ra' : 'nora'}`
        await h.create(sid)
        const cur = await h.rpc(sid, { kind: 'read' })
        const plan = structuredClone(cur.endpointPlan)
        plan.endpoints.find(e => e.route === 'ollama')!.enabled = false
        await h.rpc(sid, { kind: 'saveEndpoints', plan })
        await qwenFirst(h, sid)

        const res = await streamCall(h.ctx, sid, { text: 'trigger 429 handover' })
        expect(res.finish?.reason.kind, `429 (retryAfter=${withRetryAfter}) should hand over`).toBe('stop')
        expect(res.text).toBe('handed over ok')
        expect(h.recorded).toHaveLength(2)
        expect(h.recorded[0]!.origUrl).toContain('qwencloudapi.com')
        expect(h.recorded[1]!.origUrl).toContain('opencode.ai')

        const view = h.service.view(sid)
        const qep = view.endpoints.find(e => e.route === 'qwen-token-plan')!
        expect(qep.checkState).toBe('cooldown')
        expect(qep.inFlight).toBe(0)
        const remMs = (qep.retryAtMs ?? 0) - Date.now()
        if (withRetryAfter) {
          expect(remMs).toBeGreaterThan(8_000)
          expect(remMs).toBeLessThan(15_000)
        } else {
          // No Retry-After: the first refusal rests the line WAIT.restMs (2 s; doubling on, at most rateMaxMs), ±20% (0.3.2).
          expect(remMs).toBeGreaterThan(0)
          expect(remMs).toBeLessThanOrEqual(WAIT.restMs * (1 + WAIT.jitter))
        }
        expect(findLeakedKeys(view)).toEqual([])
      } finally {
        await h.close()
      }
    }
  })

  it('429 on single-route: Retry-After past the wait fails at once with when it is back; ordinary short 429 retries the same route after its rest; insufficient balance never retries a line', async () => {
    // 1) Long Retry-After (180 s > the owner's wait) fails promptly, says when the line is back, never pays.
    shortWait()
    const hLong = await createN19Harness((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '180' })
      res.end(JSON.stringify({ error: { message: 'Too Many Requests' } }))
    })
    try {
      const sid = 'n19-429-long'
      await hLong.create(sid)
      const cur = await hLong.rpc(sid, { kind: 'read' })
      const plan = structuredClone(cur.endpointPlan)
      for (const e of plan.endpoints) e.enabled = e.route === 'qwen-token-plan'
      await hLong.rpc(sid, { kind: 'saveEndpoints', plan })

      const took = stopwatch()
      const res = await streamCall(hLong.ctx, sid, { text: 'only qwen long 429' })
      expect(res.finish?.reason.kind).toBe('error')
      expect(took(), 'fails at once, not after the wait').toBeLessThan(2_500)
      expect(hLong.recorded).toHaveLength(1)
      expect(hLong.recorded[0]!.origUrl).toContain('qwencloudapi.com')
      if (res.finish?.reason.kind === 'error') {
        const back = new Date(Date.now() + 180_000)
        const hhmm = `${String(back.getHours()).padStart(2, '0')}:${String(back.getMinutes()).padStart(2, '0')}`
        const before = new Date(back.getTime() - 60_000)
        const hhmm2 = `${String(before.getHours()).padStart(2, '0')}:${String(before.getMinutes()).padStart(2, '0')}`
        expect(res.finish.reason.failure.message).toMatch(/最早 \d{2}:\d{2} 恢复/)
        expect([hhmm, hhmm2].some(t => res.finish!.reason.kind === 'error' && res.finish!.reason.failure.message.includes(`最早 ${t} 恢复`))).toBe(true)
      }
    } finally {
      await hLong.close()
    }

    Object.assign(WAIT, SAVED_WAIT)
    // 2) Ordinary short 429 (Retry-After: 1s) on single route intentionally waits & retries same route and succeeds!
    vi.useFakeTimers(FAKE_CLOCK)
    let calls = 0
    const hShort = await createN19Harness((_req, res, info) => {
      calls++
      if (calls === 1) {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded, try again in 1s' } }))
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'retried after cooldown ok' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      ])
    })
    try {
      const sid = 'n19-429-short-retry'
      await hShort.create(sid)
      await hShort.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      const res = await driveStream(streamCall(hShort.ctx, sid, { text: 'ordinary 429 retry' }))
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('retried after cooldown ok')
      expect(calls).toBe(2)
      expect(hShort.recorded.map(r => r.origUrl).every(u => u.includes('qwencloudapi.com'))).toBe(true)
    } finally {
      vi.useRealTimers()
      await hShort.close()
    }

    // 3) Insufficient balance (200 SSE 余额不足) never retries a line: each subscription line once, then the step ends.
    const hBal = await createN19Harness((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ error: { message: 'Your credit balance is too low (余额不足)', code: 'insufficient_quota', type: 'insufficient_quota' } })}\n\n`)
      res.end()
    })
    try {
      const sid = 'n19-200-sse-balance-noretry'
      await hBal.create(sid)
      await hBal.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('insufficient balance hung waiting to retry!')), 2_500)
      const res = await streamCall(hBal.ctx, sid, { text: 'balance exhausted', signal: ac.signal })
      clearTimeout(timer)
      expect(res.finish?.reason.kind, '余额不足 must fail at once, never wait/retry').toBe('error')
      const urls = hBal.recorded.map(r => r.origUrl)
      expect(urls[0]).toContain('qwencloudapi.com')
      expect(new Set(urls).size, '余额不足 never sends a line twice').toBe(urls.length)
      expect(urls.length).toBeLessThanOrEqual(3)
      expect(paid(urls)).toEqual([])
      const view = hBal.service.view(sid)
      const ep = view.endpoints.find(e => e.route === 'qwen-token-plan')!
      expect(ep.retryAtMs, '余额不足 should enter long billing pause (>5min)').toBeGreaterThan(Date.now() + 300_000)
    } finally {
      await hBal.close()
    }
  }, 20_000)

  // Subscription 500/503 on every line: the step moves across the subscription lines (rule 2), never pays, and the
  // owner's message ends once its wait is over; 503's Retry-After is the rest (here past the wait: one send per line).
  it('500 and 503 on subscription lines: rests each line (refused), tries every subscription line, never pays, 503 honors Retry-After', async () => {
    shortWait()
    for (const status of [500, 503] as const) {
      vi.useFakeTimers(FAKE_CLOCK)
      const h = await createN19Harness((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json', ...(status === 503 ? { 'retry-after': '300' } : {}) })
        res.end(JSON.stringify({ error: { message: `Upstream ${status} failure` } }))
      })
      try {
        const sid = `n19-err-${status}`
        await h.create(sid)
        await qwenFirst(h, sid)

        const res = await driveStream(streamCall(h.ctx, sid, { text: `trigger ${status}` }))
        expect(res.finish?.reason.kind).toBe('error')
        const enabled = h.service.view(sid).endpoints.filter(e => e.checkState !== 'off').length
        const urls = h.recorded.map(r => r.origUrl)
        expect(new Set(urls).size, 'every enabled subscription line was tried').toBe(enabled)
        expect(paid(urls)).toEqual([])
        // 503 rests each line 300 s, past the owner's wait: exactly one send per line. A 500 rests 2 s, then 4 s: within
        // the 3 s wait a line is tried at most twice.
        if (status === 503) expect(urls).toHaveLength(enabled)
        else expect(urls.length).toBeLessThanOrEqual(2 * enabled)
        const view = h.service.view(sid)
        const qep = view.endpoints.find(e => e.route === 'qwen-token-plan')!
        expect(qep.inFlight).toBe(0)
        expect(status === 503 ? ['cooldown'] : ['cooldown', 'ok']).toContain(qep.checkState)
        expect(view.receipts.find(r => r.route === 'qwen-token-plan')?.state).toBe('refused')
        if (status === 503) {
          const remSec = qep.retryAtMs ? Math.round((qep.retryAtMs - Date.now()) / 1000) : 0
          expect(remSec, '503 Retry-After: 300s honored').toBeGreaterThanOrEqual(250)
        }
      } finally {
        vi.useRealTimers()
        await h.close()
      }
    }
  })

  it('connection refused hands over once; connection reset before any reply moves across the subscriptions, then ends', async () => {
    const hRefused = await createN19Harness((_req, res, info) => {
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'go rescued' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
      ])
    }, {
      beforeForward: (url) => {
        if (url.includes('qwencloudapi.com')) {
          const err = new TypeError('fetch failed')
          ;(err as unknown as { cause: Error }).cause = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' })
          return Promise.reject(err)
        }
        return undefined
      },
    })
    try {
      const sid = 'n19-econnrefused'
      await hRefused.create(sid)
      const cur = await hRefused.rpc(sid, { kind: 'read' })
      const plan = structuredClone(cur.endpointPlan)
      plan.endpoints.find(e => e.route === 'ollama')!.enabled = false
      await hRefused.rpc(sid, { kind: 'saveEndpoints', plan })
      await qwenFirst(hRefused, sid)

      const res = await streamCall(hRefused.ctx, sid, { text: 'connect refused' })
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('go rescued')
      expect(hRefused.recorded).toHaveLength(1)
      expect(hRefused.recorded[0]!.origUrl).toContain('opencode.ai')
      const view = hRefused.service.view(sid)
      expect(view.endpoints.find(e => e.route === 'qwen-token-plan')!.checkState).toBe('cooldown')
      expect(view.endpoints.find(e => e.route === 'qwen-token-plan')!.inFlight).toBe(0)
    } finally {
      await hRefused.close()
    }

    vi.useFakeTimers(FAKE_CLOCK)
    const hReset = await createN19Harness((req, res) => {
      req.socket.destroy()
      res.destroy()
    })
    try {
      const sid = 'n19-econnreset'
      await hReset.create(sid)
      await qwenFirst(hReset, sid)
      // The rests below vary by ±20%; at their shortest a fourth try fits into the 12 s.
      vi.spyOn(Math, 'random').mockReturnValue(0.5)

      const res = await driveStream(streamCall(hReset.ctx, sid, { text: 'connection dropped' }))
      expect(res.finish?.reason.kind).toBe('error')
      // Nothing came back from any line: the network looks down, said within 12 s.
      if (res.finish?.reason.kind === 'error') expect(res.finish.reason.failure.message).toMatch(/可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句/)
      // Flat-rate lines only: another line after the first; each line rests 2 s, then 4 s, then 8 s (±20%): three times at most.
      const urls = hReset.recorded.map(r => r.origUrl)
      expect(urls[0]).toContain('qwencloudapi.com')
      expect(new Set(urls).size).toBeGreaterThan(1)
      expect(urls.length).toBeLessThanOrEqual(9)
      expect(paid(urls)).toEqual([])
      const view = hReset.service.view(sid)
      const qep = view.endpoints.find(e => e.route === 'qwen-token-plan')!
      expect(qep.inFlight).toBe(0)
      expect(['cooldown', 'ok']).toContain(qep.checkState)
      expect(view.receipts.find(r => r.route === 'qwen-token-plan')?.state).toBe('unknown')
    } finally {
      vi.useRealTimers()
      await hReset.close()
    }
  }, 30_000)

  it('every line unreachable (DNS fails at once): the network looks down, said within 12 s, nothing paid', async () => {
    vi.useFakeTimers(FAKE_CLOCK)
    const h = await createN19Harness((_req, res) => { res.destroy() }, {
      beforeForward: () => Promise.reject(Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND example.invalid'), { code: 'ENOTFOUND' }),
      })),
    })
    try {
      const sid = 'n19-enotfound', t0 = Date.now()
      await h.create(sid)
      let done = false
      const p = streamCall(h.ctx, sid, { text: 'no network' }).finally(() => { done = true })
      await clockUntil(() => done, 25_000)
      const res = await p
      expect(res.finish?.reason.kind).toBe('error')
      if (res.finish?.reason.kind === 'error') expect(res.finish.reason.failure.message).toMatch(/可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句/)
      expect(Date.now() - t0).toBeLessThan(15_000)
      expect(h.recorded).toEqual([])
      expect(h.service.view(sid).endpoints.every(e => !e.inFlight)).toBe(true)
    } finally {
      vi.useRealTimers()
      await h.close()
    }
  }, 30_000)

  it('mid-stream disconnect on openai-completions routes: partial text preserved, no duplicate send, slot released', async () => {
    for (const route of ['qwen-token-plan'] as const) {
      const h = await createN19Harness((_req, res, info) => {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ id: 'c_drop', object: 'chat.completion.chunk', created: 1, model: String(info.body.model), choices: [{ index: 0, delta: { role: 'assistant', content: 'halfway ' }, finish_reason: null }] })}\n\n`)
        setTimeout(() => res.socket?.destroy(), 20)
      })
      try {
        const sid = `n19-midstream-${route}`
        await h.create(sid)
        await h.rpc(sid, { kind: 'pick', value: route })
        const res = await streamCall(h.ctx, sid, { text: 'stream drop' })
        expect(res.text, `${route} partial text received`).toBe('halfway ')
        expect(res.finish?.reason.kind, `${route} mid-stream drop ends in error`).toBe('error')
        expect(h.recorded, `${route} no resend`).toHaveLength(1)
        const view = h.service.view(sid)
        const ep = view.endpoints.find(e => e.route === route)!
        expect(ep.inFlight, `${route} slot released`).toBe(0)
        expect(ep.checkState, `${route} paused`).toBe('cooldown')
        expect(view.receipts.at(-1)?.state).toBe('unknown')
      } finally {
        await h.close()
      }
    }
  })

  it('HTTP 200 SSE rate_limit error (openai-completions) hands over cleanly to Go', async () => {
    const hSseRate = await createN19Harness((_req, res, info) => {
      if (info.origUrl.includes('qwencloudapi.com')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' } })}\n\n`)
        res.end()
        return
      }
      writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'handed over from 200 SSE' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      ])
    })
    try {
      const sid = 'n19-200-sse-rate'
      await hSseRate.create(sid)
      const cur = await hSseRate.rpc(sid, { kind: 'read' })
      const plan = structuredClone(cur.endpointPlan)
      plan.endpoints.find(e => e.route === 'ollama')!.enabled = false
      await hSseRate.rpc(sid, { kind: 'saveEndpoints', plan })
      await qwenFirst(hSseRate, sid)

      const res = await streamCall(hSseRate.ctx, sid, { text: '200 sse rate limit' })
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('handed over from 200 SSE')
      expect(hSseRate.recorded).toHaveLength(2)
      expect(hSseRate.recorded[0]!.origUrl).toContain('qwencloudapi.com')
      expect(hSseRate.recorded[1]!.origUrl).toContain('opencode.ai')
    } finally {
      await hSseRate.close()
    }
  })

  // ── Known limitation & future-protocol tests (skipped per ruling) ──

  it.skip('[已知限制：DSH 自带 pi-ai 吞掉 200 application/json 报错体，不改 DSH 文件] HTTP 200 JSON body with insufficient_balance', async () => {
    const hJson200 = await createN19Harness((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'insufficient_balance', type: 'billing_error', message: '余额不足，请充值' } }))
    })
    try {
      const sid = 'n19-known-200-json'
      await hJson200.create(sid)
      await hJson200.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      const res = await streamCall(hJson200.ctx, sid, { text: '200 json error' })
      expect(res.finish?.reason.kind).toBe('error')
      const view = hJson200.service.view(sid)
      expect(view.receipts.at(-1)?.state).toBe('refused')
    } finally {
      await hJson200.close()
    }
  })

  it.skip('[未来放开 anthropic-messages 时启用] HTTP 200 SSE message_start(input_tokens>0) + event:error rate_limit_error', async () => {
    const hAnthSse = await createN19Harness((_req, res, info) => {
      writeAnthropicSSE(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'msg_err_1', type: 'message', role: 'assistant', model: String(info.body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 0 } } } },
        { event: 'error', data: { type: 'error', error: { type: 'rate_limit_error', message: 'Rate limit exceeded' } } },
      ])
    })
    try {
      const sid = 'n19-future-anth-200-sse'
      await hAnthSse.create(sid)
      await hAnthSse.rpc(sid, { kind: 'optInChannel', providerId: 'fireworks', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await hAnthSse.rpc(sid, { kind: 'pick', value: 'fireworks' })
      await streamCall(hAnthSse.ctx, sid, { text: 'anth 200 sse error' })
      expect(hAnthSse.service.view(sid).receipts.at(-1)?.state).toBe('refused')
    } finally {
      await hAnthSse.close()
    }
  })

  it.skip('[未来放开 openai-responses 时启用] HTTP 200 SSE response.failed (insufficient_quota / 余额不足)', async () => {
    const hRespSse = await createN19Harness((_req, res) => {
      writeOpenAIResponsesSSE(res, [
        { type: 'response.created', response: { id: 'resp_fail_1', status: 'in_progress' } },
        { type: 'response.failed', response: { id: 'resp_fail_1', status: 'failed', error: { code: 'insufficient_quota', message: 'Your credit balance is too low (余额不足)' } } },
      ])
    })
    try {
      const sid = 'n19-future-resp-200-sse'
      await hRespSse.create(sid)
      await hRespSse.rpc(sid, { kind: 'optInChannel', providerId: 'n19-responses', enabled: true, confirmPaid: true, price: { miss: 0.15, hit: 0.003, out: 0.6 } } as never)
      await hRespSse.rpc(sid, { kind: 'pick', value: 'n19-responses' })
      const res = await streamCall(hRespSse.ctx, sid, { text: 'resp 200 failed' })
      expect(res.finish?.reason.kind).toBe('error')
      expect(hRespSse.service.view(sid).endpoints.find(e => e.route === 'n19-responses')!.retryAtMs).toBeGreaterThan(Date.now() + 300_000)
    } finally {
      await hRespSse.close()
    }
  })
})
