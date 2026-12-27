/** 第二席复核：同一件事在真的 DSH 主循环里走一遍。dsh-agent-loop、dsh-subagent（完成通知）、dsh-llm-pi-ai 和插件都是真的，
 * 只有网络是本地假的：官方答 503，Go 的额度三小时后恢复。假 Key，不联网。
 * 官方没接单，他那一轮一直占着等，子任务的通知只排队；官方一好，几秒里答完。 */
import { afterEach, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Flash from '../../../subscription/index.ts'
// DSH 决定给不给「继续生成」的那一份，原件。
import { continuationProjectionDefinition as BUTTON } from '../../../node_modules/@deepseek-ai/dsh-api-session-controller/lib/types/continuation.js'
import { DS_BASE_URL, officialPlan, seedPlan } from '../atk032/i/account-host.ts'
import { until as clockUntil } from '../clock.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const REF = 'TEST_ONLY_DS', KEY = 'TEST_ONLY_placeholder_ds_key_not_a_real_key'
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => { vi.useRealTimers(); for (const c of closers.splice(0)) await c().catch(() => {}); vi.unstubAllGlobals() })
const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms)

it.each([['官方一直 503', false], ['官方只在第一下 503，后来好了', true]] as const)('用户说一句，官方没成；三个后台子任务随后一个个做完：%s', async (name, recovers) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  const usage = () => Response.json({ usage: {
    rolling: { percent: 100, status: 'rate-limited', resetsAt: new Date(Date.now() + 3 * 3_600_000).toISOString() },
    weekly: { percent: 1, status: 'ok', resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
    monthly: { percent: 1, status: 'ok', resetsAt: new Date(Date.now() + 10 * 86_400_000).toISOString() },
  } })
  const h = await hostFixture(call => textReply(call.body.model), {
    providers: { deepseek: { apiKeyEnv: REF, api: 'openai-completions', baseURL: DS_BASE_URL, models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }] } } as never,
    credentials: { [REF]: KEY }, goUsage: usage,
  })
  closers.push(() => h.close())
  let official = 0, answered = 0
  const inner = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (req.method === 'POST' && req.url === DS_BASE_URL + '/chat/completions') {
      official++
      if (recovers && official > 1) { answered++; return textReply('deepseek-flash') }
      return Response.json({ error: { message: 'overloaded' } }, { status: 503 })
    }
    if (req.url === 'https://api.deepseek.com/user/balance') return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '100.00' }] })
    return inner(input, init)
  })
  const plan = officialPlan({ official: true })
  seedPlan(h.home, { ...plan, endpoints: plan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e) })
  await h.ctx.plugin(SubagentRuntime as never, {} as never)
  await h.ctx.plugin(Flash)
  const agent = await h.create('main') as any
  const flash = h.ctx.get('smartFlashSubscriptions')!
  for (let i = 0; i < 100 && flash.view('main').endpoints.find(e => e.route === 'go')?.status?.kind !== 'quota'; i++) await sleep(20)
  expect(flash.view('main').endpoints.find(e => e.route === 'go')?.status?.kind).toBe('quota')

  const subagents = (h.ctx as any).subagents, finish: (() => void)[] = []
  subagents.registerProvider({
    name: 'x-external', capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, inheritsParentContext: false,
    start: async () => {
      let done!: (v: unknown) => void
      const result = new Promise(r => { done = r })
      finish.push(() => done({ output: [{ type: 'text', text: 'done' }], stopReason: 'completed' }))
      return { id: SessionId(`run-${finish.length}`), result, dispose: async () => {} }
    },
  })
  for (let i = 0; i < 3; i++) await subagents.startActivation({
    provider: 'x-external', label: `job ${i}`, parent: agent, prompt: [{ type: 'text', text: 'work' }], signal: new AbortController().signal, delivery: 'parent',
  })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'summarise what they find' }] }))
  const settle = async (ms = 500) => {
    let idle = false
    const p = agent.whenIdle().then(() => { idle = true })
    await clockUntil(() => idle, ms)
    await sleep(50)
    if (idle) await p
  }
  // 官方出一次错歇两秒：好了的那种，这时他那句话已经答完。
  await settle(4_000)
  const first = { official, answered, status: agent.status }
  // 等它歇完、这一轮结束，下一个子任务才做完。
  for (const done of finish) { done(); await sleep(30); await settle(11_000) }

  const events: any[] = await agent.session.readEvents()
  const turns: string[] = []
  let opener = '', button: any = BUTTON.init()
  for (const e of events) {
    button = BUTTON.apply(button, e)
    if (e.type === 'turn/start') opener = ''
    if (e.type === 'user/message' && !opener) opener = e.data.source.kind
    if (e.type === 'turn/end') turns.push(`${opener}：${e.data.reason.kind}${e.data.reason.error ? ' ' + e.data.reason.error.code + ' ' + String(e.data.reason.error.message).slice(0, 150) : ''}　｜「继续生成」按钮：${BUTTON.wire.view(button) === null ? '没有' : '有'}`)
  }
  console.log(`[真主循环] ${name}。用户那一句以后：官方 ${first.official} 次，主对话 ${first.status}。三个子任务做完以后：官方 ${official} 次（答完、扣到钱的 ${answered} 次），主对话 ${agent.status}\n  ${turns.join('\n  ') || '（那一轮还没结束，在等）'}`)
  if (recovers) {
    expect(first, '他那句话：收到 2 次，扣 1 笔，几秒里答完').toEqual({ official: 2, answered: 1, status: 'idle' })
    // 之后每个子任务的通知各是新的一步，官方开着、订阅用完，照常各付一笔。
    expect([official, answered, turns.length]).toEqual([5, 4, 4])
    expect(turns.every(t => t.includes('completed'))).toBe(true)
  } else {
    expect([first.status, agent.status, turns, answered], '他那一轮一直占着等，通知只排队，一笔没扣').toEqual(['running', 'running', [], 0])
  }
}, 60_000)
