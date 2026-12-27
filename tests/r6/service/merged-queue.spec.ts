/** 合并后的重试和排队。走真实入口和本地假服务。 */
import { afterEach, expect, it } from 'vitest'
import { world, type World, HOUR, MIN, SEC } from './seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })

it.each([true, false])('自动等自己的账号，手选同一家订阅后发出，再切回自动，这一步失败（官方开着 %s）：开着走官方，关着等订阅', async on => {
  w = await world({ lines: { go: 1, ...on ? { pay: 1 } : {} } })
  await w.settle('P', 'go')
  const busy = await w.hold('busy', 'go')
  w.zero()
  await w.say('P')
  expect((await w.panel('P')).projection?.waitDetail?.paysFrom !== undefined).toBe(on)
  await w.pick('P', 'go')
  await busy.ok()
  expect(w.log()).toEqual(['P→go@0'])
  await w.pick('P', 'auto')
  await w.last('P').refuse(503, { after: 30 })
  await w.pass(30 * SEC)
  expect(w.log()).toEqual(['P→go@0', on ? 'P→pay@0 付费' : 'P→go@30'])
  expect(await w.afterStop()).toEqual([])
})

it('限流两小时，面板读到额度一小时后恢复：消息还要等满两小时，等待和账号显示同一时间', async () => {
  w = await world({ lines: { go: 1 } })
  w.zero()
  await w.say('P')
  await w.last('P').refuse(429, { after: 7200 })
  const two = Date.now() + 2 * HOUR
  w.readings.go.spent = { back: Date.now() + HOUR }
  await w.pass(MIN)
  await w.panel('P')
  const v = await w.panel('P')
  const account = v.accounts!.find(a => a.route === 'go')!
  const waiting = w.waiting('P')!
  await w.pass(2 * HOUR - MIN)
  expect(w.log()).toEqual(['P→go@0', 'P→go@7200'])
  expect([account.status?.until, waiting.until]).toEqual([two, two])
  expect(await w.afterStop()).toEqual([])
})

it('唯一的账号发回额度用完，服务商没说几点恢复，刷新用量也失败：新消息当场说明', async () => {
  w = await world({ lines: { go: 1 } })
  w.zero()
  const p = await w.say('P')
  w.readings.go.broken = true
  await w.last('P').refuse(429, { quota: true })
  await w.pass(5 * SEC)
  expect(w.log()).toEqual(['P→go@0'])
  expect([p.end, p.text]).toEqual(['error', expect.stringContaining('不知几点恢复')])
  expect(await w.afterStop()).toEqual([])
})

it('限流到点，空位已空，正在读额度：等的是读数，读完当场发', async () => {
  w = await world({ lines: { go: 1 } })
  w.zero()
  await w.say('P')
  await w.last('P').refuse(429, { after: 10 })
  w.readings.go.hold = true
  await w.pass(10 * SEC)
  expect(w.inFlight()).toBe(0)
  const reason = w.waiting('P')?.reason
  await w.pass(SEC)
  await w.answerReads()
  expect(w.log()).toEqual(['P→go@0', 'P→go@11'])
  expect(reason).toBe('quota_check')
  expect(await w.afterStop()).toEqual([])
})

it('额度 429 没说时间，正在核实用量：读数四秒后才回来，不能按猜的两秒提前再发', async () => {
  w = await world({ lines: { go: 1 } })
  w.zero()
  await w.say('P')
  w.readings.go = { left: 50, hold: true, spent: { back: Date.now() + HOUR } }
  await w.last('P').refuse(429, { quota: true })
  await w.pass(4 * SEC)
  await w.answerReads()
  expect(w.log()).toEqual(['P→go@0'])
  await w.pass(HOUR - 4 * SEC)
  expect(w.log()).toEqual(['P→go@0', 'P→go@3600'])
  expect(await w.afterStop()).toEqual([])
})

it('同一家连错八次，100 毫秒后另一家空出：当场改发，不被旧的两秒暂停挡住', async () => {
  w = await world({ lines: { go: 1, ol: 1 } })
  const x = await w.hold('busy', 'ol')
  w.zero()
  await w.say('P')
  for (let i = 0; i < 8; i++) {
    if (i) await w.pass(33 * SEC)
    await w.last('P').refuse(503, { after: 1 })
  }
  await w.pass(100)
  const at = w.now()
  await x.ok()
  expect(w.last('P')).toMatchObject({ line: 'ol', ms: at })
  expect(await w.afterStop()).toEqual([])
})
