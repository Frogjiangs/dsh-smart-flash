// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createChannelRegistry, discoverChannels } from '../../../subscription/channels.ts'
import { diagnoseRouteMeter, tightestWindow } from '../../../subscription/client-live.tsx'
import { served } from '../subscription-ui/served.ts'
import { T0, cleanups, click, defaultPlan, makeView, mountDock, setViewport } from '../subscription-ui/fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const route = 'command-code', commandName = 'Command Code GOAT', model = 'deepseek/deepseek-v4.1-flash'
const view = (bound: boolean, route: 'command-code' | 'synthetic' = 'command-code') => {
  const name = route === 'synthetic' ? 'Synthetic' : commandName
  const endpointPlan = defaultPlan()
  const group = { id: 'custom-group', route, label: name, limit: 2 }
  if (bound) {
    endpointPlan.groups.push(group)
    endpointPlan.endpoints.push({ ...group, id: 'custom-key', group: group.id, enabled: true, providerRef: route })
  }
  const common = { name, quota: route, limit: 2, limitSource: 'default' } as const
  return makeView({ endpointPlan, meters: {}, providers: [{ id: route, route, name }],
    channels: bound ? [{ ...common, id: route, defaultProvider: route, enabled: true, shortName: name, billing: 'subscription' }] : [],
    discovered: [{ ...common, providerId: route, route, model, billing: 'unknown', bound, enabled: bound, status: 'opt-in-required' },
      { ...common, name: '其他', providerId: 'other', route: 'other', quota: 'none', model, billing: 'unknown', status: 'opt-in-required' },
      { ...common, name: '旧版', providerId: 'old', billing: 'unknown', reason: '模型对不上', status: 'excluded' }],
    ...(bound ? { meters: { [route]: { checkedAt: T0, eligible: true, quotaUnknown: true } } } : {}),
  })
}
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(T0); setViewport(1024, 720) })
afterEach(() => { for (const f of cleanups.splice(0)) f(); document.body.replaceChildren(); vi.restoreAllMocks() })
const get = (selector: string) => document.querySelector<HTMLElement>(selector)!
const press = (id: string) => click(get('[data-sfl="' + id + '"]'))

it.each([false, true])('第三方按量显示不可用原因，没有加入按钮或保存回执（旧绑定 %s）', async bound => {
  const rows = { relay: { api: 'openai-completions', apiKeyEnv: 'FIXTURE_RELAY', baseURL: 'https://relay.example/v1', models: [{ id: model }] } }
  const discovered = discoverChannels(rows, createChannelRegistry(() => rows), {
    boundProviders: new Map(bound ? [['relay', { route: 'relay', enabled: false }]] : []),
  })
  const dock = await mountDock(document.body, makeView({ discovered }))
  await click(dock.trigger())
  await press('endpoints')
  const card = get('[data-sfl-discovered="relay"]')
  expect(card?.textContent).toContain('不支持第三方按量')
  expect(card.querySelector('[data-sfl="join-provider"]')).toBeNull()
  expect(dock.sent.some(c => c.kind === 'changePlan')).toBe(false)
  expect(dock.panel()!.textContent).not.toContain('已保存')
})

