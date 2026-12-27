/** S01 · openai-completions 新线路：供应商默认 reasoning: "high" 时，用户没要求思考，就不能被强行打开、
 * 也不能改用户给的输出上限。这一版的做法是发出前拒绝（不发、不扣费）；不带默认思考档的同一供应商照常发，上限原样。 */
import { describe, expect, it } from 'vitest'
import { createN19Harness, streamCall, writeOpenAICompletionsSSE } from '../n19/_harness.ts'

const profile = (reasoning?: 'high') => ({
  displayName: 'DeepSeek 官方余额',
  apiKeyEnv: 'N19_KEY_CUSTOM_OAI',
  api: 'openai-completions',
  baseURL: 'https://api.deepseek.com/v1',
  ...(reasoning === undefined ? {} : { reasoning }),
  models: [{ id: 'deepseek-v4.1-flash-1214', contextWindow: 128_000, maxTokens: 65_536, reasoningEfforts: { off: null, high: 'high' } }],
})

describe('S01 · 默认思考档（openai-completions）', () => {
  for (const reasoning of ['high', undefined] as const) {
    it(`provider default reasoning=${String(reasoning)}: ${reasoning ? 'refused before any send' : 'sent with the user cap and no thinking'}`, async () => {
      const h = await createN19Harness((_req, res, info) => writeOpenAICompletionsSSE(res, String(info.body.model), [
        { delta: { role: 'assistant', content: 'ok' } },
        { delta: {}, finish: 'stop', usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
      ]), {
        providers: { deepseek: profile(reasoning) },
        beforeForward: url => url === 'https://api.deepseek.com/user/balance'
          ? Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] })
          : undefined,
      })
      try {
        const sid = `s01-think-${String(reasoning)}`
        await h.create(sid)
        const v0 = await h.rpc(sid, { kind: 'read' })
        const plan = structuredClone(v0.endpointPlan)
        const official = plan.endpoints.find(e => e.route === 'deepseek-api')!
        await h.rpc(sid, { kind: 'saveEndpoints', plan })
        /* 0.3.5: 只有 setOfficial 能动官方开关 */ await h.rpc(sid, { kind: 'setOfficial', on: true, id: official.id })
        await h.rpc(sid, { kind: 'pick', value: 'deepseek-api' })
        const res = await streamCall(h.ctx, sid, { text: 'hello', maxTokens: 512, temperature: 0.4 })
        const custom = h.recorded.filter(r => r.origUrl.includes('api.deepseek.com/v1/chat/completions'))
        if (reasoning) {
          expect(res.finish?.reason.kind).toBe('error')
          expect(custom).toHaveLength(0)
        } else {
          expect(res.finish?.reason.kind).toBe('stop')
          expect(custom).toHaveLength(1)
          const body = custom[0]!.body
          expect(body.max_tokens ?? body.max_completion_tokens).toBe(512)
          expect(body.temperature).toBe(0.4)
          expect(body.reasoning_effort).toBeUndefined()
          expect(body.reasoning).toBeUndefined()
          expect(body.thinking).not.toEqual({ type: 'enabled' })
        }
      } finally {
        await h.close()
      }
    })
  }
})
