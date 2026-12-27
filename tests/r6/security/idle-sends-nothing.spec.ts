/** 安全检查 · 说明书里那句“装了没用，就不往外发”靠这份题守着。真实插件入口、假服务商、假时钟。 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { GO_MODEL, hostFixture, textReply } from '../service/host-fixture.ts'

vi.setConfig({ testTimeout: 90_000, hookTimeout: 60_000 })
const HOUR = 3_600_000
const GO_CHAT = 'POST https://opencode.ai/inference/go/openai/v1/chat/completions'

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
})
afterEach(() => { vi.useRealTimers() })

async function boot() {
  const host = await hostFixture(({ body }) => textReply(body.model))
  await host.ctx.plugin(Flash)
  const later = async (ms: number) => {
    host.fetched.length = 0
    host.resolved.length = 0
    await vi.advanceTimersByTimeAsync(ms)
    return { sent: [...host.fetched], keys: [...host.resolved] }
  }
  return { host, later }
}

it('两个账号都接好了，只用别的模型：六小时里插件自己不发请求，也不读 Key', async () => {
  const { host, later } = await boot()
  try {
    const native = await host.ctx.llm.prepareCall({ provider: 'opencode-go', model: GO_MODEL, maxTokens: 64 })
    for await (const chunk of native.stream({ ...native.config, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) void chunk
    expect(host.fetched).toEqual([GO_CHAT])
    expect(await later(6 * HOUR)).toEqual({ sent: [], keys: [] })
  } finally { await host.close() }
})

it('看一眼面板会查余量；关掉以后六小时不再查', async () => {
  const { host, later } = await boot()
  try {
    await host.create('sec-idle')
    const service = host.ctx.get('smartFlashSubscriptions')!
    host.fetched.length = 0
    service.view('sec-idle')
    await vi.advanceTimersByTimeAsync(5_000)
    const looked = [...new Set(host.fetched)].sort()
    expect(looked).toEqual([
      'GET https://ollama.com/api/balance',
      'GET https://opencode.ai/inference/go/v1/models',
      'GET https://opencode.ai/inference/go/v1/usage',
    ])
    expect(await later(6 * HOUR)).toEqual({ sent: [], keys: [] })
  } finally { await host.close() }
})
