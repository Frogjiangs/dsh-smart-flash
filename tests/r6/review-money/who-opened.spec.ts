/** 第二席复核：不管一轮是谁开的，官方没接单都接着等，不停下来。停下来主对话就空闲了，后台子任务一做完，DSH 自己另开一轮，
 * 官方又付一笔，没人点过。
 * 走 seat-decision-rig 的真实插件入口。DSH 主循环的行为照 dsh-agent-loop/src/agent.ts 和 dsh-subagent/src/manager.ts：
 * 在跑时来的通知排进下一步；空闲时（做完、出错都算空闲）来的通知自己开一轮。 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { HOUR, MIN, SEC, world, type Job, type World } from '../service/seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })

let n = 0
const text = (t: string) => [{ type: 'text', text: t }]
const u = (kind: string) => ({ role: 'user', id: `u-${++n}`, source: { kind, ...kind === 'agent-message' ? { form: 'relay', senderSessionId: 'C' } : {} }, content: kind === 'retry' ? [] : text('go on') })
const said = () => ({ role: 'assistant', id: `a-${++n}`, source: { provider: LIVE_PROVIDER, model: LIVE_MODEL }, content: text('answer') })
const tool = (): object[] => {
  const id = `call-${++n}`
  return [{ role: 'assistant', id: `a-${++n}`, source: { provider: LIVE_PROVIDER, model: LIVE_MODEL }, content: [{ type: 'text', text: 'let me look' }, { type: 'tool-call', id, name: 'look', arguments: '{}' }] },
    { role: 'tool', id: `t-${++n}`, toolCallId: id, content: text('result') }]
}

/** 从现在起官方每一笔都答 503。 */
const down = () => {
  w.wire.serve = post => !post.paid ? undefined : (async function* () {
    post.open = false
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: 503, message: '503: overloaded' } } } as StreamChunk
  })()
}

/** 每种历史：订阅额度三小时后才恢复，官方一直答 503。 */
const SHAPES: [string, () => object[]][] = [
  ['用户刚发', () => [u('user')]],
  ['用户开的，工具后', () => [u('user'), ...tool()]],
  ['用户开的，工具后，子任务发话', () => [u('user'), ...tool(), u('agent-message')]],
  ['用户开的，工具后，子任务做完通知', () => [u('user'), ...tool(), u('subagent-settled')]],
  ['上一轮说完了，子任务发话开的新一轮', () => [u('user'), said(), u('agent-message')]],
  ['上一轮说完了，子任务发话开的新一轮，工具后', () => [u('user'), said(), u('agent-message'), ...tool()]],
  ['上一轮说完了，子任务做完通知开的新一轮', () => [u('user'), said(), u('subagent-settled')]],
  ['上一轮说完了，子任务做完通知开的新一轮，工具后', () => [u('user'), said(), u('subagent-settled'), ...tool()]],
  ['上一轮说完了，后台命令做完开的新一轮', () => [u('user'), said(), u('tool-jobs')]],
  ['上一轮停在工具后（出错或按了停止），子任务发话开的新一轮', () => [u('user'), ...tool(), u('agent-message')]],
  ['上一轮停在工具后，子任务发话开的新一轮，工具后', () => [u('user'), ...tool(), u('agent-message'), ...tool()]],
  ['目标开的', () => [u('user'), said(), u('goal')]],
  ['目标开的，工具后', () => [u('user'), said(), u('goal'), ...tool()]],
  ['目标开的，工具后，子任务发话', () => [u('user'), said(), u('goal'), ...tool(), u('agent-message')]],
  ['用户的一轮停在工具后，接着目标开的，工具后', () => [u('user'), ...tool(), u('goal'), ...tool()]],
  ['目标开的，他插了一句，工具后', () => [u('goal'), ...tool(), u('user'), ...tool()]],
  ['定时开的，工具后', () => [u('user'), said(), u('schedule'), ...tool()]],
  ['重启后自己续的，工具后', () => [u('user'), ...tool(), u('session-auto-resume'), ...tool()]],
  ['压缩过，工具后', () => [u('compact-checkpoint'), ...tool()]],
  ['压缩过，工具后，他点了继续生成', () => [u('compact-checkpoint'), ...tool(), u('retry')]],
  ['目标开的，工具后，他点了继续生成', () => [u('goal'), ...tool(), u('retry')]],
  ['用户开的，工具后，他点了继续生成', () => [u('user'), ...tool(), u('retry')]],
]

