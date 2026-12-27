/** 没发出去时的整句，对照之后真发生的事：换线真有用才叫人换；会扣费就说；不编恢复时间；不贴网页和本机路径。 */
import { afterEach, describe, expect, it } from 'vitest'
import type { LivePick } from '../../../subscription/contracts.ts'
import { noLineError } from '../../../subscription/failures.ts'
import { KEY, answer as a, rig, type Line, type RigOptions, type Upstream } from './not-sent-rig.ts'

let open: { close(): Promise<void> } | undefined
afterEach(async () => { await open?.close(); open = undefined })
type Rig = Awaited<ReturnType<typeof rig>>
const S300 = { 'retry-after': '300' }
const RATE = a.status(429, 'Too many requests', S300)
const two: RigOptions = { lines: ['go', 'ollama'] }, paid: RigOptions = { lines: ['go', 'official'] }
const start = async (up: Upstream | Partial<Record<Line, Upstream>>, options?: RigOptions) => open = await rig(up, options)
/** 发一条，等它结束：说了什么、这一条发到过哪里。 */
async function send(t: Rig) {
  const before = t.calls.length
  const { end } = await t.ask().done()
  return { kind: end?.kind, said: (end as { error?: { message: string } } | undefined)?.error?.message ?? '', to: t.calls.slice(before) }
}
const pick = (t: Rig, value: LivePick) => t.drive(t.rpc('me', { kind: 'pick', value }))
const SWAP = '换一条线路'
const PAY = '再发一次可能扣费；不想扣费，点输入栏的闪电换成订阅线路。'

describe('叫人换线，换了就得有用', () => {
  it('手选的线路不行、另一条好着：叫人换，换了真发得出去', async () => {
    const t = await start({ go: RATE }, two)
    await pick(t, 'go')
    expect((await send(t)).said).toContain(`请到时再发，或点输入栏的闪电${SWAP}。`)
    await pick(t, 'ollama')
    expect(await send(t)).toMatchObject({ kind: 'completed', to: ['ollama'] })
  }, 60_000)
  it.each<[string, Upstream | Partial<Record<Line, Upstream>>, RigOptions?]>([
    ['只有一个账号，被限流', RATE], ['只有一个账号，断网', 'offline'], ['只有一个账号，欠费', a.status(402, 'Payment required')], ['只有一个账号，没出字', a.silent],
    ['自动，两条都试过了', { go: RATE, ollama: a.status(503, 'overloaded', S300) }, two],
  ])('%s：没有别的线路可换，不叫人换', async (_name, up, options) => {
    const t = await start(up, options)
    expect((await send(t)).said).not.toContain(SWAP)
    expect((await send(t)).said).not.toContain(SWAP)
  }, 60_000)
  it('手选的线路不行，另一条也歇着：不叫人换', async () => {
    const t = await start({ go: RATE, ollama: RATE }, two)
    await pick(t, 'ollama')
    await send(t)
    await pick(t, 'go')
    expect((await send(t)).said).not.toContain(SWAP)
  }, 60_000)
  it.each([true, false])('原账号一直满、没有别的线路（官方开着 %s）：开着就在满两分钟时自己走官方；关着只叫稍后再发', async on => {
    const t = await start(a.ok, { limit: 1, lines: on ? ['go', 'official'] : ['go'] })
    await send(t)
    t.set({ go: a.flowing })
    await t.create('other').then(async other => {
      await t.rpc('other', { kind: 'pick', value: 'go' })
      const held = t.ask(other), done = held.done()
      await t.pass(3_000)
      const mine = await send(t)
      expect(mine).toEqual(on ? { kind: 'completed', said: '', to: ['official'] }
        : { kind: 'error', said: '等了 120 秒，这条线路满了，这条消息没发出去。请稍后再发。', to: [] })
      held.stop()
      await done
    })
  }, 60_000)
})

