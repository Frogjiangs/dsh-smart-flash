/** “停”的真实链路：真的 DSH 会话循环、真的 pi-ai 和 fetch，打到本机假服务商。矩阵（stop-matrix.spec.ts）里宿主是替身，
 * 这里核它替不了的三件事：停止和新的一句落在同一刻时发了什么；付费已经安排好时停下来，真的没有连出去；停用再启用后旧的不复活。 */
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { WAIT } from '../../../subscription/lines.ts'
import { answer, rig, type Line, type Upstream } from './not-sent-rig.ts'

type Wire = { line: string; texts: string[]; stopped: boolean }
const HOUR = 3_600_000, normal = WAIT.unattendedMs
let shut: (() => Promise<void>) | undefined
afterEach(async () => { await shut?.(); shut = undefined })

async function start(up: Partial<Record<Line, Upstream>>, lines: Line[]) {
  const t = await rig(up, { lines, limit: 1 })
  WAIT.unattendedMs = normal
  const wires: Wire[] = [], fetched = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string; content: string | { text?: string }[] }[] }
      const text = (c: string | { text?: string }[]) => typeof c === 'string' ? c : c.map(p => p.text ?? '').join('')
      // 已经停掉的请求，fetch 不会连出去。
      wires.push({ line: url.includes('opencode') ? 'go' : url.includes('ollama') ? 'ollama' : 'official',
        texts: body.messages.filter(m => m.role === 'user').map(m => text(m.content)), stopped: init?.signal?.aborted === true })
    }
    return fetched(input, init)
  }) as typeof fetch
  shut = async () => { globalThis.fetch = fetched; await t.close() }
  const sent = () => wires.filter(w => !w.stopped)
  /** 每条订阅各被一个别的对话占满。 */
  const fill = async () => {
    for (const id of lines.filter(l => l !== 'official')) t.ask(await t.create(`other-${id}`), '别人的')
    await t.pass(3_000)
  }
  /** 官方那一笔已经拿到位子，正等着读 Key，还没连出去。 */
  const door = () => {
    const keys = t.host.ctx.get('credentials') as unknown as { resolve(ref: string): Promise<unknown> }, real = keys.resolve
    const gate = Promise.withResolvers<void>()
    let hit = 0
    keys.resolve = async ref => { if (ref === 'SAY_DS') { hit++; await gate.promise } return real(ref) }
    return { hit: () => hit, open: () => { keys.resolve = real; gate.resolve() } }
  }
  return { t, wires, sent, fill, door }
}

describe('停止和新的一句落在同一刻', () => {
  it.each([
    ['排队等位', { go: answer.flowing }, 3_000, true],
    ['退避等待中', { go: answer.status(503, 'busy', { 'retry-after': '2' }) }, 60_000, false],
    ['断网等待中', { go: 'offline' }, 7_000, false],
    ['还没出第一个字', { go: answer.silent }, 3_000, false],
    ['正在出字', { go: answer.stall }, 3_000, false],
  ] as const)('%s：新的只发一次，旧的不再单独发', async (_name, up, ms, full) => {
    const { t, sent, fill } = await start(up, ['go'])
    if (full) await fill()
    const old = t.ask(t.me, '旧的那句')
    await t.pass(ms)
    const before = sent().length
    // 位子空出来、服务商正常：旧的还活着的话，这时就会发出去。
    if (full) t.host.ctx.agents.get(SessionId('other-go'))!.cancel({ kind: 'user' })
    t.set(answer.ok)
    old.stop()
    const fresh = t.ask(t.me, '新的一句')
    expect((await fresh.done()).end?.kind).toBe('completed')
    await t.pass(2 * 60_000)
    const after = sent().slice(before)
    expect(after.length).toBe(1)
    expect(after[0]!.texts.at(-1)).toContain('新的一句')
    expect(after[0]!.texts.filter(x => x.includes('新的一句')).length).toBe(1)
    // 停掉的那句还留在对话里，DSH 交给模型的历史里就有它（换哪个模型都一样）；插件原样转交，不多带。
    const asked = t.host.logical.at(-1)!.messages.filter(m => m.role === 'user').map(m => JSON.stringify(m.content))
    expect([asked.filter(x => x.includes('旧的那句')).length, after[0]!.texts.filter(x => x.includes('旧的那句')).length], 'DSH 交来几份、发出几份').toEqual([1, 1])
  })
})

