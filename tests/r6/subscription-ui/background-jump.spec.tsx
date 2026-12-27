// @vitest-environment jsdom
/**
 * 0.4.2 · 「后台选项」两条入口的常见流程回归（drop-in: tests/r6/subscription-ui/background-jump.spec.tsx）
 * 未接入首页的次要按钮可直达管理页的后台设置并聚焦标题；已接入日常首页没有这个常驻按钮。
 * 普通进入管理页停在顶部，只有点后台选项摘要才滚动并聚焦；全程只是导航，不发命令或网络请求、
 * 不切换开关、保留已开的编辑草稿，回首页后再正常进入仍在顶部。只操作内存夹具，不访问真实环境。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import type { LiveMeter } from '../../../subscription/contracts.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import {
  T0, cleanups, click, makeView, mountDock, setViewport, tick, visibleText,
} from './fixture.tsx'

const EXPECTED_SWITCHES = { keepAwake: 'true' }

const BODY_HEIGHT = 260
const MAIN_HEIGHT = 1_000
const MANAGE_HEIGHT = 1_400
const SETTINGS_TOP = 560

const missing = () => ({
  eligible: false, checkedAt: undefined, lastAttemptAt: T0 - 4_000, reason: 'DSH 中没有这个供应商',
}) as unknown as LiveMeter

const backgroundView = (over: Partial<LiveViewExt> = {}): LiveViewExt => makeView({
  keepAwake: { enabled: true, state: 'idle' },
  ...over,
})

const unsetBackgroundView = (over: Partial<LiveViewExt> = {}): LiveViewExt => backgroundView({
  meters: { go: missing(), ollama: missing() },
  ...over,
})

let container: HTMLDivElement
let fetchMock: ReturnType<typeof vi.fn>
let frames: { id: number; cb: FrameRequestCallback }[]
let nextFrameId: number
let scrollIntoViewDescriptor: PropertyDescriptor | undefined
let originalGetBoundingClientRect: typeof HTMLElement.prototype.getBoundingClientRect

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)

  fetchMock = vi.fn(() => { throw new Error('unexpected network') })
  vi.stubGlobal('fetch', fetchMock)

  frames = []
  nextFrameId = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
    const id = ++nextFrameId
    frames.push({ id, cb })
    return id
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    frames = frames.filter(frame => frame.id !== id)
  })

  // jsdom 没有布局；只给后台设置标题与滚动容器的相对位置一个稳定几何。
  originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches?.('[data-sfl="background-settings"]')) {
      const owner = this.closest<HTMLElement>('.sfl-body')
      return new DOMRect(0, SETTINGS_TOP - (owner?.scrollTop ?? 0), 320, 32)
    }
    return originalGetBoundingClientRect.call(this)
  })

  scrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    writable: true,
    value(this: HTMLElement): void {
      const body = this.closest<HTMLElement>('.sfl-body')
      if (!body) return
      const settings = body.querySelector<HTMLElement>('[data-sfl="background-settings"]')
      if (settings && this !== body && (this === settings || this.contains(settings) || settings.contains(this))) {
        body.scrollTop = SETTINGS_TOP
      }
    },
  })
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (scrollIntoViewDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoViewDescriptor)
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})

/** 按帧结算：本帧内新排的回调留到下一帧；不假设跳转是同步的。 */
async function settleFrames(count = 4): Promise<void> {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      const due = frames.splice(0)
      for (const frame of due) frame.cb(i * 16)
      await tick()
    })
  }
  await act(async () => { await tick() })
}

function pageOf(panel: Element): string | null {
  return panel.getAttribute('data-sfl-page')
}

