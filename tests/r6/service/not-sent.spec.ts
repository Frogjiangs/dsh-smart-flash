/** 消息没发出去时，用户在对话里看到的整句：中文先说发生了什么、该做什么，只说一遍；
 * 「服务商原文」里只有服务商真说过的话，恢复时间最多出现一次。真实插件入口，本机假服务商（not-sent-rig.ts）。 */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it } from 'vitest'
import { KEY, answer as a, rig, type Line, type RigOptions, type Upstream } from './not-sent-rig.ts'

let open: { close(): Promise<void> } | undefined
afterEach(async () => { await open?.close(); open = undefined })
type Told = Awaited<ReturnType<ReturnType<Awaited<ReturnType<typeof rig>>['ask']>['done']>>
const textOf = (r: Told): string => (r.end as { error?: { message: string } } | undefined)?.error?.message ?? ''
const codeOf = (r: Told): string | undefined => (r.end as { error?: { code: string } } | undefined)?.error?.code

/** DSH 给哪些报错配「继续生成」：读它自己的名单。 */
const CONTINUES = [...readFileSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-api-session-controller/src/continuation.ts'), 'utf8')
  .match(/CONTINUABLE_FAILURES[^[]*\[([^\]]*)\]/)![1]!.matchAll(/'(\w+)'/g)].map(m => m[1]!)
const QUOTE = '服务商原文：'
/** 每一句都要守的：先中文，最多两句，服务商的话只在最后，时间只说一次，没有内部词。 */
function plain(text: string): void {
  const [ours, ...quoted] = text.split(QUOTE)
  expect(quoted.length, text).toBeLessThanOrEqual(1)
  expect(ours, text).toMatch(/^(?:[\p{Script=Han}\d]|DeepSeek 官方)/u)
  expect(ours!.split('。').filter(Boolean).length, `最多两句：${text}`).toBeLessThanOrEqual(2)
  expect(ours, text).toMatch(/。$/)
  expect(text.match(/\d{2}:\d{2} 恢复/g)?.length ?? 0, text).toBeLessThanOrEqual(1)
  expect(quoted.join(''), `我们自己的话混进了原文：${text}`).not.toMatch(/\p{Script=Han}/u)
  // 除了名字和按钮，前半句里没有英文、也没有内部词。
  expect(ours!.replace(/DSH|API 密钥|DeepSeek|OpenCode Go|Ollama Cloud|\/compact/g, ''), text).not.toMatch(/[A-Za-z]{2,}/)
  expect(ours, text).not.toMatch(/上游|宿主|路由|席位|额度组|都在歇|掐断/)
}

const RATE = '这条线路限流中，多半是请求太频繁'
const FAULT = '这条线路暂时出了故障'
const NET = `连不上服务商，可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。`
const RESUME = '输入框上方有「待继续的目标」时，点目标条右侧的 ▶（恢复目标），否则请稍后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。'
const REFUSED = '请求有误，服务商没接受。请改一改内容再发，还是不行就新开一个对话。'
const LONG = '内容太长，超过了模型一次能读的长度。刚发的这条太长，就新开一个对话分几次发；整个对话太长，就发送 /compact 压缩。'
const PAY = '这条线路余额不足或没付款，已暂停。请到服务商那里充值或付款，再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。'
const S300 = { 'retry-after': '300' }

