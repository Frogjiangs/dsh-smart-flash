/** 官方那一笔没成、可能已经扣了钱（500 这类）以后：这一步只等订阅，谁开的一轮都一样，官方最多这一笔，自动继续一笔不付。
 * 答到一半断开、DSH 重做他刚发的那条，两分钟里等不到订阅就停下来问他。没接单的（503、429）见 pay-free。
 * 真实插件入口、本地假上游、模拟时钟。 */
import { afterEach, describe, expect, it } from 'vitest'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { HOUR, MIN, SEC, world, type Job, type World } from './seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })
const clean = async () => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])

const OWN = ['刚发的消息', '工具做完后的下一步'] as const
/** `P` 的这一步在官方上占着一笔，时间从这笔发出算起。订阅只有一个 Go：满着（`X` 占着），或者额度用完，多久以后恢复。 */
async function onOfficial(how: typeof OWN[number], go: number | '满着') {
  w = await world({ lines: { go: 1, pay: 3 } })
  if (how === '工具做完后的下一步') {
    await w.say('P')
    await w.last('P').tool()
    await w.pass(SEC)
  }
  if (go === '满着') await w.hold('X', 'go')
  else {
    w.readings.go.spent = { back: Date.now() + go }
    await w.rpc({ kind: 'refresh' })
  }
  w.zero()
  const job = how === '刚发的消息' ? await w.say('P') : await w.next('P')
  // 原账号满着，先等它两分钟。
  if (!w.posts.length) await w.pass(2 * MIN + 50)
  const t0 = w.last('P').ms
  const t = {
    job, sent: () => w.posts.filter(p => p.who === 'P').map(p => `${p.line}@${Math.round((p.ms - t0) / SEC)}`),
    free: () => w.jobs.find(j => j.who === 'X' && j.running)!.stop(),
  }
  expect(t.sent()).toEqual(['pay@0'])
  return t
}

