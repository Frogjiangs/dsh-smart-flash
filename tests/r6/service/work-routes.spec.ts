import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { MIN, world, type World } from './seat-decision-rig.ts'
import { followup, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply } from './host-fixture.ts'
import * as Flash from '../../../subscription/index.ts'

const file = (home: string) => join(home, 'state', 'smart-flash-subscriptions', 'work-routes.json')

it('运行中临时限 Go，个人仍走 Ollama，撤掉文件后新 T3 也能用 Ollama', async () => {
  const h = await hostFixture(({ body }) => textReply(body.model))
  try {
    await h.ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const service = h.ctx.get('smartFlashSubscriptions')!
    const owner = await h.create('owner'), work = await h.create('t3-live')
    const plan = structuredClone(service.view('owner').endpointPlan)
    service.pick('owner', 'go', 'user')
    await followup(owner, '读取 Go 额度')
    service.pick('owner', 'ollama', 'user')
    expect(service.project!('').subscriptionRoutes).toEqual(['go', 'ollama'])

    writeFileSync(file(h.home), '["go"]')
    expect.soft(service.project!('').subscriptionRoutes).toEqual(['go'])
    expect.soft(service.project!('t3-live').subscriptionRoutes).toEqual(['go'])
    await followup(owner, '仍用个人选择')
    service.pick('t3-live', 'go', 't3')
    await followup(work, '临时工作')
    expect(service.project!('t3-live').lastReceipt).toMatchObject({ state: 'ok', route: 'go' })
    expect(service.view('owner')).toMatchObject({ pick: 'ollama', endpointPlan: plan })

    unlinkSync(file(h.home))
    const next = await h.create('t3-next')
    expect(service.project!('t3-next').subscriptionRoutes).toEqual(['go', 'ollama'])
    service.pick('t3-next', 'ollama', 't3')
    await followup(next, '恢复正常')
    expect(h.requests.map(p => p.body.model)).toEqual([GO_MODEL, OLLAMA_MODEL, GO_MODEL, OLLAMA_MODEL])
    expect(service.view('owner').endpointPlan).toEqual(plan)
    expect(h.mutations).toEqual([])
  } finally { await h.close() }
})

// 真插件和内存上游。给两家都留空位，官方也在假配置中打开，以便看出误放。
let open: World | undefined
afterEach(async () => { await open?.close(); open = undefined })
async function setup(raw: string) {
  const w = open = await world({ lines: { go: 2, ol: 2, pay: 1 }, left: { go: 97, ol: 30 } })
  writeFileSync(file(w.home), raw)
  return w
}

it('仅允许 Ollama 时，Go 余量更多也不能抢走请求，官方开关如实可见', async () => {
  const w = await setup('["ollama"]')
  expect.soft(w.project('')).toMatchObject({ subscriptionRoutes: ['ollama'], officialBalanceEnabled: true })
  expect(w.access.officialBalanceEnabled!()).toBe(true)
  await w.auto('t3-one', 'agent-message')
  expect(w.posts.map(p => p.line)).toEqual(['ol'])
  await w.last('t3-one').ok()
})

it.each([
  ['仅有前缀', 't3-work', false],
  ['仅有订阅标记', 'marked', false],
  ['前缀会话的子任务', 't3-work', true],
  ['订阅标记会话的子任务', 'marked', true],
] as const)('只许 Go，Go 额度用完，%s 不得借用其他线路', async (_, parent, child) => {
  const w = await setup('["go"]')
  if (parent === 'marked') w.t3(parent)
  const who = child ? 'child' : parent
  if (child) w.child(who, parent)
  w.readings.go.spent = { back: Date.now() + 10 * MIN }
  await w.rpc({ kind: 'refresh' })
  const job = await w.auto(who, 'agent-message')
  await w.pass(3 * MIN)
  expect(job.end).not.toBe('thrown')
  expect(w.posts.map(p => p.line)).toEqual([])
  expect(w.admitted).toEqual([])
  if (job.running) await job.stop()
})

it('两家都允许且 Go 额度用完，工作会话仍能发给 Ollama', async () => {
  const w = await setup('["go","ollama"]')
  w.readings.go.spent = { back: Date.now() + 10 * MIN }
  await w.rpc({ kind: 'refresh' })
  expect(w.project('')).toMatchObject({ subscriptionRoutes: ['go', 'ollama'], officialBalanceEnabled: true })
  await w.auto('t3-two', 'agent-message')
  expect(w.posts.map(p => p.line)).toEqual(['ol'])
  await w.last('t3-two').ok()
})

it('工作会话首笔 Go 返回 429，重试仍受临时文件限制', async () => {
  const w = await setup('["go"]')
  w.t3('t3-retry')
  const job = await w.auto('t3-retry', 'agent-message')
  expect(w.last('t3-retry').line).toBe('go')
  w.readings.go.spent = { back: Date.now() + 10 * MIN }
  await w.last('t3-retry').refuse(429, { quota: true, after: 600 })
  await w.pass(3 * MIN)
  expect(w.posts.map(p => p.line)).toEqual(['go'])
  expect(w.admitted.map(p => p.line)).toEqual(['go'])
  if (job.running) await job.stop()
})

it.each(['["go"', '[]', '{"route":"go"}', '["go","unknown"]'])('临时文件非法 %s，T3 不发，个人照常', async raw => {
  const w = await setup(raw)
  expect.soft(w.project('')).toMatchObject({ subscriptionRoutes: [], officialBalanceEnabled: true })
  const job = await w.auto('t3-invalid', 'agent-message')
  await w.pass(3 * MIN)
  if (job.running) await job.stop()
  await w.settle('owner', 'go')
  expect(w.posts.map(p => [p.who, p.line])).toEqual([['owner', 'go']])
})
