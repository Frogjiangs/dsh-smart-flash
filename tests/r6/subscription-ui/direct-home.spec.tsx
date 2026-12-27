// @vitest-environment jsdom
/**
 * F1 · 从设置直接打开管理页再返回首页（drop-in: tests/r6/subscription-ui/direct-home.spec.tsx）
 * 不经由闪电首页进入：实际注册 Dock 的 open，直接以 endpoints 打开，首页此前从未挂载。
 * 管理页滚到底后，点左上角返回或按 Escape 都应回到首页顶部 0；键盘焦点应落在首页顶部
 * 可见的已选线路或面板头部可操作按钮上，不能误落在下方的「管理线路和账号」按钮。
 * 只操作界面和内存夹具，不发写命令、不触网。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import type { Page } from '../../../subscription/client-panel.tsx'
import { Dock } from '../../../subscription/client.tsx'
import { T0, cleanups, click, fakeDirectory, makeView, setViewport, tick } from './fixture.tsx'
import { served } from './served.ts'

const BODY_HEIGHT = 320
const MAIN_HEIGHT = 760
const MANAGE_HEIGHT = 640
const SESSION_ID = 'sess-direct-home'

let container: HTMLDivElement
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
  fetchMock = vi.fn(() => { throw new Error('unexpected network') })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** jsdom 无布局：让 .sfl-body 的滚动范围随当前页面变化。 */
function installBodyGeometry(body: HTMLElement, contentHeight: () => number): void {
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
}

async function scrollTo(body: HTMLElement, top: number): Promise<void> {
  await act(async () => {
    body.scrollTop = top
    body.dispatchEvent(new Event('scroll'))
    await tick()
  })
}

const bottomOf = (body: HTMLElement): number => body.scrollHeight - body.clientHeight

/** 渲染 Dock 并实际接收 registerDock 注册的 open，再从设置入口直接打开 endpoints。 */
async function openEndpointsFromSettings(): Promise<{
  panel: HTMLDivElement
  body: HTMLElement
  sent: LiveCommand[]
}> {
  const sent: LiveCommand[] = []
  const view = served(makeView())
  const channel = vi.fn(async (cmd: LiveCommand) => {
    sent.push(cmd)
    return view
  })
  let registeredSession: string | undefined
  let openFromSettings: ((page?: Page) => void) | undefined
  const registerDock = (sessionId: string, open: (page?: Page) => void) => {
    registeredSession = sessionId
    openFromSettings = open
    return () => { if (openFromSettings === open) openFromSettings = undefined }
  }

  const host = document.createElement('div')
  container.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => {
    root.render(<Dock id={SESSION_ID} channel={channel} directory={fakeDirectory(true)} readOnly={false} registerDock={registerDock}/>)
    await tick()
  })

  expect(registeredSession).toBe(SESSION_ID)
  expect(openFromSettings).toBeTypeOf('function')
  expect(document.body.querySelector('[data-sfl="panel"]')).toBeNull()

  await act(async () => {
    openFromSettings!('endpoints')
    await tick()
  })

  const panel = document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]')!
  expect(panel).not.toBeNull()
  expect(panel.getAttribute('data-sfl-page')).toBe('endpoints')
  // 首页此前没有挂载：首屏直接是管理页，没有首页线路/详情节点，也没有首页底部的管理按钮。
  expect(panel.querySelector('[data-sfl="pick-section"]')).toBeNull()
  expect(panel.querySelector('[data-sfl="endpoints"]')).toBeNull()
  expect(panel.querySelector<HTMLButtonElement>('[data-sfl="back"]')).not.toBeNull()
  const body = panel.querySelector<HTMLElement>('[data-sfl="body"]')!
  return { panel, body, sent }
}

async function expectHomeTopWithVisibleFocus(
  panel: HTMLDivElement,
  body: HTMLElement,
  returnHome: () => Promise<void>,
): Promise<void> {
  installBodyGeometry(body, () => panel.getAttribute('data-sfl-page') === 'endpoints' ? MANAGE_HEIGHT : MAIN_HEIGHT)
  const manageBottom = bottomOf(body)
  expect(manageBottom).toBeGreaterThan(0)
  await scrollTo(body, manageBottom)
  expect(body.scrollTop).toBe(manageBottom)

  await returnHome()

  expect(panel.getAttribute('data-sfl-page')).toBe('main')
  expect(body.scrollTop).toBe(0)

  const active = document.activeElement
  expect(active).not.toBeNull()
  expect(panel.contains(active!)).toBe(true)

  const header = panel.querySelector<HTMLElement>('[data-sfl="header"]')!
  const selectedRoute = panel.querySelector<HTMLElement>('button[data-sfl-route][aria-pressed="true"]')!
  const headerButtons = [...header.querySelectorAll<HTMLButtonElement>('button')]
    .filter(button => !button.disabled && button.getAttribute('aria-disabled') !== 'true')
  expect(selectedRoute).not.toBeNull()
  expect(headerButtons.length).toBeGreaterThan(0)
  // 首页在顶部时已选线路和面板头部按钮都可见；焦点不能留在下方的管理按钮。
  expect([selectedRoute, ...headerButtons]).toContain(active)

  const manageButton = panel.querySelector<HTMLElement>('[data-sfl="endpoints"]')
  expect(manageButton).not.toBeNull()
  expect(active).not.toBe(manageButton)
}

describe('F1 · 从设置直接打开管理页再返回首页', () => {
  it('点左上角返回：回到首页顶部，焦点落在可见的已选线路或头部按钮而非下方管理按钮', async () => {
    const { panel, body, sent } = await openEndpointsFromSettings()
    await expectHomeTopWithVisibleFocus(panel, body, async () => {
      await click(panel.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    })
    expect(sent.filter(cmd => cmd.kind !== 'read' && cmd.kind !== 'refresh')).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('按 Escape 返回：回到首页顶部，焦点落在可见的已选线路或头部按钮而非下方管理按钮', async () => {
    const { panel, body, sent } = await openEndpointsFromSettings()
    await expectHomeTopWithVisibleFocus(panel, body, async () => {
      const focused = document.activeElement
      const target = focused instanceof HTMLElement && panel.contains(focused) ? focused : panel
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        await tick()
      })
    })
    expect(sent.filter(cmd => cmd.kind !== 'read' && cmd.kind !== 'refresh')).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