describe('用户自己开的一轮：官方那一笔没成，可能已经扣了钱', () => {
  it.each(OWN)('%s，订阅额度三小时后才恢复：一直等到它，不再付', async how => {
    const t = await onOfficial(how, 3 * HOUR)
    await w.pass(10 * SEC)
    await w.last('P').refuse(500)
    await w.pass(3 * HOUR)
    expect(t.sent()).toEqual(['pay@0', 'go@10800'])
    await w.last('P').ok()
    expect(t.job.end).toBe('stop')
    await clean()
  })

  it.each(OWN)('%s，订阅 60 秒后恢复：等到它，不再付', async how => {
    const t = await onOfficial(how, MIN)
    await w.last('P').refuse(500)
    await w.pass(59 * SEC)
    expect(t.job.running).toBe(true)
    await w.pass(SEC + 50)
    expect(t.sent()).toEqual(['pay@0', 'go@60'])
    await w.last('P').ok()
    expect(t.job.end).toBe('stop')
    await clean()
  })

  it.each(OWN)('%s，订阅满着，后来空出来：马上用它，不再付', async how => {
    const t = await onOfficial(how, '满着')
    await w.last('P').refuse(500)
    await w.pass(100 * SEC)
    await t.free()
    expect(t.sent()).toEqual(['pay@0', 'go@100'])
    await w.last('P').ok()
    expect(t.job.end).toBe('stop')
    await clean()
  })

  it.each(OWN)('%s，订阅那条线一直报错：接着去试它，官方只付一笔', async how => {
    w = await world({ lines: { go: 1, pay: 3 } })
    if (how === '工具做完后的下一步') {
      await w.say('P')
      await w.last('P').tool()
    }
    w.zero()
    const job = how === '刚发的消息' ? await w.say('P') : await w.next('P')
    while (w.now() < 10 * MIN) {
      if (w.last('P').open) await w.last('P').refuse(500)
      await w.pass(SEC)
    }
    expect([w.paid(), job.running]).toEqual([1, true])
    expect(w.posts.filter(p => p.line === 'go').length, '官方没成以后还试过订阅').toBeGreaterThan(5)
    await clean()
  })

  it('刚发的消息，答到一半断开，DSH 自己重做：订阅两分钟里等不到，当场停下来问', async () => {
    const t = await onOfficial('刚发的消息', 3 * HOUR)
    await w.last('P').cut()
    await w.pass(5 * SEC)
    const again = await w.redo('P')
    expect([again.running, again.end, again.code]).toEqual([false, 'error', 'STREAM_CLOSED'])
    expect(again.text).toContain('这一步已经用过官方余额，不会自动再用')
    await w.pass(4 * HOUR)
    expect(t.sent()).toEqual(['pay@0'])
    await clean()
  })
  it('工具做完后的下一步，答到一半断开，DSH 自己重做：等到订阅恢复，不再付', async () => {
    const t = await onOfficial('工具做完后的下一步', 3 * HOUR)
    await w.last('P').cut()
    await w.pass(5 * SEC)
    const again = await w.redo('P')
    await w.pass(3 * HOUR)
    expect(t.sent()).toEqual(['pay@0', 'go@10800'])
    await w.last('P').ok()
    expect(again.end).toBe('stop')
    await clean()
  })

  it('断网十分钟，官方也连不上：和没开官方时一样等网络，网一通自己接着做，不用他来点', async () => {
    w = await world({ lines: { go: 1, pay: 3 } })
    await w.say('P')
    await w.last('P').tool()
    await w.pass(SEC)
    w.zero()
    const job = await w.next('P')
    while (w.now() < 10 * MIN) {
      if (w.last('P').open) await w.last('P').drop()
      await w.pass(SEC)
    }
    expect([job.running, w.paid()], '网断着就接着等，官方只试过一次').toEqual([true, 1])
    while (!w.last('P').open) await w.pass(SEC)
    await w.last('P').ok()
    expect([job.end, w.paid()]).toEqual(['stop', 1])
    await clean()
  })

  it('刚发的消息碰上断网：照旧十几秒就说是网络，不扯到付费', async () => {
    w = await world({ lines: { go: 1, pay: 3 } })
    w.zero()
    const job = await w.say('P')
    while (job.running && w.now() < 10 * MIN) {
      if (w.last('P').open) await w.last('P').drop()
      await w.pass(SEC)
    }
    expect(job.endMs!).toBeLessThan(20 * SEC)
    expect(job.text).toBe('连不上服务商，可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。')
    expect(w.paid()).toBe(1)
    await clean()
  })

  it('他决定再付：重发是新的一步，才再付一笔；不重发就一直是一笔', async () => {
    const t = await onOfficial('刚发的消息', 3 * HOUR)
    await w.last('P').refuse(500)
    await w.pass(10 * MIN)
    expect(t.sent()).toEqual(['pay@0'])
    await t.job.stop()
    const again = await w.say('P')
    expect(t.sent()).toEqual(['pay@0', 'pay@600'])
    await w.last('P').ok()
    expect(again.end).toBe('stop')
    await clean()
  })

  it('等订阅的时候关掉官方、再按停止：都马上生效，一笔不多', async () => {
    const t = await onOfficial('工具做完后的下一步', '满着')
    await w.last('P').refuse(500)
    await w.pass(MIN)
    await w.switchOfficial(false)
    await w.pass(10 * SEC)
    expect(t.job.running, '关掉官方不耽误接着等订阅').toBe(true)
    await t.job.stop()
    expect(t.job.end).toBe('aborted')
    await t.free()
    await w.pass(HOUR)
    expect(t.sent()).toEqual(['pay@0'])
    await clean()
  })
})

