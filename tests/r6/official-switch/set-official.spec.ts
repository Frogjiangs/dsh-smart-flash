/** 0.3.5 · 宿主 setOfficial：官方余额开关专用命令。关：不看方案，在用方案里所有官方行当场关掉；
 * 开：只打开一行官方，走和保存相同的检查。 */
import { afterEach, describe, expect, it } from 'vitest'
import type { LiveView } from '../../../subscription/contracts.ts'
import { GO_MODEL } from '../service/host-fixture.ts'
import { closeOpenHosts, makeAccountHost, settle, type AccountHost } from '../atk032/claude/harness.ts'

afterEach(closeOpenHosts)

const GO2 = { apiKeyEnv: 'TEST_ONLY_GO2', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [{ id: GO_MODEL }] }
const withGo2 = (plan: LiveView['endpointPlan']) => ({
  ...plan,
  groups: [...plan.groups, { id: 'go-g2', route: 'go', label: 'B', limit: 2 }],
  endpoints: [...plan.endpoints, { id: 'go-2', label: 'B', route: 'go', group: 'go-g2', limit: 2, enabled: true, providerRef: 'opencode-go-2' }],
})
const without = (plan: LiveView['endpointPlan'], id: string, group: string) => ({
  ...plan, groups: plan.groups.filter(g => g.id !== group), endpoints: plan.endpoints.filter(e => e.id !== id),
})

async function twoGoHost() {
  const h = await makeAccountHost({
    mutable: true,
    providers: { 'opencode-go-2': GO2 },
    credentials: { TEST_ONLY_GO2: 'TEST_ONLY_placeholder_go2' },
  })
  await h.waitAccount()
  const v = await h.invoke()
  await h.invoke({ kind: 'saveEndpoints', plan: withGo2(v.endpointPlan) as never })
  await h.enableOfficial(false)
  await h.waitOfficialReady()
  return h
}
const deleteProvider = (h: AccountHost, id: string) =>
  (h.host.ctx.settings as unknown as { mutate(ns: string, ops: unknown[]): Promise<void> }).mutate('llm-pi-ai', [{ op: 'delete', path: ['providers', id] }])

describe('setOfficial · 关', () => {
  it('官方开着时一下关掉：所有官方行关、没有不相干提示、之后不再发官方请求', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const view = await h.invoke({ kind: 'setOfficial', on: false })
    expect(h.service().officialBalanceEnabled()).toBe(false)
    expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.enabled === false)).toBe(true)
    expect(view.message ?? '').not.toContain('其他改动')
    const before = h.counters.messages
    await h.send()
    expect(h.counters.messages).toBe(before)
  })

  it('关的时候不看方案：别的窗口删了 go-2 和它的供应商，照样一次关掉', async () => {
    const h = await twoGoHost()
    const other = await h.invoke()
    await h.invoke({ kind: 'saveEndpoints', plan: without(other.endpointPlan, 'go-2', 'go-g2') as never })
    await deleteProvider(h, 'opencode-go-2')
    await settle()
    const view = await h.invoke({ kind: 'setOfficial', on: false })
    expect(h.service().officialBalanceEnabled()).toBe(false)
    expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.enabled === false)).toBe(true)
  })

  it('关掉以后，旧方案再来保存会被拒，官方仍是关的', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const stale = await h.invoke()
    await h.invoke({ kind: 'setOfficial', on: false })
    await expect(h.invoke({ kind: 'saveEndpoints', plan: stale.endpointPlan })).rejects.toThrow()
    expect(h.service().officialBalanceEnabled()).toBe(false)
  })

  it('已经关着时再关：不抛错，官方仍关，返回的 view 正常', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    expect(h.service().officialBalanceEnabled()).toBe(false)
    const view = await h.invoke({ kind: 'setOfficial', on: false })
    expect(h.service().officialBalanceEnabled()).toBe(false)
    expect(view.endpointPlan.endpoints.some(e => e.route === 'deepseek-api')).toBe(true)
    expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api').every(e => e.enabled === false)).toBe(true)
  })
})

describe('setOfficial · 开', () => {
  it('不带 id：打开第一行官方，别的行不变', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    // One ordinary save first: it normalizes the inert legacy `official-1` placeholder (adds paidApproved:false),
    // which every save does; the comparison below is about the other real lines staying as they were.
    const initial = await h.invoke()
    await h.invoke({ kind: 'saveEndpoints', plan: initial.endpointPlan })
    const before = await h.invoke()
    expect(h.service().officialBalanceEnabled()).toBe(false)
    const after = await h.invoke({ kind: 'setOfficial', on: true })
    expect(h.service().officialBalanceEnabled()).toBe(true)
    const row = after.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
    expect(row.enabled).toBe(true)
    expect(row.paidApproved).toBe(true)
    expect(after.endpointPlan.endpoints.filter(e => e.route !== 'deepseek-api'))
      .toEqual(before.endpointPlan.endpoints.filter(e => e.route !== 'deepseek-api'))
  })

  it('开一行不存在的：拒绝，官方仍是关的', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await expect(h.invoke({ kind: 'setOfficial', on: true, id: 'TEST_ONLY_nope' }))
      .rejects.toThrow('找不到这个官方账号')
    expect(h.service().officialBalanceEnabled()).toBe(false)
  })

  it('参数不对：拒绝', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await expect(h.invoke({ kind: 'setOfficial', on: 'yes' } as never)).rejects.toThrow('不支持的订阅操作')
  })
})
