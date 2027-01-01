// @vitest-environment jsdom
/**
 * 0.9.17 R7b · DSH 0.4 native settingsNavigation.open() returns void.
 * All 4 production callers of openDshModelSettings (client-home, client-gateway-entry,
 * client-settings, client-account-entry) must confirm that the requested section is actually
 * selected inside the Settings dialog before treating a void return as success, and fall back
 * cleanly (or keep the panel open with manual guidance) when it is not.
 */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { cameForTools } from '../../../subscription/client-gateway-entry.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { bindSettingsNavigation, openDshModelSettings, type SettingsPage } from '../../../subscription/client-open-settings.ts'
import { SettingsInfo, type SettingsHub } from '../../../subscription/client-settings.tsx'
import type { GatewayCommand, GatewayStatus } from '../../../subscription/gateway-contract.ts'
import { createSettingsNavOpener, openHostSettings } from '../../../subscription/settings-nav-bridge.mjs'
import { T0, cleanups, click, makeView, mountDock, setViewport } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const MODEL = 'deepseek-v4.1-flash-1214'
const OFF_GW: GatewayStatus = {
  revision: 1, enabled: false, allowMeteredPools: false, phase: 'off', activeClients: 0,
  leases: { held: 0, active: 0, uncertain: 0 }, models: [], clients: [],
}
const ON_GW: GatewayStatus = {
  ...OFF_GW, revision: 2, enabled: true, phase: 'running', port: 18432,
  allowMeteredPools: true, hasMeteredPool: true, models: [{ id: MODEL, wires: ['openai-chat'] }],
}
const GO = { id: 'go-1', route: 'go', group: 'go-main', label: 'OpenCode Go' }

let box: HTMLDivElement
let root: Root | undefined
let unbind: (() => void) | undefined

function showBox(el: HTMLElement): HTMLElement {
  el.getBoundingClientRect = () => ({ width: 120, height: 32, top: 10, left: 10, right: 130, bottom: 42, x: 10, y: 10, toJSON: () => ({}) } as DOMRect)
  return el
}

function addEl(
  tag: string,
  text: string,
  attrs: Record<string, string>,
  onclick?: () => void,
  parent: HTMLElement = document.body,
): HTMLElement {
  const el = parent.appendChild(document.createElement(tag))
  el.textContent = text
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  showBox(el)
  if (onclick) el.addEventListener('click', e => { e.preventDefault(); onclick() })
  return el
}

function mountSettingsDialog(
  title: string,
  items: readonly { label: string; role?: 'tab'; selected?: 'page' | 'true' | 'selected'; onClick?: () => void }[],
  shortcutModal = 'settings',
): HTMLElement {
  const dialog = document.body.appendChild(document.createElement('div'))
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('data-shortcut-modal', shortcutModal)
  const heading = dialog.appendChild(document.createElement('div'))
  heading.id = `settings-heading-${Math.random().toString(36).slice(2)}`
  heading.textContent = title
  dialog.setAttribute('aria-labelledby', heading.id)
  const nav = dialog.appendChild(document.createElement('nav'))
  for (const item of items) {
    const attrs: Record<string, string> = { type: 'button' }
    if (item.role === 'tab') attrs.role = 'tab'
    if (item.selected === 'page') attrs['aria-current'] = 'page'
    else if (item.selected === 'true') attrs['aria-current'] = 'true'
    else if (item.selected === 'selected') attrs['aria-selected'] = 'true'
    addEl('button', item.label, attrs, item.onClick, nav)
  }
  return dialog
}

function mountOwnSettingsSection(parent: HTMLElement, visible = true): HTMLElement {
  const section = parent.appendChild(document.createElement('section'))
  section.className = 'sfl sfl-settings'
  section.setAttribute('data-sfl', 'settings-section')
  section.getBoundingClientRect = () => ({
    width: visible ? 400 : 0, height: visible ? 300 : 0,
    top: 0, left: 0, right: visible ? 400 : 0, bottom: visible ? 300 : 0, x: 0, y: 0, toJSON: () => ({}),
  } as DOMRect)
  return section
}

const fakeGateway = (status: GatewayStatus) => async (cmd: GatewayCommand): Promise<unknown> =>
  cmd.kind === 'gatewayTools' ? { windows: true, installed: [], cli: 'x' } : status

