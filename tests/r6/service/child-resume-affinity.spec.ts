/**
 * 同一父级对同一子会话做完一轮、释放、再派话：应回到这个子会话原来的订阅账号。
 * 真实的 Smart Flash 插件入口、DSH 会话循环、落盘恢复和 session/disposed；只有上游网络、凭据、额度是假的。
 * 两个 Ollama 账号余额相同。父会话先用甲，所以子会话第一轮按「用得少的先」落在乙：子账号和父账号不同。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { A, B, C, CHILD, PARENT, ROW_B, USE_TOOL, closeAll, rig } from './home-account-rig.ts'

afterEach(closeAll)

/** 父在甲、子在乙，各做完一轮。 */
async function firstRound(task = '第一轮任务') {
  const r = await rig()
  await r.say(r.parent, '父会话任务')
  const child = await r.start(CHILD)
  await r.say(child.agent, task)
  expect([r.sent(PARENT)[0], r.sent(CHILD)[0]], '子会话第一轮不跟父账号').toEqual([A, B])
  return { ...r, child }
}

describe('同一子会话释放后再派话，回到原订阅账号', () => {
  it('对照：没有释放时，第二轮留在原账号', async () => {
    const r = await firstRound()
    await r.say(r.child.agent, '第二轮任务')
    expect(r.sent(CHILD), r.trace()).toEqual([B, B])
    r.settled()
  })

  it('做完一轮、释放、再派话：仍用原账号，不改走父账号', async () => {
    const r = await firstRound()
    await r.release(r.child)
    const again = await r.resume(CHILD)
    await r.say(again.agent, '第二轮任务')
    expect(JSON.stringify(r.host.requests.at(-1)!.body.messages), '接的是同一份历史').toContain('第一轮任务')
    r.settled()
    expect(r.sent(CHILD), r.trace()).toEqual([B, B])
  })

  it('只打开再关闭不丢线索，恢复后写沿用原账号', async () => {
    const r=await firstRound()
    await r.release(r.child)
    // Opening to inspect or change the model does not itself send an inference request.
    const silent=await r.resume(CHILD)
    expect(r.flash.view(CHILD).receipts).toHaveLength(0)
    await r.release(silent)
    const again=await r.resume(CHILD)
    await r.say(again.agent,'接着做')
    await r.say(again.agent,'保持当前任务')
    expect(r.sent(CHILD),r.trace()).toEqual([B,B,B])
    expect(r.flash.view(CHILD).receipts.map(x=>x.routeReason)).toEqual(['retained','retained'])
    expect(r.flash.view(PARENT).preferredEndpoint).not.toBe(ROW_B)
    r.settled()
  })

  it('同一父级的两个子会话，各回各的账号', async () => {
    const r = await firstRound()
    const other = await r.start('other')
    await r.say(other.agent, '另一个任务')
    expect(r.sent('other')).toEqual([A])
    await r.release(r.child)
    await r.release(other)
    for (const id of ['other', CHILD]) await r.say((await r.resume(id)).agent, '第二轮任务')
    r.settled()
    expect({ other: r.sent('other'), child: r.sent(CHILD) }, r.trace()).toEqual({ other: [A, A], child: [B, B] })
  })

  it('DSH 自己的子智能体管理器：自然做完就释放，send_message 再派话仍用原账号', async () => {
    const r = await rig()
    await r.say(r.parent, '父会话任务')
    const { signal } = new AbortController()
    const id = SessionId(CHILD)
    r.ctx.subagents.registerProvider({
      name: 'offline-local', inheritsParentContext: false, continuable: true,
      capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
    } as never)
    const first = await r.ctx.subagents.startActivation({
      provider: 'offline-local', label: 'offline', childId: id, parent: r.parent, signal, delivery: 'caller',
      prompt: [{ type: 'text', text: '第一轮任务' }],
    })
    expect((await first.result).stopReason).toBe('completed')
    expect([r.sent(PARENT)[0], ...r.sent(CHILD)]).toEqual([A, B])
    expect(r.disposed, '没有人手动释放，做完就释放了').toEqual([CHILD])
    const ended = new Promise<string>(resolve => { r.ctx.on('subagent/end', info => { if (info.id === id) resolve(info.stopReason) }) })
    await r.letGo(CHILD)
    await r.ctx.subagents.sendMessage(r.parent, id, [{ type: 'text', text: '第二轮任务' }], { signal })
    expect(await ended).toBe('completed')
    await r.parent.whenIdle()
    expect(r.disposed).toEqual([CHILD, CHILD])
    r.settled()
    expect(r.sent(CHILD), r.trace()).toEqual([B, B])
  })
})

describe('记住账号不能带来的副作用', () => {
  it('工具执行的间隙和释放之后都不占并发，一轮之内不换账号', async () => {
    const r = await firstRound(USE_TOOL)
    await r.release(r.child)
    expect(r.flash.view(PARENT).capacity?.totalInFlight).toBe(0)
    await r.say((await r.resume(CHILD)).agent, USE_TOOL)
    expect(r.seatsInTool).toEqual([0, 0])
    const [a1, a2, b1, b2, ...more] = r.sent(CHILD)
    expect([a1 === a2, b1 === b2, more.length], r.trace()).toEqual([true, true, 0])
    r.settled()
  })

  it('释放时回执清空，再派话只有新一轮的回执', async () => {
    const r = await firstRound()
    expect(r.flash.view(CHILD).receipts).toHaveLength(1)
    await r.release(r.child)
    expect(r.flash.view(CHILD).receipts).toEqual([])
    await r.say((await r.resume(CHILD)).agent, '第二轮任务')
    expect(r.flash.view(CHILD).receipts).toMatchObject([{ state: 'ok', provider: B, routeReason: 'retained' }])
    r.settled()
  })
})

describe('原账号不能用时照常换号，不等、不报错', () => {
  type Rig = Awaited<ReturnType<typeof firstRound>>
  const row = (plan: EndpointPlan) => plan.endpoints.find(e => e.id === ROW_B)!
  it.each<[string, (r: Rig) => Promise<unknown>]>([
    ['原账号停用', r => r.edit(plan => { row(plan).enabled = false })],
    ['原账号额度用完', r => { r.left[B] = 0; return r.edit(() => {}) }],
    // Same row id, another account with little left: it competes as a new account and loses on balance.
    ['同一行改绑成余额少的别的账号', r => { r.left[C] = 2; return r.edit(plan => { row(plan).providerRef = C }) }],
  ])('%s', async (_name, change) => {
    const r = await firstRound()
    await r.release(r.child)
    await change(r)
    await r.say((await r.resume(CHILD)).agent, '第二轮任务')
    expect(r.sent(CHILD), r.trace()).toEqual([B, A])
    expect(r.flash.view(CHILD).receipts.some(row=>row.routeReason==='retained')).toBe(false)
    r.settled()
  })
})
