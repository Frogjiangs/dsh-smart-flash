/** 快装满的账号给回答留不下几个字时，先去旁边空着、装得下的订阅；不为此等，不为此付费，中文长对话不因此换账号。
 * 前三条走真实入口（DSH 对话循环 → 智能订阅 → DSH 的 pi-ai 适配器 → 截下的请求），后面的直接考 choose()。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import * as Flash from '../../../subscription/index.ts'
import { measureRequest } from '../../../subscription/request.ts'
import { followup, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply } from '../service/host-fixture.ts'

const fill = (piece: string, n: number) => piece.repeat(Math.ceil(n / piece.length)).slice(0, n)
const english = (n: number) => fill('The clerk wrote down every boat that came in before noon. ', n)
const chinese = (n: number) => fill('管理员把中午以前进港的船都记在本子上，然后去吃饭。', n)

describe('发出去的请求', () => {
  let host: Awaited<ReturnType<typeof hostFixture>> | undefined
  // 星期天：工作日的双倍时段会让老对话换账号，看不出是不是因为快装满。
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 27, 12), shouldAdvanceTime: true }) })
  afterEach(async () => { await host?.close(); host = undefined; vi.useRealTimers() })
  /** Ollama 窗口 12.8 万，Go 窗口 100 万、空着。第一句手选 Ollama，之后回到自动。`alone`：没有 Go。回答：去了哪家，还剩多少给回答。 */
  async function desk(alone = false) {
    host = await hostFixture(call => textReply(call.body.model, 'ok'), {
      providers: { 'opencode-go': { apiKeyEnv: alone ? 'NOT_SET' : 'A10_FIXTURE_GO', models: [{ id: GO_MODEL, contextWindow: 1_000_000, maxTokens: 65_536 }] } } as never,
    })
    await host.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } } as never)
    const agent = await host.create('chat')
    await host.ctx.typertGateway.invoke({ peer: host.ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId: 'chat', command: { kind: 'refresh' } } } as never)
    const pick = (route: string) => host!.ctx.get('smartFlashSubscriptions')!.pick(SessionId('chat'), route as never)
    pick('ollama')
    return async (text: string): Promise<[string, number]> => {
      await followup(agent, text); pick('auto')
      const { model, max_tokens, max_completion_tokens } = host!.requests.at(-1)!.body as never as { model: string; max_tokens?: number; max_completion_tokens?: number }
      return [model, (max_tokens ?? max_completion_tokens)!]
    }
  }
  it('英文老对话：还剩 8,192 以上就留下；不到了，去装得下的那家', async () => {
    const say = await desk()
    await say(english(360_000))
    const [stays, room] = await say(english(24_000))
    expect([stays, room >= 8_192]).toEqual([OLLAMA_MODEL, true])
    expect(await say(english(50_000))).toEqual([GO_MODEL, 16_000])
    const actual = host!.ctx.get('smartFlashSubscriptions')!.view(SessionId('chat')).receipts
    expect(actual.filter(x => !x.auxiliary).at(-1)?.routeReason).toBe('context')
  })
  it('中文老对话：DSH 数得少，一直到我们自己的上限都留在原账号', async () => {
    const say = await desk()
    for (const more of [100_000, 26_000, 12_000]) expect(await say(chinese(more))).toEqual([OLLAMA_MODEL, 16_000])
  })
  it('只有这一个账号：照发。实际输出上限和适配器估算一致', async () => {
    const say = await desk(true), sent = await say(english(420_000)), { messages, tools, system } = host!.prepared.at(-1)!
    expect(sent).toEqual([OLLAMA_MODEL, 128_000 - measureRequest(messages, tools, system, 0).roomyContext.text])
  })
})