describe('没人盯着的，也一样等订阅', () => {
  const lines = { go: 1, pay: 3 } as const
  /** `who` 的这一步走了官方，没成；Go 第 600 秒恢复，用它答完。 */
  async function waits(who: string, start: () => Promise<Job>) {
    w.readings.go.spent = { back: Date.now() + 10 * MIN }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const job = await start()
    expect(w.log(who)).toEqual([`${who}→pay@0 付费`])
    await w.last(who).refuse(500)
    await w.pass(10 * MIN + 50)
    expect(w.log(who)).toEqual([`${who}→pay@0 付费`, `${who}→go@600`])
    await w.last(who).ok()
    expect(job.end).toBe('stop')
    await clean()
  }

  it.each(['goal', 'schedule', 'session-auto-resume'])('%s 开的一轮', async kind => {
    w = await world({ lines })
    await waits('G', () => w.auto('G', kind))
  })
  it.each(['goal', 'schedule', 'session-auto-resume'])('%s 开的一轮，工具做完后的下一步', async kind => {
    w = await world({ lines })
    await w.say('G')
    await w.last('G').ok()
    await w.auto('G', kind)
    await w.last('G').tool()
    await waits('G', () => w.next('G'))
  })
  it('子任务', async () => {
    w = await world({ lines })
    w.child('C', 'M')
    await waits('C', () => w.auto('C', 'agent-message'))
  })
  it('T3 的工作会话：即使挂着桥接观察者也绝不付费，只等订阅恢复（0.5.0 INV-04.3）', async () => {
    w = await world({ lines })
    const marks = w.t3('t3-a')
    w.readings.go.spent = { back: Date.now() + 10 * MIN }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const job = await w.auto('t3-a', 'agent-message')
    await w.pass(10 * MIN - 50)
    expect([w.log('t3-a'), w.paid('t3-a')]).toEqual([[], 0])
    await w.pass(100)
    expect(w.log('t3-a')).toEqual(['t3-a→go@600'])
    await w.last('t3-a').ok()
    expect([job.end, w.paid('t3-a')]).toEqual(['stop', 0])
    marks.unwatch(); marks.unmark()
    await clean()
  })
  it('一轮跑到一半压缩过，看不出是谁开的：当作没人盯着', async () => {
    w = await world({ lines })
    await w.say('P')
    await w.last('P').ok()
    await w.compact('P', 'auto')
    w.talk('P').history.push(
      { role: 'assistant', id: 'a-1', source: { provider: LIVE_PROVIDER, model: LIVE_MODEL }, content: [{ type: 'tool-call', id: 'c-1', name: 'look', arguments: '{}' }] },
      { role: 'tool', id: 't-1', toolCallId: 'c-1', content: [{ type: 'text', text: 'result' }] })
    await waits('P', () => w.next('P'))
  })
})

describe('官方那一笔断在半路后手动继续（0.5.0 移除 goal-resume 后）', () => {
  it('同一轮断在半路后手动重做，订阅未恢复前不重扣官方，恢复后走订阅答完，官方始终只有那一笔', async () => {
    w = await world({ lines: { go: 1, pay: 3 } })
    w.readings.go.spent = { back: Date.now() + 10 * MIN }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const first = await w.say('P')
    expect(w.log('P')).toEqual(['P→pay@0 付费'])
    await w.last('P').cut()
    expect(first.end).toBe('error')
    await w.pass(5 * SEC)
    // 订阅还没恢复时手动重做同一步：绝不再走官方重扣。
    const retry1 = await w.redo('P')
    expect([retry1.running, retry1.end, w.paid('P')]).toEqual([false, 'error', 1])
    // 订阅恢复后再次手动重做同一步：走订阅答完，官方始终只有最初那一笔。
    await w.pass(10 * MIN)
    const retry2 = await w.redo('P')
    await w.pass(SEC)
    expect(w.last('P').line).toBe('go')
    await w.last('P').ok()
    expect([retry2.end, w.paid('P')]).toEqual(['stop', 1])
    await clean()
  })
})
