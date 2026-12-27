import { afterEach, expect, it } from 'vitest'
import { SEC, world, type World } from './seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })

it.each([false, true])('官方空出时，给已恢复但本步在退避的订阅一次机会（再次被拒 %s）', async refused => {
  w = await world({ lines: { go: 1, pay: 1 } })
  const paid = await w.hold('busy', 'pay')
  await w.say('P')
  for (let i = 0; i < 4; i++) {
    expect(w.last('P').line).toBe('go')
    await w.last('P').refuse(429, { after: 1 })
    await w.pass(SEC)
  }
  // 线路已恢复，本步退避到第 5 秒。没有其他选择时仍须等。
  await w.pass(500)
  expect(w.log('P')).toHaveLength(4)
  await paid.ok()
  expect(w.last('P')).toMatchObject({ line: 'go', ms: 4500, open: true })
  expect(w.paid('P')).toBe(0)
  if (refused) {
    await w.last('P').refuse(429, { after: 10 })
    await w.pass(SEC)
    expect(w.last('P').line).toBe('pay')
  }
  await w.last('P').ok()
  expect(w.paid('P')).toBe(Number(refused))
  expect(await w.afterStop()).toEqual([])
})