const CASES: [name: string, up: Upstream | Partial<Record<Line, Upstream>>, said: string | RegExp, options?: RigOptions][] = [
  ['断网', 'offline', NET],
  ['域名解析失败', 'dns', NET],
  ['连接被拒绝', 'refused', NET],
  ['连接超时', 'blocked', NET],
  ['连接被重置', a.reset, NET],
  ['所有线路都没有回音', 'dead', '所有线路都没有回应，可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。'],
  ['一直没出字', a.silent, `这条线路连接后 45 秒没有开始回答，已经断开。请稍后再发。`],
  ['400 普通', a.status(400, 'Invalid value for temperature'), `${REFUSED}${QUOTE}400: Invalid value for temperature`],
  ['400 内容超长', a.status(400, "This model's maximum context length is 131072 tokens.", {}, { code: 'context_length_exceeded' }), new RegExp(`^${LONG}${QUOTE}400: `)],
  ['413 内容太大', a.status(413, 'Payload too large'), `${LONG}${QUOTE}413: Payload too large`],
  ['400 余额不足', a.status(400, 'Insufficient balance'), `${PAY}${QUOTE}400: Insufficient balance`],
  ['401', a.status(401, `Invalid API key ${KEY}`), `这条线路的密钥无效，已暂停。请到 DSH「设置 → 模型」核对密钥，改好后再发一次。${QUOTE}401: Invalid API key ***`],
  ['402', a.status(402, 'Payment required'), `${PAY}${QUOTE}402: Payment required`],
  ['403', a.status(403, 'Subscription required'), `这条线路没权限，已暂停。请确认这个账号开通了订阅，再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。${QUOTE}403: Subscription required`],
  ['404', a.status(404, 'model not found'), `这条线路找不到模型，已暂停。请到 DSH「设置 → 模型」核对模型名，改好后再发一次。${QUOTE}404: model not found`],
  ['429 频繁，说了等多久', a.status(429, 'Too many requests', S300), `${RATE}，最早 14:05 恢复。请到时再发。${QUOTE}429: Too many requests`],
  ['429 频繁，没说等多久', a.status(429, 'Too many requests'), new RegExp(`^${RATE}，最早 14:0\\d 恢复。请到时再发。${QUOTE}429: `)],
  ['429 额度', a.status(429, 'Weekly limit reached'), `这条线路的额度用完了，不知几点恢复。请稍后再发。${QUOTE}429: Weekly limit reached`],
  ['429 没说原因：没有原文就不写那一段', a.raw(429, '', 'text/plain'), new RegExp(`^${RATE}，最早 14:0\\d 恢复。请到时再发。$`)],
  ['500', a.status(500, 'boom'), new RegExp(`^${FAULT}，最早 14:0\\d 恢复。请到时再发。${QUOTE}500: `)],
  ['502', a.raw(502, 'Bad Gateway', 'text/plain'), new RegExp(`^${FAULT}，最早 14:0\\d 恢复。请到时再发。${QUOTE}502 Bad Gateway$`)],
  ['503', a.status(503, 'overloaded', S300), `${FAULT}，最早 14:05 恢复。请到时再发。${QUOTE}503: overloaded`],
  ['504', a.raw(504, 'Gateway Timeout', 'text/plain'), new RegExp(`^${FAULT}，最早 14:0\\d 恢复。请到时再发。${QUOTE}504 Gateway Timeout$`)],
  ['空回答', a.empty, `这条线路没有给出回答就结束了。请稍后再发。`],
  ['流到一半断掉', a.half, `回答到一半断开了，自动重来 2 次还是断开。${RESUME}`],
  ['流到一半，服务商报错', a.halfError('upstream overloaded'), `回答到一半断开了，自动重来 2 次还是断开。${RESUME}${QUOTE}upstream overloaded`],
  ['流到一半没动静', a.stall, `回答到一半断开了（90 秒没有新内容），自动重来 2 次还是断开。${RESUME}`],
  ['两条线路：都连不上', 'offline', NET, { lines: ['go', 'ollama'] }],
  ['两条线路：一条连不上，一条 429', { go: a.reset, ollama: a.status(429, 'Too many requests', S300) },
    new RegExp(`^2 条线路都暂时用不了（线路故障、限流中），最早 14:0\\d 恢复。请到时再发。$`), { lines: ['go', 'ollama'] }],
  ['两条线路：503 和 429', { go: a.status(429, 'Too many requests', S300), ollama: a.status(503, 'overloaded', S300) },
    `2 条线路都暂时用不了（限流中、线路故障），最早 14:05 恢复。请到时再发。${QUOTE}503: overloaded`, { lines: ['go', 'ollama'] }],
  ['两条线路：401 和 403', { go: a.status(401, 'bad key'), ollama: a.status(403, 'no plan') },
    `2 条线路都暂时用不了（密钥无效、没权限）。请到 DSH「设置 → 模型」核对密钥，改好后再发一次；请确认这个账号开通了订阅，再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。${QUOTE}403: no plan`, { lines: ['go', 'ollama'] }],
  ['两条线路：401 和 429', { go: a.status(429, 'Too many requests', S300), ollama: a.status(401, 'bad key') },
    `这条线路的密钥无效，已暂停；另外 1 条线路暂时用不了（限流中），最早 14:05 恢复。请到 DSH「设置 → 模型」核对密钥，改好后再发一次。${QUOTE}401: bad key`, { lines: ['go', 'ollama'] }],
  ['官方余额开着：官方断在半路，订阅接不了', { go: a.status(429, 'Too many requests', S300), official: a.half },
    '这一步已经用过官方余额，不会自动再用；订阅线路暂时用不了（限流中），最早 14:05 恢复。点右下角的 ▶（继续生成）可能再扣费；不想扣费，就先关掉官方余额。', { lines: ['go', 'official'] }],
  ['官方余额开着：订阅断了两次，第三次断在官方', a.half,
    '这一步已经用过官方余额，不会自动再用；回答到一半断开了，自动重来 2 次还是断开。点右下角的 ▶（继续生成）可能再扣费；不想扣费，就先关掉官方余额。', { lines: ['go', 'ollama', 'official'] }],
  ['官方余额开着：先断在官方，订阅接过去又断了两次', { go: (res, c) => (c.index < 1 ? a.status(429, 'Too many requests', { 'retry-after': '1' }) : a.half)(res, c), official: a.half },
    '这一步已经用过官方余额，不会自动再用；订阅线路：回答到一半断开了，自动重来 2 次还是断开。点右下角的 ▶（继续生成）可能再扣费；不想扣费，就先关掉官方余额。', { lines: ['go', 'official'] }],
  ['官方余额开着：官方余额不足', { go: a.status(429, 'Too many requests', S300), official: a.status(402, 'Insufficient Balance') },
    `官方余额不足，已自动关闭；另外 1 条线路暂时用不了（限流中），最早 14:05 恢复。请等订阅能用了再发，或充值后重新打开官方余额。${QUOTE}402: Insufficient Balance`, { lines: ['go', 'official'] }],
]

