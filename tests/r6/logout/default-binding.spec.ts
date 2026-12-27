import { afterEach, expect, it } from 'vitest'
import { errorText } from '../../../subscription/client-live.tsx'
import { closeOpenHosts, DS_KEY_ENV, DS_KEY_VALUE, makeAccountHost, waitFor } from '../atk032/claude/harness.ts'

afterEach(closeOpenHosts)

const KEY_PROVIDER = { deepseek: {
  apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1',
  models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
} }

type Chunk = { type: string; text?: string }
const textsOf = (chunks: readonly Chunk[]): string =>
  chunks.flatMap(chunk => chunk.type === 'text-delta' && typeof chunk.text === 'string' ? [chunk.text] : []).join('')
const officialRows = (plan: { endpoints: { route: string }[] }) =>
  plan.endpoints.filter(e => e.route === 'deepseek-api')

it('T2 默认绑定 deepseek 的官方行登出后仍能保存无关 Go 改名，随后发送走订阅、0 官方/Key 请求', async () => {
  // 无 Key、只登账号：官方行保持默认 deepseek，由账号登录态解析。
  const h = await makeAccountHost()
  await h.waitAccount()
  const initial = await h.invoke()
  const row = initial.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
  expect(row.providerRef).toBe('deepseek')
  expect(row.enabled).toBe(false)
  expect(row.paidApproved).not.toBe(true)

  await h.invoke({ kind: 'setOfficial', on: true, id: row.id })
  await h.waitOfficialReady()
  expect(h.service().officialBalanceEnabled()).toBe(true)
  h.account.feed.push({ type: 'credentials-changed', state: { status: 'signed-out' } })
  const before = await waitFor(async () => {
    const v = await h.invoke()
    return v.endpoints.find(e => e.id === row.id)?.checkState === 'fail' ? v : undefined
  }, 'default official row unavailable after logout')
  const plan = before.endpointPlan
  const paidBefore = officialRows(plan)
  // 登出前提必须成立：官方行开着且已授权、默认绑定未改，检查已失败。
  expect(paidBefore).toMatchObject([{ id: row.id, route: 'deepseek-api', providerRef: 'deepseek', enabled: true, paidApproved: true }])
  expect(before.endpoints.find(e => e.id === row.id)).toMatchObject({ checkState: 'fail' })
  expect(h.service().officialBalanceEnabled()).toBe(true)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })

  const go = plan.groups.find(g => g.route === 'go')!
  const label = 'TEST_ONLY Go 默认绑定登出改名'
  const next = {
    ...plan,
    groups: plan.groups.map(g => g.id === go.id ? { ...g, label } : g),
  }
  let failure: string | undefined
  try { await h.invoke({ kind: 'saveEndpoints', plan: next }) }
  catch (error) { failure = errorText(error, '保存失败') }
  const after = (await h.invoke()).endpointPlan
  console.log('[T2]', JSON.stringify({
    failure,
    revision: [plan.revision, after.revision],
    goLabel: [go.label, after.groups.find(g => g.id === go.id)?.label],
    official: officialRows(after).map(e => [e.providerRef, e.enabled, e.paidApproved]),
    messages: h.counters.messages, keyChat: h.counters.keyChat, keyBalance: h.counters.balance,
  }))
  expect(failure, '账号登出不应阻止默认绑定官方行旁边保存无关 Go 改名').toBeUndefined()
  expect(after.revision).toBe(plan.revision + 1)
  expect(after.groups.find(g => g.id === go.id)?.label).toBe(label)
  // 官方行三字段及其他线路对象逐字不变，没有新增或授权别的付费对象。
  expect(after.endpoints).toEqual(plan.endpoints)
  expect(officialRows(after)).toEqual(paidBefore)
  expect(h.service().officialBalanceEnabled()).toBe(true)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })

  const subBefore = h.host.requests.length
  const sent = await h.send()
  console.log('[T2][send]', JSON.stringify({
    text: textsOf(sent.chunks), subRequests: h.host.requests.length - subBefore,
    urls: h.host.requests.slice(subBefore).map(call => call.url),
    messages: h.counters.messages, keyChat: h.counters.keyChat, keyBalance: h.counters.balance,
  }))
  expect(sent.error).toBeUndefined()
  expect(textsOf(sent.chunks)).toContain('SUB-REPLY')
  expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  expect(h.host.requests.length).toBe(subBefore + 1)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })
})

