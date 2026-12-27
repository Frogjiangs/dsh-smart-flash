/** “等一等就好”和“等不来”的分界线：用服务商真会回的样子（refusal-shapes.ts，来源在每条里），看新消息是等还是当场说。
 * 真实插件入口、真实 HTTP，6 小时的上限不缩短。 */
import { afterEach, describe, expect, it } from 'vitest'
import { answer as a, rig, type RigOptions, type Upstream } from './not-sent-rig.ts'
import { SHAPES } from './refusal-shapes.ts'

let open: { close(): Promise<void> } | undefined
afterEach(async () => { await open?.close(); open = undefined })
const MIN = 60_000
const shape = (name: string) => { const s = SHAPES.find(x => x.name === name); if (!s) throw Error(name); return s }
type Rig = Awaited<ReturnType<typeof rig>>
async function start(up: Parameters<typeof rig>[0], options: RigOptions): Promise<Rig> { return open = await rig(up, { waitMs: 6 * 60 * MIN, ...options }) }
/** 发一条，最多看 `max` 毫秒：几秒后怎么结束、说了什么、发到过哪里；还没结束就是 waiting。 */
async function send(t: Rig, max: number, kind = 'user') {
  const from = Date.now(), n = t.calls.length
  let out: { kind: string; s: number; said: string } | undefined
  // 超过 `max` 还没完的，后面的题会接着等它。
  const ended = t.ask(undefined, '你好', kind).done(max + 10 * MIN).then(r => {
    out = { kind: r.end?.kind ?? '', s: Math.round((Date.now() - from) / 1_000), said: (r.end as { error?: { message: string } } | undefined)?.error?.message ?? '' }
  })
  await t.drive(Promise.race([ended, new Promise<void>(resolve => { setTimeout(resolve, max) })]), max + MIN)
  return { ...out ?? { kind: 'waiting', s: Math.round(max / 1_000), said: '' }, to: t.calls.slice(n), ended }
}

describe('要付钱的，不管用哪个状态码说：当场说去付款，有别的账号就换', () => {
  it.each(['Go 401 说余额不足', '千问 429 套餐到期欠费', '千问 429 没开通', '千问 400 欠费停用', 'Ollama 402 要付款'])('%s', async name => {
    const { line, up } = shape(name)
    const t = await start({ [line]: up }, { lines: [line] })
    const r = await send(t, 3 * MIN)
    expect([r.kind, r.s, r.to]).toEqual(['error', 0, [line]])
    expect(r.said).toMatch(/^这条线路余额不足或没付款，已暂停。请到服务商那里充值或付款，再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。服务商原文：/)
    const again = await send(t, 3 * MIN)
    expect([again.kind, again.to], '再发也当场说，不再去撞').toEqual(['error', []])
    await t.close()
    const other = line === 'go' ? 'ollama' : 'go', two = await start({ [line]: up }, { lines: [line, other] })
    await two.drive(two.rpc('me', { kind: 'setSharePolicy', policy: { mode: 'order', order: [line === 'qwen' ? 'qwen-token-plan-main' : line + '-main', other + '-main'] } }))
    expect(await send(two, 3 * MIN)).toMatchObject({ kind: 'completed', s: 0 })
  }, 60_000)
})

