/** 注册接口还在，实际的发送不再调用它。只改离线替身，不改插件。 */
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { MESSAGES_URL, makeAccountHost, officialPlan, officialRowOf, seedPlan, settle, type AccountHost } from '../atk032/i/account-host.ts'
import { messagesText, type FakeExtensionRegistry } from './messages-double.ts'

let h: AccountHost | undefined
afterEach(async () => { await h?.close(); h = undefined })
async function boot(version: string, skip = true) {
  const host = h = await makeAccountHost({
    version, beforePlugin: home => seedPlan(home, officialPlan({ official: true, subscriptions: false })),
  })
  await host.waitAccount()
  Object.assign(host.double!, { skipExtensions: skip })
  return host
}
async function send(host: AccountHost, who: string) {
  const chunks = []
  const call = await host.host.ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  for await (const chunk of call.stream({
    ...call.config, sessionId: SessionId(who),
    messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'review' }] })],
  })) chunks.push(chunk)
  return chunks.at(-1)
}
it.each(['0.3.0-rc.2','0.3.0-rc.3','0.3.0-rc.4','0.3.0-rc.5','0.4.0-rc.1'])('%s，实际调用，已核对过的 DSH 能付一笔', async version => {
  const t = await boot(version, false)
  expect((await t.send()).last).toMatchObject({ reason: { kind: 'stop' } })
  expect(t.counters.messages).toBe(1)
})
it('升级后接口仍在、发送不再调用，四条对话并发；未核过的 DSH 不应试付', async () => {
  const t = await boot('0.3.1')
  const ids = ['first','second','third','fourth']
  for (const id of ids) await t.host.create(id)
  const before = officialRowOf(await t.invoke())
  const gate = Promise.withResolvers<void>()
  const real = globalThis.fetch
  let arrived = 0
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new Request(input, init).url !== MESSAGES_URL) return real(input, init)
    arrived++
    await gate.promise
    return messagesText('offline')
  })
  const work = ids.map(id => send(t, id))
  for (let i = 0; i < 15 && arrived < ids.length; i++) await settle()
  const pending = arrived
  gate.resolve()
  const ends = await Promise.all(work)
  const after = officialRowOf(await t.invoke())
  await t.send()
  console.log('four', JSON.stringify({ before: before.state, pending, after: after.state, total: arrived, ends }))
  expect([pending, arrived]).toEqual([0,0])
})
it('接口存在但不调用，前一条已发现后不再发；重启加载相同设置，仍不应再试付', async () => {
  const counts = []
  for (let i = 0; i < 2; i++) {
    const t = await boot('0.3.1')
    await t.send()
    const one = t.counters.messages
    await t.send()
    counts.push([one, t.counters.messages])
    await t.close()
    h = undefined
  }
  console.log('cold starts', JSON.stringify(counts))
  expect(counts).toEqual([[0,0],[0,0]])
})
it('只跳过最后一关，关开关后不能再发出原来正在准备的官方请求', async () => {
  const t = await boot('0.3.1', false)
  const reg = t.host.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
  const door = Promise.withResolvers<void>()
  let reached = false
  reg.register('review', { async prepare() { reached = true; await door.promise; return undefined } })
  vi.spyOn(reg, 'headers').mockReturnValue({})
  const sending = t.send()
  for (let i = 0; i < 15 && !reached; i++) await settle()
  const view = await t.setOfficial(false)
  const atOff = t.counters.messages
  expect(view.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')?.enabled).toBe(false)
  door.resolve()
  await sending
  console.log('off', JSON.stringify({ reached, atOff, final: t.counters.messages }))
  expect([atOff,t.counters.messages]).toEqual([0,0])
})
it('未过关且只有网络错误（没有状态码），下一条也不能再试付', async () => {
  const t = await boot('0.3.1')
  let seen = 0
  const real = globalThis.fetch
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new Request(input, init).url !== MESSAGES_URL) return real(input, init)
    seen++
    throw new Error('connection reset after write')
  })
  const counts: number[] = []
  for (let n = 0; n < 5; n++) { await t.send(); counts.push(seen) }
  console.log('reset', JSON.stringify(counts))
  expect(seen).toBe(0)
})
it('发现缺少检查后，另一笔已交给 DSH、还没发出的也不能发', async () => {
  const t = await boot('0.3.1',false)
  await t.host.create('held')
  const reg = t.host.ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
  const door = Promise.withResolvers<void>()
  let reached = false
  reg.register('review', { async prepare(req) {
    if (req.sessionId === 'held') { reached = true; await door.promise }
    return undefined
  } })
  vi.spyOn(reg, 'headers').mockReturnValue({})
  const held = send(t,'held')
  for (let i = 0; i < 15 && !reached; i++) await settle()
  const first = await t.send()
  const before = t.counters.messages
  const state = officialRowOf(await t.invoke()).state
  door.resolve()
  await held
  console.log('late', JSON.stringify({ reached, first:first.last, before, state, after:t.counters.messages }))
  expect(t.counters.messages).toBe(before)
})