describe('官方付费已安排、还没连出去', () => {
  it.each(['什么都不按', '按停止', '删除对话', '停用插件', '热重载插件', '关掉官方', '改手选'] as const)('%s', async act => {
    const { t, sent, fill, door } = await start({ go: answer.flowing, ollama: answer.flowing, official: answer.ok }, ['go', 'ollama', 'official'])
    await fill()
    const handle = await t.drive(t.host.ctx.agents.create({ sessionId: SessionId('p'), agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL }, meta: { cwd: t.host.home } }))
    const gate = door()
    const p = t.ask(handle.agent, '这一句')
    await t.pass(2_000)
    expect(gate.hit(), '前提：官方的位子已经拿到').toBeGreaterThan(0)
    expect(sent().filter(w => w.line === 'official')).toEqual([])
    if (act === '按停止') p.stop()
    if (act === '删除对话') void handle.dispose()
    if (act === '停用插件') await t.unload()
    if (act === '热重载插件') { await t.unload(); await t.enable() }
    if (act === '关掉官方') await t.drive(t.rpc('p', { kind: 'setOfficial', on: false }))
    if (act === '改手选') await t.drive(t.rpc('p', { kind: 'pick', value: 'ollama' }))
    await t.pass(200)
    gate.open()
    await t.pass(5_000)
    expect(sent().filter(w => w.line === 'official').length).toBe(act === '什么都不按' ? 1 : 0)
    p.stop()
    await t.pass(100)
  })
})

it('排着队停用插件，六小时里再启用：旧的不复活，新发的只发一次', async () => {
  const { t, sent, fill } = await start({ go: answer.flowing }, ['go'])
  await fill()
  const old = t.ask(t.me, '旧的那句')
  await t.pass(5_000)
  await t.unload()
  // DSH 显示的就是这一句。
  const end = (await old.done()).end as { kind: string; error?: { message: string } } | undefined
  expect(end).toMatchObject({ kind: 'error', error: { message: '智能订阅刚被停用或更新，这一条停下了，不会再自动发。插件打开后请再发一次。' } })
  const before = sent().length
  t.set(answer.ok)
  await t.pass(60_000)
  await t.enable()
  await t.pass(5 * 60_000)
  expect(sent().length - before).toBe(0)
  expect((await t.ask(t.me, '新的一句').done()).end?.kind).toBe('completed')
  expect(sent().slice(before).map(w => w.texts.at(-1))).toEqual([expect.stringContaining('新的一句')])
})

/** 停用插件（更新就是停用再启用）会掐断正在答的那条。DSH 把它记成“被掐断”，带来的话是英文 Request was aborted，得换成我们那句。
 * 自己先按了停的不归这里说：DSH 记成用户停的，什么都不显示。 */
describe('正在答的时候停用插件', () => {
  const WHEN = { 还没出第一个字: answer.silent, 正在出字: answer.flowing }
  const begin = async (up: Upstream) => {
    const { t, sent } = await start({ go: up }, ['go'])
    const p = t.ask(t.me, '这一句')
    await t.pass(3_000)
    expect(sent().length, '前提：已经发出去了').toBe(1)
    return { t, p, sent }
  }
  it.each(Object.entries(WHEN))('%s：对话里说插件停用了，重新打开以后不自己再发', async (_when, up) => {
    const { t, p, sent } = await begin(up)
    await t.unload()
    expect((await p.done()).end).toMatchObject({ kind: 'error', error: { message: '智能订阅刚被停用或更新，这一条停下了，不会再自动发。插件打开后请再发一次。' } })
    await t.enable()
    await t.pass(5 * 60_000)
    expect(sent().length).toBe(1)
  })
  it.each(Object.entries(WHEN))('%s：自己先按了停，什么都不说', async (_when, up) => {
    const { t, p } = await begin(up)
    p.stop()
    await t.unload()
    expect((await p.done()).end).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
  })
})
