import { join } from 'node:path'
import { expect, it } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_WARM_INTERVAL_MS as interval } from '../../../subscription/session-warmer.ts'
import { settle } from '../clock.ts'
import { followup } from './host-fixture.ts'
import { HOUR, LONG, MIN, open, type Answer } from './stop-check-rig.ts'

it.each(['占满', '关掉', '用完', '一直回 429', '一直回 500', '一直回 402', '连不上'] as const)('官方和按量都开着，订阅%s：保温不付费、不换家、不连着重发', async why => {
  const h = await open()
  await h.only({ go: true })
  await h.say('main', LONG, 'go')
  const group = (await h.rpc()).endpointPlan.endpoints.find(e => e.route === 'go')!.group
  let busy: Promise<void> | undefined
  if (why === '占满') {
    await h.rpc({ kind: 'setLimitMode', groupId: group, mode: 'fixed', limit: 1 })
    h.up.answer = p => p.text.includes('占位') ? 'talk' : 'ok'
    await h.rpc({ kind: 'pick', value: 'go' }, 'other')
    busy = followup(await h.agent('other'), '占位')
    await settle(() => h.posts.length < 2)
    expect(await h.inFlight()).toBe(1)
  } else if (why === '关掉') await h.only({})
  else if (why === '用完') { h.up.spent = true; await h.rpc({ kind: 'refresh' }) }
  else {
    // 留着另一家订阅，看它会不会被拿去补发。
    await h.only({ go: true, ollama: true })
    const bad: Answer = why === '连不上' ? 'drop' : Number(why.slice(-3))
    h.up.answer = p => p.who === 'go' ? bad : 'ok'
  }
  const from = h.posts.length
  await h.pass(HOUR)
  const warms = h.posts.slice(from), gaps = warms.slice(1).map((p, i) => p.at - warms[i]!.at)
  const kept = (await h.rpc()).keepWarm
  if (why === '占满') expect(await h.inFlight(), '一小时里一直占着').toBe(1)
  console.log('[保温]', why, JSON.stringify({ sent: warms.map(p => p.who), gapsMin: gaps.map(g => g / MIN), skipped: kept?.skipped, sessions: kept?.sessions }))
  expect(h.paid()).toEqual([])
  expect(kept?.on).toBe(true)
  if (['占满', '关掉', '用完'].includes(why)) expect(warms).toEqual([])
  else {
    expect(warms.length, '真的试过').toBeGreaterThan(0)
    expect(warms.length, '最多三次就放弃').toBeLessThanOrEqual(3)
    expect(new Set(warms.map(p => p.who))).toEqual(new Set(['go']))
    expect(gaps.every(g => g >= interval), '每次至少隔一个间隔').toBe(true)
  }
  // 同一时刻换成用户自己的话，会去按量线：前面的零不是因为按量线用不了。
  if (why !== '关掉') await h.only({ go: true })
  await h.say('user', '用户自己的话')
  expect(h.paid(), '同样的处境，前台会付费').toHaveLength(1)
  if (busy) { (await h.agent('other')).cancel({ kind: 'user' }, { keepInbox: true }); await busy }
  await h.payable()
})

it('旧记录里按量商是开着的（没有同意标记）：重开以后，保温、标题、压缩和用户的话都到不了它', async () => {
  const h = await open()
  await h.only({ go: true })
  const plan = structuredClone((await h.rpc()).endpointPlan)
  await h.reload(() => {
    const store = new LocalEndpointStore(join(h.home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite')), old = store.read()
    const row = old.endpoints.find(e => e.route === 'deepinfra')!
    row.enabled = true; delete row.paidApproved
    store.save(old); store.close()
  })
  const v = await h.rpc()
  console.log('[旧记录]', JSON.stringify({ before: plan.endpoints.map(e => [e.route, e.enabled]), after: v.endpoints.map(e => [e.route, e.enabled, e.state]) }))
  await h.say('main', LONG, 'go')
  await h.pass(interval)
  expect(h.posts.map(p => [p.who, p.warm])).toEqual([['go', false], ['go', true]])
  await h.only({})
  await h.rpc({ kind: 'setOfficial', on: false })
  await h.pass(HOUR)
  for (const purpose of ['session-title', 'compaction']) {
    const x = h.aux(purpose); await h.pass(5_000); x.stop.abort(Error('用户停止')); await settle(); await x.run
  }
  const a = await h.agent('user'), run = followup(a, '用户自己的话')
  await h.pass(3 * MIN)
  a.cancel({ kind: 'user' }, { keepInbox: true }); await run
  await h.pass(HOUR)
  expect(h.posts).toHaveLength(2)
  await h.rpc({ kind: 'setOfficial', on: true })
  await h.payable()
})
