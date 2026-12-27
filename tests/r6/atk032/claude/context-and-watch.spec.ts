/** atk032 · Claude 席 · 归属：用户自己的 DeepSeek 账号请求恰好在 Smart Flash 官方请求的异步上下文里发起（O1 打的是另一条上下文）；
 * 以及账号状态订阅断掉之后还能不能跟上登录、登出。 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createAccountLine } from '../../../../subscription/account-line.ts'
import { closeOpenHosts, makeAccountHost, messagesText, settle, waitFor } from './harness.ts'

afterEach(closeOpenHosts)

describe('用户自己的账号请求，从 Smart Flash 官方请求的上下文里冒出来（翻译插件、别的插件监听到模型流就发）', () => {
  it.each([['不带会话（翻译插件）', undefined], ['带同一个会话 id', 'owner-main']] as const)('%s：原样发出、答完；Smart Flash 那笔也照常，不判漏闸', async (_n, sid) => {
    const h = await makeAccountHost({ messagesReply: c => messagesText(c.body['model'] === 'deepseek-chat' ? 'USER-OWN' : 'SF') })
    await h.waitAccount()
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    await h.invoke({ kind: 'pick', value: 'deepseek-api' })
    let own: Promise<string> | undefined
    h.host.hooks.beforePhysical = () => {
      own ??= (async () => {
        const p = await h.host.ctx.llm.prepareCall({ provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'off' as never, maxTokens: 32 })
        let text = ''
        for await (const c of p.stream({
          ...p.config, ...(sid === undefined ? {} : { sessionId: SessionId(sid) }),
          messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'TEST_ONLY translate' }] })],
        })) { if (c.type === 'text-delta') text += c.text; if (c.type === 'finish') text += `|${c.reason.kind}` }
        return text
      })()
    }
    const sf = await h.send()
    const ownText = await own
    console.log('[claude][own-in-context]', JSON.stringify({ own: ownText, sf: (sf.last as never as { reason: unknown }).reason, messages: h.counters.messages }))
    expect(ownText).toBe('USER-OWN|stop')
    expect(sf.last).toMatchObject({ reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(2)
    h.host.hooks.beforePhysical = undefined
    await h.send()
    expect(h.counters.messages, '闸门没有被误关').toBe(3)
  })
})

describe('账号状态订阅', () => {
  class Account extends Service {
    static streams: ((signal: AbortSignal) => AsyncIterable<unknown>)[] = []
    constructor(ctx: Context) { super(ctx, 'deepseekAccount') }
    watchState(signal: AbortSignal) { return Account.streams.shift()!(signal) }
  }
  const stored = { type: 'snapshot', state: { status: 'credential-stored' } }
  const line = async () => {
    const ctx = new Context()
    ctx.provide('llm' as never, { listProviders: () => [{ id: 'deepseek-account' }] } as never)
    const account = createAccountLine(ctx, { gate: { arm() {}, armed: () => true, broken() {} }, enabled: () => true })
    return { ctx, account }
  }

  it('服务卸载后才到的旧「已登录」不算数：不就绪', async () => {
    let late!: () => void
    Account.streams = [async function* () { yield stored; await new Promise<void>(r => { late = r }); yield stored }]
    const { ctx, account } = await line()
    const fiber = await ctx.plugin(Account as never)
    await waitFor(() => account.ready() || undefined, 'ready')
    await fiber.dispose()
    expect(account.ready()).toBe(false)
    late()
    await settle()
    const ready = account.ready()
    await ctx.fiber.dispose()
    console.log('[claude][late-state]', ready)
    expect(ready).toBe(false)
  })

  it('状态流报一次错（例如凭据库当时读不出来）：之后重新登录，账号线要能恢复', async () => {
    let calls = 0
    const first = async function* () { calls++; yield stored; throw new Error('TEST_ONLY storage') }
    const next = async function* (signal: AbortSignal) { calls++; yield stored; await new Promise<void>(r => signal.addEventListener('abort', () => r(), { once: true })) }
    Account.streams = [first, next, next]
    const { ctx, account } = await line()
    await ctx.plugin(Account as never)
    await settle()
    await new Promise(r => setTimeout(r, 1500))
    const ready = account.ready()
    await ctx.fiber.dispose()
    console.log('[claude][watch-broke]', JSON.stringify({ ready, calls }))
    expect(ready).toBe(true)
  })
})
