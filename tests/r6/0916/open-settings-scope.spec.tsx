// @vitest-environment jsdom
/**
 * R7a · Menu fallback in openDshModelSettings must scope page lookup to the Settings dialog
 * ([role="dialog"]), never click a same-name <a> link or stray button in chat body, never falsely
 * report success when Settings fails to open, and pass across all 8 DSH languages.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bindSettingsNavigation, openDshModelSettings } from '../../../subscription/client-open-settings.ts'
import { createSettingsNavOpener } from '../../../subscription/settings-nav-bridge.mjs'

let unbind: (() => void) | undefined

afterEach(() => {
  unbind?.()
  unbind = undefined
  document.body.replaceChildren()
  vi.useRealTimers()
})

function showBox(el: HTMLElement): HTMLElement {
  el.getBoundingClientRect = () => ({ width: 96, height: 28, top: 10, left: 10, right: 106, bottom: 38, x: 10, y: 10, toJSON: () => ({}) } as DOMRect)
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
  if (onclick) {
    el.addEventListener('click', e => {
      e.preventDefault()
      onclick()
    })
  }
  return el
}

/** Matches real DSH 0.3 / 0.4 SettingsRoot.tsx DOM: role="dialog" + aria-labelledby + <nav><button>. */
function mountSettingsDialog(title: string, navLabels: string[], onNav: (label: string) => void, shortcutModal = 'settings'): HTMLElement {
  const dialog = document.body.appendChild(document.createElement('div'))
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('data-shortcut-modal', shortcutModal)
  const heading = dialog.appendChild(document.createElement('div'))
  heading.id = `settings-title-${Math.random().toString(36).slice(2)}`
  heading.textContent = title
  dialog.setAttribute('aria-labelledby', heading.id)
  const nav = dialog.appendChild(document.createElement('nav'))
  for (const label of navLabels) {
    addEl('button', label, { type: 'button' }, () => onNav(label), nav)
  }
  return dialog
}

const DSH_LOCALES = [
  { lang: 'zh', menu: '账号菜单', settings: '设置', models: '模型' },
  { lang: 'en', menu: 'Account menu', settings: 'Settings', models: 'Models' },
  { lang: 'ja', menu: 'アカウントメニュー', settings: '設定', models: 'モデル' },
  { lang: 'es', menu: 'Menú de cuenta', settings: 'Configuración', models: 'Modelos' },
  { lang: 'fr', menu: 'Menu du compte', settings: 'Paramètres', models: 'Modèles' },
  { lang: 'de', menu: 'Kontomenü', settings: 'Einstellungen', models: 'Modelle' },
  { lang: 'ru', menu: 'Меню аккаунта', settings: 'Настройки', models: 'Модели' },
  { lang: 'pt', menu: 'Menu da conta', settings: 'Configurações', models: 'Modelos' },
] as const