function installBodyGeometry(body: HTMLElement, panel: HTMLElement): void {
  const contentHeight = () => pageOf(panel) === 'endpoints' ? MANAGE_HEIGHT : MAIN_HEIGHT
  let storedTop = 0
  const max = () => Math.max(0, contentHeight() - BODY_HEIGHT)
  const top = () => Math.max(0, Math.min(storedTop, max()))
  Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => BODY_HEIGHT })
  Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => contentHeight() })
  Object.defineProperty(body, 'scrollTop', {
    configurable: true,
    get: top,
    set: (value: number) => {
      storedTop = Math.max(0, Math.min(Number.isFinite(value) ? value : 0, max()))
    },
  })
  // A second spyOn on the inherited method would replace the title's geometry too.
  Object.defineProperty(body, 'getBoundingClientRect', {
    configurable: true, value: () => new DOMRect(0, 0, 460, BODY_HEIGHT),
  })
}

function expectKeyboardButton(el: HTMLElement | null): asserts el is HTMLButtonElement {
  expect(el).not.toBeNull()
  expect(el!.tagName).toBe('BUTTON')
  expect(el!.getAttribute('type')).toBe('button')
  expect((el as HTMLButtonElement).disabled).toBe(false)
  expect(el!.getAttribute('aria-disabled')).not.toBe('true')
  expect(el!.getAttribute('aria-hidden')).not.toBe('true')
  expect(el!.hidden).toBe(false)
  expect(el!.tabIndex).toBeGreaterThanOrEqual(0)
}

function switchStates(panel: Element): Record<'keepAwake', string | null> {
  const sw = panel.querySelector<HTMLElement>('[data-sfl="keep-awake-section"] [role="switch"]')
  expect(sw, 'keep-awake-section').not.toBeNull()
  return { keepAwake: sw!.getAttribute('aria-checked') }
}

function expectSettingsFocused(panel: HTMLElement): HTMLElement {
  const settings = panel.querySelector<HTMLElement>('[data-sfl="background-settings"]')
  expect(settings).not.toBeNull()
  const active = document.activeElement
  expect(active).not.toBeNull()
  expect(active).not.toBe(document.body)
  expect(active === settings || settings!.contains(active)).toBe(true)
  // 焦点落在标题或分组，不落在会误触的开关、按钮或输入框上。
  expect(active!.matches('button, input, select, textarea, a, summary, [role="switch"]')).toBe(false)
  return settings!
}

function expectNotAtSettings(panel: HTMLElement): void {
  const settings = panel.querySelector<HTMLElement>('[data-sfl="background-settings"]')
  expect(settings).not.toBeNull()
  expect(document.activeElement).not.toBe(settings)
  expect(settings!.contains(document.activeElement)).toBe(false)
}

function expectScrolledToSettings(body: HTMLElement): void {
  expect(body.scrollTop).toBeGreaterThan(0)
  expect(body.scrollTop).toBeLessThanOrEqual(SETTINGS_TOP)
  expect(body.scrollTop + BODY_HEIGHT).toBeGreaterThan(SETTINGS_TOP)
}

