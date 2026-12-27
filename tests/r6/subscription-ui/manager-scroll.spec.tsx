// @vitest-environment jsdom
/**
 * 0.4.1 · 管理页往返滚动回归（drop-in: tests/r6/subscription-ui/manager-scroll.spec.tsx）
 * 首页滚到底后进入管理页应回到顶部 0；从管理页滚到底返回应恢复原首页位置。
 * 分别覆盖线路详情关闭/展开，展开状态和回程位置仍按既有约定保留；管理页内手工滚动不被普通读取刷新重置。
 * 只操作界面和内存夹具，不发写命令、不触网。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { T0, cleanups, click, makeView, mountDock, poll, setViewport, tick } from './fixture.tsx'

const BODY_HEIGHT = 320
const MAIN_CLOSED_HEIGHT = 760
const MAIN_OPEN_HEIGHT = 1040
const MANAGE_HEIGHT = 640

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

/** jsdom 无布局：让 .sfl-body 的滚动范围随当前页面和详情的展开状态变化。 */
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

async function roundTrip(initiallyOpen: boolean): Promise<void> {
  const d = await mountDock(container, makeView())
  await click(d.trigger())
  const panel = d.panel()!
  const body = panel.querySelector<HTMLElement>('[data-sfl="body"]')!
  const sentBefore = d.sent.length

  const details = panel.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!
  expect(details.open).toBe(false)
  if (initiallyOpen) {
    await click(details.querySelector<HTMLElement>('summary')!)
    expect(details.open).toBe(true)
  }

  installBodyGeometry(body, () => {
    if (panel.getAttribute('data-sfl-page') === 'endpoints') return MANAGE_HEIGHT
    const current = panel.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')
    return current?.open ? MAIN_OPEN_HEIGHT : MAIN_CLOSED_HEIGHT
  })

  const mainBottom = bottomOf(body)
  expect(mainBottom).toBeGreaterThan(0)
  await scrollTo(body, mainBottom)
  expect(body.scrollTop).toBe(mainBottom)

  await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  expect(panel.getAttribute('data-sfl-page')).toBe('endpoints')
  expect(body.scrollTop).toBe(0)
  expect(d.sent.slice(sentBefore)).toEqual([])

  const manageBottom = bottomOf(body)
  expect(manageBottom).toBeGreaterThan(0)
  expect(manageBottom).not.toBe(mainBottom)
  await scrollTo(body, manageBottom)
  expect(body.scrollTop).toBe(manageBottom)

  await click(panel.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
  expect(panel.getAttribute('data-sfl-page')).toBe('main')
  expect(body.scrollTop).toBe(mainBottom)
  const returned = panel.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!
  expect(returned.open).toBe(initiallyOpen)
  expect(d.sent.slice(sentBefore)).toEqual([])
  expect(fetchMock).not.toHaveBeenCalled()
  expect(d.sent.filter(cmd => cmd.kind !== 'read' && cmd.kind !== 'refresh')).toEqual([])
}

describe('0.4.1 · 管理页与返回路径滚动', () => {
  it('原首页线路详情未打开：进管理页滚到顶部 0，滚到底返回恢复首页位置且详情仍关闭', async () => {
    await roundTrip(false)
  })

  it('原首页线路详情已打开：进管理页滚到顶部 0，滚到底返回恢复首页位置且详情仍展开', async () => {
    await roundTrip(true)
  })

  it('进入管理页后手工滚动，普通读取刷新不重置位置，且不发写命令或网络请求', async () => {
    const d = await mountDock(container, makeView())
    await click(d.trigger())
    const panel = d.panel()!
    const body = panel.querySelector<HTMLElement>('[data-sfl="body"]')!
    installBodyGeometry(body, () => panel.getAttribute('data-sfl-page') === 'endpoints' ? MANAGE_HEIGHT : MAIN_CLOSED_HEIGHT)

    await scrollTo(body, bottomOf(body))
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(panel.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(body.scrollTop).toBe(0)

    const manualTop = 173
    expect(manualTop).toBeLessThan(bottomOf(body))
    await scrollTo(body, manualTop)
    expect(body.scrollTop).toBe(manualTop)

    const sentBefore = d.sent.length
    d.setView(makeView({
      receipts: [{ route: 'go', endpointId: 'go-1', label: 'Go 主接入', provider: 'opencode-go', state: 'ok', at: T0 - 1_000, input: 5, output: 2 }],
    }))
    await poll(T0 + 6_000)

    const added = d.sent.slice(sentBefore)
    expect(added.some(cmd => cmd.kind === 'read')).toBe(true)
    expect(added.every(cmd => cmd.kind === 'read' || cmd.kind === 'refresh')).toBe(true)
    expect(panel.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(body.scrollTop).toBe(manualTop)
    expect(d.sent.filter(cmd => cmd.kind !== 'read' && cmd.kind !== 'refresh')).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
