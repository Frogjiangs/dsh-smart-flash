// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { asLiveView, sessionFacts, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { ReceiptList, receiptSets } from '../../../subscription/client-receipts.tsx'
import { endpointOf, groupOf, type World, world } from '../service/seat-decision-rig.ts'

const group = groupOf('ol')
const defaultName = '默认额度组'
const id = 'allowance-language'

afterEach(resetLocaleForTests)

async function readAllowance(w: World) {
  for (let i = 0; i < 2; i++) {
    await w.say(id)
    expect(w.last(id).line).toBe('ol')
    await w.last(id).ok()
    await w.pass(1)
  }
  return asLiveView(await w.panel(id))
}

async function openReading(view: LiveViewExt) {
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  const draw = (current: LiveViewExt) => act(() => root.render(
    <ReceiptList view={current} facts={sessionFacts(current)} sets={receiptSets(current)}
      jump={{ current: null }} position={{ top: 0, details: [], filter: 'all', more: false }}/>,
  ))
  try {
    draw(view)
    act(() => el.querySelector<HTMLElement>('[data-sfl="session-metrics"] summary')!.click())
    await act(async () => vi.advanceTimersByTimeAsync(2))
  } catch (error) {
    act(() => root.unmount())
    el.remove()
    throw error
  }
  return {
    title: () => el.querySelector('[data-sfl="allowance-reading"] > b')?.textContent,
    text: () => el.querySelector('[data-sfl="allowance-reading"]')?.textContent,
    draw,
    close() { act(() => root.unmount()); el.remove() },
  }
}

it('localizes the allowance heading for the account seeded by the real host', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLocale('en')
  const w = await world({ lines: { ol: 1 }, left: { ol: 17 } })
  try {
    const view = await readAllowance(w)
    expect(view.endpointPlan.groups.find(g => g.id === group)?.label).toBe(defaultName)
    const account = view.accounts.find(a => a.group === group)!
    expect(account.label).toBe(defaultName)
    const panel = await openReading(view)
    try {
      expect(panel.title()).toBe('Ollama Cloud · Default account')
      expect(panel.text()).toContain('US$17')
      act(() => setLocale('zh'))
      expect(panel.title()).toBe('Ollama Cloud · 默认账号')
      expect(panel.text()).toContain('US$17')
      expect(account.label).toBe(defaultName)
    } finally {
      panel.close()
    }
  } finally {
    await w.close()
  }
})

it('keeps custom names, including one that matches the default of the shared pool owner', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLocale('en')
  const w = await world({ lines: { ol: 1 }, left: { ol: 17 } })
  try {
    const view = await readAllowance(w)
    const renamed = { ...view, accounts: view.accounts.map(a => a.group === group ? { ...a, label: '工作账户' } : a) }
    const panel = await openReading(renamed)
    try {
      expect(panel.title()).toBe('Ollama Cloud · 工作账户')
      const aliasGroup = 'ollama-personal', aliasId = 'ollama-personal-key'
      const account = view.accounts.find(a => a.group === group)!
      const endpoint = view.endpoints.find(e => e.id === endpointOf('ol'))!
      const owner = view.groups.find(g => g.id === group)!
      panel.draw({
        ...view,
        accounts: [...view.accounts, { ...account, group: aliasGroup, endpointIds: [aliasId], label: defaultName }],
        endpoints: [...view.endpoints, { ...endpoint, id: aliasId, group: aliasGroup }],
        groups: [...view.groups, { ...owner, id: aliasGroup, label: defaultName, capacityGroup: group }],
        receipts: view.receipts.map(r => ({ ...r, endpointId: aliasId, label: defaultName })),
      })
      expect(panel.title()).toBe('Ollama Cloud · 默认额度组')
      expect(panel.text()).toContain('US$17')
    } finally {
      panel.close()
    }
  } finally {
    await w.close()
  }
})
