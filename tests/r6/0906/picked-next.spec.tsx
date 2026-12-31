// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { quotaLines } from '../../../subscription/client-quota.ts'
import { Lines } from '../../../subscription/lines.ts'
import { cleanups as uiCleanups, click, makeView, mountDock, setViewport } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const NOW = Date.UTC(2026, 11, 30, 14, 0, 0) // 09:00 EST / 14:00 UTC
const cleanups: Array<() => void> = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); setViewport(1280) })
afterEach(() => {
  act(() => { for (const fn of uiCleanups.splice(0).reverse()) fn() })
  document.body.replaceChildren()
  for (const fn of cleanups.splice(0).reverse()) try { fn() } catch { /* keep cleaning */ }
  resetLocaleForTests()
  vi.useRealTimers()
})

function setup(left: Record<string, number>, official = false) {
  let cur: EndpointPlan = {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: '默认账号', limit: 2 },
      { id: 'go-g2', route: 'go', label: 'OpenCode Go 2', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: '默认账号', limit: 3 },
      ...(official ? [{ id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 2 }] : []),
    ],
    endpoints: [
      { id: 'go-1', route: 'go', group: 'go-main', label: 'OpenCode Go', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-2', route: 'go', group: 'go-g2', label: 'OpenCode Go 2', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'ollama-1', route: 'ollama', group: 'ollama-main', label: 'Ollama Cloud', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      ...(official ? [{ id: 'ds-1', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', label: 'DeepSeek 官方余额', limit: 2, enabled: true, paidApproved: true, providerRef: 'deepseek' }] : []),
    ],
  }
  const lines = new Lines({
    store: { read: () => structuredClone(cur), save: next => { cur = structuredClone({ ...next, revision: cur.revision + 1 }); return structuredClone(cur) } },
    registry: DEFAULT_REGISTRY,
    target: ep => ({ route: ep.route, provider: ep.providerRef!, model: 'deepseek-v4.1-flash', baseURL: 'https://fake.invalid/v1' }),
    check: async ep => {
      const pct = left[ep.id] ?? 50
      return {
        route: ep.route, provider: ep.providerRef!, model: 'deepseek-v4.1-flash', baseURL: 'https://fake.invalid/v1',
        account: 'acct-' + ep.id, checkedAt: Date.now(), eligible: true,
        ...(ep.route === OFFICIAL_BALANCE_ROUTE
          ? { balanceCny: 20 }
          : { windows: [{ key: 'monthly', percent: 100 - pct, resetsAt: new Date(Date.now() + 20 * 86_400_000).toISOString(), status: 'ok' as const }] }),
      }
    },
  })
  cleanups.push(() => lines.dispose())
  const send = async (sid: string) => {
    const seat = await lines.acquire(sid, new AbortController().signal, undefined, undefined, { primary: true })
    expect(seat.admit()).toBe(true)
    seat.finish({ state: 'ok', usage: { inputTokens: 10, outputTokens: 2 } })
    return seat.endpointId
  }
  return { lines, send, view: (sid: string) => served({ ...makeView(), ...lines.view(sid) }, Date.now()) }
}

function marked(view: ReturnType<ReturnType<typeof setup>['view']>) {
  return quotaLines(view, Date.now()).flatMap(l => l.accounts.filter(a => a.next).map(a => `${a.route}:${a.group}`))
}