describe('一条消息没发出去，对话里的整句', () => {
  it.each(CASES)('%s', async (_name, up, said, options) => {
    const t = open = await rig(up, options)
    const r = await t.ask().done()
    const text = textOf(r)
    if (typeof said === 'string') expect(text).toBe(said)
    else expect(text).toMatch(said)
    plain(text)
    for (const { message } of r.retries) plain(message)
    expect(text).not.toContain(KEY)
    // 错误码要允许「继续生成」。目标暂停或有消息排队时，DSH 可以不显示这个按钮。
    if (text.includes('（继续生成）')) expect(CONTINUES).toContain(codeOf(r))
  }, 60_000)

  it('断开后自动重来：说会自己重来，不说一定换线路', async () => {
    const t = open = await rig(a.half)
    const r = await t.ask().done()
    expect(r.retries.map(x => x.message)).toEqual(Array(2).fill('回答到一半断开了。会自动重来这一步，不用重发。'))
    expect(r.calls).toEqual(['go', 'go', 'go'])
  }, 60_000)

  it('额度用完、读得到几点恢复：时间只说一次；再发也一样说', async () => {
    let out = false
    const t = open = await rig((res, c) => { out = true; return a.status(429, 'Weekly limit reached')(res, c) },
      { goSpent: () => out ? { until: new Date(2026, 11, 23, 9).getTime() } : undefined })
    const said = `这条线路的额度用完了，约 12月23日 09:00 恢复。请到时再发。`
    expect(textOf(await t.ask().done())).toBe(`${said}${QUOTE}429: Weekly limit reached`)
    expect(textOf(await t.ask().done())).toBe(said)
  }, 60_000)

  it('429 只说太频繁，用量读数说额度用完：听读数的，不说成两种原因', async () => {
    let out = false
    const t = open = await rig((res, c) => { out = true; return a.status(429, 'Too many requests')(res, c) },
      { goSpent: () => out ? { until: new Date(2026, 11, 23, 9).getTime() } : undefined })
    expect(textOf(await t.ask().done())).toBe(`这条线路的额度用完了，约 12月23日 09:00 恢复。请到时再发。${QUOTE}429: Too many requests`)
  }, 60_000)

  it('全部线路都要等很久：不等，直接说几点恢复', async () => {
    const hour = { 'retry-after': '3600' }
    const t = open = await rig({ go: a.status(429, 'Too many requests', hour), ollama: a.status(503, 'overloaded', hour) }, { lines: ['go', 'ollama'] })
    await t.ask().done()
    expect(textOf(await t.ask().done())).toBe(`2 条线路都暂时用不了（限流中、线路故障），最早 15:00 恢复。请到时再发。`)
  }, 60_000)

  it('等位超时：说等了多久、为什么没轮到', async () => {
    const t = open = await rig(a.flowing, { limit: 1 })
    const other = await t.create('other')
    const held = t.ask(other)
    const done = held.done()
    await t.pass(3_000)
    const mine = await t.ask().done()
    held.stop()
    await done
    expect(textOf(mine)).toBe(`等了 120 秒，这条线路满了，这条消息没发出去。请稍后再发。`)
    expect(mine.calls).toEqual(['go'])
  }, 60_000)

  it.each([true, false])('等自己的账号等满两分钟（官方余额开着 %s）：开着就走官方答完，关着就说清楚、不提官方', async on => {
    const t = open = await rig(a.ok, { limit: 1, lines: on ? ['go', 'official'] : ['go'] })
    await t.ask().done()
    t.set({ go: a.flowing })
    const other = await t.create('other')
    // 另一个对话占住 Go；我的对话上一次就在 Go 上，先等它。
    await t.rpc('other', { kind: 'pick', value: 'go' })
    const held = t.ask(other)
    const done = held.done()
    await t.pass(3_000)
    const mine = await t.ask().done()
    held.stop()
    await done
    if (on) expect([mine.end?.kind, mine.calls]).toEqual(['completed', ['go', 'go', 'official']])
    else {
      expect(textOf(mine)).toBe('等了 120 秒，这条线路满了，这条消息没发出去。请稍后再发。')
      expect(mine.calls).toEqual(['go', 'go'])
    }
  }, 60_000)

  it('线路的 Key 被删掉了：说去哪里补', async () => {
    const t = open = await rig(a.ok)
    t.host.changeCredential('A10_FIXTURE_GO')
    expect(textOf(await t.ask().done())).toBe('这条线路的密钥没填或格式不对。请到 DSH「设置 → 模型」核对密钥，改好后再发一次。')
  }, 60_000)

  it('Key 失效后再发、没有打开任何线路：都说去哪里弄好', async () => {
    const t = open = await rig(a.status(401, 'bad key'))
    await t.ask().done()
    expect(textOf(await t.ask().done()), '真的又去试了一次，说的和第一次一样').toBe(`这条线路的密钥无效，已暂停。请到 DSH「设置 → 模型」核对密钥，改好后再发一次。${QUOTE}401: bad key`)
    expect(t.calls.length).toBe(2)
    await t.close()
    const none = open = await rig(a.ok, { lines: [] })
    expect(textOf(await none.ask().done())).toBe('没有开着的订阅账号。请点输入栏的闪电，到「管理线路和账号」打开一个。')
  }, 60_000)

  it('欠费的线路再发：不编一个恢复时间', async () => {
    const t = open = await rig(a.status(402, 'Payment required'))
    await t.ask().done()
    expect(textOf(await t.ask().done())).toBe(`这条线路暂时用不了（余额不足）。请到服务商那里充值或付款，再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。`)
  }, 60_000)

  it('手动停止：不算没发出去，没有报错', async () => {
    const t = open = await rig(a.stall)
    const mine = t.ask()
    const done = mine.done()
    setTimeout(() => mine.stop(), 3_000)
    const r = await done
    expect(r.end?.kind).toBe('aborted')
    expect(textOf(r)).toBe('')
    expect(codeOf(r)).toBeUndefined()
  }, 60_000)
})
