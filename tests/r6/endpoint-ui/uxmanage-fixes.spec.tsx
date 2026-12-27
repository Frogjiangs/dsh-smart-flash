// @vitest-environment jsdom
/**
 * UX manage pass (uxmanage) · non-PAYG regression suite covering:
 * L9 (official placeholder kept but not shown, gone row never green ok), L7-3 (concurrency aria-pressed), H11 (Home / End scroll).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { mountEditor, put } from './editor-rig.tsx'
import { T0, cleanups, click, defaultPlan, iso, key, makeView, mountDock, setViewport, statusesOf } from '../subscription-ui/fixture.tsx'

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1024, 720)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function makeManageView(opts: { goLimitMode?: 'auto' | 'fixed' } = {}): LiveViewExt {
  const base = defaultPlan()
  const endpointPlan = {
    ...base,
    groups: [...base.groups, { id: 'ds-main', route: 'deepseek-api', label: '默认账号', limit: 4 }],
    endpoints: [...base.endpoints, { id: 'ds-1', label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'ds-main', limit: 4, enabled: false, providerRef: 'deepseek' }],
  }
  return makeView({
    endpointPlan,
    endpoints: statusesOf(endpointPlan),
    providers: [
      { id: 'opencode-go', name: 'OpenCode Go', route: 'go' },
      { id: 'ollama-cloud', name: 'Ollama Cloud', route: 'ollama' },
      { id: 'deepseek', name: 'DeepSeek 官方余额', route: 'deepseek-api' },
    ],
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主号', limit: 2, limitSource: 'default', limitMode: opts.goLimitMode ?? 'auto', inFlight: 0 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama Cloud', limit: 3, limitSource: 'official', limitMode: 'auto', inFlight: 0 },
      { id: 'ds-main', route: 'deepseek-api', label: '默认账号', limit: 4, limitSource: 'default', limitMode: 'fixed', inFlight: 0 },
    ],
    channels: [
      { id: 'go', name: 'OpenCode Go', shortName: 'Go', defaultProvider: 'opencode-go', billing: 'subscription', quota: 'opencode-go', enabled: true, autoEnrolled: false, limit: 2, limitSource: 'default' },
      { id: 'ollama', name: 'Ollama Cloud', shortName: 'Ollama', defaultProvider: 'ollama-cloud', billing: 'subscription', quota: 'ollama', enabled: true, autoEnrolled: false, limit: 3, limitSource: 'official' },
      { id: 'deepseek-api', name: 'DeepSeek 官方余额', shortName: '官方', defaultProvider: 'deepseek', billing: 'payg', quota: 'deepseek', enabled: false, autoEnrolled: false, paidApproved: false, limit: 4, limitSource: 'default' },
    ],
    meters: {
      go: { eligible: true, checkedAt: T0 - 5_000, windows: [{ key: 'rolling', percent: 20, resetsAt: iso(T0 + 3_600_000), status: 'ok' }] },
      ollama: { eligible: true, checkedAt: T0 - 5_000, includedUsd: 16, allowanceUsd: 20 },
    },
  })
}

async function openManage(view: LiveViewExt, handler?: (cmd: LiveCommand, cur: LiveViewExt) => Promise<LiveViewExt> | LiveViewExt) {
  const d = await mountDock(container, view, handler ? { handler } : {})
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d
}

describe('L9 · 旧接入点占位不画出来', () => {
  it('omits the official placeholder, and storing another cell keeps that row as it was', async () => {
    const d = await openManage(makeManageView())
    const p = d.panel()!, placeholder = () => d.current().endpointPlan.endpoints.find(e => e.route === 'official')
    expect(p.querySelector('[data-sfl="official"]')).toBeNull()
    expect(p.querySelector('[data-sfl-parent="official"]')).toBeNull()
    const before = placeholder()
    expect(before).toBeDefined()
    await put('g:go-main:label', '主力')
    expect(d.sent.at(-1)).toEqual({ kind: 'changePlan', change: { group: 'go-main', set: { label: '主力' } } })
    expect(placeholder()).toEqual(before)
  })

  it('never renders a green ok tag on a gone DeepSeek official endpoint in standalone EndpointEditor', () => {
    const base = defaultPlan()
    const plan = {
      ...base,
      groups: [...base.groups, { id: 'ds-main', route: 'deepseek-api', label: '默认账号', limit: 4 }],
      endpoints: [...base.endpoints, { id: 'ds-1', label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'ds-main', limit: 4, enabled: true, providerRef: 'deepseek-deleted', paidApproved: true }],
    }
    const { host } = mountEditor(plan, {
      providers: [{ id: 'opencode-go', name: 'OpenCode Go', route: 'go' }, { id: 'ollama-cloud', name: 'Ollama Cloud', route: 'ollama' }],
      routeMeta: { 'deepseek-api': { name: 'DeepSeek 官方余额', defaultProvider: 'deepseek', subscription: false } },
    })
    const dsRow = host.querySelector('[data-sfl-endpoint="ds-1"]')!
    expect(dsRow).not.toBeNull()
    expect(dsRow.querySelector('[data-sfl="endpoint-status"] .sfl-tag')?.getAttribute('data-tone')).not.toBe('ok')
  })
})

describe('L7-3 · 并发「自动/固定」用 aria-pressed 保持高亮且不丢焦点', () => {
  it('uses aria-pressed (not disabled) on 并发「自动」 so selected state stays primary dark and keeps focus', async () => {
    let cur = makeManageView({ goLimitMode: 'fixed' })
    const d = await openManage(cur, async cmd => {
      if (cmd.kind === 'setLimitMode') {
        cur = { ...cur, groups: cur.groups!.map(g => g.id === cmd.groupId ? { ...g, limitMode: cmd.mode, limit: cmd.limit ?? g.limit } : g) }
      }
      return cur
    })
    // 0.6.0：账号并发前置到账号卡第二行，不用先展开旧底部高级区。
    const goDet = d.panel()!.querySelector<HTMLDetailsElement>('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')!
    expect(goDet.closest('[data-sfl="advanced-concurrency"]')).toBeNull()
    goDet.open = true
    const autoBtn = goDet.querySelector<HTMLButtonElement>('[data-sfl="mode-auto"]')!
    const fixedBtn = goDet.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!
    expect(fixedBtn.getAttribute('aria-pressed')).toBe('true')
    expect(autoBtn.getAttribute('aria-pressed')).toBe('false')

    autoBtn.focus()
    await click(autoBtn)
    expect(autoBtn.disabled).toBe(false)
    expect(autoBtn.getAttribute('aria-disabled')).toBeNull()
    expect(autoBtn.getAttribute('aria-pressed')).toBe('true')
    expect(autoBtn.classList.contains('sfl-btn-primary')).toBe(true)
    expect(fixedBtn.getAttribute('aria-pressed')).toBe('false')
    expect(fixedBtn.classList.contains('sfl-btn-primary')).toBe(false)
    expect(document.activeElement).toBe(autoBtn)
  })
})

describe('H11 · Flash 管理页非输入控件支持 Home / End 滚顶滚底，输入框不劫持', () => {
  it('scrolls .sfl-body to bottom on End and top on Home from non-input controls, ignoring text inputs', async () => {
    const d = await openManage(makeManageView())
    const p = d.panel()!
    const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
    Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 400 })
    body.scrollTop = 0

    const backBtn = p.querySelector<HTMLButtonElement>('[data-sfl="back"]')!
    backBtn.focus()
    const evEnd = key(backBtn, 'End')
    expect(evEnd.defaultPrevented).toBe(true)
    expect(body.scrollTop).toBe(500)

    const evHome = key(backBtn, 'Home')
    expect(evHome.defaultPrevented).toBe(true)
    expect(body.scrollTop).toBe(0)

    const nameIn = p.querySelector<HTMLInputElement>('input.sfl-cell-alias')!
    nameIn.focus()
    const evInputEnd = key(nameIn, 'End')
    expect(evInputEnd.defaultPrevented).toBe(false)
    expect(body.scrollTop).toBe(0)
  })
})
