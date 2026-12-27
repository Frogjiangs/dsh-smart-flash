/** 一条线 45 秒没出字，这条新消息先换别家；别家要等几小时才恢复时，不能再也不找原来那条：它可能一分钟后就好了。
 * 来自“忙的一天”第 69 局：手选 Go，一个账号挂着、另一个额度用完，消息等了 70 分钟，挂的那个其实 5 分钟后就空着。 */
import { afterEach, expect, it } from 'vitest'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })

/** 两个 Go：第二个额度用完，`back` 之后才恢复；第一个收下请求不出字。 */
async function silent(back = 3 * HOUR) {
  w = await world({ lines: { go: 1, go2: 1 }, watchdogs: true })
  w.readings.go2.spent = { back: Date.now() + back }
  await w.rpc({ kind: 'refresh' })
  w.zero()
  const job = await w.say('me')
  await w.pass(50 * SEC)
  expect(w.log()).toEqual(['me→go@0'])
  expect(w.posts[0]!.dropped).toBe(true)
  return { w, job }
}

it('没出字的那条好了，就回去发，不陪着等几小时', async () => {
  const { w, job } = await silent()
  await w.pass(90 * SEC)
  expect(w.posts.map(p => p.line)).toEqual(['go', 'go'])
  await w.posts[1]!.ok()
  expect(job.end).toBe('stop')
  expect(w.posts.length).toBe(2)
  expect(await w.afterStop()).toEqual([])
})

it('等的时候停止，之后不再发', async () => {
  const { w, job } = await silent()
  await job.stop()
  await w.pass(5 * MIN)
  expect(job.end).toBe('aborted')
  expect(w.posts.length).toBe(1)
  expect(await w.afterStop()).toEqual([])
})

it('一直挂死的线，将近六小时里最多发 10 次；别家一恢复就发过去', async () => {
  const { w, job } = await silent(5.9 * HOUR)
  await w.pass(5.8 * HOUR)
  expect(job.running).toBe(true)
  expect(new Set(w.posts.map(p => p.line))).toEqual(new Set(['go']))
  expect(w.posts.length).toBeGreaterThan(3)
  expect(w.posts.length).toBeLessThanOrEqual(10)
  await w.pass(0.1 * HOUR - 45 * SEC)
  expect(w.last('me').line).toBe('go2')
  await w.last('me').ok()
  expect(job.end).toBe('stop')
})

it('只有一条线：照旧 45 秒当场说，不自己再发', async () => {
  w = await world({ lines: { go: 1 }, watchdogs: true })
  const job = await w.say('me')
  await w.pass(50 * SEC)
  expect(job).toMatchObject({ end: 'error', text: '这条线路连接后 45 秒没有开始回答，已经断开。请稍后再发。' })
  await w.pass(10 * MIN)
  expect(w.posts.length).toBe(1)
})