describe('OpenCode 用 400、410 说的是账号或模型，不是消息写错了：有别的账号就换过去，没有就说清去哪儿改', () => {
  const row = async (t: Rig) => (await t.drive(t.rpc('me', { kind: 'read' }))).endpoints!.find(e => e.route === 'go')!
  const both = async (up: Upstream) => {
    const t = await start({ go: up }, { lines: ['go', 'ollama'] })
    await t.drive(t.rpc('me', { kind: 'setSharePolicy', policy: { mode: 'order', order: ['go-main', 'ollama-main'] } }))
    return t
  }
  const AGAIN = '再点输入栏的闪电，点右上角「刷新用量」，然后再发一次。服务商原文：'
  it.each(['Go 400 没放行 Global', 'Go 400 没放行 Global，11 月起的说法'])('%s：新开的 Go 账号默认就是这样', async name => {
    const t = await start({ go: shape(name).up }, { lines: ['go'] })
    const r = await send(t, 3 * MIN)
    expect([r.kind, r.s, r.to]).toEqual(['error', 0, ['go']])
    expect(r.said).toContain(`这条线路没权限，已暂停。请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，${AGAIN}400: `)
    expect(await row(t)).toMatchObject({ status: { kind: 'permission' }, reason: '没权限：请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，处理后点右上角「刷新用量」' })
    t.set(a.ok)
    expect(await send(t, 3 * MIN), '选上了再发：直接就通').toMatchObject({ kind: 'completed', s: 0, to: ['go'] })
    await t.close()
    const two = await both(shape(name).up)
    expect(await send(two, 3 * MIN)).toMatchObject({ kind: 'completed', s: 0, to: ['go', 'ollama'] })
    expect(await send(two, 3 * MIN), '停住了，不再去撞').toMatchObject({ kind: 'completed', s: 0, to: ['ollama'] })
  }, 60_000)
  it('没放行的是拿去训练的那种：同样换账号；话里不叫人去选 Global，原文说了开哪一项', async () => {
    const { up } = shape('Go 400 没放行拿去训练的模型')
    const t = await start({ go: up }, { lines: ['go'] })
    const r = await send(t, 3 * MIN)
    expect([r.kind, r.s, r.to]).toEqual(['error', 0, ['go']])
    expect(r.said).toContain('这条线路没权限，已暂停。')
    expect(r.said.split('服务商原文：')[0]).not.toContain('Global')
    await t.close()
    expect(await send(await both(up), 3 * MIN)).toMatchObject({ kind: 'completed', s: 0, to: ['go', 'ollama'] })
  }, 60_000)
  it.each(['Go 400 模型暂时不在', 'Go 400 模型暂时不在，带前缀'])('%s：和线路故障一样，有别的就换；只有它就等，回来了自己接着发', async name => {
    const { up } = shape(name)
    const two = await both(up)
    expect(await send(two, 3 * MIN)).toMatchObject({ kind: 'completed', s: 0, to: ['go', 'ollama'] })
    await two.close()
    let good = Infinity
    const t = await start({ go: (res, c) => (Date.now() < good ? up as typeof a.ok : a.ok)(res, c) }, { lines: ['go'] })
    good = Date.now() + 20_000
    const r = await send(t, 3 * MIN)
    expect(r.kind).toBe('completed')
    expect(r.s).toBeLessThanOrEqual(60)
  }, 60_000)
  it('模型下架：停住、换别的；只有它就说找不到模型，不叫人改消息', async () => {
    const { up } = shape('Go 410 模型下架')
    const t = await start({ go: up }, { lines: ['go'] })
    const r = await send(t, 3 * MIN)
    expect([r.kind, r.s, r.to]).toEqual(['error', 0, ['go']])
    expect(r.said).toMatch(/^这条线路找不到模型，已暂停。请到 DSH「设置 → 模型」核对模型名，改好后再发一次。服务商原文：410: Model deepseek-v4\.1-flash has been deprecated\./)
    await t.close()
    const two = await both(up)
    expect(await send(two, 3 * MIN)).toMatchObject({ kind: 'completed', s: 0, to: ['go', 'ollama'] })
    expect(await send(two, 3 * MIN)).toMatchObject({ kind: 'completed', s: 0, to: ['ollama'] })
  }, 60_000)
  it.each(['请求格式错', '千问 400 内容被拒'])('消息自己的问题：%s，每家问一次都不收，当场照原话说', async name => {
    const { line, up } = shape(name), other = line === 'go' ? 'ollama' : 'go'
    const t = await start({ [line]: up, [other]: up }, { lines: [line, other] })
    await t.drive(t.rpc('me', { kind: 'setSharePolicy', policy: { mode: 'order', order: [line === 'qwen' ? 'qwen-token-plan-main' : line + '-main', other + '-main'] } }))
    const r = await send(t, 3 * MIN)
    expect([r.kind, r.s, r.to]).toEqual(['error', 0, [line, other]])
    expect(r.said).toMatch(/^请求有误，服务商没接受。请改一改内容再发，还是不行就新开一个对话。服务商原文：400: /)
  }, 60_000)
  it('说了是内容太长：不拿去撞别的账号，留给 DSH 压缩', async () => {
    const r = await send(await both(shape('上下文太长').up), 3 * MIN)
    expect([r.kind, r.to.includes('ollama')]).toEqual(['error', false])
  }, 60_000)
})