describe('R7a · openDshModelSettings scopes page lookup to Settings dialog', () => {
  it('ignores same-name chat <a> link and opens Settings → 模型 via menu fallback', async () => {
    const chatLink = vi.fn()
    const modelsNav = vi.fn()
    const chat = document.body.appendChild(document.createElement('main'))
    addEl('a', '模型', { href: 'https://example.invalid/models' }, chatLink, chat)

    addEl('button', '', { 'aria-label': '账号菜单', 'aria-haspopup': 'menu' }, () => {
      addEl('button', '设置', { role: 'menuitem' }, () => {
        mountSettingsDialog('设置', ['通用设置', '模型'], label => {
          if (label === '模型') modelsNav()
        })
      })
    })

    const ok = await openDshModelSettings(document, { page: 'models', pollMs: 1, maxTries: 5 })
    expect(ok).toBe(true)
    expect(chatLink).not.toHaveBeenCalled()
    expect(modelsNav).toHaveBeenCalledOnce()
  })

  it('returns false and never clicks chat <a> link when Settings dialog fails to open', async () => {
    const chatLink = vi.fn()
    const chat = document.body.appendChild(document.createElement('main'))
    addEl('a', '模型', { href: 'https://example.invalid/models' }, chatLink, chat)
    addEl('a', 'Models', { href: 'https://example.invalid/models-en' }, chatLink, chat)

    const ok = await openDshModelSettings(document, { page: 'models', pollMs: 1, maxTries: 4 })
    expect(ok).toBe(false)
    expect(chatLink).not.toHaveBeenCalled()
  })

  it('ignores stray chat <button> outside dialog and ignores <a> links even inside Settings dialog', async () => {
    const strayButton = vi.fn()
    const dialogLink = vi.fn()
    const modelsNav = vi.fn()

    const chat = document.body.appendChild(document.createElement('main'))
    addEl('button', '模型', { type: 'button' }, strayButton, chat)

    const dialog = mountSettingsDialog('设置', ['通用设置', '模型'], label => {
      if (label === '模型') modelsNav()
    })
    // Prepend a help <a> link inside the dialog before <nav> to prove <a> is never clicked inside Settings either.
    const helpLink = document.createElement('a')
    helpLink.href = 'https://example.invalid/guide'
    helpLink.textContent = '模型'
    showBox(helpLink)
    helpLink.addEventListener('click', e => { e.preventDefault(); dialogLink() })
    dialog.prepend(helpLink)

    const ok = await openDshModelSettings(document, { page: 'models', pollMs: 1, maxTries: 4 })
    expect(ok).toBe(true)
    expect(strayButton).not.toHaveBeenCalled()
    expect(dialogLink).not.toHaveBeenCalled()
    expect(modelsNav).toHaveBeenCalledOnce()
  })

  it('ignores a non-settings modal dialog when clicking the Settings page nav', async () => {
    const otherModalBtn = vi.fn()
    const modelsNav = vi.fn()
    mountSettingsDialog('Confirm', ['模型'], () => otherModalBtn(), 'other')

    addEl('button', '', { 'aria-label': '账号菜单', 'aria-haspopup': 'menu' }, () => {
      addEl('button', '设置', { role: 'menuitem' }, () => {
        mountSettingsDialog('设置', ['通用设置', '模型'], label => {
          if (label === '模型') modelsNav()
        }, 'settings')
      })
    })

    const ok = await openDshModelSettings(document, { page: 'models', pollMs: 1, maxTries: 5 })
    expect(ok).toBe(true)
    expect(otherModalBtn).not.toHaveBeenCalled()
    expect(modelsNav).toHaveBeenCalledOnce()
  })

  it.each(DSH_LOCALES)(
    'menu fallback works in $lang ($settings → $models) without clicking a same-name chat <a> link',
    async ({ menu, settings, models }) => {
      const chatLink = vi.fn()
      const modelsNav = vi.fn()
      const chat = document.body.appendChild(document.createElement('main'))
      addEl('a', models, { href: 'https://example.invalid/chat-models' }, chatLink, chat)

      addEl('button', '', { 'aria-label': menu, 'aria-haspopup': 'menu' }, () => {
        addEl('button', settings, { role: 'menuitem' }, () => {
          mountSettingsDialog(settings, [models], () => modelsNav())
        })
      })

      const ok = await openDshModelSettings(document, { page: 'models', pollMs: 1, maxTries: 5 })
      expect(ok).toBe(true)
      expect(chatLink).not.toHaveBeenCalled()
      expect(modelsNav).toHaveBeenCalledOnce()
    },
  )

  it.each(DSH_LOCALES)(
    'DSH 0.4 native navigation with confirmModels works in $lang ($models) even with a same-name chat <a> link',
    async ({ settings, models }) => {
      const chatLink = vi.fn()
      const chat = document.body.appendChild(document.createElement('main'))
      addEl('a', models, { href: 'https://example.invalid/chat-models' }, chatLink, chat)

      const dialog = mountSettingsDialog(settings, [models], () => {})
      const navBtn = dialog.querySelector('nav button')!
      const open = vi.fn(() => { navBtn.setAttribute('aria-current', 'true') })
      unbind = bindSettingsNavigation(document, createSettingsNavOpener({ settingsNavigation: { open } }))

      const ok = await openDshModelSettings(document, { page: 'models', confirmModels: true, pollMs: 1, maxTries: 5 })
      expect(ok).toBe(true)
      expect(open).toHaveBeenCalledExactlyOnceWith({ section: 'models' })
      expect(chatLink).not.toHaveBeenCalled()
    },
  )
})