it('每种开头：官方没接单、订阅额度用完，都接着等；官方一好，几十秒里就答完，真付一笔', async () => {
  const table: string[] = []
  for (const [name, make] of SHAPES) {
    w = await world({ lines: { go: 1, pay: 3 } })
    w.talk('P')
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const job = await w.ask('P', make())
    expect(w.paid(), name).toBe(1)
    down()
    await w.last('P').refuse(503)
    await w.pass(2 * MIN + SEC)
    const knocks = w.paid()
    table.push(`${name.padEnd(30, '　')} 两分钟里官方收到 ${knocks} 次　${job.running ? '接着等' : `停下：${job.text}`}`)
    w.wire.serve = undefined
    await w.pass(75 * SEC)
    expect([name, job.running, w.paid(), w.last('P').open]).toEqual([name, true, knocks + 1, true])
    await w.last('P').ok()
    expect([name, job.end]).toEqual([name, 'stop'])
    await w.close()
  }
  console.log('[开头]\n' + table.join('\n'))
  w = undefined as never
})

/** 主对话 `P` 的一步在官方上没成以后，`count` 个后台子任务每隔 `every` 做完一个（DSH 的完成通知）。 */
async function settles(first: Job, count: number, every: number, kind: string, answer: () => Promise<void>) {
  let job = first, rounds = 0
  const held: object[] = []
  const history = () => (job.end === 'stop' || job.end === 'tool-calls' ? w.talk('P').history : w.talk('P').asked!) as object[]
  for (let i = 0; i < count; i++) {
    await w.pass(every)
    if (job.running) { held.push(u(kind)); continue }
    rounds++
    job = await w.ask('P', [...history(), ...held.splice(0), u(kind)])
    if (w.posts.length && w.last('P').open) await answer()
  }
  return { job, rounds }
}
async function start(how: '刚发的消息' | '工具后的下一步', back: number) {
  w = await world({ lines: { go: 1, pay: 3 } })
  if (how === '工具后的下一步') { await w.say('P'); await w.last('P').tool(); await w.pass(SEC) }
  w.readings.go.spent = { back: Date.now() + back }
  await w.rpc({ kind: 'refresh' })
  w.zero()
  return how === '刚发的消息' ? await w.say('P') : await w.next('P')
}

describe('官方没成以后，子任务一个个做完', () => {
  it.each([['刚发的消息', 'subagent-settled'], ['工具后的下一步', 'subagent-settled'], ['工具后的下一步', 'agent-message']] as const)(
    '%s，%s：官方一直 503，订阅三小时后恢复，二十个子任务五分钟一个', async (how, kind) => {
      const job = await start(how, 3 * HOUR)
      down()
      await w.last('P').refuse(503)
      const r = await settles(job, 20, 5 * MIN, kind, () => w.last('P').refuse(503))
      console.log(`[叫醒 ${how} ${kind}] 官方收到 ${w.paid()} 次，全是 503；DSH 自己又开了 ${r.rounds} 轮，最后一步 ${r.job.running ? '还在等' : r.job.end}`)
      expect([r.rounds, r.job.running]).toEqual([0, true])
      await r.job.stop()
    })

  it.each(['刚发的消息', '工具后的下一步'] as const)('%s：官方答到一半断开，DSH 重做后停下；十秒后一个子任务做完，官方又好了', async how => {
    const first = await start(how, 3 * HOUR)
    await w.last('P').cut()
    await w.pass(SEC)
    const again = await w.redo('P')
    await w.pass(10 * SEC)
    const text = again.text
    const r = await settles(again, 1, 10 * SEC, 'subagent-settled', () => w.last('P').ok())
    console.log(`[断开 ${how}] 第一次 ${first.end}/${first.code}；重做 ${again.running ? '还在等' : again.end + '/' + again.code}：${text ?? ''}\n　　之后官方共 ${w.paid()} 笔，DSH 自己又开 ${r.rounds} 轮，没人点过。${w.log('P').join(' ')}`)
    // 和 0.4.36 一样：刚发的消息当场停下问他，工具后的下一步接着等。
    expect([w.paid(), r.rounds]).toEqual(how === '刚发的消息' ? [2, 1] : [1, 0])
    await r.job.stop()
  })
})
