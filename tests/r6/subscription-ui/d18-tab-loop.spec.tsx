// @vitest-environment jsdom
/**
 * 0.3.1b · WP-B1 / D18: the popover Tab loop must skip `tabIndex=-1` controls (the scroll hint and the dialog
 * itself), so Shift+Tab on the first focusable item wraps to the last real control instead of the hint, and Tab
 * on the last real control wraps back to the first. The hint stays mouse-clickable and still scrolls the body.
 * Drop-in path: dsh-smart-flash/tests/r6/subscription-ui/d18-tab-loop.spec.tsx
 * Expected: red on cand-030 (hint is the last item in the Tab ring), green with 031b-wpb1-client.patch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { T0, cleanups, click, key, makeView, mountDock, setViewport, tick } from './fixture.tsx'

let container: HTMLDivElement
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

/** Independent oracle of real Tab stops in DOM order; never reads client.tsx's FOCUSABLE string. */
function tabStops(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>('button,input,select,textarea,summary,[tabindex]')].filter(el => {
    if (el.hasAttribute('disabled') || el.getAttribute('tabindex') === '-1' || el.closest('[hidden]')) return false
    const det = el.closest('details:not([open])')
    if (det && el.tagName !== 'SUMMARY' && !el.closest('summary')) return false
    return true
  })
}

/** Open the main popover and force the body to overflow so PanelContent renders the tabIndex=-1 scroll hint. Nothing is
 * set up here on purpose: jsdom lists a comma selector's matches part by part, so a <summary> on the page would come
 * after the hint and hide the fault this guards (in a browser the hint is last). */
async function openWithOverflowingBody() {
  const missing = { eligible: false, checkedAt: 0, reason: 'DSH 中没有这个供应商' }
  const d = await mountDock(container, makeView({ meters: { go: missing, ollama: missing }, receipts: [] }))
  await click(d.trigger())
  const panel = d.panel()!
  expect(panel.querySelector('summary')).toBeNull()
  const body = panel.querySelector<HTMLElement>('[data-sfl="body"]')!
  let top = 0
  Object.defineProperty(body, 'scrollHeight', { configurable: true, value: 900 })
  Object.defineProperty(body, 'clientHeight', { configurable: true, value: 320 })
  Object.defineProperty(body, 'scrollTop', { configurable: true, get: () => top, set: (v: number) => { top = v } })
  await act(async () => {
    body.dispatchEvent(new Event('scroll'))
    await tick()
  })
  const hint = panel.querySelector<HTMLButtonElement>('[data-sfl="scroll-hint"]')
  expect(hint).not.toBeNull()
  expect(hint!.tabIndex).toBe(-1)
  return { d, panel, body, hint: hint!, top: () => top }
}

describe('D18 · popover Tab loop skips tabIndex=-1 controls', () => {
  it('Shift+Tab on the first focusable wraps to the last non-hint control, not the tabIndex=-1 scroll hint', async () => {
    const { panel, hint } = await openWithOverflowingBody()
    const stops = tabStops(panel)
    expect(stops.length).toBeGreaterThan(2)
    expect(stops).not.toContain(hint)
    const first = stops[0]!
    const last = stops[stops.length - 1]!
    expect(last).not.toBe(hint)

    act(() => { first.focus() })
    expect(document.activeElement).toBe(first)
    const ev = key(first, 'Tab', { shiftKey: true })
    expect(ev.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
    expect(document.activeElement).not.toBe(hint)
  })

  it('Tab on the last non-hint control wraps back to the first focusable', async () => {
    const { panel, hint } = await openWithOverflowingBody()
    const stops = tabStops(panel)
    expect(stops).not.toContain(hint)
    const first = stops[0]!
    const last = stops[stops.length - 1]!
    expect(last).not.toBe(hint)

    act(() => { last.focus() })
    expect(document.activeElement).toBe(last)
    const ev = key(last, 'Tab')
    expect(ev.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
    expect(document.activeElement).not.toBe(hint)
  })

  it('clicking the scroll hint still scrolls the body by one step (mouse click unaffected by tabIndex=-1)', async () => {
    const { hint, top } = await openWithOverflowingBody()
    expect(top()).toBe(0)
    await act(async () => {
      hint.click()
      await tick()
    })
    // max(120, floor(320 * 0.7)) = 224
    expect(top()).toBe(224)
    expect(hint.tabIndex).toBe(-1)
  })
})
