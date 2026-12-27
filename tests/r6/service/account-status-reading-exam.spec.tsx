// @vitest-environment jsdom
/** 同一个账号、同一刻，每处的状态词和颜色都一样：从用量读数、设置和官方余额知道的情况。 */
import { describe, expect, it, vi } from 'vitest'
import { until as clockUntil } from '../clock.ts'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { GO_MODEL } from './host-fixture.ts'
import { GO, agree, boot, later, look, open, places, refuse, until, used, type Answer, type Rig, type World } from './account-status-places.tsx'
import { liveRoute } from '../../../../harness-bridge/src/live-service.ts'
import { makeAccountHost, officialPlan, seedPlan, type AccountHostOptions } from '../atk032/i/account-host.ts'
import { messagesError } from '../official-balance/messages-double.ts'

const GO2 = { apiKeyEnv: 'EXAM_GO_2', api: 'openai-completions', baseURL: GO, models: [{ id: GO_MODEL, contextWindow: 128_000, maxTokens: 65_536 }] }
const forever = () => new Promise<Response>(() => {})

describe('从用量读数和设置知道的', () => {
  it.each([
    ['5 小时用完', [100, 40, 40]], ['本周用完', [20, 100, 40]], ['本月用完', [20, 40, 100]],
  ] as const)('Go %s', async (name, [a, b, c]) => {
    const [p, around] = await look(await boot({ usage: () => used(a, b, c) }))
    agree('Go ' + name, p, '额度用完', 'warn')
    expect(around.读屏).toMatch(/额度用完/)
    expect(around.读屏).not.toContain('限流')
  })

  it.each([['用光', 0, undefined], ['剩不到 $1', 0.5, '剩不到 $1']] as const)('Ollama %s', async (name, usd, note) => {
    const t = await boot({ first: 'ollama', balance: () => Response.json({ included: { balance_usd: usd, allowance_usd: 14 } }) })
    agree('Ollama ' + name, await places(t, 'ollama'), '额度用完', 'warn', note ? { note } : {})
  })

  it('用量第一次就读不到', async () => {
    agree('用量第一次就读不到', await places(await boot({ usage: () => refuse(500, 'boom') })), '待更新', 'mute', { note: '没读到用量，会自动再查' })
  })
  it.each([['用量读到过，这次失败', 1], ['用量连着读不到', 3]] as const)('%s', async (name, times) => {
    const t = await boot({ usage: (_a, n) => n === 0 ? used(10) : refuse(500, 'boom') })
    for (let i = 0; i < times; i++) await t.send({ kind: 'refresh' })
    agree(name, await places(t), '待更新', 'mute', { note: '没读到用量，会自动再查' })
  })
  it.each([['用量页第一次就说密钥无效', 0], ['用量读到过，用量页后来说密钥无效', 1]] as const)('%s', async (name, good) => {
    const t = await boot({ usage: (_a, n) => n < good ? used(10) : refuse(401, 'invalid api key') })
    if (good) await t.send({ kind: 'refresh' })
    agree(name, await places(t), '密钥无效', 'bad')
  })
  it('用量页说密钥无效，消息却发得出去：不叫人去改一把好的密钥；发送真被拒才说', async () => {
    let bad = false
    const t = await boot({ usage: () => refuse(401, 'invalid api key'), go: () => bad ? refuse(401, 'invalid api key') : undefined })
    const kind = async () => (await t.send({ kind: 'read' })).endpoints.find(e => e.route === 'go')!.status!.kind
    expect(await kind(), '还没发过，先按用量页说的').toBe('key')
    await t.say()
    await t.send({ kind: 'refresh' })
    agree('发成功过', await places(t), '待更新', 'mute', { note: '没读到用量，会自动再查' })
    bad = true
    await t.say('again')
    expect(await kind(), '发送真的被拒').toBe('key')
  })
  it('读不到用量时，照样写着本会话继续用哪个账号', async () => {
    let down = false
    const t = await boot({ usage: () => down ? refuse(500, 'boom') : used(10) })
    await t.say()
    down = true
    await t.send({ kind: 'refresh' })
    const [p, around] = await look(t)
    agree('读不到用量，本会话用着它', p, '待更新', 'mute')
    expect(around.首页).toContain('本会话首选')
  })
  it('用量页 404 是用量页的事，不说模型名不对', async () => {
    agree('用量页 404', await places(await boot({ usage: () => refuse(404, 'not found') })), '待更新', 'mute', { note: '没读到用量，会自动再查' })
  })

  it('供应商在 DSH 里删了', async () => {
    const t = await boot({ plan: p => ({ ...p, endpoints: p.endpoints.map(e => e.route === 'go' ? { ...e, providerRef: 'opencode-go-9' } : e) }) })
    agree('供应商被删', await places(t), '已删除', 'bad', { note: '在 DSH 里删的' })
  })
  it('DSH 里的模型名填错：提示说模型名，不说没有这个供应商', async () => {
    const t = await boot({ providers: { 'opencode-go': { ...GO2, apiKeyEnv: 'A10_FIXTURE_GO', models: [{ id: 'other', contextWindow: 128_000, maxTokens: 65_536 }] } } })
    await t.send({ kind: 'pick', value: 'go' })
    const [p, around] = await look(t)
    agree('模型名填错', p, '找不到模型', 'bad')
    expect(around.提示框).toContain('找不到模型')
    expect(around.首页).not.toContain('没有这个供应商')
  })
  it('没接入', async () => {
    agree('没接入', await places(await boot({ providers: { 'opencode-go': undefined } })), '未接入', 'mute', { hidden: true })
  })
  it('停用', async () => {
    const t = await boot({ plan: p => ({ ...p, endpoints: p.endpoints.map(e => e.route === 'go' ? { ...e, enabled: false } : e) }) })
    agree('停用', await places(t), '已停用', 'mute', { hidden: true })
  })
})