describe('manual route pick shows which account is next', () => {
  it.each(['zh', 'en'] as const)('marks the next Go account under manual Go pick without showing auto/preferred copy (%s)', async lang => {
    setLocale(lang)
    const d = setup({ 'go-1': 30, 'go-2': 90, 'ollama-1': 60 })
    await d.lines.refresh()
    d.lines.pick('c', 'go', 'user')

    const before = d.view('c')
    expect(before.pickedEndpoint).toBe('go-2')
    expect(before.preferredEndpoint).toBeUndefined()
    expect(marked(before)).toEqual(['go:go-g2'])
    expect(await d.send('c')).toBe('go-2')

    const after = d.view('c')
    expect(after.pickedEndpoint).toBe('go-2')
    expect(marked(after)).toEqual(['go:go-g2'])
    const host = document.body.appendChild(document.createElement('div'))
    const dock = await mountDock(host, after)
    await click(dock.trigger())
    const panel = dock.panel()!
    expect(panel.querySelector('[data-sfl="session-account"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="auto-next"]')).toBeNull()
    const nextWord = lang === 'zh' ? '下一条用它' : 'Up next'
    expect(panel.querySelector('[data-sfl-account="go-g2"] [data-sfl="account-word"]')?.textContent).toBe(nextWord)
    expect(panel.querySelector('[data-sfl-account="go-main"] [data-sfl="account-word"]')?.textContent).not.toBe(nextWord)
    expect(panel.querySelector('[data-sfl-account="ollama-main"] [data-sfl="account-word"]')?.textContent).not.toBe(nextWord)
    expect(await d.send('c')).toBe('go-2')
  })

  it('keeps session affinity within the manually picked route and honors order mode', async () => {
    const left = { 'go-1': 90, 'go-2': 30, 'ollama-1': 60 }
    const d = setup(left)
    await d.lines.refresh()
    d.lines.pick('c', 'go', 'user')
    expect(await d.send('c')).toBe('go-1')

    // Even when go-2 becomes higher-quota later, chat c stays on go-1 while go-1 is healthy.
    left['go-1'] = 20; left['go-2'] = 95
    await d.lines.refresh()
    expect(d.view('c').pickedEndpoint).toBe('go-1')
    expect(marked(d.view('c'))).toEqual(['go:go-main'])
    expect(await d.send('c')).toBe('go-1')

    const d2 = setup({ 'go-1': 30, 'go-2': 90, 'ollama-1': 60 })
    await d2.lines.refresh()
    d2.lines.setSharePolicy({ mode: 'order', order: ['go-main', 'go-g2', 'ollama-main'] })
    d2.lines.pick('fresh', 'go', 'user')
    expect(d2.view('fresh').pickedEndpoint).toBe('go-1')
    expect(marked(d2.view('fresh'))).toEqual(['go:go-main'])
    expect(await d2.send('fresh')).toBe('go-1')
  })

  it('marks no subscription when Official Balance is picked, or when every picked account is resting', async () => {
    const d = setup({ 'go-1': 30, 'go-2': 90, 'ollama-1': 60 }, true)
    await d.lines.refresh()
    d.lines.pick('paid', OFFICIAL_BALANCE_ROUTE, 'user')
    expect(d.view('paid').pickedEndpoint).toBeUndefined()
    expect(marked(d.view('paid'))).toEqual([])

    d.lines.pick('wait', 'go', 'user')
    for (const id of ['go-1', 'go-2']) {
      d.lines.pick('probe-' + id, 'go', 'user')
      const s = await d.lines.acquire('probe-' + id, new AbortController().signal, undefined, undefined, { primary: true })
      s.admit()
      s.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })
    }
    expect(d.view('wait').pickedEndpoint).toBeUndefined()
    expect(marked(d.view('wait'))).toEqual([])
  })

  it('points to the fallback subscription without a contradictory idle reason when the picked route is disabled', async () => {
    const d = setup({ 'go-1': 30, 'go-2': 90, 'ollama-1': 60 })
    await d.lines.refresh()
    d.lines.setSharePolicy({ mode: 'order', order: ['go-main', 'go-g2', 'ollama-main'] })
    const p = d.lines.endpointPlan()
    for (const ep of p.endpoints) if (ep.route === 'go') ep.enabled = false
    d.lines.save(p)
    d.lines.pick('fb', 'go', 'user')
    const v = d.view('fb')
    expect(v.pickedEndpoint).toBe('ollama-1')
    expect(marked(v)).toEqual(['ollama:ollama-main'])
    expect(v.accounts.find(a => a.group === 'ollama-main')?.idleReason).toBeUndefined()
    expect(await d.send('fb')).toBe('ollama-1')
  })
})