const missingMeter = () => ({ eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' }) as never

const accountsApi: AccountsApi = {
  host: async () => { throw Error('unexpected host call') },
  remotes: {
    llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
    settings: {
      describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers: {} } }] } }),
      mutate: async () => { throw Error('unexpected mutate') },
    },
    credentials: { set: async () => { throw Error('unexpected credentials set') } },
  },
}

const DSH_LOCALES = [
  { lang: 'zh', settings: '设置', models: '模型', account: '账号与余额' },
  { lang: 'en', settings: 'Settings', models: 'Models', account: 'Account & Balance' },
  { lang: 'ja', settings: '設定', models: 'モデル', account: 'アカウント' },
  { lang: 'es', settings: 'Configuración', models: 'Modelos', account: 'Cuenta' },
  { lang: 'fr', settings: 'Paramètres', models: 'Modèles', account: 'Compte' },
  { lang: 'de', settings: 'Einstellungen', models: 'Modelle', account: 'Konto' },
  { lang: 'ru', settings: 'Настройки', models: 'Модели', account: 'Аккаунт' },
  { lang: 'pt', settings: 'Configurações', models: 'Modelos', account: 'Conta' },
] as const

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 800)
  setLocale('zh')
  box = document.createElement('div')
  document.body.append(box)
  cameForTools()
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  act(() => root?.unmount())
  root = undefined
  unbind?.()
  unbind = undefined
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetLocaleForTests()
})

describe('R7b · all 4 production entry points reject void native open when target section never opens', () => {
  it('client-home: keeps panel open and shows setup-fallback when void native open never mounts Models', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const open = vi.fn(() => undefined)
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))
    const empty = makeView({ meters: { go: missingMeter(), ollama: missingMeter() } })
    const dock = await mountDock(box, empty)
    await click(dock.trigger())

    const btn = dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    await act(async () => { btn.click() })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'models' })
    expect(dock.panel()).not.toBeNull()
    expect(dock.panel()!.querySelector('[data-sfl="setup-fallback"]')?.textContent).toMatch(/设置 → 模型|Settings → Models/)
  })

  it('client-gateway-entry (ToolsEntry): keeps panel open, resets cameForTools, and shows tools-entry-manual on void no-op', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const open = vi.fn(() => undefined)
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))
    const dock = await mountDock(box, makeView(), { gateway: fakeGateway(OFF_GW) })
    await click(dock.trigger())

    const entry = dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="tools-entry"]')!
    await act(async () => { entry.click() })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'smart-flash-live' })
    expect(dock.panel()).not.toBeNull()
    expect(dock.panel()!.querySelector('[data-sfl="tools-entry-manual"]')?.textContent).toMatch(/Flash 1214/)
    expect(cameForTools()).toBe(false)
  })

  it('client-gateway-entry (useToolsNote): keeps panel open and shows manual guidance on void no-op', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const open = vi.fn(() => undefined)
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))
    const dock = await mountDock(box, makeView(), { gateway: fakeGateway({ ...ON_GW, meteredPending: [GO] }) })
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    await act(async () => {})

    const goThere = dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="tools-pending"] button')!
    await act(async () => { goThere.click() })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'smart-flash-live' })
    expect(dock.panel()).not.toBeNull()
    expect(dock.panel()!.querySelector('[data-sfl="tools-entry-manual"]')).not.toBeNull()
    expect(cameForTools()).toBe(false)
  })

  it('client-settings: falls back to beforeDom (openAddAccount) when Settings stays on smart-flash-live after void native open', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const dialog = mountSettingsDialog('设置', [
      { label: 'Flash 1214 · 订阅线路', selected: 'page' },
    ])
    const hostMount = dialog.appendChild(document.createElement('div'))
    const open = vi.fn(() => undefined)
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

    const empty = served(makeView({ meters: { go: missingMeter(), ollama: missingMeter() } }), T0)
    const hub: SettingsHub = {
      currentDock: () => undefined,
      subscribe: () => () => {},
      registerDock: () => () => {},
      call: async () => empty,
    }
    root = createRoot(hostMount)
    await act(async () => {
      root!.render(<>
        <SettingsInfo hub={hub}/>
        <AccountDialogHost subscriptions api={accountsApi}/>
      </>)
    })
    const section = dialog.querySelector<HTMLElement>('[data-sfl="settings-section"]')!
    showBox(section)

    const addBtn = dialog.querySelector<HTMLButtonElement>('[data-sfl="settings-add-account"]')!
    await act(async () => { addBtn.click() })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'models' })
    expect(document.querySelector('[data-sfl="add-account-dialog"]')).not.toBeNull()
    expect(dialog.querySelector('[data-sfl="settings-feedback"]')).toBeNull()
  })

  it('client-settings: shows settings-feedback error when void native open, beforeDom, and menu fallback all fail', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const dialog = mountSettingsDialog('设置', [
      { label: 'Flash 1214 · 订阅线路', selected: 'page' },
    ])
    const hostMount = dialog.appendChild(document.createElement('div'))
    const open = vi.fn(() => undefined)
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

    const empty = served(makeView({ meters: { go: missingMeter(), ollama: missingMeter() } }), T0)
    const hub: SettingsHub = {
      currentDock: () => undefined,
      subscribe: () => () => {},
      registerDock: () => () => {},
      call: async () => empty,
    }
    root = createRoot(hostMount)
    await act(async () => { root!.render(<SettingsInfo hub={hub}/>) })
    showBox(dialog.querySelector<HTMLElement>('[data-sfl="settings-section"]')!)

    // No AccountDialogHost API is wired (no remote.settings) and no Models button exists in dialog.
    const addBtn = dialog.querySelector<HTMLButtonElement>('[data-sfl="settings-add-account"]')!
    await act(async () => { addBtn.click() })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'models' })
    expect(dialog.querySelector('[data-sfl="settings-feedback"]')?.textContent).toMatch(/设置 → 模型|Settings → Models/)
  })

  it('client-account-entry: keeps draft and shows acc-models-fallback on void no-op', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open: () => undefined } }))
    root = createRoot(box)
    await act(async () => { root!.render(<AccountDialogHost subscriptions api={accountsApi}/>) })
    await act(async () => { expect(openAddAccount()).toBe(true) })

    const key = document.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
    key.value = 'draft-kept-on-r7b'
    const openModels = document.querySelector<HTMLButtonElement>('[data-sfl="acc-open-models"]')!
    await act(async () => { openModels.click() })
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(document.querySelector('[data-sfl="acc-models-fallback"]')).not.toBeNull()
    expect(document.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')?.value).toBe('draft-kept-on-r7b')
  })
})

