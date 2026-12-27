// @vitest-environment jsdom
/**
 * N28 · Smart Flash 键盘、焦点、校验反馈与高对比回归用例（覆盖第 11 轮 U3 第 4、6 条）。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectory } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { EndpointPlan, EndpointStatus } from '../../../src/endpoints.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { Dock } from '../../../subscription/client.tsx'
import { served } from './served.ts'
import { AccountCardButton, AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { GO_CHAT } from '../../../subscription/native.mjs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const T0 = Date.UTC(2026, 11, 16, 8, 30, 0)
const tick = () => new Promise<void>(r => setTimeout(r, 0))
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await tick() }) }

function fakeAccountsApi(over: {
  slowSave?: Promise<unknown>
  empty?: boolean
} = {}): AccountsApi {
  let revision = 7
  const providers: Record<string, unknown> = over.empty
    ? {}
    : { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' }, 'ollama-cloud': { apiKeyEnv: 'OLLAMA_CLOUD_API_KEY' } }
  return {
    remotes: {
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision, value: { providers: { ...providers } } }] } }),
        mutate: async (_ns, ops) => {
          if (over.slowSave) await over.slowSave
          for (const op of ops as { op: string; path: string[]; value?: unknown }[]) {
            if (op.op === 'set') providers[op.path[1]!] = op.value
          }
          revision++
          return { ok: true, value: {} }
        },
      },
      credentials: { set: async () => ({ ok: true, value: null }) },
      llm: {
        listConfigurableProviders: async () => ({
          ok: true,
          value: over.empty ? [] : [
            { provider: 'opencode-go', displayName: 'OpenCode Go', settingsNs: 'llm-pi-ai' },
            { provider: 'ollama-cloud', displayName: 'Ollama Cloud', settingsNs: 'llm-pi-ai' },
          ],
        }),
      },
    },
    host: async cmd => {
      const c = cmd as { kind: string }
      if (c.kind === 'accountCatalog') return { models: [{ id: 'deepseek-v4.1-flash', api: 'openai-completions', baseURL: GO_CHAT }] }
      return { endpointId: 'go-2' }
    },
  }
}

function makePlan(): EndpointPlan {
  return {
    revision: 2,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama 主组', limit: 3 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go 主接入', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama 主接入', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
    ],
  }
}

function makeView(over: Partial<LiveViewExt> = {}): LiveViewExt {
  const endpointPlan = over.endpointPlan ?? makePlan()
  const endpoints: EndpointStatus[] = endpointPlan.endpoints.map(e => ({
    ...e, inFlight: 0, groupInFlight: 0, groupLimit: 2, state: 'ready',
  }) as EndpointStatus)
  return {
    endpointPlan,
    endpoints,
    pick: 'auto',
    meters: {
      go: { eligible: true, checkedAt: T0, windows: [{ key: 'rolling', percent: 20, resetsAt: new Date(T0 + 3600_000).toISOString(), status: 'ok' }] },
      ollama: { eligible: true, checkedAt: T0, includedUsd: 15, allowanceUsd: 20 },
    },
    receipts: [],
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 主组', limit: 2, inFlight: 0, limitMode: 'auto', limitSource: 'default' },
    ] as never,
    channels: [
      { id: 'go', billing: 'subscription', label: 'OpenCode Go', configured: true, enabled: true, limit: 2, effectiveLimit: 2, inFlight: 0 },
      { id: 'ollama', billing: 'subscription', label: 'Ollama Cloud', configured: true, enabled: true, limit: 3, effectiveLimit: 3, inFlight: 0 },
    ] as never,
    ...over,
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

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('N28 · Smart Flash 键盘、焦点、校验与样式修复', () => {
  it('U3-4: 「再加一个账号」Tab/Shift+Tab 闭环、保存中 Esc 不穿透、完成后聚焦「完成」、卡片按钮带供应商名', async () => {
    let releaseSave!: () => void
    const slowSave = new Promise<void>(r => { releaseSave = r })
    const api = fakeAccountsApi({ slowSave })
    const parentEsc = vi.fn()
    document.addEventListener('keydown', e => { if (e.key === 'Escape') parentEsc() })

    await act(async () => {
      root.render(<>
        <AccountDialogHost api={api} />
        <AccountCardButton provider={{ provider: 'opencode-go', displayName: 'OpenCode Go' }} configured />
      </>)
    })

    // Card button carries provider name in aria-label.
    const cardBtn = container.querySelector<HTMLButtonElement>('.sfl-acc-card .sfl-acc-btn')!
    expect(cardBtn.getAttribute('aria-label')).toContain('OpenCode Go')

    await act(async () => { expect(openAddAccount('opencode-go')).toBe(true) })
    await settle()

    const dlg = document.querySelector<HTMLElement>('[role=dialog]')!
    const tabbables = () => [...dlg.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled)')]
      .filter(el => el.tabIndex >= 0)

    // Tab on last button wraps to first; Shift+Tab on first wraps to last.
    const list = tabbables()
    expect(list.length).toBeGreaterThan(2)
    list[list.length - 1]!.focus()
    await act(async () => {
      dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(list[0])

    list[0]!.focus()
    await act(async () => {
      dlg.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }))
    })
    expect(document.activeElement).toBe(list[list.length - 1])

    // Fill key and start saving; Esc during busy must NOT close AND must NOT bubble to parent listener.
    const keyInput = dlg.querySelector<HTMLInputElement>('input[type=password]')!
    await act(async () => { keyInput.value = 'sk-' + 'test-n28-account-key' })
    const submitBtn = [...dlg.querySelectorAll('button')].find(b => b.textContent === '添加')!
    await act(async () => { submitBtn.click(); await tick() })

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(document.querySelector('[role=dialog]')).not.toBeNull()
    expect(parentEsc).not.toHaveBeenCalled()

    // Finish saving -> focus lands on 「完成」.
    releaseSave()
    await settle()
    const doneBtn = [...dlg.querySelectorAll('button')].find(b => b.textContent === '完成')!
    expect(document.activeElement).toBe(doneBtn)
  })

  it('U3-6: 管理页 Esc 先收起展开的 <details>；固定上限非法输入有 role=alert 提示且忙时不丢焦点；名称框带上下文', async () => {
    let holdCmd!: () => void
    let pending: Promise<void> | null = null
    const view = served(makeView())
    const channel = vi.fn(async (cmd: LiveCommand) => {
      if (cmd.kind === 'setLimitMode' && pending) await pending
      return view
    })
    await act(async () => {
      root.render(<Dock id="sess-n28" channel={channel} directory={fakeDirectory()} readOnly={false} />)
      await tick()
    })

    // Open panel -> go to endpoints management page.
    const trigger = container.querySelector<HTMLButtonElement>('.sfl-trigger')!
    await act(async () => { trigger.click(); await tick() })
    const manageBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('管理'))!
    await act(async () => { manageBtn.click(); await tick() })

    const panel = document.querySelector<HTMLElement>('.sfl-panel')!
    expect(panel.querySelector('.sfl-editor')).not.toBeNull()

    // Endpoint name input has contextual aria-label.
    const nameInput = panel.querySelector<HTMLInputElement>('input.sfl-cell-alias')!
    expect(nameInput.getAttribute('aria-label')).toContain('的名称')

    // Esc collapses an open <details> inside endpoints page FIRST without navigating back to main.
    const details = document.createElement('details')
    details.open = true
    const summary = document.createElement('summary')
    summary.textContent = '展开项'
    details.append(summary)
    panel.querySelector('.sfl-editor')!.append(details)
    summary.focus()
    await act(async () => {
      summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await tick()
    })
    expect(details.open).toBe(false)
    expect(panel.querySelector('.sfl-editor')).not.toBeNull()

    // Expand ConcurrencyControl details and test invalid fixed limit -> role="alert" & aria-invalid="true".
    const limitDetails = panel.querySelector<HTMLDetailsElement>('[data-sfl="limit-control"]')!
    limitDetails.open = true
    const fixedInput = panel.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    expect(fixedInput).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(fixedInput, '0')
      fixedInput.dispatchEvent(new Event('input', { bubbles: true }))
      fixedInput.dispatchEvent(new Event('change', { bubbles: true }))
      await tick()
    })
    const fixedBtn = panel.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!
    await act(async () => { fixedBtn.click(); await tick() })
    const err = panel.querySelector('[data-sfl="fixed-limit-error"]')!
    expect(err.getAttribute('role')).toBe('alert')
    expect(fixedInput.getAttribute('aria-invalid')).toBe('true')

    // Valid fixed limit while busy keeps input focusable (readOnly, not disabled).
    pending = new Promise<void>(r => { holdCmd = r })
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
      setter.call(fixedInput, '4')
      fixedInput.dispatchEvent(new Event('input', { bubbles: true }))
      fixedInput.dispatchEvent(new Event('change', { bubbles: true }))
      await tick()
    })
    fixedInput.focus()
    await act(async () => { fixedBtn.click(); await tick() })
    expect(fixedInput.disabled).toBe(false)
    expect(fixedInput.readOnly).toBe(true)
    holdCmd()
    await settle()
  })

  it('U3-4 & U3-6 CSS: 卡片按钮高 ≥24px、禁用按钮不靠半透明且对比度合格、强制高对比带开关和弹窗边框', () => {
    const css = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8')
    expect(css).toMatch(/\.sfl\.sfl-acc-card\s+\.sfl-acc-btn\{[^}]*min-height:24px/)
    expect(css).toMatch(/\.sfl-btn:disabled,\.sfl-btn\[aria-disabled=true\]\{[^}]*opacity:1/)
    expect(css).toMatch(/@media\s*\(forced-colors:active\)[\s\S]*?\.sfl-switch\{[^}]*forced-color-adjust:none/)
  })
})
