import { afterEach, expect, it } from 'vitest'
import { validateEndpoints } from '../../../src/endpoints.ts'
import { switchPlan } from '../endpoint-ui/switch-plan.ts'
import { errorText } from '../../../subscription/client-live.tsx'
import { closeOpenHosts, DS_KEY_ENV, DS_KEY_VALUE, makeAccountHost, waitFor } from '../atk032/claude/harness.ts'

afterEach(closeOpenHosts)

it('O1 已绑定的官方账号登出后，仍能单独停用 Go，官方开关和绑定不变', async () => {
  // 同原始 O1 的已存配置。另有可用的 Key 替身，不能悄悄改用它。
  const h = await makeAccountHost({
    providers: { deepseek: {
      apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1',
      models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }],
    } },
    credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
  })
  await h.waitAccount()
  const { endpointPlan: initial } = await h.invoke()
  const row = initial.endpoints.find(e => e.route === 'deepseek-api')!
  await h.invoke({ kind: 'saveEndpoints', plan: {
    ...initial, endpoints: initial.endpoints.map(e => e.id === row.id ? { ...e, providerRef: 'deepseek-account' } : e),
  } })
  await h.invoke({ kind: 'setOfficial', on: true, id: row.id })
  await h.waitOfficialReady()
  h.account.feed.push({ type: 'credentials-changed', state: { status: 'signed-out' } })
  const before = await waitFor(async () => {
    const v = await h.invoke()
    return v.endpoints.find(e => e.id === row.id)?.checkState === 'fail' ? v : undefined
  }, 'account row unavailable after logout')
  const plan = before.endpointPlan
  const go = plan.endpoints.find(e => e.route === 'go' && e.enabled)!
  const paid = plan.endpoints.filter(e => e.route === 'deepseek-api')
  expect(paid).toMatchObject([{ id: row.id, providerRef: 'deepseek-account', enabled: true, paidApproved: true }])

  // 整份方案一起存（桥接器的脚本还这么存）：只关一个订阅账号。
  const next = switchPlan(plan, go.id, false)!
  validateEndpoints(next)
  let failure: string | undefined
  try { await h.invoke({ kind: 'saveEndpoints', plan: next }) }
  catch (error) { failure = errorText(error, '保存失败') }
  const after = (await h.invoke()).endpointPlan
  const goOn = after.endpoints.find(e => e.id === go.id)?.enabled
  console.log('[O1]', JSON.stringify({
    failure, revision: [plan.revision, after.revision], goOn: [go.enabled, goOn],
    official: after.endpoints.filter(e => e.route === 'deepseek-api').map(e => [e.providerRef, e.enabled, e.paidApproved]),
    messages: h.counters.messages, keyChat: h.counters.keyChat, keyBalance: h.counters.balance,
  }))
  expect(after.endpoints.filter(e => e.route === 'deepseek-api')).toEqual(paid)
  expect(h.counters).toMatchObject({ messages: 0, keyChat: 0, balance: 0 })
  expect(failure, '账号登出不应阻止保存另一条订阅的开关').toBeUndefined()
  expect(goOn).toBe(false)
  expect(after.revision).toBeGreaterThan(plan.revision)
})
