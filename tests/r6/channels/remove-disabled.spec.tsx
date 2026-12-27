// @vitest-environment jsdom
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { asLiveView, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { planForDesktop } from '../../../subscription/host-providers.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import * as Flash from '../../../subscription/index.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'
import { cleanups, click, defaultPlan, deferred, key, makeView, mountDock, poll, setViewport, statusesOf, T0 } from '../subscription-ui/fixture.tsx'
import { ownerRpc } from './owner-rpc.ts'

const profile = { displayName: '中转', api: 'openai-completions', apiKeyEnv: 'FIXTURE_RELAY',
  baseURL: 'https://relay.example/v1', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] }
const card = (id: string) => document.querySelector<HTMLElement>(`[data-sfl-discovered="${id}"]`)
const button = (id: string, action: string) => card(id)?.querySelector<HTMLButtonElement>(`[data-sfl="${action}"]`)
let host: Awaited<ReturnType<typeof hostFixture>> | undefined, client: Context | undefined
afterEach(async () => {
  for (const close of cleanups.splice(0)) close()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  await client?.fiber.dispose()
  await host?.close()
  client = undefined
  host = undefined
})

function legacyBindingView(ids: string[], opts: { locked?: boolean } = {}): LiveViewExt {
  const base = defaultPlan()
  const groups = [
    ...base.groups,
    ...ids.map((id, i) => ({ id: 'relay-g' + i, route: 'relay', label: '中转' + i, limit: 2 })),
  ]
  const endpoints = [
    ...base.endpoints,
    ...ids.map((id, i) => ({
      id: 'relay-' + i, label: '中转' + i, route: 'relay', group: 'relay-g' + i,
      limit: 2, enabled: false, paidApproved: false, providerRef: id,
    })),
  ]
  const plan = { revision: 3, groups, endpoints }
  return makeView({
    endpointPlan: plan,
    endpoints: statusesOf(plan),
    endpointsLocked: opts.locked ?? false,
    discovered: ids.map(id => ({
      providerId: id,
      name: '中转',
      billing: 'payg' as const,
      status: 'excluded' as const,
      bound: true,
      route: 'relay',
      reason: '暂不支持第三方按量计费，无法加入选路。',
    })),
    providers: [
      { id: 'opencode-go', name: 'OpenCode Go', route: 'go' },
      { id: 'ollama-cloud', name: 'Ollama Cloud', route: 'ollama' },
      ...ids.map(id => ({ id, name: '中转', route: 'relay' })),
    ],
  })
}

// 从旧版 SQLite 开始，面板每次读写都经过宿主 RPC。只有供应商和网络用离线夹具。
async function open(ids: string[], moved = false) {
  setViewport(1024, 720)
  const providers = Object.fromEntries(ids.map(id => [id, { ...profile }]))
  host = await hostFixture(c => textReply(c.body.model), { mutable: true, providers: providers as never })
  const folder = join(host.home, 'state', 'smart-flash-subscriptions')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, 'endpoints.sqlite'), store = new LocalEndpointStore(file, planForDesktop(DEFAULT_REGISTRY))
  try {
    const plan = store.read()
    ids.forEach((providerRef, i) => {
      const group = { id: 'relay-g' + i, route: 'relay', label: '中转' + i, limit: 2 }
      plan.groups.push(group)
      plan.endpoints.push({ ...group, id: 'relay-' + i, group: group.id, enabled: true, paidApproved: true, providerRef })
    })
    store.save(plan)
  } finally { store.close() }
  await host.ctx.plugin(Flash)
  const sid = 'remove-legacy'
  await host.create(sid)
  client = new Context()
  const ask = await ownerRpc(host, client, sid), read = () => ask({ kind: 'read' })
  const initial = await read()
  for (const id of ids) {
    expect(initial.discovered?.find(d => d.providerId === id)).toMatchObject({ bound: true, route: 'relay', billing: 'payg' })
    expect(initial.endpointPlan.endpoints.find(e => e.providerRef === id)).toMatchObject({ enabled: false, paidApproved: false })
  }
  if (moved) await host.ctx.settings.mutate('llm-pi-ai' as never, [
    { op: 'set', path: ['providers', ids.at(-1), 'baseURL'], value: 'https://moved.example/v1' },
  ] as never)
  const before = await read()
  if (moved) {
    expect(before.channels.some(c => c.id === 'relay')).toBe(ids.length > 1)
    const found = before.discovered?.find(d => d.providerId === ids.at(-1))
    expect(found?.route).toBeUndefined()
    expect(found?.reason).toContain('地址已变更')
  }
  const dock = await mountDock(document.body, asLiveView(before), { handler: async cmd => asLiveView(await ask(cmd)) })
  await click(dock.trigger())
  await click(document.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
  return { dock, ask, read, before, file }
}

