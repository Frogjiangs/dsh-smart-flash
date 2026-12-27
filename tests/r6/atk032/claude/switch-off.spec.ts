/** atk032 · Claude 席 · 关官方的命令会不会在落地前被挡住。
 * 六席 DS 已覆盖：正常关、排队中关、在答中关、402、写锁断电。这里只打他们没打的：面板手里的方案是旧的、
 * 磁盘读写都报错、存着两行官方。走的都是面板开关真正发的命令：setOfficial（0.3.5 起；0.3.2 时是 officialSwitchPlan → saveEndpoints）。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { switchPlan } from '../../endpoint-ui/switch-plan.ts'
import { officialRow } from '../../../../subscription/client-quota.ts'
import type { LiveView } from '../../../../subscription/contracts.ts'
import { GO_MODEL } from '../../service/host-fixture.ts'
import { closeOpenHosts, DS_KEY_ENV, DS_KEY_VALUE, DS_BASE, makeAccountHost, settle, type AccountHost } from './harness.ts'

afterEach(closeOpenHosts)

type QuotaView = Parameters<typeof officialRow>[0]
/** 面板底部那个开关点下去真正发的命令（0.3.5 起：client.tsx onSetOfficial → setOfficial，不带方案）。 */
const clickPanelSwitch = async (h: AccountHost, shown: LiveView, on: boolean) => {
  const row = officialRow(shown as QuotaView)
  try { return { ok: true as const, view: await h.invoke({ kind: 'setOfficial', on, ...(on && row ? { id: row.id } : {}) }) } }
  catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : String(error) } }
}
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

describe('关官方 · 面板手里的方案已经旧了', () => {
  it('对照：只是版本号旧了（别的窗口改过设置），点一次就关', async () => {
    const h = await twoGoHost()
    const shown = await h.invoke()
    const other = await h.invoke()
    await h.invoke({ kind: 'saveEndpoints', plan: switchPlan(other.endpointPlan, 'ollama-1', false)! })
    const r = await clickPanelSwitch(h, shown, false)
    console.log('[claude][stale-rev]', JSON.stringify({ ok: r.ok, error: r.ok ? undefined : r.error, on: h.service().officialBalanceEnabled() }))
    expect(h.service().officialBalanceEnabled()).toBe(false)
  })

  it.each([
    ['别的窗口删掉了 go-2 这个账号，DSH 里也删了它的供应商', 'delete'],
    ['别的窗口停用了 go-2，DSH 里删了它的供应商', 'disable'],
  ] as const)('%s：这个窗口点一次关，官方必须立刻关', async (_name, how) => {
    const h = await twoGoHost()
    const shown = await h.invoke()
    expect(officialRow(shown as QuotaView)?.on).toBe(true)
    const other = await h.invoke()
    await h.invoke({ kind: 'saveEndpoints', plan: (how === 'delete' ? without(other.endpointPlan, 'go-2', 'go-g2') : switchPlan(other.endpointPlan, 'go-2', false)!) as never })
    await deleteProvider(h, 'opencode-go-2')
    await settle()

    const first = await clickPanelSwitch(h, shown, false)
    const onAfterFirst = h.service().officialBalanceEnabled()
    const sameStale = await clickPanelSwitch(h, shown, false)
    const onAfterSameStale = h.service().officialBalanceEnabled()
    // What the panel does next: a failed save reads again (useLive run → read), then the user clicks once more.
    const second = await clickPanelSwitch(h, await h.invoke(), false)
    console.log('[claude][stale-gone]', how, JSON.stringify({
      first: first.ok ? 'ok' : first.error, onAfterFirst, sameStale: sameStale.ok ? 'ok' : sameStale.error, onAfterSameStale, afterReread: second.ok ? 'ok' : second.error, onAfterReread: h.service().officialBalanceEnabled(),
    }))
    expect(h.service().officialBalanceEnabled(), '重新读过之后再点一次必须能关').toBe(false)
    expect(onAfterFirst, '第一次点关就该生效（index.ts 注释：删掉的供应商不许挡住关官方）').toBe(false)
  })
})

