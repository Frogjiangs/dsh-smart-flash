import { afterEach, expect, it } from 'vitest'
import { closeOpenHosts, DS_KEY_ENV, DS_KEY_VALUE, makeAccountHost } from '../atk032/claude/harness.ts'

afterEach(closeOpenHosts)

const KEY_PROVIDER = { deepseek: {
  apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1',
  models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
} }
const keyHost = () => makeAccountHost({ providers: KEY_PROVIDER, credentials: { [DS_KEY_ENV]: DS_KEY_VALUE } })

it('开着的官方行普通保存换绑：拒绝并提示先关再改，原绑定授权不变', async () => {
  const h = await keyHost()
  await h.waitAccount()
  const initial = await h.invoke()
  const row = initial.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
  await h.invoke({ kind: 'saveEndpoints', plan: {
    ...initial.endpointPlan, endpoints: initial.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, providerRef: 'deepseek-account' } : e),
  } })
  await h.invoke({ kind: 'setOfficial', on: true, id: row.id })
  await h.waitOfficialReady()
  const before = await h.invoke()
  expect(h.service().officialBalanceEnabled()).toBe(true)
  const paid = before.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api')

  for (const providerRef of ['deepseek', 'DeepSeek-Account']) {
    let error = ''
    try {
      await h.invoke({ kind: 'saveEndpoints', plan: {
        ...before.endpointPlan,
        endpoints: before.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, providerRef, label: 'TEST_ONLY 换绑' } : e),
      } })
    } catch (e) { error = (e as Error).message }
    expect(error).toMatch(/先关掉官方余额，再换/)
    const after = await h.invoke()
    expect(after.endpointPlan.revision).toBe(before.endpointPlan.revision)
    expect(after.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api')).toEqual(paid)
    expect(h.service().officialBalanceEnabled()).toBe(true)
  }
})

it('原授权关闭后普通保存换绑：成功但官方行仍是关、不沿用旧授权', async () => {
  const h = await keyHost()
  await h.waitAccount()
  const initial = await h.invoke()
  const row = initial.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
  expect(row.providerRef).toBe('deepseek')
  await h.invoke({ kind: 'setOfficial', on: true, id: row.id })
  await h.waitOfficialReady()
  await h.invoke({ kind: 'setOfficial', on: false })
  expect(h.service().officialBalanceEnabled()).toBe(false)

  const off = await h.invoke()
  expect(off.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api'))
    .toMatchObject([{ id: row.id, providerRef: 'deepseek', enabled: false, paidApproved: false }])
  let failure: string | undefined
  try {
    await h.invoke({ kind: 'saveEndpoints', plan: {
      ...off.endpointPlan,
      endpoints: off.endpointPlan.endpoints.map(e => e.id === row.id
        ? { ...e, enabled: true, paidApproved: true, providerRef: 'deepseek-account' } : e),
    } })
  } catch (e) { failure = (e as Error).message }
  const after = await h.invoke()
  expect(failure).toBeUndefined()
  expect(after.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api'))
    .toMatchObject([{ id: row.id, providerRef: 'deepseek-account', enabled: false, paidApproved: false }])
  expect(after.endpointPlan.revision).toBeGreaterThan(off.endpointPlan.revision)
  expect(h.service().officialBalanceEnabled()).toBe(false)
})
