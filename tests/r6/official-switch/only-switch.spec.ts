/** 0.3.5 S4b · 官方开关只有 setOfficial 能动：「保存」（saveEndpoints）、账号命令、「重建配置」一律沿用当前官方开关，
 * 发来的方案里写开写关都不算数；关官方写盘失败待写期间，这些写盘路径也只会把关带进盘，不会把官方写回开。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveView } from '../../../subscription/contracts.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { GO_MODEL } from '../service/host-fixture.ts'
import { closeOpenHosts, makeAccountHost, type AccountHost } from '../atk032/claude/harness.ts'

afterEach(async () => { vi.restoreAllMocks(); await closeOpenHosts() })

type Plan = LiveView['endpointPlan']
const OFFICIAL = 'deepseek-api'
const officialOn = (h: AccountHost) => h.service().officialBalanceEnabled()
const rows = (plan: Plan) => plan.endpoints.filter(e => e.route === OFFICIAL)
const withOfficial = (plan: Plan, enabled: boolean): Plan => ({
  ...plan, endpoints: plan.endpoints.map(e => e.route === OFFICIAL ? { ...e, enabled, paidApproved: enabled } : e),
})
/** A second official row (an API Key one beside the account one). */
const withSecondOfficial = (plan: Plan, enabled: boolean): Plan => ({
  ...plan,
  groups: [...plan.groups, { id: 'deepseek-api-g2', route: OFFICIAL, label: 'key', limit: 1 }],
  endpoints: [...plan.endpoints, { id: 'deepseek-api-2', label: 'key', route: OFFICIAL, group: 'deepseek-api-g2', limit: 1, enabled, providerRef: 'deepseek' }],
})
/** A real change elsewhere (not only the switch): the Go line's label. */
const relabel = (plan: Plan, label: string): Plan => ({
  ...plan, endpoints: plan.endpoints.map(e => e.route === 'go' ? { ...e, label } : e),
})
const GO2 = { apiKeyEnv: 'TEST_ONLY_GO2', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', models: [{ id: GO_MODEL }] }

async function host() {
  const h = await makeAccountHost({ mutable: true, providers: { 'opencode-go-2': GO2 }, credentials: { TEST_ONLY_GO2: 'TEST_ONLY_placeholder_go2' } })
  await h.waitAccount()
  return h
}
/** Every save attempt the store sees, and what it wrote. */
function tapStore(fail = false) {
  const written: Plan[] = []
  const real = LocalEndpointStore.prototype.save
  const spy = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(function (this: LocalEndpointStore, p: never) {
    if (fail) throw Object.assign(new Error('disk full'), { code: 'SQLITE_FULL' })
    const out = real.call(this, p)
    written.push(structuredClone(out) as never)
    return out
  })
  return { written, restore: () => spy.mockRestore() }
}
const attempt = async (h: AccountHost, plan: Plan) => {
  try { await h.invoke({ kind: 'saveEndpoints', plan }); return '' } catch (e) { return (e as Error).message }
}

describe('只有 setOfficial 能动官方开关', () => {
  it('官方关着：各种保存（新/旧版本号、只差开关/还改了别的、带两行官方）都打不开；setOfficial 能开', async () => {
    const h = await host()
    const fresh = () => h.invoke().then(v => v.endpointPlan)
    const old = await fresh()
    await h.invoke({ kind: 'saveEndpoints', plan: relabel(old, 'Go A') }) // 版本号前进：old 成了旧草稿
    const tap = tapStore()
    try {
      const cases: [string, Plan][] = [
        ['新版本号·只差开关', withOfficial(await fresh(), true)],
        ['新版本号·还改了别的', relabel(withOfficial(await fresh(), true), 'Go B')],
        ['新版本号·带两行官方都开', withSecondOfficial(withOfficial(await fresh(), true), true)],
        ['旧版本号·只差开关', withOfficial(old, true)],
        ['旧版本号·还改了别的', relabel(withOfficial(old, true), 'Go C')],
        ['旧版本号·带两行官方都开', withSecondOfficial(withOfficial(old, true), true)],
      ]
      for (const [label, plan] of cases) {
        const error = await attempt(h, plan)
        expect(officialOn(h), `${label}: 官方仍关（${error || '保存成功'}）`).toBe(false)
        expect(rows((await h.invoke()).endpointPlan).every(e => !e.enabled), `${label}: 方案里官方仍关`).toBe(true)
      }
      for (const plan of tap.written) expect(rows(plan).every(e => !e.enabled && e.paidApproved !== true), '写进盘的官方行都是关').toBe(true)
    } finally { tap.restore() }
    expect(h.counters.messages).toBe(0)
    await h.invoke({ kind: 'setOfficial', on: true })
    expect(officialOn(h), 'setOfficial 开').toBe(true)
  })

  it('官方开着：各种保存（新/旧版本号、只差开关/还改了别的、带两行官方）都关不掉；setOfficial 能关', async () => {
    const h = await host()
    await h.invoke({ kind: 'setOfficial', on: true })
    await h.waitOfficialReady()
    const fresh = () => h.invoke().then(v => v.endpointPlan)
    const old = await fresh()
    await h.invoke({ kind: 'saveEndpoints', plan: relabel(old, 'Go A') })
    const cases: [string, Plan][] = [
      ['新版本号·只差开关', withOfficial(await fresh(), false)],
      ['新版本号·还改了别的', relabel(withOfficial(await fresh(), false), 'Go B')],
      ['新版本号·带两行官方都关', withSecondOfficial(withOfficial(await fresh(), false), false)],
      ['旧版本号·只差开关', withOfficial(old, false)],
      ['旧版本号·带两行官方都关', withSecondOfficial(withOfficial(old, false), false)],
    ]
    for (const [label, plan] of cases) {
      const error = await attempt(h, plan)
      expect(officialOn(h), `${label}: 官方仍开（${error || '保存成功'}）`).toBe(true)
    }
    // 新加的第二行官方（不在用着的方案里）存进来也是关，不借保存打开。
    const two = rows((await h.invoke()).endpointPlan)
    for (const e of two) if (e.id === 'deepseek-api-2') expect(e.enabled, '新加的官方行是关').toBe(false)
    await h.invoke({ kind: 'setOfficial', on: false })
    expect(officialOn(h), 'setOfficial 关').toBe(false)
  })

  it('② 关官方写盘失败待写期间：第二个窗口的旧草稿原样「保存」、账号命令、「重建配置」都不把官方写回开', async () => {
    const h = await host()
    await h.invoke({ kind: 'setOfficial', on: true })
    await h.waitOfficialReady()
    const otherWindow = (await h.invoke()).endpointPlan // 第二个窗口打开时读到的草稿：官方开
    expect(rows(otherWindow).some(e => e.enabled)).toBe(true)
    const broken = tapStore(true)
    try { await h.invoke({ kind: 'setOfficial', on: false }) } finally { broken.restore() }
    expect(officialOn(h), '关当场生效').toBe(false)
    const tap = tapStore()
    try {
      // ③ 账号命令：再加一个 Go 账号（写盘路径 runAccountCommand → lines.save）。
      let accountError = ''
      try {
        await h.invoke({ kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'B', source: 'opencode-go', share: false } as never)
      } catch (e) { accountError = (e as Error).message }
      expect(officialOn(h), `账号命令后官方仍关（${accountError || '成功'}）`).toBe(false)
      // ③ 重建配置
      await h.invoke({ kind: 'rebuildEndpoints' } as never).catch(() => undefined)
      expect(officialOn(h), '重建配置后官方仍关').toBe(false)
      // ② 第二个窗口的旧草稿原样保存
      const error = await attempt(h, otherWindow)
      expect(officialOn(h), `旧草稿保存后官方仍关（${error || '保存成功'}）`).toBe(false)
      expect(rows((await h.invoke()).endpointPlan).every(e => !e.enabled)).toBe(true)
    } finally { tap.restore() }
    for (const plan of tap.written) expect(rows(plan).every(e => !e.enabled && e.paidApproved !== true), '写进盘的官方行都是关').toBe(true)
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages, '0 官方').toBe(0)
  })
})
