/** S01 · 0.2.19：404 停 10 分钟并提示核对模型名（0.3.0：停到改好模型名为止，这一步换别的订阅线）；503 带 Retry-After 照它停，没有就维持 30 秒。 */
import { describe, expect, it } from 'vitest'
import { createN19Harness, streamCall, writeOpenAICompletionsSSE } from '../n19/_harness.ts'

const pauseSec = (retryAtMs: number | undefined) => retryAtMs ? Math.round((retryAtMs - Date.now()) / 1000) : 0

describe('S01 · 404 与 503 的暂停', () => {
  it('404 pauses only that endpoint for about 10 minutes and tells the user to check the model name', async () => {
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
      const sid = 's01-404'
      await h.create(sid)
      await h.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
      const res = await streamCall(h.ctx, sid, { text: 'test 404' })
      // 0.3.0 (lite/a DESIGN rule 2 + 「模型名错（404）暂停到 DSH 设置变了或点刷新」): the 404 line is sent once and paused
      // with no timer (longer than 0.2.19's 10 min: until the model name is fixed); the step goes on another subscription.
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('from go')
      expect(h.recorded).toHaveLength(2)
      expect(h.recorded.filter(r => r.origUrl.includes('qwencloudapi.com'))).toHaveLength(1)
      expect(h.recorded.some(r => r.origUrl.includes('api.deepseek.com'))).toBe(false)
      const view = h.service.view(sid)
      const ep = view.endpoints.find(e => e.route === 'qwen-token-plan')!
      expect(ep.checkState).toBe('fail')
      expect(ep.retryAtMs).toBeUndefined()
      expect(ep.reason ?? '').toContain('找不到模型：请到 DSH「设置 → 模型」核对模型名')
      expect(view.message ?? '').not.toContain('重新核实额度')
      // Other lines are not held back by it.
      expect(view.endpoints.filter(e => e.route === 'go').every(e => e.checkState !== 'cooldown')).toBe(true)
    } finally {
      await h.close()
    }
  })

  it('503 with Retry-After pauses for that long; without it rests briefly', async () => {
    for (const retry of ['90', undefined] as const) {
      const h = await createN19Harness((_req, res) => {
        res.writeHead(503, { 'content-type': 'application/json', ...(retry ? { 'retry-after': retry } : {}) })
        res.end(JSON.stringify({ error: { message: 'Upstream 503 failure' } }))
      })
      try {
        const sid = `s01-503-${retry ?? 'none'}`
        await h.create(sid)
        await h.rpc(sid, { kind: 'pick', value: 'qwen-token-plan' })
        // 0.2.24: with no other line free the step waits in the queue for this one instead of failing; stop it here.
        const stop = new AbortController()
        const call = streamCall(h.ctx, sid, { text: 'trigger 503', signal: stop.signal })
        const qep = () => h.service.view(sid).endpoints.find(e => e.route === 'qwen-token-plan')!
        for (let i = 0; i < 300 && qep().retryAtMs === undefined; i++) await new Promise(r => setTimeout(r, 10))
        const sec = pauseSec(qep().retryAtMs)
        if (retry) expect([sec >= 80, sec <= 100]).toEqual([true, true])
        else expect([sec >= 2, sec <= 8]).toEqual([true, true]) // 0.2.24: a single failure rests 5 s before one probe
        expect(h.recorded).toHaveLength(1)
        stop.abort()
        const res = await call
        expect(res.finish?.reason.kind).toBe('aborted')
        expect(h.recorded).toHaveLength(1)
      } finally {
        await h.close()
      }
    }
  })
})
