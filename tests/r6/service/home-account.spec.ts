/**
 * 重启 DSH 或升级插件以后，老对话回到上次答它的那个订阅账号：账号从对话自己的记录里读，不另存文件。
 * 真实的插件入口、DSH 会话循环和落盘恢复。重启＝对话都关掉、插件卸载再加载，然后从磁盘上的同一份记录重新打开。
 * 父会话先用甲，所以下一个对话落在乙；重启后按新对话重新挑会落到甲，一眼分得出来。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { A, B, C, CHILD, PARENT, ROW_B, closeAll, rig } from './home-account-rig.ts'

afterEach(closeAll)

type Handle = { agent: Agent; dispose(): Promise<void> }
const SUB = { origin: 'subagent', parentSession: SessionId(PARENT) }
/** 父在甲；另一个对话在乙，答过一轮。 */
async function onB(id = 'main', meta: object = {}) {
  const r = await rig()
  await r.say(r.parent, '父会话任务')
  const talk = await r.start(id, meta)
  await r.say(talk.agent, '第一轮')
  expect([r.sent(PARENT), r.sent(id)]).toEqual([[A], [B]])
  const restart = async (...open: Handle[]) => {
    for (const h of open) await r.release(h)
    await r.reload()
  }
  const why = (of: string) => r.flash.view(of).receipts.filter(x => !x.auxiliary).map(x => x.routeReason)
  return { ...r, talk, restart, why }
}

describe('重启以后，老对话回到原来的账号', () => {
  it.each([['你自己的对话', 'main', {}], ['子任务', CHILD, SUB], ['T3 的工作会话', 't3-work', {}]] as const)('%s', async (_name, id, meta) => {
    const r = await onB(id, meta)
    await r.restart(r.talk)
    const again = await r.resume(id)
    await r.say(again.agent, '第二轮')
    await r.say(again.agent, '第三轮')
    r.settled()
    expect(r.sent(id), r.trace(id)).toEqual([B, B, B])
    expect(r.why(id), '重启后第一笔就如实写“沿用原账号”').toEqual(['retained', 'retained'])
  })

  it('没有重启、只是关掉又打开的对话也一样', async () => {
    const r = await onB()
    await r.release(r.talk)
    await r.say((await r.resume('main')).agent, '第二轮')
    expect(r.sent('main'), r.trace('main')).toEqual([B, B])
  })

  it('重启后先起标题、先看面板，再发：仍回原账号', async () => {
    const r = await onB()
    await r.restart(r.talk)
    const again = await r.resume('main')
    r.flash.view('main')
    for await (const _ of r.ctx.llm.stream({ provider: 'smart-flash-live', model: 'flash-1214', sessionId: again.agent.session.id,
      purpose: 'session-title', messages: [{ role: 'user', content: [{ type: 'text', text: '起个标题' }] }] } as never)) { /* 读完 */ }
    await r.say(again.agent, '第二轮')
    expect(r.sent('main'), r.trace('main')).toEqual([B, B])
  })
})

describe('从别的对话分出来的，抄来的内容算谁的', () => {
  /** 父会话在乙上答过；从它分出来的都带着这段历史。 */
  const parentOnB = async () => {
    const r = await rig()
    await r.say((await r.start('first', {})).agent, '先占用甲')
    await r.say(r.parent, '父会话任务')
    expect([r.sent('first'), r.sent(PARENT)]).toEqual([[A], [B]])
    return r
  }

  it('带着父对话前文的子任务：不去挤父对话的账号，照新任务轮着分；自己答过以后，再派话、重启后再派话都回自己的账号', async () => {
    const r = await parentOnB()
    const kids = ['kid0', 'kid1', 'kid2', 'kid3'], at = () => kids.map(id => r.sent(id).at(-1))
    await r.forkTasks(kids, r.parent)
    expect(JSON.stringify(r.host.requests.at(-1)!.body.messages), '确实带着父对话的前文').toContain('父会话任务')
    const first = at()
    expect([...first].sort(), '两个账号各分到两个').toEqual([A, A, B, B])
    for (const id of kids) await r.sendOn(id, r.parent)
    expect(at()).toEqual(first)
    expect(kids.map(id => r.sent(id).length)).toEqual([2, 2, 2, 2])
    await r.reload()
    for (const id of [...kids].reverse()) await r.sendOn(id, r.parent)
    expect(at()).toEqual(first)
    r.settled()
  })

  it.each([
    ['侧对话', { origin: 'side', parentSession: SessionId(PARENT) }],
    ['回退出来的对话', { origin: 'rewind', parentSession: SessionId(PARENT) }],
    ['普通分叉', {}],
  ] as const)('%s：你自己接着聊同一段内容，去缓存所在的账号', async (_name, meta) => {
    const r = await parentOnB()
    const branch = await r.fork('branch', r.parent, meta)
    await r.say(branch.agent, '接着问')
    await r.release(branch)
    await r.reload()
    await r.say((await r.resume('branch')).agent, '重启后接着问')
    expect(r.sent('branch'), r.trace('branch')).toEqual([B, B])
    r.settled()
  })
})

describe('原账号已经不是那个账号：不能回去', () => {
  const row = (plan: EndpointPlan) => plan.endpoints.find(e => e.id === ROW_B)!
  type Rig = Awaited<ReturnType<typeof onB>>
  it.each<[string, (r: Rig) => Promise<unknown>]>([
    ['停用', r => r.edit(plan => { row(plan).enabled = false })],
    ['删掉', r => r.edit(plan => { plan.endpoints = plan.endpoints.filter(e => e.id !== ROW_B); plan.groups = plan.groups.filter(g => g.id !== 'ollama-second') })],
    ['额度用完', r => { r.left[B] = 0; return r.edit(() => {}) }],
    // 同一行换成余额少的丙：按新账号比余额，轮不到它。
    ['同一行换了 Key', r => { r.left[C] = 2; return r.edit(plan => { row(plan).providerRef = C }) }],
    ['这次运行里换走又换回', async r => {
      await r.edit(plan => { row(plan).providerRef = C })
      await r.edit(plan => { row(plan).providerRef = B })
    }],
  ])('%s', async (_name, change) => {
    const r = await onB()
    await r.restart(r.talk)
    await change(r)
    await r.say((await r.resume('main')).agent, '第二轮')
    expect(r.sent('main'), r.trace('main')).toEqual([B, A])
    expect(r.why('main')).not.toContain('retained')
    r.settled()
  })
})