describe('选哪个账号', () => {
  const NOW = Date.UTC(2026, 11, 27, 12), LATER = NOW + 3_600_000, RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 120_000 }
  const line = (id: string, more: Partial<LineNow> = {}): LineNow => ({ id, route: id, group: id, groupAt: 0, paid: false, on: true, at: { provider: id, model: 'flash' },
    busy: 0, limit: 2, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000, ...more })
  const small = (more: Partial<LineNow> = {}) => line('small', { window: 128_000, ...more }), big = (more: Partial<LineNow> = {}) => line('big', more), official = line('official', { paid: true })
  const goes = (lines: LineNow[], more: Partial<Ask> = {}) => {
    const d = choose({ rank: 0, aux: false, primary: true, compare: false, pay: 'auto', image: false, reads: false, exclude: new Set(), avoid: new Set(), pick: 'auto', since: NOW, asked: NOW,
      limit: { seat: LATER, quota: LATER, undated: false }, account: { id: 'small', provider: 'small', model: 'flash' }, roomyContext: { text: 130_000, pictures: 0 }, ...more }, lines, RULE, NOW)
    return d.kind === 'take' ? d.line.id : d.kind
  }
  it('装得下的订阅空着才让；它满了、刚失败、退回过这么长的，都留在原账号，不等也不付费', () => {
    expect(goes([small(), big(), official])).toBe('big')
    expect(goes([small(), big({ busy: 2 }), official])).toBe('small')
    expect(goes([small(), big({ strikes: 2 }), official])).toBe('small')
    expect(goes([small(), big(), official], { avoid: new Set(['big']) })).toBe('small')
    expect(goes([small(), big(), official], { declinedRoute: 'big' })).toBe('small')
    expect(goes([small(), official])).toBe('small')
  })
  it.each([
    ['刚连续失败', { strikes: 2 }, {}],
    ['已拒绝这种长度', {}, { declinedRoute: 'unfit' }],
    ['从未读到窗口', { window: 0 }, {}],
    ['要求带图', {}, { image: true }],
  ] as const)('让出小窗口时，不交给排在前面但%s的账号', (_case, bad, ask) => {
    const rows = [small({ sees: true }), line('unfit', bad), big({ sees: true, busy: 1 }), official]
    expect(goes(rows, ask)).toBe('big')
    expect(goes(rows, { ...ask, pick: 'small' })).toBe('small')
  })
  it('不用空闲大窗口挤掉原来窗口未知的账号，也不为此切换普通短对话', () => {
    const list = [small({ window: 0 }), line('tiny', { window: 128_000 }), big(), official]
    expect(goes(list)).toBe('small')
    expect(goes([small(), big(), official], { roomyContext: undefined })).toBe('small')
  })
  it('手动选的、窗口没读到的，都不动', () => {
    expect(goes([small(), big()], { pick: 'small' })).toBe('small')
    expect(goes([small({ window: 0 }), big()])).toBe('small')
    expect(goes([small(), big({ window: 0 })])).toBe('small')
  })
  it('大窗口因为用尽、冷却或凭据问题而不可用时不等、不挤入官方', () => {
    for (const more of [{ spent: { back: LATER, look: LATER } }, { restUntil: LATER }, { paused: 'auth' as const }, { on:false }]) {
      expect(goes([small(), big(more), official])).toBe('small')
    }
  })
  it('计入系统提示、工具定义、思考与工具参数，保留不发送图片时的数字', () => {
    const tools = [{ name: 'run', description:'execute', parameters:{ type:'object' } }]
    const content = [{ type:'reasoning', text:'先读取日志' }, { type:'tool-call', name:'run', arguments:'{"path":"notes.txt"}' }]
    const image = { type:'image' }, system = '欢迎回来'
    const count = (n:number) => Math.ceil(n/3.5)
    const budget = measureRequest([{content:[...content,image]}] as never,tools as never,system,512)
    const text = 4_096 + 512 + count(system.length) + count(JSON.stringify(tools).length) + count('先读取日志run{"path":"notes.txt"}'.length)
    expect(budget.roomyContext).toEqual({text,pictures:count(5_000)})
    expect(measureRequest([{content}] as never,tools as never,system,512).inputTokens).toBe(budget.inputTokens-24)
  })
  it('图片只算在收图片的账号上', () => {
    const roomyContext = { text: 120_000, pictures: 11_432 }
    expect(goes([small({ sees: true }), big()], { roomyContext })).toBe('big')
    expect(goes([small(), big()], { roomyContext })).toBe('small')
  })
})