describe('R7b · sectionSelected confirms all 3 sections across 8 locales and .sfl settings-section', () => {
  it.each(DSH_LOCALES)(
    'confirms models and account sections in $lang ($models / $account) without clicking fallback',
    async ({ settings, models, account }) => {
      for (const [page, label, role] of [
        ['models', models, undefined],
        ['account', account, 'tab'],
      ] as const) {
        document.body.replaceChildren()
        unbind?.()
        const clicked = vi.fn()
        const dialog = mountSettingsDialog(settings, [{ label, role, onClick: clicked }])
        const navBtn = dialog.querySelector<HTMLElement>('nav button')!
        const open = vi.fn(() => {
          if (role === 'tab') navBtn.setAttribute('aria-selected', 'true')
          else navBtn.setAttribute('aria-current', 'page')
        })
        unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

        const ok = await openDshModelSettings(document, { page, pollMs: 1, maxTries: 5 })
        expect(ok).toBe(true)
        expect(open).toHaveBeenCalledExactlyOnceWith({ section: page })
        expect(clicked).not.toHaveBeenCalled()
      }
    },
  )

  it('confirms smart-flash-live via visible [data-sfl="settings-section"] inside Settings dialog (does not exclude .sfl)', async () => {
    const dialog = mountSettingsDialog('设置', [{ label: '通用设置' }])
    const open = vi.fn(() => { mountOwnSettingsSection(dialog, true) })
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

    const dock = await mountDock(box, makeView(), { gateway: fakeGateway(OFF_GW) })
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLElement>('[data-sfl="tools-entry"]')!)

    expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'smart-flash-live' })
    expect(dock.panel()).toBeNull()
    expect(cameForTools()).toBe(true)
  })

  it.each(['Flash 1214 · 订阅线路', 'Flash 1214 · Subscription Routes'])(
    'confirms smart-flash-live via selected nav button (%s) inside Settings dialog',
    async label => {
      const clicked = vi.fn()
      const dialog = mountSettingsDialog('Settings', [{ label, role: 'tab', onClick: clicked }])
      const tab = dialog.querySelector<HTMLElement>('nav [role="tab"]')!
      const open = vi.fn(() => { tab.setAttribute('aria-selected', 'true') })
      unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

      const ok = await openDshModelSettings(document, { page: 'smart-flash-live', pollMs: 1, maxTries: 5 })
      expect(ok).toBe(true)
      expect(clicked).not.toHaveBeenCalled()
    },
  )

  it('rejects hidden or out-of-dialog [data-sfl="settings-section"] for smart-flash-live', async () => {
    // Mounted directly on body and inside our own .sfl dialog: neither is a DSH Settings dialog.
    mountOwnSettingsSection(document.body, true)
    const ownPanel = document.body.appendChild(document.createElement('div'))
    ownPanel.className = 'sfl sfl-panel'
    ownPanel.setAttribute('role', 'dialog')
    mountOwnSettingsSection(ownPanel, true)
    // Inside a real Settings dialog, but hidden / zero-size.
    const dialog = mountSettingsDialog('设置', [{ label: '通用设置' }])
    const hiddenSec = mountOwnSettingsSection(dialog, true)
    hiddenSec.setAttribute('hidden', '')
    mountOwnSettingsSection(dialog, false)

    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open: () => undefined } }))
    expect(await openDshModelSettings(document, { page: 'smart-flash-live', pollMs: 1, maxTries: 4 })).toBe(false)
  })
})