it.each([
  { scene: '单号', ids: ['relay-A'], moved: false },
  { scene: '同址同名两个号，移除第二个', ids: ['relay-A', 'relay-B'], moved: false },
  { scene: '换址后发现卡不再有线路编号', ids: ['relay-A'], moved: true },
  { scene: '同址两个号，只移除改了地址的第二个号', ids: ['relay-A', 'relay-B'], moved: true },
])('$scene · 只移除选中的旧绑定，DSH 供应商和其余账号原样保留', async ({ ids, moved }) => {
  const { dock, read, before, file } = await open(ids, moved)
  const id = ids.at(-1)!, row = before.endpointPlan.endpoints.find(e => e.providerRef === id)!
  const providers = structuredClone(host.providers()), writes = host.mutations.length
  expect(card(id)?.textContent).toContain('已停用')
  expect(card(id)?.textContent).toContain(moved ? '地址已变更' : '不支持第三方按量')
  expect(card(id)?.textContent).not.toContain('重新加入')
  expect(document.querySelector('[data-sfl-parent="relay"]')).toBeNull()
  expect(card(id)!.querySelector('[data-sfl="join-provider"],[role="switch"],select,input')).toBeNull()
  const remove = button(id, 'remove-endpoint')
  expect(remove?.textContent).toContain('移除绑定')
  await click(remove!)
  expect(card(id)?.querySelector('[data-sfl="ask-remove"]')?.textContent).toContain(id)
  expect(card(id)?.textContent).toContain('保留')
  expect(document.activeElement).toBe(button(id, 'remove-no'))
  key(document.activeElement!, 'Escape')
  expect(button(id, 'remove-yes')).toBeNull()
  expect(dock.sent.filter(c => c.kind === 'changePlan')).toEqual([])
  await click(button(id, 'remove-endpoint')!)
  await click(button(id, 'remove-yes')!)
  expect(dock.sent.filter(c => c.kind === 'changePlan')).toEqual([{ kind: 'changePlan', change: { remove: [row.id], seen: [id] } }])
  const after = await read()
  expect(after.endpointPlan.endpoints).toEqual(before.endpointPlan.endpoints.filter(e => e.id !== row.id))
  expect(after.endpointPlan.groups).toEqual(before.endpointPlan.groups.filter(g => g.id !== row.group))
  const db = new LocalEndpointStore(file)
  try { expect(db.read().endpoints.some(e => e.id === row.id)).toBe(false) } finally { db.close() }
  expect(after.discovered?.find(d => d.providerId === id)).toMatchObject({ bound: false, status: 'excluded' })
  expect(card(id)?.textContent).toContain('不可用')
  expect(card(id)?.querySelector('button')).toBeNull()
  // 按钮没了，键盘留在同一张卡上，读得出是哪一个、现在怎样；离开以后不多占一次 Tab。
  expect(document.activeElement).toBe(card(id))
  expect(card(id)!.tabIndex).toBe(0)
  expect(card(id)!.getAttribute('aria-label')).toBe(`中转 ${id} 不可用`)
  act(() => card(id)!.blur())
  expect(card(id)!.tabIndex).toBe(-1)
  if (ids.length > 1) expect(button(ids[0]!, 'remove-endpoint')).toBeTruthy()
  expect(host.providers()).toEqual(providers)
  expect(host.mutations).toHaveLength(writes)
  expect(host.fetched.filter(url => /relay\.example|moved\.example/.test(url))).toEqual([])
})

