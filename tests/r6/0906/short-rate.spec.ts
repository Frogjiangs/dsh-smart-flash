/** A one-second provider timer may complete before the first automatic charge. Exercise the complete send loop. */
import { afterEach, expect, it } from 'vitest'
import { SEC, world, type World } from '../service/seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })
const attempts = (who = 'P') => w.posts.filter(p => p.who === who).map(p => [p.line, p.ms])
const start = async () => {
  w = await world({ lines: { go: 1, pay: 1 } })
  const job = await w.say('P')
  expect(attempts()).toEqual([['go', 0]])
  return job
}

it.each([0, 1200])('订阅明确要求等一秒，首次答复耗时 %i 毫秒，等到点再试订阅', async delay => {
  const job = await start()
  await w.pass(delay)
  await w.last('P').refuse(429, { after: 1 })
  const until = Date.now() + SEC
  await w.pass(SEC - 1)
  expect(attempts()).toEqual([['go', 0]])
  expect(w.waiting('P')).toMatchObject({ reason: 'rate_limited', until })
  expect((await w.panel('P')).projection?.waitDetail).toMatchObject({ paysFrom: until, keyWait: true })
  await w.pass(1)
  expect(attempts()).toEqual([['go', 0], ['go', delay + SEC]])
  await w.last('P').ok()
  expect(job.end).toBe('stop')
  expect(w.paid()).toBe(0)
  expect(await w.afterStop()).toEqual([])
})

it('第一次短限流后再被拒，不为同一步多等一轮或重复扣费', async () => {
  await start()
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(SEC)
  expect(w.last('P').line).toBe('go')
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(100)
  expect(w.last('P')).toMatchObject({ line: 'pay', open: true })
  await w.last('P').ok()
  await w.pass(2 * SEC)
  expect(w.paid()).toBe(1)
  expect(w.log('P')).toHaveLength(3)
})

it('等到点之前停止，原订阅和余额都不会再收到这条', async () => {
  const job = await start()
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(SEC - 1)
  await job.stop()
  await w.pass(3 * SEC)
  expect(attempts()).toEqual([['go', 0]])
  expect(w.waiting('P')).toBeUndefined()
  expect(w.inFlight()).toBe(0)
  expect(await w.afterStop()).toEqual([])
})

it('等待时关掉官方余额，订阅再次限流也不扣费', async () => {
  const job = await start()
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(250)
  await w.switchOfficial(false)
  expect((await w.panel('P')).projection?.waitDetail?.paysFrom).toBeUndefined()
  await w.pass(750)
  expect(attempts()).toEqual([['go', 0], ['go', SEC]])
  await w.last('P').refuse(429, { after: 5 })
  await w.pass(2 * SEC)
  await job.stop()
  expect(w.paid()).toBe(0)
})

it('另一家订阅先空出来就立即使用，不多等一秒', async () => {
  w = await world({ lines: { go: 1, ol: 1, pay: 1 } })
  const held = await w.hold('other', 'ol')
  await w.say('P')
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(225)
  expect(attempts()).toEqual([['go', 0]])
  await held.ok()
  expect(attempts()).toEqual([['go', 0], ['ol', 225]])
  await w.last('P').ok()
  expect(w.paid()).toBe(0)
})

it('另一条消息遇到同一个短限流，只等剩下的时间', async () => {
  const first = await start()
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(600)
  await first.stop()
  await w.say('Q')
  expect(w.log('Q')).toHaveLength(0)
  await w.pass(400)
  expect(w.last('Q')).toMatchObject({ line: 'go', ms: SEC })
  await w.last('Q').ok()
  expect(w.paid()).toBe(0)
})

it.each([
  [1001, 'auto', 'pay'],
  [1000, 'auto', 'go'],
  [999, 'auto', 'go'],
  [1000, 'official', 'pay'],
] as const)('两秒退避还剩 %i 毫秒时，新消息选择 %s', async (remaining, pick, line) => {
  await start()
  await w.failAndLeave(w.last('P'), 429, { after: 2 })
  const opened = 2 * SEC - remaining
  await w.pass(opened)
  if (pick === 'official') await w.pick('Q', pick)
  const job = await w.say('Q')
  if (line === 'go') {
    expect(attempts('Q')).toEqual([])
    await w.pass(remaining - 1)
    expect(attempts('Q')).toEqual([])
    await w.pass(1)
  }
  expect(attempts('Q')).toEqual([[line, line === 'go' ? 2 * SEC : opened]])
  await w.last('Q').ok()
  expect(job.end).toBe('stop')
  expect(w.paid()).toBe(line === 'pay' ? 1 : 0)
})

it.each([[429, 2], [429, undefined], [401, 1], [503, 1]] as const)('拒绝 %i、提示 %s 秒，不额外等待', async (status, after) => {
  await start()
  await w.last('P').refuse(status, after === undefined ? {} : { after })
  expect(attempts()).toEqual([['go', 0], ['pay', 0]])
  await w.last('P').ok()
  expect(w.paid()).toBe(1)
})

it('手选官方余额立即生效', async () => {
  await start()
  await w.last('P').refuse(429, { after: 1 })
  await w.pass(350)
  await w.pick('P', 'official')
  expect(attempts()).toEqual([['go', 0], ['pay', 350]])
  await w.last('P').ok()
})

it('自动拿到官方席位后、发送前重新启用订阅，这一步只走订阅', async () => {
  w = await world({ lines: { go: 1, pay: 1 } })
  await w.edit(rows => { rows.get('go')!.enabled = false })
  const gate = Promise.withResolvers<void>()
  let reached = false
  w.wire.beforeGate = (who, line) => {
    if (who !== 'P' || line !== 'pay') return
    reached = true
    return gate.promise
  }
  const job = await w.say('P')
  try {
    expect([reached, w.inFlight(), attempts()]).toEqual([true, 1, []])
    await w.edit(rows => { rows.get('go')!.enabled = true })
  } finally { gate.resolve() }
  await w.pass()
  expect(attempts()).toEqual([['go', 0]])
  await w.last('P').ok()
  expect(job.end).toBe('stop')
  expect(w.inFlight()).toBe(0)
})