it('T4 登出后把开着的官方行换绑到 Key 被拒，原状态不变，随后发送仍走订阅且 0 官方/Key 请求', async () => {
  // 沿用 T1 前置：显式账号绑定开着，旁边有可用 Key 替身；登出后改回 deepseek 不得沿用旧授权。
  const h = await makeAccountHost({ providers: KEY_PROVIDER, credentials: { [DS_KEY_ENV]: DS_KEY_VALUE } })
  await h.waitAccount()
  const initial = await h.invoke()
  const row = initial.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
  await h.invoke({ kind: 'saveEndpoints', plan: {
    ...initial.endpointPlan,
    endpoints: initial.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, providerRef: 'deepseek-account' } : e),
  } })
  await h.invoke({ kind: 'setOfficial', on: true, id: row.id })
  await h.waitOfficialReady()
  expect(h.service().officialBalanceEnabled()).toBe(true)
  h.account.feed.push({ type: 'credentials-changed', state: { status: 'signed-out' } })
  const before = await waitFor(async () => {
    const v = await h.invoke()
    return v.endpoints.find(e => e.id === row.id)?.checkState === 'fail' ? v : undefined
  }, 'explicit account official row unavailable after logout')
  const plan = before.endpointPlan
  const paidBefore = officialRows(plan)
  // 登出前提必须成立：官方行开着且已授权、仍绑显式账号，检查已失败。
  expect(paidBefore).toMatchObject([{ id: row.id, route: 'deepseek-api', providerRef: 'deepseek-account', enabled: true, paidApproved: true }])
  expect(before.endpoints.find(e => e.id === row.id)).toMatchObject({ checkState: 'fail' })
  expect(h.service().officialBalanceEnabled()).toBe(true)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })

  const go = plan.groups.find(g => g.route === 'go')!
  const rebind = {
    ...plan,
    groups: plan.groups.map(g => g.id === go.id ? { ...g, label: 'TEST_ONLY Go 换绑被拒改名' } : g),
    endpoints: plan.endpoints.map(e => e.id === row.id ? { ...e, providerRef: 'deepseek' } : e),
  }
  let failure: string | undefined
  try { await h.invoke({ kind: 'saveEndpoints', plan: rebind }) }
  catch (error) { failure = errorText(error, '保存失败') }
  const after = (await h.invoke()).endpointPlan
  console.log('[T4]', JSON.stringify({
    failure,
    revision: [plan.revision, after.revision],
    goLabel: [go.label, after.groups.find(g => g.id === go.id)?.label],
    official: officialRows(after).map(e => [e.providerRef, e.enabled, e.paidApproved]),
    messages: h.counters.messages, keyChat: h.counters.keyChat, keyBalance: h.counters.balance,
  }))
  expect(failure, '开着的官方行普通保存换绑必须被拒').toBeDefined()
  expect(failure ?? '').not.toMatch(/^[A-Z_]+$/)
  expect(failure ?? '').toMatch(/[\u4e00-\u9fff]/)
  expect(after.revision).toBe(plan.revision)
  expect(after.groups.find(g => g.id === go.id)?.label).toBe(go.label)
  expect(after.groups).toEqual(plan.groups)
  expect(after.endpoints).toEqual(plan.endpoints)
  expect(officialRows(after)).toEqual(paidBefore)
  expect(h.service().officialBalanceEnabled()).toBe(true)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })

  const subBefore = h.host.requests.length
  const sent = await h.send()
  console.log('[T4][send]', JSON.stringify({
    text: textsOf(sent.chunks), subRequests: h.host.requests.length - subBefore,
    urls: h.host.requests.slice(subBefore).map(call => call.url),
    messages: h.counters.messages, keyChat: h.counters.keyChat, keyBalance: h.counters.balance,
  }))
  expect(sent.error).toBeUndefined()
  expect(textsOf(sent.chunks)).toContain('SUB-REPLY')
  expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  expect(h.host.requests.length).toBe(subBefore + 1)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })
})