describe('一个账号多把密钥', () => {
  const two = (p: EndpointPlan): EndpointPlan => ({ ...p, endpoints: p.endpoints.flatMap(e => e.route === 'go'
    ? [e, { ...e, id: 'go-2', label: '接入点 2', providerRef: 'opencode-go-2' }] : [e]) })
  const world = (usage: World['usage']): World => ({ plan: two, providers: { 'opencode-go-2': GO2 }, credentials: { EXAM_GO_2: 'exam-second' }, usage })
  it('一把好、一把密钥失效：账号能用，坏的那把说一句', async () => {
    const t = await boot(world(auth => auth.includes('exam-second') ? refuse(401, 'invalid api key') : used(10)))
    const [p, around] = await look(t)
    agree('两把密钥，一把失效', p, '可用', 'ok', { note: '1 个密钥无效' })
    expect(around.管理页组头).toBe('1 个账号 · 1 个密钥无效')
  })
  it('一把发送时被拒、另一把正在跑：在跑只说一次', async () => {
    const t = await boot({ ...world(() => used(10)), go: n => n === 0 ? refuse(401, 'invalid api key') : forever() })
    await t.send({ kind: 'pick', value: 'go' })
    void t.say()
    await until(async () => (await t.send({ kind: 'read' })).endpoints.some(e => e.id === 'go-2' && e.inFlight === 1), '换一把发出')
    const [p, around] = await look(t)
    agree('一把被拒一把在跑', p, '在跑', 'busy', { note: '1 个密钥无效' })
    expect(p.主面板!.text).toBe('在跑 · 1 个密钥无效')
    expect(around.首页).toMatch(/在跑 · 1 个密钥无效1\/\d/)
    expect(around.读屏).toContain('在跑 1 条请求；1 个密钥无效')
    expect(around.读屏.match(/在跑/g)).toHaveLength(1)
  })
  it('两把都不行，各有各的原因：说最快会好的那把', async () => {
    const t = await boot(world(auth => auth.includes('exam-second') ? refuse(401, 'invalid api key') : used(100)))
    agree('两把密钥，一把用完一把失效', await places(t), '额度用完', 'warn', { note: '1 个密钥无效' })
  })
})

describe('桥接器来查线路', () => {
  const meters = (t: Awaited<ReturnType<typeof boot>>) => liveRoute(t.host.ctx.get('smartFlashSubscriptions')!.project!('exam')).meters as Record<string, unknown>
  it('没人开着面板，过了几分钟：好的线路不说不可用', async () => {
    const t = await boot()
    later(5 * 60_000)
    expect(meters(t)).toMatchObject({ go: { eligible: true }, ollama: { eligible: true } })
    const told = t.host.ctx.get('smartFlashSubscriptions')!.project!('exam')
    expect(told.accounts!.map(a => a.meter!.stale)).toEqual([undefined, undefined])
  })
  it('用量真读失败：桥接器仍看得到读数旧了', async () => {
    let down = false
    const t = await boot({ usage: () => down ? refuse(500, 'boom') : used(10) })
    down = true
    await t.send({ kind: 'refresh' })
    expect(meters(t).go).toMatchObject({ eligible: false, stale: true, readFailed: true })
  })
})

