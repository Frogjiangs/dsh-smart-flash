// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SavedAccounts } from '../../../subscription/client-account-saved.tsx'
import { checkEdit, editEpochs } from '../../../subscription/account-edit.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import type { AccountsApi } from '../../../subscription/account-storage.ts'
import type { EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let el: HTMLDivElement, root: Root
const ui = (id: string) => el.querySelector<HTMLButtonElement>('[data-sfl="acc-' + id + '"]')
const click = async (id: string) => { await act(async () => ui(id)!.click()) }
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => { act(() => root.unmount()); el.remove(); resetLocaleForTests(); vi.restoreAllMocks() })

async function desk(mode: 'normal' | 'missing' | 'superseded' | 'lost' | 'last' | 'already' | 'no-reply') {
  const route = mode === 'last' ? 'go' : 'stepfun-step-plan-cn', ref = 'my-account'
  const source = { route: ref, displayName: 'Work', profile: { apiKeyEnv: 'ONLY_WORK' } }
  const item = { providerId: ref, name: 'Work', route, model: 'deepseek-v4.1-flash-1214',
    billing: 'subscription', quota: 'stepfun', limit: 2, limitSource: 'default', status: 'opt-in-required' } as const
  let plan: EndpointPlan = { revision: 0, groups: [], endpoints: [] }, generation = 7
  const store: EndpointStore = {
    read: () => plan, save: v => plan = { ...v, revision: plan.revision + 1 },
    planStamp: () => ({ revision: plan.revision, generation }),
  }
  const host = vi.fn(async (raw: unknown) => {
    const cmd = raw as Extract<LiveCommand, { kind: 'changePlan' }>
    if (cmd.kind !== 'changePlan') throw Error('Unexpected command')
    if (mode === 'already') throw Error('这个提供商已经在用，请换一个。')
    checkEdit(cmd, store.read, store)
    store.save(changePlan(plan, cmd.change, [item]))
    const linking = 'addProvider' in cmd.change
    const linkedAccount = linking ? { id: plan.endpoints[0]!.id, generation } : undefined
    if (linking && mode === 'superseded') generation++ // The page refreshed between writing and replying.
    if (!linking && mode === 'lost') throw Error('lost reply')
    if (!linking && mode === 'no-reply') return {}
    return { endpointPlan: structuredClone(plan), editEpochs: editEpochs(plan, store),
      linkedAccount: mode === 'missing' ? undefined : linkedAccount }
  })
  const unexpected = async () => { throw Error('No changes to DSH credentials or settings') }
  const api: AccountsApi = { host, remotes: {
    credentials: { describe: async () => ({ ok: true, value: { ONLY_WORK: { configured: true } } }), set: unexpected },
    settings: { describe: async () => ({ ok: true, value: { namespaces: [
      { ns: 'llm-pi-ai', value: { providers: { [ref]: source.profile } }, revision: 1 },
    ] } }), mutate: unexpected },
    llm: { listConfigurableProviders: unexpected },
  } }
  const render = () => act(async () => root.render(<SavedAccounts api={api} rows={[{ item, source }]} picked={ref}
    onSelect={() => {}} busy={false} readOnly={false} onBusy={() => {}} onChanged={() => {}} onClose={() => {}}/>))
  await render()
  await click('reuse')
  return { plan: store.read, host, render, otherWindow: (remove: boolean) => {
    generation++
    store.save(remove ? { ...plan, endpoints: [], groups: [] } : structuredClone(plan))
  } }
}

for (const lang of ['zh', 'en'] as const) {
  it.each([false, true])(lang + ' · cannot undo a reused or vanished binding (gone=%s)', async gone => {
    setLocale(lang)
    const f = await desk('normal')
    f.otherWindow(gone)
    const before = structuredClone(f.plan())
    await f.render()
    await click('unlink')
    expect(f.plan()).toEqual(before)
    expect(ui('status')!.textContent).toMatch(/未能撤销|无法撤销|could not undo|cannot undo/i)
    expect(ui('status')!.textContent).not.toMatch(/已撤销接入|Unlinked/)
    expect(ui('unlink')).toBeNull()
  })
  it(lang + ' · a last core row is switched off and can be enabled again', async () => {
    setLocale(lang)
    const f = await desk('last')
    await click('unlink')
    expect(f.plan().endpoints).toMatchObject([{ enabled: false }])
    expect(ui('status')!.textContent).toMatch(/已关闭.*重新开启|turned off.*turn it back on/i)
    expect(ui('status')!.textContent).not.toMatch(/已撤销接入|Unlinked/)
  })
  it.each(['missing','superseded'] as const)(lang + ' · a %s binding receipt cannot authorize undo', async mode => {
    setLocale(lang)
    const f = await desk(mode)
    expect(ui('unlink')).toBeNull()
    expect(ui('status')!.textContent).toMatch(/核对|check/i)
    expect(f.host).toHaveBeenCalledTimes(1)
  })
  it.each(['lost','no-reply'] as const)(lang + ' · no false success or second delete after %s', async mode => {
    setLocale(lang)
    const f = await desk(mode)
    await click('unlink')
    expect(f.host).toHaveBeenCalledTimes(2)
    expect(f.plan().endpoints).toEqual([])
    expect(ui('status')!.textContent).toMatch(/核对|check/i)
    expect(ui('status')!.textContent).not.toMatch(/已撤销接入|Unlinked/)
    expect(ui('unlink')).toBeNull()
  })
  it(lang + ' · gives the current state when the other page linked first', async () => {
    setLocale(lang)
    await desk('already')
    expect(ui('status')!.textContent).toMatch(/其他窗口已经添加|already linked in another window/i)
    expect(ui('status')!.textContent).not.toMatch(/已接入|Linked “/)
    expect(ui('reuse')).toBeNull()
  })
}
