/** An explicit overflow is feedback for a later message. Never retry the failed send here. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { targetOf } from '../lite-router.ts'
import { MemoryStore, plan, signal, useClock } from '../routing/harness.ts'
import { followup, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply } from '../service/host-fixture.ts'

const sunday = Date.UTC(2026, 11, 27, 12)
describe('超窗后再发一条消息', () => {
  let host: Awaited<ReturnType<typeof hostFixture>> | undefined
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: sunday, shouldAdvanceTime: true }) })
  afterEach(async () => { await host?.close(); host = undefined; vi.useRealTimers() })

  it.each(['auto', 'ollama'] as const)('原请求只发一次，下一条按 %s 选择', async pick => {
    let reject = false
    host = await hostFixture(call => {
      if (!reject) return textReply(call.body.model)
      reject = false
      return Response.json({ error: { code: 'context_length_exceeded', message: "This model's maximum context length is 128000 tokens." } }, { status: 400 })
    }, {
      providers: { 'opencode-go': { apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] } } as never,
    })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const agent = await host.create('long')
    const router = host.ctx.get('smartFlashSubscriptions')!, id = SessionId('long')
    router.pick(id, 'ollama')
    await followup(agent, 'hello')
    router.pick(id, 'auto')
    reject = true
    await followup(agent, 'one long chapter '.repeat(12_000))
    expect(host.requests.map(c => c.body.model)).toEqual([OLLAMA_MODEL, OLLAMA_MODEL])
    expect(router.view(id).receipts.at(-1)).toMatchObject({ state: 'refused', refusal: 'request' })
    router.pick(id, pick)
    await followup(agent, 'Can you still read it?')
    expect(host.requests.map(c => c.body.model)).toEqual([OLLAMA_MODEL, OLLAMA_MODEL, pick === 'auto' ? GO_MODEL : OLLAMA_MODEL])
    expect(router.view(id).receipts.at(-1)?.routeReason).toBe(pick === 'auto' ? 'context' : 'manual')
  })
})

type Options = NonNullable<Parameters<Lines['acquire']>[4]>
type Result = Parameters<Awaited<ReturnType<Lines['acquire']>>['finish']>[0]
const done: Result = { state: 'ok' }
const overflow: Result = { state: 'refused', reason: 'request', contextOverflow: true }

describe('只对同一会话同一账号的超窗记录生效', () => {
  let lines: Lines
  beforeEach(() => { useClock(); vi.setSystemTime(sunday) })
  afterEach(() => { lines?.dispose(); vi.useRealTimers() })

  async function start(failure: Result = overflow, opts: Options = {}) {
    const groups = ['ollama', 'go'].map(route => ({ id: route + '-g', route, limit: 1 }))
    const store = new MemoryStore(plan(groups, groups.map(g => ({ id: g.route + '-1', group: g.id, route: g.route, limit: 1 }))))
    const size = { small: 256_000, big: 1_000_000 }
    lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, contextWindow: ep => ep.route === 'go' ? size.big : size.small })
    lines.trackBindings(eps => eps.map(ep => ({ id: ep.id, provider: ep.route, route: ep.route, ref: 'REF_' + ep.route })))
    const lease = (stepKey: string, more: Options = {}, session = 'a', purpose?: string) =>
      lines.acquire(session, signal(), undefined, purpose, { primary: true, estimatedInputTokens: 125_000, until: Date.now(), noQuotaWait: true, stepKey, ...more })
    const send = async (key: string, more: Options = {}, result = done, session = 'a', purpose?: string) => {
      const seat = await lease(key, more, session, purpose)
      expect(seat.admit()).toBe(true)
      seat.finish(result)
      return seat.route
    }
    lines.pick('a', 'ollama')
    expect(await send('warm', { estimatedInputTokens: 100 })).toBe('ollama')
    lines.pick('a', 'auto')
    expect(await send('long', opts, failure)).toBe('ollama')
    return { size, send, lease }
  }

  it('摘要由原账号处理。下一条发给能装下的大账号，后续稳定使用它', async () => {
    const { send } = await start()
    expect(await send('summary', { estimatedInputTokens: 100 }, done, 'a', 'compaction')).toBe('ollama')
    expect(await send('next')).toBe('go')
    expect(lines.view('a').receipts.at(-1)?.routeReason).toBe('context')
    expect(await send('later')).toBe('go')
  })
  it('已经收到输出和用量时，保留原账并排除仍装不下实际输入的中等窗口', async () => {
    const { size, send } = await start({ ...overflow, usage: { inputTokens: 220_000, cacheReadTokens: 80_000, outputTokens: 14, totalTokens: 300_014 } })
    expect(lines.view('a').receipts.at(-1)).toMatchObject({ input: 300_000, output: 14 })
    size.big = 290_000
    expect(await send('next', {}, { state: 'cancelled' })).toBe('ollama')
    size.big = 1_000_000
    expect(await send('again', { estimatedInputTokens: 127_000 })).toBe('go')
  })
  it('已知上一轮的输入比估计大，还须给回答留够空间', async () => {
    const { size, send } = await start({ ...overflow, usage: { inputTokens: 300_000, outputTokens: 2 } })
    size.big = 300_001
    const request = { minContextTokens: 141_000, estimatedInputTokens: 125_000 }
    expect(await send('tiny', request, { state: 'cancelled' })).toBe('ollama')
    size.big = 316_000
    expect(await send('fits', request)).toBe('go')
  })
  it('原账号的模型窗口扩大后，不套用原窗口的结论', async () => {
    const { size, send } = await start()
    size.small = 512_000
    expect(await send('next')).toBe('ollama')
  })
  it('压缩后总输入变短，成功后旧提示失效', async () => {
    const { send } = await start()
    expect(await send('new', { estimatedInputTokens: 124_999 })).toBe('ollama')
    expect(await send('longer')).toBe('ollama')
  })
  it.each([
    ['同一步', { stepKey: 'long' }], ['没有步骤标识', { stepKey: '' }], ['改选另一个模型', { model: 'another' }],
    ['子任务', { background: true }], ['自动续步', { unattended: true }], ['回退中', { avoidRoutes: ['go'] }],
    ['排除了接手账号', { excludeEndpoints: ['go-1'] }], ['不再是主对话', { primary: false }],
    ['大窗口不够放当前输入和回答', { roomyContext: { text: 1_010_000, pictures: 0 } }],
  ] as const)('%s 时沿用原逻辑', async (_, options) => {
    const { send } = await start()
    expect(await send('new', options)).toBe('ollama')
  })
  it.each([0, 128_000, 256_000])('另一家窗口为 %i，留在原账号', async n => {
    const { size, send } = await start()
    size.big = n
    expect(await send('new')).toBe('ollama')
  })
  it('有更大窗口但没空位，不额外排队', async () => {
    const { lease, send } = await start()
    lines.pick('other', 'go')
    const other = await lease('busy', {}, 'other')
    expect(other.admit()).toBe(true)
    expect(await send('next')).toBe('ollama')
    other.finish(done)
  })
  it('普通请求错误不触发迁移', async () => {
    const { send } = await start({ state: 'refused', reason: 'request' })
    expect(await send('new')).toBe('ollama')
  })
  it('账号换了密钥，旧超窗不影响新绑定', async () => {
    const { send } = await start()
    lines.accountsChanged('REF_ollama')
    expect(await send('next')).toBe('ollama')
  })
  it('另一家换密钥不废弃本账号的超窗信息', async () => {
    const { send } = await start()
    lines.accountsChanged('REF_go')
    expect(await send('next')).toBe('go')
  })
  it('隔离同账号的其他会话', async () => {
    const { send } = await start()
    lines.pick('b', 'ollama')
    await send('warm', {}, done, 'b')
    lines.pick('b', 'auto')
    expect(await send('next', {}, done, 'b')).toBe('ollama')
    expect(await send('next')).toBe('go')
  })
})
