import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { DEFAULT_WARM_INTERVAL_MS as interval } from '../../../subscription/session-warmer.ts'
import { readV2Config } from '../../../subscription/storage/v2-store.ts'
import { settle } from '../clock.ts'
import { followup } from './host-fixture.ts'
import { HOUR, LONG, open } from './stop-check-rig.ts'

it.each(['还没回包', '出了半个字'] as const)('保温%s时关掉，没存上再重试：当场取消并还位，重试和重开都不再发，官方和按量零笔', async phase => {
  const h = await open()
  await h.say('main', LONG, 'go')
  expect(h.posts.map(p => [p.who, p.warm])).toEqual([['go', false]])
  h.up.answer = p => p.warm ? phase === '还没回包' ? 'hold' : 'half' : 'ok'
  await h.pass(interval); await settle(() => h.posts.length < 2)
  const warm = h.posts[1]!
  expect([warm.who, warm.warm, warm.signal.aborted, await h.inFlight()]).toEqual(['go', true, false, 1])

  const dir = join(h.home, 'state', 'smart-flash-v2')
  expect(existsSync(dir)).toBe(false)
  writeFileSync(dir, '挡住配置目录')
  const off = await h.rpc({ kind: 'setKeepWarm', on: false }, 'other')
  await settle()
  expect({ on: off.keepWarm?.on, unsaved: off.keepWarm?.offUnsaved, aborted: warm.signal.aborted, inFlight: await h.inFlight() })
    .toEqual({ on: false, unsaved: expect.stringContaining('没存上'), aborted: true, inFlight: 0 })
  // 迟到的成功答复不算保温，也不引出下一笔。
  for (const go of h.late) go()
  h.up.answer = () => 'ok'
  await settle(); await h.pass(3 * interval)
  // 还是存不上，再点一次重试：只有命令本身，没有请求。
  const again = await h.rpc({ kind: 'setKeepWarm', on: false })
  await h.pass(3 * interval)
  expect({ on: again.keepWarm?.on, unsaved: !!again.keepWarm?.offUnsaved, posts: h.posts.length, warms: (await h.rpc()).keepWarm?.warms })
    .toEqual({ on: false, unsaved: true, posts: 2, warms: 0 })
  unlinkSync(dir)
  const saved = await h.rpc({ kind: 'setKeepWarm', on: false })
  expect(saved.keepWarm).toMatchObject({ on: false })
  expect(saved.keepWarm).not.toHaveProperty('offUnsaved')
  expect(readV2Config(join(dir, 'config.json'))?.keepWarm?.on).toBe(false)
  await h.pass(HOUR)
  expect(h.posts).toHaveLength(2)

  // 关着的时候照常说话，只有这一笔；重开插件以后也一样。
  await h.say('main', '接着聊 ' + LONG); await h.pass(HOUR)
  expect(h.posts.slice(2).map(p => [p.who, p.warm])).toEqual([['go', false]])
  await h.reload()
  expect((await h.rpc()).keepWarm?.on).toBe(false)
  await h.say('main', '重开以后 ' + LONG); await h.pass(HOUR)
  expect(h.posts.slice(3).map(p => [p.who, p.warm])).toEqual([['go', false]])
  expect(h.paid()).toEqual([])
  await h.payable()
})

it('这一轮由官方答的会话不保温；改回订阅后只在订阅上保温；再切去官方，旧登记作废', async () => {
  const pick = 'deepseek-api', who = 'official'
  const h = await open()
  await h.say('main', LONG, pick)
  expect(h.paid()).toEqual([who])
  await h.pass(HOUR)
  expect([h.posts.length, (await h.rpc()).keepWarm?.sessions]).toEqual([1, 0])
  await h.say('main', '改回订阅', 'go')
  await h.pass(interval)
  expect(h.posts.map(p => [p.who, p.warm])).toEqual([[who, false], ['go', false], ['go', true]])
  // 再切去按量线说一句：旧的订阅登记作废，不会替按量线续。
  await h.say('main', '又切过去', pick)
  const n = h.posts.length
  await h.pass(HOUR)
  expect(h.posts).toHaveLength(n)
  expect(h.paid()).toEqual([who, who])
})

it.each(['还没回包', '出了半个字'] as const)('前台%s时按停止，官方和按量都开着：当场断开还位，之后哪条线都不补发', async phase => {
  const h = await open()
  await h.rpc({ kind: 'pick', value: 'auto' })
  h.up.answer = () => phase === '还没回包' ? 'hold' : 'half'
  const a = await h.agent('main'), run = followup(a, LONG)
  await settle(() => h.posts.length < 1)
  expect([await h.inFlight(), h.posts[0]!.signal.aborted]).toEqual([1, false])
  a.cancel({ kind: 'user' }, { keepInbox: true })
  await run; await settle()
  expect([await h.inFlight(), h.posts[0]!.signal.aborted]).toEqual([0, true])
  for (const go of h.late) go()
  h.up.answer = () => 'ok'
  await settle(); await h.pass(6 * HOUR)
  expect(h.posts.map(p => p.who)).toHaveLength(1)
  expect([h.paid(), (await h.rpc()).keepWarm?.sessions]).toEqual([[], 0])
  // 停过以后用户再说一句，正常答一次。
  await h.say('main', '重新说')
  expect(h.posts).toHaveLength(2)
  expect(h.paid()).toEqual([])
  await h.payable()
})

it.each(['还没回包', '出了半个字'] as const)('保温%s、占着订阅唯一一席时用户在别的会话说话，官方开着：保温让位，用户走订阅；按停止再关保温，哪条线都不补发', async phase => {
  const h = await open()
  await h.only({ go: true })
  await h.say('main', LONG, 'go')
  const group = (await h.rpc()).endpointPlan.endpoints.find(e => e.route === 'go')!.group
  await h.rpc({ kind: 'setLimitMode', groupId: group, mode: 'fixed', limit: 1 })
  h.up.answer = p => p.warm ? phase === '还没回包' ? 'hold' : 'half' : 'half'
  await h.pass(interval); await settle(() => h.posts.length < 2)
  const warm = h.posts[1]!
  expect([warm.who, warm.warm, warm.signal.aborted, await h.inFlight()]).toEqual(['go', true, false, 1])
  const a = await h.agent('other'), run = followup(a, '用户在别处说话')
  await settle(() => h.posts.length < 3)
  expect(h.posts.map(p => [p.who, p.warm, p.signal.aborted])).toEqual([['go', false, h.posts[0]!.signal.aborted], ['go', true, true], ['go', false, false]])
  expect(await h.inFlight()).toBe(1)
  a.cancel({ kind: 'user' }, { keepInbox: true })
  await run; await settle()
  expect([h.posts[2]!.signal.aborted, await h.inFlight()]).toEqual([true, 0])
  await h.rpc({ kind: 'setKeepWarm', on: false }, 'other')
  for (const go of h.late) go()
  h.up.answer = () => 'ok'
  await settle(); await h.pass(6 * HOUR)
  expect([h.posts.length, h.paid(), await h.inFlight(), (await h.rpc()).keepWarm?.warms]).toEqual([3, [], 0, 0])
  await h.payable()
})
