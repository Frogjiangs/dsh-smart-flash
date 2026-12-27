// @vitest-environment jsdom
/** 同一个账号、同一刻，每处的状态词和颜色都一样：发消息时知道的情况，和等位那句话。 */
import { describe, expect, it } from 'vitest'
import { GO, HOUR, agree, boot, later, look, places, refuse, until, used, type Answer } from './account-status-places.tsx'

const forever = () => new Promise<Response>(() => {})

describe('发消息时知道的', () => {
  it('能用', async () => {
    const [p, around] = await look(await boot())
    agree('能用', p, '可用', 'ok')
    expect(around.管理页组头).toBe('1 个账号 · 全部可用')
  })

  it('在跑', async () => {
    const t = await boot({ go: forever })
    void t.say()
    await until(async () => (await t.send({ kind: 'read' })).endpoints.some(e => e.route === 'go' && e.inFlight === 1), '发出')
    agree('在跑', await places(t), '在跑', 'busy')
  })

  it('满了', async () => {
    const t = await boot({ go: forever, plan: p => ({ ...p, endpoints: p.endpoints.map(e => e.route === 'go' ? { ...e, limit: 1 } : e), groups: p.groups.map(g => g.route === 'go' ? { ...g, limit: 1 } : g) }) })
    void t.say()
    await until(async () => (await t.send({ kind: 'read' })).endpoints.some(e => e.route === 'go' && e.state === 'full'), '占满')
    const [p, around] = await look(t)
    agree('满了', p, '已满', 'busy')
    expect(p.主面板!.text).toBe('已满')
    // 0.6.0：条数写成紧跟在状态词后面的「在跑/上限」。
    expect(around.首页).toContain('已满1/1')
    // 满了要排队：组头和自动按钮也不把它算作可用。
    expect(around.管理页组头).toBe('1 个账号 · 在跑 1/1')
    expect(around.自动按钮).toBe('自动：2 个里 1 个可用')
  })

  it.each([['在跑', 2], ['已满', 1]] as const)('%s的时候读不到用量：照样说在干活，读不到只写在余量那一格', async (word, limit) => {
    const t = await boot({ go: forever, usage: () => refuse(500, 'boom'),
      plan: p => ({ ...p, endpoints: p.endpoints.map(e => e.route === 'go' ? { ...e, limit } : e), groups: p.groups.map(g => g.route === 'go' ? { ...g, limit } : g) }) })
    void t.say()
    await until(async () => (await t.send({ kind: 'read' })).endpoints.some(e => e.route === 'go' && e.inFlight === 1), '发出')
    const [p, around] = await look(t)
    agree(word + '，读不到用量', p, word, 'busy')
    expect(p.主面板!.text).toBe(word)
    expect(around.首页).toContain(`${word}1/${limit}`)
    expect(p.主面板余量!.text).toBe('余量待更新')
    expect(p.管理页!.text).toContain('余量待更新')
  })

  it.each([
    ['限流，说了多久', () => refuse(429, 'rate limit exceeded', { 'retry-after': '1800' }), '限流中', 'warn'],
    ['限流，没说多久', () => refuse(429, 'rate limit exceeded'), '限流中', 'warn'],
    ['服务故障', () => refuse(503, 'Service unavailable', { 'retry-after': '1800' }), '线路故障', 'warn'],
    ['发送时说额度用完', () => refuse(429, 'Weekly limit reached', { 'retry-after': '1800' }), '额度用完', 'warn'],
    ['401', () => refuse(401, 'invalid api key'), '密钥无效', 'bad'],
    ['402', () => refuse(402, 'Insufficient balance'), '余额不足', 'bad'],
    ['403', () => refuse(403, 'forbidden'), '没权限', 'bad'],
    ['404', () => refuse(404, 'model not found'), '找不到模型', 'bad'],
  ] as const)('%s', async (name, answer, word, tone) => {
    const t = await boot({ go: () => answer() })
    await t.say()
    agree(name, await places(t), word, tone)
  })

  it('只有一条订阅、发送时说没钱：说清充完值要点刷新用量', async () => {
    const t = await boot({ go: () => refuse(402, 'Insufficient balance'), providers: { 'ollama-cloud': undefined } })
    await t.say()
    const [p, around] = await look(t)
    agree('唯一的订阅没钱', p, '余额不足', 'bad')
    expect(around.提示框).toContain('刷新用量')
  })

  const spentUntil = (back: string) => { const far = new Date(Date.now() + 90 * HOUR).toISOString(); return Response.json({ usage: {
    rolling: { percent: 100, status: 'rate-limited', resetsAt: back }, weekly: { percent: 10, status: 'ok', resetsAt: far }, monthly: { percent: 10, status: 'ok', resetsAt: far } } }) }
  it('过了重置时刻、还没重读：写待刷新，这时真的发得出去', async () => {
    const back = new Date(Date.now() + HOUR).toISOString()
    let reset = false
    const t = await boot({ usage: () => reset ? used(10) : spentUntil(back) })
    expect((await t.send({ kind: 'read' })).endpoints.find(e => e.route === 'go')!.status!.kind).toBe('quota')
    reset = true
    later(HOUR + 1_000)
    agree('过了重置时刻', await places(t), '待更新', 'mute')
    await t.say()
    expect(t.host.requests.at(-1)!.url.startsWith(GO)).toBe(true)
  })
  it('过了重置时刻、重读后服务商还说用完：写已用完，不写时刻', async () => {
    const back = new Date(Date.now() + HOUR).toISOString()
    const t = await boot({ usage: () => spentUntil(back) })
    later(HOUR + 1_000)
    await t.send({ kind: 'refresh' })
    const p = await places(t)
    agree('过了时刻仍用完', p, '额度用完', 'warn')
    expect(p.主面板!.text).toBe('额度用完')
  })

  it('限流时间到了，先重读一次用量才接活', async () => {
    let hold = false
    const t = await boot({ go: n => n === 0 ? refuse(429, 'rate limit exceeded', { 'retry-after': '1' }) : undefined, usage: () => hold ? forever() : used(10) })
    await t.say()
    hold = true
    await new Promise(r => setTimeout(r, 1_100))
    void t.say('again')
    await until(async () => t.host.requests.length >= 3, '第二条发出')
    agree('冷却后正在核对', await places(t), '限流中', 'warn')
  })

  it.each([
    ['限流', () => refuse(429, 'rate limit exceeded', { 'retry-after': '60' }), '限流中', /限流/],
    ['服务故障', () => refuse(503, 'Service unavailable', { 'retry-after': '60' }), '线路故障', /线路故障/],
  ] as const)('等位那句话：%s', async (name, answer: () => Answer, word, sentence) => {
    const t = await boot({ go: () => answer() })
    await t.send({ kind: 'pick', value: 'go' })
    void t.say()
    await until(async () => (await t.send({ kind: 'read' }) as { projection?: { waiting?: unknown } }).projection?.waiting !== undefined, '等位')
    const p = await places(t)
    agree('等位 · ' + name, p, word, 'warn')
    expect(p.等位?.text).toMatch(sentence)
  })

  it('发送时说额度用完、没说几点恢复：照实说读不到，哪里都不写我们自己猜的重试时刻', async () => {
    const t = await boot({ go: () => refuse(429, 'Weekly limit reached') })
    await t.send({ kind: 'pick', value: 'go' })
    void t.say()
    await until(async () => (await t.send({ kind: 'read' }) as { projection?: { waiting?: unknown } }).projection?.waiting !== undefined, '等位')
    const p = await places(t)
    agree('额度用完，没说几点恢复', p, '额度用完', 'warn', { note: '不知几点恢复' })
    for (const k of ['线路详情', '输入栏按钮'] as const) expect(p[k]!.text, k).toContain('不知几点恢复')
    expect(p.等位?.text).toMatch(/额度用完，不知几点恢复/)
    expect(JSON.stringify(p)).not.toMatch(/\d{1,2}:\d{2}/)
  })

  it('没说几点恢复，但你填过每月重置日：每处都写那一天', async () => {
    const t = await boot({ go: () => refuse(429, 'Weekly limit reached') })
    await t.send({ kind: 'setMonthlyResetDay', groupId: 'go-main', monthlyResetDay: 15 })
    await t.say()
    agree('填过每月重置日', await places(t), '额度用完', 'warn', { note: '每月15日重置' })
  })

  it('两条线路都用完，一条要等到下个月：当场说没发出去，写的日子和账号行一样', async () => {
    const t = await boot({ usage: () => used(20, 40, 100), balance: () => Response.json({ included: { balance_usd: 0, allowance_usd: 14 } }) })
    let said = ''
    t.host.ctx.on('session/event', (_session, ev) => {
      const e = ev as unknown as { type: string; data: { reason?: { error?: { message: string } } } }
      if (e.type === 'turn/end') said = e.data.reason?.error?.message ?? ''
    })
    await t.say()
    const p = await places(t)
    agree('本月用完', p, '额度用完', 'warn')
    expect(p.等位).toBeUndefined()
    const day = /\d+月\d+日 \d{2}:\d{2}/
    expect(said).toMatch(day)
    expect(p.管理页!.text.match(day)?.[0]).toBe(said.match(day)![0])
    expect(t.host.requests).toHaveLength(0)
  })
})