describe('关官方 · 磁盘读写都报错', () => {
  it('endpoints.sqlite 读写都抛 I/O 错：关立即生效，之后 0 发、0 查余额', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const shown = await h.invoke()
    const boom = () => { throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 }) }
    const read = vi.spyOn(LocalEndpointStore.prototype, 'read').mockImplementation(boom as never)
    const save = vi.spyOn(LocalEndpointStore.prototype, 'save').mockImplementation(boom as never)
    const r = await clickPanelSwitch(h, shown, false)
    read.mockRestore()
    save.mockRestore()
    const balance = h.account.balanceCalls.length
    console.log('[claude][io-error]', JSON.stringify({ r: r.ok ? 'ok' : r.error, on: h.service().officialBalanceEnabled() }))
    expect(h.service().officialBalanceEnabled()).toBe(false)
    const sent = await h.send()
    expect(sent.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
    expect(h.counters.messages).toBe(0)
    expect(h.account.balanceCalls.length).toBe(balance)
  })
})

describe('关官方 · 存着两行官方（账号登录一行、API Key 一行）', () => {
  it('面板底部的开关说「关」之后，官方必须真的不再发', async () => {
    const h = await makeAccountHost({
      providers: { deepseek: { apiKeyEnv: DS_KEY_ENV, api: 'openai-completions', baseURL: DS_BASE, models: [{ id: 'deepseek-flash', contextWindow: 128_000, maxTokens: 65_536 }] } },
      credentials: { [DS_KEY_ENV]: DS_KEY_VALUE },
    })
    await h.waitAccount()
    const v = await h.invoke()
    const row = v.endpointPlan.endpoints.find(e => e.route === 'deepseek-api')!
    const plan = {
      ...v.endpointPlan,
      groups: [...v.endpointPlan.groups, { id: 'deepseek-api-g2', route: 'deepseek-api', label: 'key', limit: 1 }],
      endpoints: [
        ...v.endpointPlan.endpoints.map(e => e.id === row.id ? { ...e, enabled: true, providerRef: 'deepseek-account' } : { ...e, enabled: false }),
        { id: 'deepseek-api-2', label: 'key', route: 'deepseek-api', group: 'deepseek-api-g2', limit: 1, enabled: true, providerRef: 'deepseek' },
      ],
    }
    await h.invoke({ kind: 'saveEndpoints', plan: plan as never })
    /* 0.3.5: 只有 setOfficial 能动官方开关 */ for (const id of [row.id, 'deepseek-api-2']) await h.invoke({ kind: 'setOfficial', on: true, id })
    const shown = await h.waitOfficialReady()
    expect(officialRow(shown as QuotaView)?.on).toBe(true)
    const r = await clickPanelSwitch(h, shown, false)
    expect(r.ok).toBe(true)
    const after = officialRow((r as { view: LiveView }).view as QuotaView)!
    const sent = await h.send()
    const rest = await h.invoke()
    const on = h.service().officialBalanceEnabled()
    // The manage page lists each row with its own switch: the second one can still be turned off there.
    await h.invoke({ kind: 'saveEndpoints', plan: switchPlan(rest.endpointPlan, 'deepseek-api-2', false)! })
    const onAfterManage = h.service().officialBalanceEnabled()
    console.log('[claude][two-rows]', JSON.stringify({
      panel: after, on, onAfterManage, messages: h.counters.messages, keyChat: h.counters.keyChat, last: (sent.last as never as { reason?: unknown })?.reason,
    }))
    expect(after.text, '面板显示').toBe('没开，不扣费')
    expect(h.counters.messages + h.counters.keyChat, '面板说关了，官方就不该再发').toBe(0)
    expect(on).toBe(false)
  })
})