it('另一个窗口换了同一编号的供应商，原确认不能删掉新绑定', async () => {
  const { ask, read, dock } = await open(['relay-A', 'relay-B'])
  const remove = button('relay-A', 'remove-endpoint')
  expect(remove).toBeTruthy()
  await click(remove!)
  await ask({ kind: 'changePlan', change: { remove: ['relay-1'], seen: ['relay-B'] } })
  await ask({ kind: 'changePlan', change: { key: 'relay-0', set: { providerRef: 'relay-B' } } })
  await click(button('relay-A', 'remove-yes')!)
  expect(dock.sent).toContainEqual({ kind: 'changePlan', change: { remove: ['relay-0'], seen: ['relay-A'] } })
  expect((await read()).endpointPlan.endpoints.find(e => e.id === 'relay-0')?.providerRef).toBe('relay-B')
  // 命令失败后面板自动重读。错误跟着端点编号，重试时必须重新确认当前的提供商。
  expect(card('relay-A')?.querySelector('button')).toBeNull()
  expect(card('relay-B')?.querySelector('[role="alert"]')?.textContent).toContain('另一个窗口')
  await click(button('relay-B', 'save-again')!)
  expect(card('relay-B')?.querySelector('[data-sfl="ask-remove"]')?.textContent).toContain('relay-B')
  await click(button('relay-B', 'remove-no')!)
  expect(dock.sent.filter(c => c.kind === 'changePlan')).toHaveLength(1)
})

it('dock-binding-stale：并发改绑拒删且异步重读卸载原按钮后，焦点落到原卡片头而非 .sfl-panel，且移除绑定确认按钮语义为「移除」', async () => {
  setViewport(360, 720)
  const ids = ['relay-A', 'relay-B']
  const providers = Object.fromEntries(ids.map(id => [id, { ...profile }]))
  host = await hostFixture(c => textReply(c.body.model), { mutable: true, providers: providers as never })
  const folder = join(host.home, 'state', 'smart-flash-subscriptions')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, 'endpoints.sqlite'), store = new LocalEndpointStore(file, planForDesktop(DEFAULT_REGISTRY))
  try {
    const plan = store.read()
    ids.forEach((providerRef, i) => {
      const group = { id: 'relay-g' + i, route: 'relay', label: '中转' + i, limit: 2 }
      plan.groups.push(group)
      plan.endpoints.push({ ...group, id: 'relay-' + i, group: group.id, enabled: true, paidApproved: true, providerRef })
    })
    store.save(plan)
  } finally { store.close() }
  await host.ctx.plugin(Flash)
  const sid = 'remove-stale-focus'
  await host.create(sid)
  client = new Context()
  const ask = await ownerRpc(host, client, sid)
  const before = await ask({ kind: 'read' })

  // 模拟真实宿主链路：changePlan 拒删先返回，随后的异步 read() 稍后到达并卸载 relay-B 的 RemoveBinding。
  let releaseRead: (() => void) | undefined
  let delayNextRead = false
  const dock = await mountDock(document.body, asLiveView(before), {
    handler: async cmd => {
      if (cmd.kind === 'read' && delayNextRead) {
        delayNextRead = false
        await new Promise<void>(resolve => { releaseRead = resolve })
      }
      return asLiveView(await ask(cmd))
    },
  })
  await click(dock.trigger())
  await click(document.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)

  const remove = button('relay-B', 'remove-endpoint')!
  expect(remove.textContent).toBe('移除绑定')
  await click(remove)
  expect(button('relay-B', 'remove-yes')?.textContent).toBe('移除')
  expect(button('relay-B', 'remove-no')?.textContent).toBe('保留绑定')
  expect(document.activeElement).toBe(button('relay-B', 'remove-no'))

  // 另一个窗口删掉 relay-0 并把 relay-1 改绑到 relay-A
  await ask({ kind: 'changePlan', change: { remove: ['relay-0'], seen: ['relay-A'] } })
  await ask({ kind: 'changePlan', change: { key: 'relay-1', set: { providerRef: 'relay-A' } } })

  // 键盘切到确认按钮并确认（模拟 dock-binding-stale 的 Shift+Tab -> Enter）
  const yes = button('relay-B', 'remove-yes')!
  act(() => yes.focus())
  expect(document.activeElement).toBe(yes)
  delayNextRead = true
  await click(yes)

  // 拒删先到、异步重读还未返回时，原卡片仍在，焦点不应跌落到 body 或 .sfl-panel
  expect(releaseRead).toBeTypeOf('function')
  // 放行异步重读，relay-B 卸载 RemoveBinding、relay-A 挂出错误提示与「再试一次」
  await act(async () => {
    releaseRead!()
    for (let i = 0; i < 6; i++) await Promise.resolve()
  })

  expect(card('relay-B')?.querySelector('button')).toBeNull()
  expect(card('relay-B')?.textContent).toContain('不可用')
  expect(card('relay-A')?.querySelector('[role="alert"]')?.textContent).toContain('另一个窗口')
  expect(button('relay-A', 'save-again')).toBeTruthy()
  // 关键断言：焦点必须落在原卡片头容器（由 .sfl-group:focus-visible>.sfl-group-head 绘制可见焦点环），绝不跌落到 .sfl-panel 或 body
  expect(document.activeElement).toBe(card('relay-B'))
  expect(document.activeElement).not.toBe(document.querySelector('.sfl-panel'))
  expect(document.activeElement).not.toBe(document.body)
  expect(card('relay-B')!.tabIndex).toBe(0)
  expect(card('relay-B')!.getAttribute('aria-label')).toBe('中转 relay-B 不可用')
  act(() => card('relay-B')!.blur())
  expect(card('relay-B')!.tabIndex).toBe(-1)
})