describe('R7b · cross-section isolation, R7a scoping, and low-level contract compatibility', () => {
  it.each<[SettingsPage, SettingsPage]>([
    ['smart-flash-live', 'models'],
    ['smart-flash-live', 'account'],
    ['models', 'smart-flash-live'],
    ['models', 'account'],
    ['account', 'models'],
  ])('does not mistake open %s section for requested %s when void open fails to switch', async (active, requested) => {
    const labelOf: Record<SettingsPage, string> = {
      models: 'Models',
      account: 'Account & Balance',
      'smart-flash-live': 'Flash 1214 · Subscription Routes',
    }
    const dialog = mountSettingsDialog('Settings', [{ label: labelOf[active], selected: 'page' }])
    if (active === 'smart-flash-live') mountOwnSettingsSection(dialog, true)

    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open: () => undefined } }))
    expect(await openDshModelSettings(document, { page: requested, pollMs: 1, maxTries: 4 })).toBe(false)
  })

  it('ignores chat body links, stray selected buttons outside Settings dialog, and non-settings modals', async () => {
    const chat = document.body.appendChild(document.createElement('main'))
    const chatClick = vi.fn()
    addEl('a', '模型', { href: 'https://example.invalid/models' }, chatClick, chat)
    addEl('button', '模型', { type: 'button', 'aria-current': 'page' }, chatClick, chat)
    addEl('button', 'Account & Balance', { type: 'button', role: 'tab', 'aria-selected': 'true' }, chatClick, chat)
    addEl('button', 'Flash 1214 · 订阅线路', { type: 'button', 'aria-current': 'page' }, chatClick, chat)

    const otherModal = mountSettingsDialog('Confirm', [
      { label: 'Models', selected: 'page' },
      { label: 'Account', role: 'tab', selected: 'selected' },
    ], 'other')
    mountOwnSettingsSection(otherModal, true)

    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open: () => undefined } }))
    for (const page of ['models', 'account', 'smart-flash-live'] as const) {
      expect(await openDshModelSettings(document, { page, pollMs: 1, maxTries: 3 })).toBe(false)
    }
    expect(chatClick).not.toHaveBeenCalled()
  })

  it('supports confirmNative / confirmModels opt-out while preserving unconfirmed openHostSettings bridge contract', async () => {
    const open = vi.fn(() => undefined)
    unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

    expect(await openDshModelSettings(document, { page: 'models', confirmNative: false, pollMs: 1, maxTries: 2 })).toBe(true)
    expect(await openDshModelSettings(document, { page: 'smart-flash-live', confirmModels: false, pollMs: 1, maxTries: 2 })).toBe(true)
    // Explicit confirmNative: true takes precedence over legacy confirmModels: false.
    expect(await openDshModelSettings(document, { page: 'models', confirmNative: true, confirmModels: false, pollMs: 1, maxTries: 2 })).toBe(false)
    // Direct low-level bridge call without confirmNative remains backward-compatible.
    expect(await openHostSettings({ settingsNavigation: { open } }, { section: 'smart-flash-live' })).toEqual({
      ok: true, via: 'native', section: 'smart-flash-live',
    })
  })
})
