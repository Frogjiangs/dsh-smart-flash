// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AccountDialogHost, openAddAccount, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { bindSettingsNavigation, openDshModelSettings } from '../../../subscription/client-open-settings.ts'
import { createSettingsNavOpener } from '../../../subscription/settings-nav-bridge.mjs'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root, unbind: (() => void) | undefined
const field = (name: string) => document.querySelector<HTMLInputElement>(`[data-sfl="acc-${name}"]`)
const link = () => field('open-models')!
const fail = async (): Promise<never> => { throw Error('Navigation must not write settings or call the host') }
const api: AccountsApi = { host: fail, remotes: {
  llm: { listConfigurableProviders: async () => ({ ok: true, value: [] }) },
  settings: { describe: async () => ({ ok: true, value: { namespaces: [
    { ns: 'llm-pi-ai', revision: 1, value: { providers: {} } },
  ] } }), mutate: fail },
  credentials: { set: fail },
} }
const show = async () => { await act(async () => { expect(openAddAccount()).toBe(true) }) }

beforeEach(async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')))
  await act(async () => root.render(<AccountDialogHost subscriptions api={api}/>))
  await show()
})
afterEach(() => {
  unbind?.()
  unbind = undefined
  act(() => root.unmount())
  document.body.replaceChildren()
  vi.useRealTimers()
})

it('opens once, then ignores the old response after the owner closes and reopens', async () => {
  const pending = Promise.withResolvers<boolean>()
  const open = vi.fn((_options: { signal?: AbortSignal }) => pending.promise)
  unbind = bindSettingsNavigation(document, open)
  await act(async () => { link().click(); link().click() })
  await act(async () => field('close')!.click())
  await show()
  const key = field('key')!
  key.value = 'draft-for-the-new-dialog'
  await act(async () => pending.resolve(true))
  expect(open).toHaveBeenCalledOnce()
  expect(open.mock.calls[0]?.[0]?.signal?.aborted).toBe(true)
  expect(field('key')).toBe(key)
  expect(key.value).toBe('draft-for-the-new-dialog')
})

it.each(['模型', 'Models', 'モデル', 'Modelos', 'Modèles', 'Modelle', 'Модели'])(
  'accepts the selected DSH 0.4 models section in its own language (%s)', async title => {
  const shell = document.body.appendChild(document.createElement('div'))
  shell.setAttribute('role', 'dialog')
  const button = shell.appendChild(document.createElement('button'))
  button.textContent = title
  button.getBoundingClientRect = () => ({ width: 80, height: 30 } as DOMRect)
  const clicked = vi.fn()
  button.onclick = clicked
  const open = vi.fn(() => { button.setAttribute('aria-current', title === 'Models' ? 'page' : 'true') })
  unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))
  await act(async () => link().click())
  expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'models' })
  expect(clicked).not.toHaveBeenCalled()
  expect(field('key')).toBeNull()
})

it('keeps the draft and gives a manual path if a void response never opens settings', async () => {
  vi.useFakeTimers()
  const key = field('key')!
  key.value = 'draft-for-current-account'
  unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open: () => undefined } }))
  await act(async () => link().click())
  await act(async () => vi.advanceTimersByTimeAsync(3000).then(() => {}))
  expect(field('models-fallback')?.textContent).toMatch(/设置 → 模型|Settings → Models/)
  expect(field('key')).toBe(key)
  expect(key.value).toBe('draft-for-current-account')
})

it('matches settings with a remapped shortcut without accepting another menu label', async () => {
  const menu = document.body.appendChild(document.createElement('div'))
  const button = (label: string) => {
    const node = menu.appendChild(document.createElement('button'))
    node.setAttribute('role', 'menuitem')
    node.textContent = label
    node.appendChild(document.createElement('kbd')).textContent = 'F10'
    node.getBoundingClientRect = () => ({ width: 90, height: 25 } as DOMRect)
    return node
  }
  const other = vi.fn(), models = vi.fn()
  button('Export settings').onclick = other
  button('Settings').onclick = () => {
    const dialog = document.body.appendChild(document.createElement('div'))
    dialog.setAttribute('role', 'dialog')
    const item = dialog.appendChild(document.createElement('button'))
    item.textContent = 'Models'
    item.getBoundingClientRect = () => ({ width: 90, height: 25 } as DOMRect)
    item.onclick = models
  }
  expect(await openDshModelSettings(document, { page: 'models', pollMs: 1, maxTries: 2 })).toBe(true)
  expect(other).not.toHaveBeenCalled()
  expect(models).toHaveBeenCalledOnce()
})