it('dock-binding-stale：原供应商卡片也从 DSH 消失时，焦点兜底落到新绑定卡的可见「再试一次」按钮而非 .sfl-panel', async () => {
  const { ask } = await open(['relay-A', 'relay-B'])
  await click(button('relay-B', 'remove-endpoint')!)
  await ask({ kind: 'changePlan', change: { remove: ['relay-0'], seen: ['relay-A'] } })
  await ask({ kind: 'changePlan', change: { key: 'relay-1', set: { providerRef: 'relay-A' } } })
  await host.ctx.settings.mutate('llm-pi-ai' as never, [{ op: 'unset', path: ['providers', 'relay-B'] }] as never)
  const yes = button('relay-B', 'remove-yes')!
  act(() => yes.focus())
  await click(yes)
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })

  expect(card('relay-B')).toBeNull()
  expect(button('relay-A', 'save-again')).toBeTruthy()
  expect(document.activeElement).toBe(button('relay-A', 'save-again'))
  expect(document.activeElement).not.toBe(document.querySelector('.sfl-panel'))
})

it('移除失败但绑定未迁走时，焦点留在原「移除绑定」按钮而不抢焦点到卡片容器', async () => {
  const { before } = await open(['relay-A'])
  // 另建一个只对 changePlan 抛错的局部面板实例，验证原按钮仍在位时不误聚焦卡片
  for (const close of cleanups.splice(0)) close()
  document.body.replaceChildren()
  let failedOnce = false
  const dock = await mountDock(document.body, asLiveView(before), {
    handler: async cmd => {
      if (cmd.kind === 'changePlan' && !failedOnce) {
        failedOnce = true
        throw Error('暂时没存上')
      }
      return asLiveView(before)
    },
  })
  await click(dock.trigger())
  await click(document.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
  await click(button('relay-A', 'remove-endpoint')!)
  const yes = button('relay-A', 'remove-yes')!
  act(() => yes.focus())
  await click(yes)
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })

  expect(button('relay-A', 'remove-endpoint')).toBeTruthy()
  expect(card('relay-A')?.querySelector('[role="alert"]')).toBeTruthy()
  expect(document.activeElement).toBe(button('relay-A', 'remove-endpoint'))
  expect(card('relay-A')?.getAttribute('tabindex')).toBeNull()
})