describe('两种原因同时出现', () => {
  it.each<[string, Partial<Record<Line, Upstream>>]>([['先断线再限流', { go: a.reset, ollama: RATE }], ['先限流再断线', { go: RATE, ollama: a.reset }]])(
    '%s：另一条线路答了话，就不是网络断了；一句说完，不重复数线路', async (_name, up) => {
      const t = await start(up, two)
      const { said } = await send(t)
      expect(said).toMatch(/^2 条线路都暂时用不了（(?:线路故障、限流中|限流中、线路故障)），最早 14:0\d 恢复。请到时再发。$/)
    }, 60_000)
  it('没出字和限流：不再回到没出字的线路，最后一次答复的 429 原文保留', async () => {
    const t = await start({ go: a.silent, ollama: RATE }, two)
    const { said, to } = await send(t)
    expect(to).toEqual(['go', 'ollama'])
    expect(said).toBe('2 条线路都暂时用不了（限流中、线路故障），最早 14:00 恢复。请到时再发。服务商原文：429: Too many requests')
  }, 60_000)
  it.each<[string, Upstream, string]>([
    ['故障', a.status(503, 'official overloaded', S300), '官方余额这条线路暂时出了故障'],
    ['太频繁', a.status(429, 'official busy', S300), '官方余额这条线路限流中，多半是请求太频繁'],
    ['空回答', a.empty, '官方余额这条线路没有给出回答就结束了'],
    ['没出字', a.silent, '官方余额这条线路连接后 45 秒没有开始回答，已经断开'],
    ['连不上', 'offline', '官方余额这条线路连不上服务商'],
  ])('订阅限流、官方余额也没接成（%s）：说清是官方，提醒再发可能还会用官方余额', async (_name, official, what) => {
    const t = await start({ go: RATE, official }, paid)
    const { said, to } = await send(t)
    expect(to).toEqual(['go', 'official'])
    expect(said.split('服务商原文：')[0]).toBe(`${what}；另外 1 条线路暂时用不了（限流中），最早 14:05 恢复。${PAY}`)
  }, 60_000)
  it.each<[string, Upstream]>([
    ['太忙 503', a.status(503, 'Service is too busy')], ['太频繁 429', a.status(429, 'Rate limit reached')],
  ])('官方没接单（%s）：歇两秒再去，官方好了就答完', async (_name, official) => {
    const t = await start({ go: RATE, official }, paid), asked = t.ask()
    await t.pass(1_000)
    expect(t.calls).toEqual(['go', 'official'])
    t.set({ go: RATE, official: a.ok })
    expect(await asked.done()).toMatchObject({ retries: [], end: { kind: 'completed' }, calls: ['go', 'official', 'official'] })
  }, 60_000)
  it.each<[string, Upstream]>([
    ['500', a.status(500, 'internal error')], ['502', a.status(502, 'bad gateway')], ['504', a.status(504, 'gateway timeout')], ['收下请求就断开', a.reset],
    ['ETIMEDOUT', { code: 'ETIMEDOUT', message: 'connect ETIMEDOUT 1.2.3.4:443' }], ['空回答', a.empty], ['45 秒没出字', a.silent],
    // 没有状态码作证，看着像没连上也不算数。
    ['连接被拒', 'refused'], ['查不到域名', 'dns'], ['网络不可达', 'offline'], ['连接超时', 'blocked'], ['证书过期', { code: 'CERT_HAS_EXPIRED', message: 'certificate has expired' }],
  ])('官方可能已经扣了钱（%s）：它后来好了，这一步也不再去；DSH 不自己重试，给「继续生成」，要不要再付由他点', async (_name, official) => {
    const t = await start({ go: RATE, official }, paid), asked = t.ask()
    await t.pass(50_000)
    t.set({ go: RATE, official: a.ok })
    const { end, retries, calls } = await asked.done()
    expect([calls, retries]).toEqual([['go', 'official'], []])
    // DSH 只看错误代码给不给按钮（dsh-api-session-controller 的 continuation.ts）。
    expect(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'STREAM_CLOSED']).toContain((end as { error?: { code: string } }).error?.code)
  }, 60_000)
  it('官方没接成、订阅的 Key 又失效：先说去哪里弄好，不叫人换到用不了的订阅', async () => {
    const t = await start({ go: a.status(401, 'bad key'), official: a.status(503, 'official overloaded', S300) }, paid)
    expect((await send(t)).said.split('服务商原文：')[0]).toBe('官方余额这条线路暂时出了故障；另外 1 条线路暂时用不了（密钥无效）。再发一次可能扣费；不想扣费，请到 DSH「设置 → 模型」核对密钥，改好后再发一次。')
  }, 60_000)
  it('提醒是真的：官方空回答以后再发，真的又走官方', async () => {
    const t = await start({ go: RATE, official: a.empty }, paid)
    await send(t)
    t.set({ go: RATE, official: a.ok })
    expect(await send(t)).toMatchObject({ kind: 'completed', to: ['official'] })
  }, 60_000)
  it('官方断在半路：接不了的是订阅线路，不写成“这条线路”', async () => {
    const t = await start({ go: RATE, official: a.half }, paid)
    expect((await send(t)).said).toBe('这一步已经用过官方余额，不会自动再用；订阅线路暂时用不了（限流中），最早 14:05 恢复。点右下角的 ▶（继续生成）可能再扣费；不想扣费，就先关掉官方余额。')
  }, 60_000)
})