describe('0.4.2 · 「后台选项」两条入口与普通进入不自动跳', () => {
  it('未接入首页的次要按钮 setup-background 直达管理页后台设置标题并聚焦，回首页后再正常进入停在顶部', async () => {
    const d = await mountDock(container, unsetBackgroundView())
    await click(d.trigger())
    const panel = d.panel()!
    expect(pageOf(panel)).toBe('main')

    const setupBtn = panel.querySelector<HTMLElement>('[data-sfl="setup-background"]')
    expectKeyboardButton(setupBtn)
    expect(visibleText(setupBtn)).toContain('后台选项')
    // 保留原唯一主操作；新入口是次要按钮。
    const add = panel.querySelector<HTMLElement>('[data-sfl="setup-add"]')
    expect(add).not.toBeNull()
    expect(add!.classList.contains('sfl-btn-primary')).toBe(true)
    expect(setupBtn.classList.contains('sfl-btn-primary')).toBe(false)

    const body = panel.querySelector<HTMLElement>('[data-sfl="body"]')!
    installBodyGeometry(body, panel)
    const sentBefore = d.sent.length

    await click(setupBtn)
    await settleFrames()

    expect(pageOf(panel)).toBe('endpoints')
    expectSettingsFocused(panel)
    expectScrolledToSettings(body)
    expect(switchStates(panel)).toEqual(EXPECTED_SWITCHES)
    expect(d.sent.slice(sentBefore)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()

    // 回首页后再按普通方式进入管理页：不沿用上次直达的跳转，停在顶部。
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    await settleFrames()
    expect(pageOf(panel)).toBe('main')

    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    await settleFrames()
    expect(pageOf(panel)).toBe('endpoints')
    expect(body.scrollTop).toBe(0)
    expectNotAtSettings(panel)
    expect(switchStates(panel)).toEqual(EXPECTED_SWITCHES)
    expect(d.sent.slice(sentBefore)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('已有账号的日常首页不显示 setup-background，也不加常驻后台选项入口', async () => {
    const d = await mountDock(container, backgroundView())
    await click(d.trigger())
    const panel = d.panel()!
    expect(pageOf(panel)).toBe('main')
    expect(panel.querySelector('[data-sfl="setup-empty"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="setup-background"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="background-summary"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="endpoints"]')).not.toBeNull()
  })

  it('普通进入管理页停在顶部，点 background-summary 才滚动聚焦；不切开关；正打着的名字存住', async () => {
    const d = await mountDock(container, backgroundView())
    await click(d.trigger())
    const panel = d.panel()!
    expect(pageOf(panel)).toBe('main')
    const body = panel.querySelector<HTMLElement>('[data-sfl="body"]')!
    installBodyGeometry(body, panel)

    // 首页先滚到底，普通进入管理页仍应回到顶部且不自动跳去后台设置。
    body.scrollTop = body.scrollHeight - body.clientHeight
    await act(async () => {
      body.dispatchEvent(new Event('scroll'))
      await tick()
    })
    const sentBefore = d.sent.length
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    await settleFrames()

    expect(pageOf(panel)).toBe('endpoints')
    expect(body.scrollTop).toBe(0)
    expectNotAtSettings(panel)
    const summary = panel.querySelector<HTMLElement>('[data-sfl="background-summary"]')
    expectKeyboardButton(summary)
    expect(visibleText(summary)).toContain('后台选项')
    const statesBefore = switchStates(panel)
    expect(statesBefore).toEqual(EXPECTED_SWITCHES)

    // 名字正打到一半，光标还在里面。
    const row = panel.querySelector<HTMLButtonElement>('[data-sfl="account-open"]')!
    if (row.getAttribute('aria-expanded') !== 'true') await click(row)
    expect(row.getAttribute('aria-expanded')).toBe('true')
    const alias = panel.querySelector<HTMLInputElement>('.sfl-acct-edit:not([hidden]) input.sfl-cell-alias')!
    expect(alias).not.toBeNull()
    act(() => alias.focus())
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setValue.call(alias, 'go-primary')
      alias.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { await tick() })
    expect(document.activeElement).toBe(alias)
    expect(alias.value).toBe('go-primary')

    await click(summary)
    await settleFrames()

    expect(pageOf(panel)).toBe('endpoints')
    expectSettingsFocused(panel)
    expectScrolledToSettings(body)
    expect(panel.querySelector<HTMLInputElement>('input.sfl-cell-alias')!.value).toBe('go-primary')
    expect(switchStates(panel)).toEqual(statesBefore)
    // 光标离开了那一格，名字就存；跳过去本身什么都不发。
    const saved = [{ kind: 'changePlan', change: { group: 'go-main', set: { label: 'go-primary' } } }]
    expect(d.sent.slice(sentBefore)).toEqual(saved)
    expect(fetchMock).not.toHaveBeenCalled()

    // 回首页后再正常进入：停在顶部，不自动抢去设置标题，名字还是新的。
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    await settleFrames()
    expect(pageOf(panel)).toBe('main')

    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    await settleFrames()
    expect(pageOf(panel)).toBe('endpoints')
    expect(body.scrollTop).toBe(0)
    expectNotAtSettings(panel)
    expect(panel.querySelector<HTMLInputElement>('input.sfl-cell-alias')!.value).toBe('go-primary')
    expect(switchStates(panel)).toEqual(statesBefore)
    expect(d.sent.slice(sentBefore)).toEqual(saved)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
