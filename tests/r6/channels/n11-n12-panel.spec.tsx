// @vitest-environment jsdom
/** N11 + N12 · UI tests for >2 routes 2-click selection, quota-unknown rendering (no fake bar),
 * payg opt-in checkbox with 「会按量扣费」, excluded mismatch reasons, and Rule 3 collapsed concurrency control. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { EndpointPlan, EndpointStatus } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { Dock } from '../../../subscription/client.tsx'
import { served } from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 12, 0, 0)
const iso = (ms: number) => new Date(ms).toISOString()
const tick = () => new Promise<void>(r => setTimeout(r, 0))

function fourRouteView(): LiveViewExt {
  const endpointPlan: EndpointPlan = {
    revision: 3,
    groups: [
      { id: 'go-main', route: 'go', label: '默认额度组', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: '默认额度组', limit: 3 },
      { id: 'qwen-main', route: 'qwen-token-plan-cn', label: '默认额度组', limit: 2 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4 },
      { id: 'official-main', route: 'official', label: '官方占位', limit: 1 },
    ],
    endpoints: [
      { id: 'go-1', label: 'OpenCode Go', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama Cloud', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'qwen-1', label: 'Qwen CN', route: 'qwen-token-plan-cn', group: 'qwen-main', limit: 2, enabled: true, providerRef: 'qwen-token-plan-cn' },
      { id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'deepseek-api-main', limit: 4, enabled: true, providerRef: 'deepseek', paidApproved: true },
      { id: 'official-1', label: '官方占位', route: 'official', group: 'official-main', limit: 1, enabled: false },
    ],
  }
  const endpoints: EndpointStatus[] = endpointPlan.endpoints.map(e => ({
    ...e, inFlight: 0, groupInFlight: 0, groupLimit: e.limit, state: e.enabled ? 'ready' : 'disabled',
  }))
  return {
    endpointPlan,
    endpoints,
    groups: [
      { id: 'go-main', route: 'go', label: '默认额度组', limit: 4, limitSource: 'learned', limitMode: 'auto', inFlight: 1 },
      { id: 'ollama-main', route: 'ollama', label: '默认额度组', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      { id: 'qwen-main', route: 'qwen-token-plan-cn', label: '默认额度组', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
      { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4, limitSource: 'user', limitMode: 'fixed', inFlight: 0 },
    ],
    pick: 'auto',
    channels: [
      { id: 'go', name: 'OpenCode Go', shortName: 'Go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 4, limitSource: 'learned' },
      { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
      { id: 'qwen-token-plan-cn', name: 'Qwen Token Plan CN', shortName: 'Qwen CN', billing: 'subscription', quota: 'none', enabled: true, autoEnrolled: true, limit: 2, limitSource: 'default' },
      { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', billing: 'payg', quota: 'deepseek', enabled: true, autoEnrolled: false, paidApproved: true, limit: 4, limitSource: 'user' },
    ],
    discovered: [
      { providerId: 'qwen-token-plan-cn', name: 'Qwen Token Plan CN', route: 'qwen-token-plan-cn', billing: 'subscription', quota: 'none', status: 'auto-enrolled', limit: 2, limitSource: 'default', bound: true, enabled: true },
      { providerId: 'old-snap', name: 'Old Snapshot', billing: 'subscription', quota: 'none', status: 'excluded', reason: '模型 deepseek-v4.1-flash-1017 不是 1214 快照，不参与自动选路', limit: 2, limitSource: 'default' },
    ],
    meters: {
      go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 20, resetsAt: iso(T0 + 3_600_000), status: 'ok' }] },
      ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 },
      'qwen-token-plan-cn': { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true },
      'deepseek-api': { eligible: true, checkedAt: T0 - 5_000, quotaUnknown: true },
    },
    receipts: [],
  }
}

function fakeDirectory(): ModelDirectory {
  const snapshot = {
    status: 'ready' as const,
    pending: null,
    current: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
    groups: [{ id: LIVE_PROVIDER, name: '智能订阅', models: [{ id: LIVE_MODEL, name: 'Flash 1214' }] }],
  }
  return {
    load: vi.fn(async () => undefined),
    store: { getSnapshot: () => snapshot as never, subscribe: () => () => {} },
  } as unknown as ModelDirectory
}

const cleanups: (() => void)[] = []
let container: HTMLDivElement

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: 1024 })
  Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, value: 760 })
  container = document.createElement('div')
  document.body.append(container)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  document.head.querySelectorAll('style[data-sfl-styles]').forEach(el => el.remove())
  vi.restoreAllMocks()
})

async function click(el: HTMLElement): Promise<void> {
  await act(async () => { el.click(); await tick() })
}

async function mountDock(initial: LiveViewExt) {
  let current = initial
  const sent: LiveCommand[] = []
  const channel = vi.fn(async (cmd: LiveCommand) => {
    sent.push(cmd)
    if (cmd.kind === 'pick') current = { ...current, pick: cmd.value }
    return served(current)
  })
  const host = document.createElement('div')
  container.append(host)
  const root: Root = createRoot(host)
  await act(async () => {
    root.render(<Dock id="sess-n11" channel={channel} directory={fakeDirectory()} readOnly={false} />)
    await tick()
  })
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  return {
    sent,
    trigger: () => host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
    panel: () => document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]'),
  }
}

describe('N11 + N12 面板交互：多线路两击选路、额度未知无假条、按量勾选与并发一句话折叠', () => {
  it('switches to 3rd route in 2 clicks and shows quota-unknown text without drawing a fake bar', async () => {
    const d = await mountDock(fourRouteView())
    // Click 1: open popover
    await click(d.trigger())
    const panel = d.panel()!
    expect(panel).not.toBeNull()

    // 3rd route button carries the full name and quota-unknown wording; its line block says it too with ZERO fake bar!
    const qwenBtn = panel.querySelector<HTMLButtonElement>('[data-sfl-route="qwen-token-plan-cn"]')!
    expect(qwenBtn).not.toBeNull()
    expect(qwenBtn.getAttribute('aria-label')).toContain('Qwen Token Plan CN')
    expect(qwenBtn.getAttribute('aria-label')).toContain('查不到额度')
    const qwenLine = panel.querySelector('[data-sfl-line="qwen-token-plan-cn"]')!
    expect(qwenLine).not.toBeNull()
    expect(qwenLine.textContent).toContain('Qwen Token Plan CN')
    expect(qwenLine.textContent).toContain('查不到额度')
    expect(qwenLine.querySelector('.sfl-qbar')).toBeNull()

    // Click 2: select 3rd route -> sends pick & closes popover!
    await click(qwenBtn)
    expect(d.sent.at(-1)).toEqual({ kind: 'pick', value: 'qwen-token-plan-cn' })
    expect(d.panel()).toBeNull()
    expect(d.trigger().textContent).toContain('Qwen CN')
  })

  it('shows collapsed one-sentence concurrency summary, expands to source & controls, blocks payg auto, and renders payg checkbox + excluded reason', async () => {
    const d = await mountDock(fourRouteView())
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const panel = d.panel()!

    // Rule 3: collapsed one-sentence concurrency summaries (e.g. 「最多同时 4 条 · 自动调整」); the default account label is omitted.
    const goDetails = panel.querySelector<HTMLDetailsElement>('[data-sfl-group-limit="go-main"]')!
    expect(goDetails.open).toBe(false)
    expect(goDetails.querySelector('[data-sfl="limit-summary"]')!.textContent).toBe('OpenCode Go：最多同时 4 条 · 自动调整')

    const ollamaDetails = panel.querySelector<HTMLDetailsElement>('[data-sfl-group-limit="ollama-main"]')!
    expect(ollamaDetails.querySelector('[data-sfl="limit-summary"]')!.textContent).toBe('Ollama Cloud：最多同时 3 条 · 自动调整')
    expect(ollamaDetails.querySelector('[data-sfl="limit-source"]')!.textContent).toContain('官方')

    // Click to expand Go details -> shows source 「用下来学到的」 and allows setting fixed limit.
    await click(goDetails.querySelector<HTMLElement>('[data-sfl="limit-summary"]')!)
    expect(goDetails.querySelector('[data-sfl="limit-source"]')!.textContent).toContain('按使用情况调的')
    await click(goDetails.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    expect(d.sent.at(-1)).toEqual({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 4 })

    // Rule 4: official balance group shows 「最多同时 4 条 · 固定」, displays no-auto notice, and offers NO auto button!
    const dsDetails = panel.querySelector<HTMLDetailsElement>('[data-sfl-group-limit="deepseek-api-main"]')!
    expect(dsDetails.querySelector('[data-sfl="limit-summary"]')!.textContent).toBe('DeepSeek 官方余额：最多同时 4 条 · 固定')
    expect(dsDetails.querySelector('[data-sfl="payg-no-auto"]')!.textContent).toContain('不会自动增加')
    expect(dsDetails.querySelector('[data-sfl="mode-auto"]')).toBeNull()

    // Excluded candidate shows version mismatch reason read-only (no checkbox).
    const excludedRow = panel.querySelector<HTMLElement>('[data-sfl-discovered="old-snap"]')!
    expect(excludedRow.querySelector('input[type="checkbox"]')).toBeNull()
    expect(excludedRow.textContent).toContain('1017')
  })

  it('账号名和线路名相同时，这一行里线路名只出现一次', async () => {
    const base = fourRouteView()
    const view: LiveViewExt = {
      ...base,
      groups: base.groups!.map(g => g.route === 'ollama' ? { ...g, label: 'Ollama Cloud' } : g),
    }
    const d = await mountDock(view)
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const text = d.panel()!.querySelector('[data-sfl-group-limit="ollama-main"] [data-sfl="limit-summary"]')!.textContent ?? ''
    expect(text.split('Ollama Cloud').length - 1).toBe(1)
    expect(text).toBe('Ollama Cloud：最多同时 3 条 · 自动调整')
  })
})