it('发现卡有扣费说明，点加入就能管理；最后一个账号也能删掉', async () => {
  const dock = await mountDock(document.body, view(false), { handler: (cmd, current) => {
    if (cmd.kind !== 'changePlan') return current
    return view('addProvider' in cmd.change)
  } })
  await click(dock.trigger())
  await press('endpoints')
  const list = get('[data-sfl="discovered-channels"]')
  expect(list?.textContent).toContain('DSH 里的其他供应商')
  expect(list.textContent).toContain('扣费')
  for (const text of [commandName, route, model]) expect(get('[data-sfl-discovered="command-code"]').textContent).toContain(text)
  expect(get('[data-sfl-discovered="command-code"]').textContent).not.toContain('查不到额度')
  expect(get('[data-sfl-discovered="other"]').textContent).toContain('查不到额度，发出去才知道够不够')
  expect(get('[data-sfl-discovered="old"] [data-sfl="join-provider"]')).toBeNull()
  await press('join-provider')
  expect(dock.sent).toContainEqual({ kind: 'changePlan', change: { addProvider: route } })
  expect(get('[data-sfl-discovered="command-code"]')).toBeNull()
  const line = get('[data-sfl-parent="command-code"]')
  expect(line.textContent).toContain(commandName)
  expect(line.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true')
  await click(line.querySelector<HTMLElement>('[data-sfl="account-open"]')!)
  expect(line.querySelector('select')?.value).toBe(route)
  for (const text of ['账号名称', 'DSH 提供商', '最多同时', '每月重置日', '删除这个账号']) expect(line.textContent).toContain(text)
  await click(line.querySelector<HTMLElement>('[data-sfl="remove-endpoint"]')!)
  await press('remove-yes')
  expect(dock.sent).toContainEqual({ kind: 'changePlan', change: { remove: ['custom-key'], seen: [route] } })
  expect(get('[data-sfl-parent="command-code"]')).toBeNull()
  expect(get('[data-sfl="join-provider"]')).toBeTruthy()
})

it.each(['command-code', 'synthetic'] as const)('%s 主屏显示各窗口，小条和管理页显示最紧的余量', async id => {
  const v = view(true, id), isCC = id === route
  const end = new Date(T0 + 20 * 86400000).toISOString()
  const windows = isCC ? [
    { key: 'rolling', percent: 15.5, status: 'ok', resetsAt: '' },
    { key: 'weekly', percent: 39.74, status: 'ok', resetsAt: '' },
    { key: 'monthly', percent: 62, status: 'ok', resetsAt: end },
  ] : [{ key: 'rolling', percent: 20, status: 'ok', resetsAt: end }]
  const meter = { checkedAt: T0, eligible: true, windows }
  v.meters[id] = meter
  v.accounts = [{ route: id, group: 'custom-group', label: id, meter, inFlight: 0, limit: 2, limitSource: 'default', usable: true }]
  const dock = await mountDock(document.body, v)
  const fill = (el: HTMLElement) => el.style.getPropertyValue('--sfl-fill')
  expect(fill(get('[data-sfl-cell="custom-group"]'))).toBe(isCC ? '38.0%' : '80.0%')
  await click(dock.trigger())
  const line = get('.sfl-qline[data-sfl-line="' + id + '"]')
  expect(line.textContent).not.toMatch(/查不到额度|已重置/)
  expect([...line.querySelectorAll('[data-sfl-column]')].map(x => x.textContent)).toEqual(isCC ? ['5 小时', '本周', '本月'] : ['5 小时'])
  expect([...line.querySelectorAll<HTMLElement>('[data-sfl-window] .sfl-qbar')].map(fill))
    .toEqual(isCC ? ['84.5%', '60.3%', '38.0%'] : ['80.0%'])
  await press('endpoints')
  expect(get('[data-sfl-parent="' + id + '"]').textContent).toContain(isCC ? '本月余 38%' : '5 小时余 80%')
})

it('缺重置时刻仍选最紧的周窗口，不画假时间', async () => {
  const v = view(true)
  v.meters[route] = { checkedAt: T0, eligible: true, windows: [
    { key: 'rolling', percent: 15.5, status: 'ok', resetsAt: '' },
    { key: 'weekly', percent: 39.74, status: 'ok', resetsAt: '' },
  ] }
  const tight = tightestWindow(diagnoseRouteMeter(served(v), route, T0))
  expect(tight?.key).toBe('weekly')
  expect(tight?.expired).toBe(false)
  expect(tight?.reset).toBeUndefined()
  expect(tight?.resetAt).toBeUndefined()
  await mountDock(document.body, v)
  expect(get('[data-sfl-cell="custom-group"]').style.getPropertyValue('--sfl-fill')).toBe('60.3%')
})

it('纯余额号显示美元，不画比例，不套用 Ollama 的一美元门槛', async () => {
  const v = view(true)
  v.meters[route] = { checkedAt: T0, eligible: true, includedUsd: 0.75 }
  const dock = await mountDock(document.body, v)
  await click(dock.trigger())
  const line = get('.sfl-qline[data-sfl-line="command-code"]')
  expect(line.dataset.sflMode).toBe('money')
  expect(line.querySelector('[data-sfl="money"]')?.textContent).toBe('$0.75')
  expect(line.querySelector('.sfl-qbar')).toBeNull()
  expect(line.textContent).not.toMatch(/查不到额度|还没读到用量|剩不到 \$1/)
  await press('endpoints')
  expect(get('[data-sfl-parent="command-code"]').textContent).toContain('$0.75')
})

it('只加了自定义账号也能两击切换，余量不画假条', async () => {
  const initial = view(true)
  initial.receipts = [1, 2].map(n => ({ at: T0 - n, route, provider: route, endpointId: 'custom-key', state: 'ok', input: 100, output: 20, cacheRead: 30 }))
  const dock = await mountDock(document.body, initial)
  await click(dock.trigger())
  expect(dock.panel()!.textContent).not.toMatch(/还没加(订阅)?账号/)
  const line = dock.panel()!.querySelector<HTMLElement>('[data-sfl-line="command-code"]')!
  expect(line?.textContent).toContain('可用 · 查不到额度')
  expect(line.querySelector('.sfl-qbar')).toBeNull()
  expect(get('[data-sfl="topology-details"]').textContent).toContain(commandName)
  expect(get('[data-sfl="last-used"]').textContent).toContain(commandName)
  expect(get('[data-sfl="session-metrics"]')?.textContent).toContain('30%')
  await click(get('[data-sfl-route="command-code"]'))
  expect(dock.sent).toContainEqual({ kind: 'pick', value: route })
  expect(dock.panel()).toBeNull()
})

it('加入失败保留中文提示，已在 DSH 里删除的账号可直接移除', async () => {
  const dock = await mountDock(document.body, view(false), { handler: (cmd, current) => {
    if (cmd.kind === 'changePlan') throw Error('供应商已经删除')
    return current
  } })
  await click(dock.trigger())
  await press('endpoints')
  await press('join-provider')
  expect(get('[data-sfl-discovered="command-code"] [role="alert"]').textContent).toContain('供应商已经删除')
  dock.unmount()
  const gone = view(true)
  gone.providers = []
  gone.channels = []
  gone.discovered = []
  gone.endpoints = gone.endpoints.map(e => e.route === route ? { ...e, status: { kind: 'gone' } } : e)
  const next = await mountDock(document.body, gone)
  await click(next.trigger())
  await press('endpoints')
  expect(get('[data-sfl-parent="command-code"]').textContent).toContain('这个提供商已在 DSH 里删除')
  await press('remove-gone')
  await press('remove-yes')
  expect(get('[data-sfl-parent="command-code"]')).toBeNull()
})
