// @vitest-environment jsdom
/** 0.3.10 · 并发显示：自动档有效总上限与停用组标记；固定档保留设定。 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConcurrencyControl } from '../../../subscription/client-channels.tsx'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { capacityOf, served } from './served.ts'
import { makeView, statusesOf } from './fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  document.body.replaceChildren()
})

/** 启用的 Go 主组(2) + 混合组(3，有启用接入) + Ollama(3) = 有效上限 8；停用组(6) 不计入。 */
function concurrencyView(opts: { userTotalLimit?: number; fixedGroup?: boolean } = {}): LiveViewExt {
  const endpointPlan: LiveViewExt['endpointPlan'] = {
    revision: 7,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: 2 },
      { id: 'go-standby', route: 'go', label: 'Go 备用组', limit: 6 },
      { id: 'go-mixed', route: 'go', label: 'Go 混合组', limit: 3 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3 },
    ],
    endpoints: [
      { id: 'go-main-1', label: '主力接入', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-standby-1', label: '备用接入', route: 'go', group: 'go-standby', limit: 6, enabled: false, providerRef: 'opencode-go-2' },
      { id: 'go-mixed-off', label: '混合停用接入', route: 'go', group: 'go-mixed', limit: 2, enabled: false, providerRef: 'opencode-go-3' },
      { id: 'go-mixed-on', label: '混合启用接入', route: 'go', group: 'go-mixed', limit: 3, enabled: true, providerRef: 'opencode-go-4' },
      { id: 'ollama-main-1', label: 'Ollama 接入', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
    ],
  }
  return served(makeView({
    endpointPlan,
    endpoints: statusesOf(endpointPlan),
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: 2, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
      { id: 'go-standby', route: 'go', label: 'Go 备用组', limit: 6, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
      { id: 'go-mixed', route: 'go', label: 'Go 混合组', limit: 3, limitSource: 'default', limitMode: 'auto', inFlight: 0 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3, limitSource: 'official', limitMode: opts.fixedGroup ? 'fixed' : 'auto', inFlight: 0 },
    ],
    ...(opts.userTotalLimit !== undefined ? {
      capacity: { totalLimit: 8, totalInFlight: 0, totalEffectiveLimit: Math.min(8, opts.userTotalLimit), userTotalLimit: opts.userTotalLimit },
    } : {}),
  }))
}

function render(view: LiveViewExt) {
  const onSetLimitMode = vi.fn()
  const onSetTotalLimit = vi.fn()
  act(() => {
    root.render(<ConcurrencyControl view={view} groups={view.groups!} channels={view.channels} busy={false}
      onSetLimitMode={onSetLimitMode} onSetTotalLimit={onSetTotalLimit} />)
  })
  return { onSetLimitMode, onSetTotalLimit }
}

function groupSummary(id: string): string {
  const el = host.querySelector<HTMLElement>(`[data-sfl-group-limit="${id}"] [data-sfl="limit-summary"]`)
  if (!el) throw new Error(`missing limit summary: ${id}`)
  return el.textContent ?? ''
}

function totalSummary(): string {
  const el = host.querySelector<HTMLElement>('[data-sfl="total-limit-summary"]')
  if (!el) throw new Error('missing total-limit-summary')
  return el.textContent ?? ''
}

const numbersIn = (text: string): number[] => (text.match(/\d+/g) ?? []).map(Number)

describe('并发上限显示 · 有效总上限与停用组', () => {
  it('自动档：总上限显示 capacityOf 的有效值，停用组明确标停用', () => {
    const view = concurrencyView()
    const cap = capacityOf(view)
    expect(cap.totalEffectiveLimit).toBe(8)
    render(view)

    const summary = totalSummary()
    expect(summary).toContain('自动')
    expect(numbersIn(summary)).toContain(cap.totalEffectiveLimit)
    expect(host.querySelector('[data-sfl="total-limit-auto"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(groupSummary('go-standby')).toContain('停用')
  })

  it('有启用接入的组（包括同时含停用接入的混合组）不被标成停用', () => {
    render(concurrencyView())
    for (const id of ['go-main', 'go-mixed', 'ollama-main']) {
      expect(groupSummary(id), id).not.toContain('停用')
    }
  })

  it('固定档：保留总上限设定与固定模式，不主动改写配置', () => {
    const view = concurrencyView({ userTotalLimit: 9, fixedGroup: true })
    const cap = capacityOf(view)
    expect(cap.userTotalLimit).toBe(9)
    expect(cap.totalEffectiveLimit).toBe(8)
    const calls = render(view)

    expect(numbersIn(totalSummary())).toContain(9)
    expect(host.querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')?.value).toBe('9')
    expect(host.querySelector('[data-sfl="total-limit-auto"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(calls.onSetLimitMode).not.toHaveBeenCalled()
    expect(calls.onSetTotalLimit).not.toHaveBeenCalled()

    const fixedGroup = host.querySelector<HTMLElement>('[data-sfl-group-limit="ollama-main"]')!
    expect(groupSummary('ollama-main')).toContain('固定')
    expect(fixedGroup.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(fixedGroup.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')?.value).toBe('3')
  })
})
