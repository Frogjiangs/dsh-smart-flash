/** S01 · 自动识别不能把按量/计费不明的供应商当成订阅：只看「获准地址 + 获准模型」，名字和模型号不算数。 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_REGISTRY, discoverChannels } from '../../../../subscription/channels.ts'

const flash = [{ id: 'deepseek-v4.1-flash-1214' }]
const status = (providers: Record<string, unknown>) =>
  discoverChannels(providers as never, DEFAULT_REGISTRY).map(d => [d.providerId, d.status, d.billing, d.route ?? null])

describe('S01 · 自动识别的计费判定', () => {
  it('a custom provider borrowing a subscription name or model id but pointing elsewhere is never auto-enrolled', () => {
    // Third-party relays borrowing subscription names or models are never auto-enrolled or listed at all.
    expect(status({
      'opencode-go': { api: 'openai-completions', baseURL: 'https://relay.example.com/v1', models: [{ id: 'deepseek-v4.1-flash' }] },
      'qwen-token-plan': { api: 'openai-completions', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: flash },
      'ollama-cloud': { api: 'openai-completions', baseURL: 'https://ollama.com.evil.example/v1', models: [{ id: 'deepseek-v4.1-flash:1214' }] },
      'zz-relay': { name: 'OpenCode Go', api: 'openai-completions', baseURL: 'https://relay2.example.com/v1', models: flash },
    })).toEqual([])
    for (const d of discoverChannels({
      'qwen-token-plan': { api: 'openai-completions', baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1', models: flash },
      'zz-relay': { name: 'OpenCode Go', api: 'openai-completions', baseURL: 'https://relay2.example.com/v1', models: flash },
    } as never, DEFAULT_REGISTRY)) expect(d.enabled).toBe(false)
  })

  it('trailing-dot, userinfo, port, query and case tricks on a subscription address are not the subscription', () => {
    const tricks = [
      'https://ollama.com./v1', 'https://user@ollama.com/v1', 'https://ollama.com:8443/v1',
      'https://ollama.com/v1?x=1', 'https://OLLAMA.com/v1', 'https://ollama.com/v1/../v2', ' https://ollama.com/v1',
    ]
    for (const baseURL of tricks) {
      const [d] = discoverChannels({ mine: { api: 'openai-completions', baseURL, models: [{ id: 'deepseek-v4.1-flash:1214' }] } } as never, DEFAULT_REGISTRY)
      expect([baseURL, d?.status === 'auto-enrolled']).toEqual([baseURL, false])
    }
  })
})