describe('时间', () => {
  it('周额度用完、谁也没说几点恢复：不拿自己的重试间隔当恢复时间', async () => {
    const t = await start(a.status(429, 'Weekly limit reached'))
    expect((await send(t)).said).toBe('这条线路的额度用完了，不知几点恢复。请稍后再发。服务商原文：429: Weekly limit reached')
  }, 60_000)
  // 六小时内能恢复的，消息会一直排着，不报没发出去。
  it('服务商说了额度几点恢复，等不到那时候：照说', async () => {
    const t = await start(a.status(429, 'Weekly limit reached', { 'retry-after': '25200' }))
    expect((await send(t)).said).toMatch(/^这条线路的额度用完了，约 21:00 恢复。请到时再发。/)
  }, 60_000)
})

it.each([[120, '120 秒'], [240, '4 分钟'], [21_600, '6 小时']])('等了 %i 秒：写成人看得懂的“%s”', (waitedS, shown) => {
  expect(noLineError({ lines: 1, full: 1, out: [], waitedS }).message).toBe(`等了 ${shown}，这条线路满了，这条消息没发出去。请稍后再发。`)
})

describe('原文和技术细节', () => {
  it.each([
    ['整页错误网页', `<!DOCTYPE html><html><head><title>502 Bad Gateway</title><style>${'a{}'.repeat(2_000)}</style></head><body>cloudflare</body></html>`, '服务商原文：502 Bad Gateway'],
    ['只有状态码的网页', `<html><head><title>502</title></head><body>${'x'.repeat(5_000)}</body></html>`, undefined],
  ])('%s：不把网页贴进对话', async (_name, body, quote) => {
    const t = await start(a.raw(502, body))
    const { said } = await send(t)
    expect(said.split('。').at(-1)).toBe(quote ?? '')
  }, 60_000)
  it('很长的原文：先去掉密钥再截短', async () => {
    const t = await start(a.status(400, `${'参数错误 '.repeat(90)}${KEY} ${'尾巴'.repeat(2_000)}`))
    const { said } = await send(t)
    expect(said.length).toBeLessThanOrEqual(601)
    expect(said).toMatch(/…$/)
    for (let i = 0; i + 6 <= KEY.length; i++) expect(said).not.toContain(KEY.slice(i, i + 6))
  }, 60_000)
  it.each([
    ['带引号', String.raw`ENOENT: no such file or directory, open 'C:\Users\Some One\AppData\Roaming\DSH\a.json'`, "ENOENT: no such file or directory, open （本机路径）"],
    ['不带引号', String.raw`cannot read D:\work\secret plan.txt`, 'cannot read （本机路径） plan.txt'],
    ['Mac', 'EACCES: /Users/someone/Library/dsh.db is locked', 'EACCES: （本机路径） is locked'],
    ['网址不动', 'fetch https://opencode.ai/x failed', 'fetch https://opencode.ai/x failed'],
  ])('插件内部故障（%s）：不带出本机路径', async (_name, text, shown) => {
    const t = await start(a.ok)
    t.host.ctx.on('llm/stream', (options, next) => {
      if (options.provider === 'opencode-go') throw new Error(`${text} ${KEY}`)
      return next()
    }, { prepend: true })
    expect((await send(t)).said).toBe(`DSH 或插件内部出错，这条没有完成，不是你的消息有问题。请再发一次，还是不行就重启 DSH。技术细节：${shown} ***`)
  }, 60_000)
  it('内容太长：DSH 已经自己压缩过一次，先说最管用的做法', async () => {
    const t = await start(a.status(413, 'Payload too large'))
    expect((await send(t)).said).toBe('内容太长，超过了模型一次能读的长度。刚发的这条太长，就新开一个对话分几次发；整个对话太长，就发送 /compact 压缩。服务商原文：413: Payload too large')
  }, 60_000)
})