describe('说额度用完、又没人说几点恢复：可能只是每分钟的限额，先等两分钟左右，还不行就说', () => {
  const TOKENS = '千问 429 每分钟字数限流', PLAN = '千问 429 套餐额度用完'
  it('每分钟的限额：过一分钟就好，消息自己发出去', async () => {
    let good = Infinity
    const t = await start({ qwen: (res, c) => (Date.now() < good ? shape(TOKENS).up as typeof a.ok : a.ok)(res, c) }, { lines: ['qwen'] })
    good = Date.now() + MIN
    const r = await send(t, 3 * MIN)
    expect(r.kind).toBe('completed')
    // Its last try before the minute is over may be followed by the longest rest, 60 s and a fifth (WAIT.jitter).
    expect(r.s).toBeLessThanOrEqual(133)
  }, 60_000)
  it.each([PLAN, 'Ollama 429 每周额度用完', 'Go 429 工作区预算用完'])('%s：不排 6 小时，两分钟左右说清楚；再发很快就说', async name => {
    const { line, up } = shape(name)
    const t = await start({ [line]: up }, { lines: [line] })
    const r = await send(t, 5 * MIN)
    expect(r.kind).toBe('error')
    expect(r.s).toBeGreaterThan(60)
    expect(r.s).toBeLessThan(180)
    expect(r.said).toMatch(/^这条线路的额度用完了，不知几点恢复。请稍后再发。服务商原文：/)
    const again = await send(t, 5 * MIN)
    expect(again.kind).toBe('error')
    expect(again.s).toBeLessThanOrEqual(1)
    await t.pass(2 * MIN)
    const later = await send(t, 5 * MIN)
    expect([later.kind, later.to], '歇够了再发：去问一次，还是用完就说').toEqual(['error', [line]])
    expect(later.s).toBeLessThanOrEqual(1)
  }, 60_000)
  it('没人盯着的目标照旧等下去，恢复了就接着跑', async () => {
    const t = await start({ qwen: shape(PLAN).up }, { lines: ['qwen'] })
    const r = await send(t, 20 * MIN, 'goal')
    expect(r.kind).toBe('waiting')
    t.set(a.ok)
    await t.drive(r.ended, 2 * MIN)
  }, 60_000)
})

describe('根本没连上：十几秒就说是网络或代理', () => {
  it.each(['代理要登录 407', '代理的节点挂了 502', 'TLS 对不上（代理端口填错）', 'TLS 握手被掐断', '证书过期', '本机代理没开'])('%s', async name => {
    const t = await start(shape(name).up as Upstream, { lines: ['go'] })
    const r = await send(t, 3 * MIN)
    expect([r.kind, r.said]).toEqual(['error', '连不上服务商，可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。'])
    expect(r.s).toBeLessThanOrEqual(13)
  }, 60_000)
})

it.each([['官方 429 太快', '限流中，多半是请求太频繁'], ['官方 503 太忙', '暂时出了故障']])('只开着官方余额，%s：和订阅一样先等；一直不行，说稍等再发，不叫人换到没有的订阅', async (name, what) => {
  const t = await start({ official: shape(name).up }, { lines: ['official'], waitMs: 3 * MIN })
  const r = await send(t, 5 * MIN)
  expect(r.s).toBeGreaterThan(60)
  expect(r.said.split('服务商原文：')[0]).toBe(`官方余额这条线路${what}。请稍后再发。`)
}, 60_000)
it('只开着官方余额，Key 不对：说的是这一条，不多出“另外 1 条”', async () => {
  const t = await start({ official: shape('官方 401').up }, { lines: ['official'] })
  expect((await send(t, MIN)).said).toMatch(/^官方余额这条线路的密钥无效，已暂停。请到 DSH「设置 → 模型」核对密钥，改好后再发一次。服务商原文：/)
}, 60_000)

it('限流里一次次再试：“已等”从发出那一刻算起，不从最近一次再试算起', async () => {
  const t = await start({ go: shape('Go 每分钟限流，有等待时间').up }, { lines: ['go'] })
  const from = Date.now()
  expect((await send(t, 3 * MIN)).kind).toBe('waiting')
  const view = await t.drive(t.rpc('me', { kind: 'read' })) as unknown as { projection?: { waiting?: { since: number } } }
  expect(Math.abs(view.projection!.waiting!.since - from)).toBeLessThan(1_000)
}, 60_000)
