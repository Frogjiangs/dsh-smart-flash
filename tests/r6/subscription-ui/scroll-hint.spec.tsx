// @vitest-environment jsdom
/**
 * 0.4.0 · 滚动提示回归（drop-in: tests/r6/subscription-ui/scroll-hint.spec.tsx）
 * 固定容器、不推送新 view 时，现有 details 的展开/收起也必须让 data-sfl=scroll-hint 跟着内容高度更新；
 * 同时保留普通滚动到底隐藏、点击提示向下滚的正例，且只操作界面，不发命令或网络请求。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { T0, cleanups, click, makeView, mountDock, setViewport, tick } from './fixture.tsx'

let container: HTMLDivElement
let frames: { id: number; cb: (time: number) => void }[]
let nextFrame: number
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
  frames = []
  nextFrame = 0
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(cb => {
    const id = ++nextFrame
    frames.push({ id, cb })
    return id
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(id => {
    frames = frames.filter(frame => frame.id !== id)
  })
  fetchMock = vi.fn(() => { throw new Error('unexpected network') })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** 结算当前这一帧；本帧内新排的回调留到下一帧。 */
async function settleOneFrame(): Promise<void> {
  await act(async () => {
    const due = frames.splice(0)
    for (const frame of due) frame.cb(16)
    await tick()
  })
}

async function openPanel() {
  const d = await mountDock(container, makeView())
  await click(d.trigger())
  const panel = d.panel()!
  const body = panel.querySelector<HTMLElement>('.sfl-body')!
  return { d, panel, body }
}

/** jsdom 没有布局：给 .sfl-body 装上真实会随内容收缩/夹紧的尺寸属性，并让现有 details 的几何随之变化。 */
function installBodyGeometry(
  body: HTMLElement,
  contentHeight: () => number,
  details?: HTMLDetailsElement,
): { top: () => number; max: () => number } {
  const BODY_TOP = 100
  const BODY_HEIGHT = 320
  const BODY_WIDTH = 468
  let storedTop = 0
  const max = () => Math.max(0, contentHeight() - BODY_HEIGHT)
  const top = () => {
    storedTop = Math.max(0, Math.min(storedTop, max()))
    return storedTop
  }
  Object.defineProperty(body, 'clientHeight', { configurable: true, get: () => BODY_HEIGHT })
  Object.defineProperty(body, 'scrollHeight', { configurable: true, get: () => contentHeight() })
  Object.defineProperty(body, 'scrollTop', {
    configurable: true,
    get: top,
    set: (value: number) => {
      storedTop = Math.max(0, Math.min(Number.isFinite(value) ? value : 0, max()))
    },
  })
  vi.spyOn(body, 'getBoundingClientRect').mockImplementation(() =>
    new DOMRect(0, BODY_TOP, BODY_WIDTH, BODY_HEIGHT))
  if (details) {
    vi.spyOn(details, 'getBoundingClientRect').mockImplementation(() => {
      const height = details.open ? 360 : 80
      return new DOMRect(0, BODY_TOP + 180 - top(), 440, height)
    })
  }
  const last = body.lastElementChild
  if (last instanceof HTMLElement) {
    vi.spyOn(last, 'getBoundingClientRect').mockImplementation(() => {
      const height = Math.max(0, contentHeight() - 24)
      const bottom = BODY_TOP + contentHeight() - 12 - top()
      return new DOMRect(0, bottom - height, BODY_WIDTH - 28, height)
    })
  }
  return { top, max }
}

/** 用户点 <summary>：jsdom 改 open 并排入原生 toggle 事件，click 的 tick 让事件跑完，再结算一帧。 */
async function userToggle(summary: HTMLElement): Promise<void> {
  await click(summary)
  await settleOneFrame()
}

describe('0.4.0 · scroll-hint 跟随详情高度与普通滚动', () => {
  it('固定容器、无新 view 推送时，现有 details 展开到可滚出现提示，收起至无余量消失', async () => {
    const { d, panel, body } = await openPanel()
    const details = panel.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!
    const summary = details.querySelector<HTMLElement>('summary')!
    installBodyGeometry(body, () => (details.open ? 560 : 296), details)
    expect(details.open).toBe(false)
    expect(body.scrollHeight).toBeLessThanOrEqual(body.clientHeight)
    expect(panel.querySelector('[data-sfl="scroll-hint"]')).toBeNull()

    const sentBefore = d.sent.length
    await userToggle(summary)
    expect(details.open).toBe(true)
    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight)
    expect(panel.querySelector<HTMLButtonElement>('[data-sfl="scroll-hint"]')).not.toBeNull()

    await userToggle(summary)
    expect(details.open).toBe(false)
    expect(body.scrollHeight).toBeLessThanOrEqual(body.clientHeight)
    expect(body.scrollTop).toBe(0)
    expect(panel.querySelector('[data-sfl="scroll-hint"]')).toBeNull()

    expect(d.sent.slice(sentBefore)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('普通滚动到底隐藏提示，点击提示向下滚，且不发命令或网络请求', async () => {
    const { d, panel, body } = await openPanel()
    installBodyGeometry(body, () => 640)
    const scroll = async () => {
      await act(async () => {
        body.dispatchEvent(new Event('scroll'))
        await tick()
      })
    }
    const sentBefore = d.sent.length

    await scroll()
    const hint = panel.querySelector<HTMLButtonElement>('[data-sfl="scroll-hint"]')
    expect(hint).not.toBeNull()
    // 0.6.0：提示是顶栏第二行的一个小箭头，全句给读屏。
    expect(hint!.closest('.sfl-head-sub')).not.toBeNull()
    expect(hint!.textContent).toBe('↓')
    expect(hint!.getAttribute('aria-label')).toBe('向下滚动查看更多')

    await click(hint!)
    expect(body.scrollTop).toBeGreaterThan(0)
    await scroll()
    expect(panel.querySelector('[data-sfl="scroll-hint"]')).not.toBeNull()

    body.scrollTop = body.scrollHeight - body.clientHeight
    await scroll()
    expect(panel.querySelector('[data-sfl="scroll-hint"]')).toBeNull()

    expect(d.sent.slice(sentBefore)).toEqual([])
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