describe('官方余额（本地假服务）', () => {
  async function official(options: AccountHostOptions & { on?: boolean; reply?: () => Answer } = {}) {
    const { on, reply, ...rest } = options
    const h = await makeAccountHost({ beforePlugin: home => seedPlan(home, officialPlan({ official: on === true })), ...rest })
    open.push(h.close)
    if (reply) {
      const inner = globalThis.fetch
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init)
        return req.method === 'POST' && req.url.endsWith('/anthropic/v1/messages') ? reply() : inner(req)
      })
    }
    if (options.signedIn !== false) await h.waitAccount()
    await h.invoke({ kind: 'refresh' })
    return { ...h, send: h.invoke, talk: h.send }
  }
  const at = (t: Rig) => places(t, 'deepseek-api')

  it('关', async () => { agree('官方关', await at(await official()), '已停用', 'mute') })
  it('开', async () => { agree('官方开', await at(await official({ on: true })), '可用', 'ok') })
  const talkFast = async (t: { talk: () => Promise<unknown> }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    try {
      let done = false
      const p = t.talk().finally(() => { done = true })
      await clockUntil(() => done, 10_000)
      await p
    } finally { vi.useRealTimers() }
  }
  it('余额不足', async () => {
    const t = await official({ on: true, reply: () => messagesError(402, 'Insufficient Balance') })
    await t.send({ kind: 'pick', value: 'deepseek-api' })
    await talkFast(t)
    agree('官方余额不足', await at(t), '余额不足', 'bad')
  })
  it('登录过期：顶栏、官方那一行、请求记录和上次回答都说登录已过期，没有一处说密钥', async () => {
    const t = await official({ on: true, reply: () => messagesError(401, 'Authentication Fails') })
    await t.send({ kind: 'pick', value: 'deepseek-api' })
    await talkFast(t)
    const [p, around] = await look(t, 'deepseek-api')
    agree('官方登录过期', p, '登录已过期', 'bad')
    expect(around.输入栏).toContain('下次用 DeepSeek 官方余额（登录已过期）')
    expect(around.提示框).toBe('登录已过期：请在 DSH 左下角「更多 → 登录」登录 DeepSeek，之后自动恢复去登录')
    expect(around.请求记录).toContain('原因：登录已过期')
    expect(around.首页 + around.输入栏 + p.管理页!.text + around.管理页组头).not.toMatch(/密钥/)
  })
  it('关掉后还有一笔在扣', async () => {
    const t = await official({ on: true, reply: forever })
    await t.send({ kind: 'pick', value: 'deepseek-api' })
    void t.talk()
    await until(async () => (await t.send({ kind: 'read' })).endpoints.some(e => e.route === 'deepseek-api' && e.inFlight === 1), '发出')
    await t.setOfficial(false)
    const p = await at(t)
    agree('官方关掉后还有一笔在扣', p, '已停用', 'mute')
    for (const k of ['主面板', '管理页'] as const) expect(p[k]!.text, k).toMatch(/已发出的 1 条仍在扣费/)
  })
  it('登录账号在这个版本用不了', async () => {
    const t = await official({ on: true, hooksRenamed: true }), p = await at(t)
    agree('登录账号在这个版本用不了', p, '未接入', 'mute', { note: '要加 API 密钥' })
    // 管理页说的原因和打开开关时那句报错是同一句。
    await t.setOfficial(false)
    const why = await t.setOfficial(true).then(() => '', (e: Error) => e.message)
    expect(why).toContain('这个版本的 DSH 还不能用登录账号付费')
    expect(document.querySelector('[data-sfl="official-guide"]')?.textContent).toBe(why.replace('，再打开。', '。'))
  })
  it('没登录，也没有 API Key', async () => {
    const t = await official({ on: true, signedIn: false })
    await t.send({ kind: 'pick', value: 'deepseek-api' })
    const [p, around] = await look(t, 'deepseek-api')
    agree('没登录也没有密钥', p, '未接入', 'mute')
    expect(p.管理页!.text).not.toContain('要加 API 密钥')
    const guide = document.querySelector('[data-sfl="official-guide"]')?.textContent
    expect(guide).toBe('请在 DSH 左下角「更多 → 登录」登录 DeepSeek，或到「设置 → 模型」添加 DeepSeek API 密钥。')
    expect(around.提示框, '主面板和管理页是同一句').toBe('DeepSeek 官方余额 未接入' + guide + '去登录')
  })
})