it('防暂态失败延后抢焦：移除暂态失败后用户点空白处，后续后台同步移除该绑定时绝不抢焦拉回卡片', async () => {
  setViewport(1024, 720)
  let view = legacyBindingView(['relay-A', 'relay-B'])
  let failFirst = true
  const dock = await mountDock(document.body, view, {
    handler: async cmd => {
      if (cmd.kind === 'changePlan' && failFirst) {
        failFirst = false
        throw Error('暂时没存上')
      }
      return view
    },
  })
  await click(dock.trigger())
  await click(document.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)

  await click(button('relay-B', 'remove-endpoint')!)
  await click(button('relay-B', 'remove-yes')!)
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
  expect(button('relay-B', 'remove-endpoint')).toBeTruthy()
  expect(document.activeElement).toBe(button('relay-B', 'remove-endpoint'))

  // 用户放弃并点击管理页空白处（焦点落到 .sfl-panel）
  const panel = dock.panel()!
  act(() => panel.focus())
  expect(document.activeElement).toBe(panel)

  // 随后后台轮询同步外部窗口移除 relay-B，不得残留 unbound 将焦点抢回 relay-B 卡片
  const nextPlan = changePlan(view.endpointPlan, { remove: ['relay-1'], seen: ['relay-B'] })
  view = {
    ...view,
    endpointPlan: nextPlan,
    endpoints: statusesOf(nextPlan),
    discovered: view.discovered!.map(d => d.providerId === 'relay-B' ? { ...d, bound: false, route: undefined } : d),
  }
  await poll(T0 + 30_000)

  expect(button('relay-B', 'remove-endpoint')).toBeNull()
  expect(document.activeElement).toBe(panel)
  expect(document.activeElement).not.toBe(card('relay-B'))
  expect(card('relay-B')?.getAttribute('tabindex')).toBeNull()
})

it('跳过禁用按钮兜底：原卡片消失且前序 join-provider 处于 disabled 态时，焦点跳过禁用按钮落到下一个可用按钮', async () => {
  setViewport(1024, 720)
  let view = legacyBindingView(['relay-A', 'relay-B'])
  view = {
    ...view,
    discovered: [
      { providerId: 'custom-sub', name: '自定义订阅', billing: 'subscription' as const, status: 'available' as const, bound: false, route: 'custom-sub', model: 'flash', quota: 'none' as const },
      ...view.discovered!,
    ],
  }
  const joinGate = deferred<LiveViewExt>()
  const dock = await mountDock(document.body, view, {
    handler: async cmd => {
      if (cmd.kind === 'changePlan' && 'addProvider' in cmd.change) return await joinGate.promise
      if (cmd.kind === 'changePlan' && 'remove' in cmd.change) {
        const nextPlan = changePlan(view.endpointPlan, { remove: ['relay-1'], seen: ['relay-B'] })
        view = {
          ...view,
          endpointPlan: nextPlan,
          endpoints: statusesOf(nextPlan),
          discovered: view.discovered!.filter(d => d.providerId !== 'relay-B'),
        }
        return view
      }
      return view
    },
  })
  await click(dock.trigger())
  await click(document.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)

  // 先让排在前面的 custom-sub 按钮进入 saving/disabled 态
  const joinBtn = card('custom-sub')!.querySelector<HTMLButtonElement>('[data-sfl="join-provider"]')!
  await click(joinBtn)
  expect(joinBtn.disabled).toBe(true)

  // 移除 relay-B 且 relay-B 卡片彻底消失，兜底焦点应跳过 disabled 的 joinBtn 落到 relay-A 的可用 remove-endpoint
  await click(button('relay-B', 'remove-endpoint')!)
  await click(button('relay-B', 'remove-yes')!)
  await act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })

  expect(card('relay-B')).toBeNull()
  expect(document.activeElement).toBe(button('relay-A', 'remove-endpoint'))
  expect(document.activeElement).not.toBe(document.body)
  expect(document.activeElement).not.toBe(dock.panel())

  joinGate.resolve(view)
  await act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve() })
})
