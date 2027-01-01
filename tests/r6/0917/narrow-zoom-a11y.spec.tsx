// @vitest-environment jsdom
/**
 * 0.9.17 Track 6 · P2-11 & P2-12 regression tests:
 * - P2-11: fault-first statusLine at narrow widths, overflow hover title on long account names / keep-warm / manage title,
 *   scrollable panel-foot on 400%-zoomed short windows (320x256 / room <= 300px) while staying fixed at normal height.
 * - P2-12: >=24px interactive hit height for 没成功 / pace / plan-details summary / update links,
 *   and unique screen-reader labels for duplicate <summary> elements (套餐价格与时段, 套餐额度未估算 / estimates).
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { diagnoseRouteMeter, routesOf, statusLine, type LiveViewExt } from '../../../subscription/client-live.tsx'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import {
  T0, acct, cleanups, click, goUsed, key, makeView, mountDock, ollamaLeft, setViewport, statusesOf, tick,
} from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const LONG_ZH = '研发组共享的第二个订阅账号（备用）'
const LONG_EN = 'engineering-shared-backup'

function busyNarrowView(over: Partial<LiveViewExt> = {}): LiveViewExt {
  const plan: EndpointPlan = {
    revision: 3,
    groups: [
      { id: 'go-a', route: 'go', label: '主号', limit: 2 },
      { id: 'go-b', route: 'go', label: LONG_ZH, limit: 2 },
      { id: 'go-c', route: 'go', label: LONG_EN, limit: 2 },
      { id: 'ol-1', route: 'ollama', label: 'Ollama 1', limit: 3 },
      { id: 'ol-2', route: 'ollama', label: 'Ollama 2', limit: 3 },
      { id: 'ds', route: 'deepseek-api', label: '默认账号', limit: 4 },
    ],
    endpoints: [
      { id: 'go-a1', label: '主号', route: 'go', group: 'go-a', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-b1', label: LONG_ZH, route: 'go', group: 'go-b', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'go-c1', label: LONG_EN, route: 'go', group: 'go-c', limit: 2, enabled: true, providerRef: 'opencode-go-3' },
      { id: 'ol-11', label: 'Ollama 1', route: 'ollama', group: 'ol-1', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'ol-21', label: 'Ollama 2', route: 'ollama', group: 'ol-2', limit: 3, enabled: true, providerRef: 'ollama-cloud-2' },
      { id: 'ds-1', label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'ds', limit: 4, enabled: false, providerRef: 'deepseek' },
    ],
  }
  const rec = (offsetMin: number, state: 'ok' | 'refused', more: Record<string, unknown> = {}) => ({
    route: 'go', endpointId: 'go-a1', label: '主号', provider: 'opencode-go',
    model: 'deepseek-v4.1-flash-1214', state,
    at: T0 - offsetMin * 60_000, sentAt: T0 - offsetMin * 60_000, endedAt: T0 - offsetMin * 60_000 + 9_000,
    input: 120_000, output: 800, cacheRead: 110_000, ...more,
  })
  return makeView({
    endpointPlan: plan,
    endpoints: statusesOf(plan, { 'go-c1': { state: 'cooldown', checkState: 'fail', reason: 'HTTP 401 INVALID_CREDENTIAL' } }),
    pick: 'auto',
    meters: { go: goUsed(15, 30, 20), ollama: ollamaLeft(18.5, 20) },
    keepWarm: { on: true, measured: true, sessions: 2, maxSessions: 3, minContextTokens: 30_000, maxIdleMs: 7_200_000, warms: 0 },
    updates: { mode: 'notify', available: '0.9.17', updated: '0.9.16' },
    accounts: [
      acct('go', 'go-a', '主号', goUsed(15, 82, 60)),
      acct('go', 'go-b', LONG_ZH, goUsed(100, 64, 48)),
      acct('go', 'go-c', LONG_EN, { eligible: false, checkedAt: T0 - 5_000, reason: 'INVALID_CREDENTIAL' }, { usable: false }),
      acct('ollama', 'ol-1', 'Ollama 1', ollamaLeft(18.1, 25)),
      acct('ollama', 'ol-2', 'Ollama 2', ollamaLeft(3, 25)),
    ],
    receipts: [
      rec(1, 'ok'),
      rec(2, 'refused', { refusal: 'auth' }),
      rec(4, 'ok', { auxiliary: true, purpose: 'title' }),
      rec(9, 'ok'),
    ] as LiveViewExt['receipts'],
    ...over,
  })
}

let container: HTMLDivElement
beforeEach(() => {
  resetLocaleForTests()
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setViewport(1280, 820)
  container = document.createElement('div')
  document.body.append(container)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.replaceChildren()
  resetLocaleForTests()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('P2-11a · statusLine places fault keywords before long account/route names', () => {
  it.each(['zh', 'en'] as const)('puts fault keyword ahead of long sibling account name in %s', lang => {
    setLocale(lang)
    const view = served(busyNarrowView(), T0)
    const diags = Object.fromEntries(routesOf(view).map(r => [r, diagnoseRouteMeter(view, r, T0)]))
    const line = statusLine({ view, diags, error: '', viewAt: T0, refreshing: false, failure: null, switching: false, now: T0 })
    const faultWord = lang === 'zh' ? '密钥无效' : 'Invalid key'
    expect(line.tone).toBe('warn')
    expect(line.text.startsWith(`${faultWord} · ${LONG_EN}`), line.text).toBe(true)
    expect(line.text.indexOf(faultWord)).toBeLessThan(line.text.indexOf(LONG_EN))
  })

  it.each(['zh', 'en'] as const)('puts fault keyword ahead of single-route name in %s', lang => {
    setLocale(lang)
    const base = makeView()
    const view = served(makeView({
      endpoints: statusesOf(base.endpointPlan, { 'go-1': { state: 'cooldown', checkState: 'fail', reason: 'HTTP 401 INVALID_CREDENTIAL' } }),
      meters: {
        go: { eligible: false, checkedAt: T0 - 5_000, reason: 'INVALID_CREDENTIAL' },
        ollama: ollamaLeft(18.5, 20),
      },
    }), T0)
    const diags = Object.fromEntries(routesOf(view).map(r => [r, diagnoseRouteMeter(view, r, T0)]))
    const line = statusLine({ view, diags, error: '', viewAt: T0, refreshing: false, failure: null, switching: false, now: T0 })
    const faultWord = lang === 'zh' ? '密钥无效' : 'Invalid key'
    expect(line.text.startsWith(`${faultWord} · Go`), line.text).toBe(true)
  })
})

describe('P2-11b · hover title on truncated long account names, keep-warm note and manage title', () => {
  function stubResizeObserver() {
    const callbacks: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      private cb: () => void
      constructor(cb: () => void) { this.cb = cb; callbacks.push(cb) }
      observe() {}
      disconnect() {}
    })
    return () => { act(() => { for (const cb of callbacks) cb() }) }
  }

  function mockWidth(el: HTMLElement, getClient: () => number, getScroll: () => number) {
    Object.defineProperties(el, {
      clientWidth: { configurable: true, get: getClient },
      scrollWidth: { configurable: true, get: getScroll },
    })
  }

  it('adds full-text title when clipped and clears it when wide on home long accounts, English keep-warm, and manage heading', async () => {
    const fireResize = stubResizeObserver()
    setLocale('en')
    const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
    await click(d.trigger())
    const p = d.panel()!

    // 1. Home long account button (go-b)
    const acctBtn = p.querySelector<HTMLElement>('[data-sfl-account="go-b"] [data-sfl="adjust-account"]')!
    // 2. Home credential-repair long account span (go-c)
    const repairSpan = p.querySelector<HTMLElement>('[data-sfl-account="go-c"] .sfl-qname span span')!
    // 3. Home English keep-warm status note
    const warmNote = p.querySelector<HTMLElement>('[data-sfl="keep-warm-quick"] .sfl-note')!
    expect(warmNote.textContent).toBe('Warming 2 chats · Subscriptions only')

    let clipped = true
    mockWidth(acctBtn, () => (clipped ? 120 : 280), () => 243)
    mockWidth(repairSpan, () => (clipped ? 102 : 200), () => 160)
    mockWidth(warmNote, () => (clipped ? 172 : 260), () => 212)

    fireResize()
    expect(acctBtn.title).toBe(LONG_ZH)
    expect(repairSpan.title).toBe(LONG_EN)
    expect(warmNote.title).toBe('Warming 2 chats · Subscriptions only')

    clipped = false
    fireResize()
    expect(acctBtn.hasAttribute('title')).toBe(false)
    expect(repairSpan.hasAttribute('title')).toBe(false)
    expect(warmNote.hasAttribute('title')).toBe(false)

    // 4. Manage page title (en & zh)
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const heading = p.querySelector<HTMLElement>('.sfl-title b')!
    clipped = true
    mockWidth(heading, () => (clipped ? 90 : 220), () => 121)
    fireResize()
    expect(heading.title).toBe('Manage routes and accounts')

    clipped = false
    fireResize()
    expect(heading.hasAttribute('title')).toBe(false)

    // Toggle to Chinese and verify clipped manage title gets full Chinese text
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="locale-toggle"]')!)
    const zhHeading = p.querySelector<HTMLElement>('.sfl-title b')!
    clipped = true
    mockWidth(zhHeading, () => (clipped ? 92 : 200), () => 112)
    fireResize()
    expect(zhHeading.title).toBe('管理线路和账号')
  })
})

describe('P2-11c · 400% zoom short window (320x256) moves panel-foot into scroll body, keeping normal height fixed', () => {
  it('scrolls panel-foot inside .sfl-body at 320x256 and restores fixed footer at 360x720', async () => {
    setViewport(320, 256)
    const vv = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 320, height: 256 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })
    const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
    vi.spyOn(d.trigger(), 'getBoundingClientRect').mockReturnValue(new DOMRect(240, 220, 32, 28))
    await click(d.trigger())
    await act(async () => { await tick() })

    const p = d.panel()!
    const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
    const foot = p.querySelector<HTMLElement>('footer[data-sfl="panel-foot"]')!
    expect(p.getAttribute('data-sfl-foot-scroll')).toBe('true')
    expect(body.contains(foot)).toBe(true)

    // Navigating to manage and back at 320x256 still works and restores focus to endpoints button
    const manageBtn = foot.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!
    await click(manageBtn)
    expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
    key(document.activeElement!, 'Escape')
    await act(async () => { await tick() })
    expect(p.getAttribute('data-sfl-page')).toBe('main')
    expect(document.activeElement).toBe(p.querySelector('[data-sfl="endpoints"]'))

    // Resize to normal height (360x720): footer moves back outside .sfl-body (fixed bottom bar)
    vv.width = 360; vv.height = 720
    setViewport(360, 720)
    vi.spyOn(d.trigger(), 'getBoundingClientRect').mockReturnValue(new DOMRect(280, 684, 32, 28))
    await act(async () => {
      window.dispatchEvent(new Event('resize'))
      await new Promise(r => setTimeout(r, 40))
    })
    const footNormal = p.querySelector<HTMLElement>('footer[data-sfl="panel-foot"]')!
    expect(p.getAttribute('data-sfl-foot-scroll')).toBe('false')
    expect(body.contains(footNormal)).toBe(false)
    expect(footNormal.parentElement?.classList.contains('sfl-panel-inner')).toBe(true)
  })

  it('also scrolls panel-foot when tall viewport leaves room <= 300px', async () => {
    setViewport(800, 720)
    const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
    // Trigger near middle-top with small room above and small room below via constrained visualViewport
    const vv = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 800, height: 320 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })
    vi.spyOn(d.trigger(), 'getBoundingClientRect').mockReturnValue(new DOMRect(700, 280, 32, 28))
    await click(d.trigger())
    await act(async () => { await tick() })
    const p = d.panel()!
    const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
    const foot = p.querySelector<HTMLElement>('footer[data-sfl="panel-foot"]')!
    expect(p.getAttribute('data-sfl-foot-scroll')).toBe('true')
    expect(body.contains(foot)).toBe(true)
  })
})

describe('P2-12a · >=24px target height rules in CSS and update links', () => {
  const rawCss = readFileSync(resolve(process.cwd(), 'subscription/client.css'), 'utf8')
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')

  it('enforces >=24px minimum height for issue-jump, scroll-hint, warn pace button, plan-details summary, and update links', () => {
    const lineCount = rawCss.split('\n').length - (rawCss.endsWith('\n') ? 1 : 0)
    expect(lineCount).toBeLessThanOrEqual(540)
    expect(css).toMatch(/\.sfl-head\s+\.sfl-issue-jump[^{]*\{[^}]*(?:min-)?height\s*:\s*2[4-9]px/)
    expect(css).toMatch(/\.sfl-qpace\[data-warn=true\]\{[^}]*min-height\s*:\s*2[4-9]px/)
    expect(css).toMatch(/\.sfl-acc-detail\s+summary\{[^}]*min-height\s*:\s*2[4-9]px/)
    expect(css).toMatch(/\.sfl-update-link\{[^}]*min-height\s*:\s*2[4-9]px/)
  })

  it('applies the >=24px update-link class to "看更新了什么" / "What’s new" links and preserves accessible text', async () => {
    for (const lang of ['zh', 'en'] as const) {
      setLocale(lang)
      const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
      await click(d.trigger())
      const links = [...d.panel()!.querySelectorAll<HTMLAnchorElement>('[data-sfl="updates"] a.sfl-update-link')]
      expect(links.length).toBe(2)
      const labels = links.map(a => a.getAttribute('aria-label') ?? a.textContent ?? '')
      expect(new Set(labels).size).toBe(2)
      for (const a of links) {
        expect(a.getAttribute('aria-label')).toContain(a.textContent!)
      }
      d.unmount()
    }
  })
})

describe('P2-12b · unique accessible labels for duplicate <summary> elements (plan guide & receipt estimates)', () => {
  const accessibleName = (el: Element) => (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()

  it.each(['zh', 'en'] as const)('gives unique route-qualified aria-labels to "套餐价格与时段" summaries on manage page (%s)', async lang => {
    setLocale(lang)
    const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p = d.panel()!

    const planSummaries = [...p.querySelectorAll<HTMLElement>('[data-sfl="plan-details"] > summary')]
    expect(planSummaries.length).toBeGreaterThanOrEqual(2)
    const visible = lang === 'zh' ? '套餐价格与时段' : 'Plan pricing and hours'
    const names = planSummaries.map(s => {
      expect(s.textContent).toBe(visible)
      const label = s.getAttribute('aria-label') ?? ''
      expect(label.startsWith(visible), label).toBe(true)
      expect(label.length).toBeGreaterThan(visible.length)
      return label
    })
    expect(new Set(names).size).toBe(planSummaries.length)
    expect(names.some(n => n.includes('OpenCode Go'))).toBe(true)
    expect(names.some(n => n.includes('Ollama Cloud'))).toBe(true)

    // No duplicate <summary> accessible names across the entire manage page
    const allSummaries = [...p.querySelectorAll('summary')].map(accessibleName)
    expect(new Set(allSummaries).size).toBe(allSummaries.length)

    // Expanding all plan-details leaves zero duplicate link accessible names either
    for (const det of p.querySelectorAll<HTMLDetailsElement>('[data-sfl="plan-details"]')) {
      await act(async () => { det.open = true; det.dispatchEvent(new Event('toggle')); await tick() })
    }
    const planLinks = [...p.querySelectorAll<HTMLAnchorElement>('[data-sfl="plan-details"] a[href]')].map(accessibleName)
    expect(planLinks.length).toBeGreaterThanOrEqual(4)
    expect(new Set(planLinks).size).toBe(planLinks.length)
  })

  it.each(['zh', 'en'] as const)('gives unique account+time aria-labels to duplicate receipt estimate/unpriced summaries (%s), including same-second collisions', async lang => {
    setLocale(lang)
    const base = busyNarrowView()
    const sameTs = T0 - 120_000
    const sameSecondReceipts = [
      ...base.receipts,
      {
        route: 'go', endpointId: 'go-a1', label: '主号', provider: 'opencode-go',
        model: 'unlisted-private-model', state: 'ok',
        at: sameTs, sentAt: sameTs, endedAt: sameTs + 5_000, input: 10_000, output: 200,
      },
      {
        route: 'go', endpointId: 'go-a1', label: '主号', provider: 'opencode-go',
        model: 'unlisted-private-model', state: 'ok',
        at: sameTs, sentAt: sameTs, endedAt: sameTs + 6_000, input: 10_000, output: 200,
      },
    ] as LiveViewExt['receipts']
    const d = await mountDock(container, { ...base, receipts: sameSecondReceipts }, { update: async () => ({}) })
    await click(d.trigger())
    const p = d.panel()!

    const receiptSummaries = [...p.querySelectorAll<HTMLElement>('[data-sfl="receipt-unpriced"] > summary, [data-sfl="receipt-estimate"] > summary')]
    expect(receiptSummaries.length).toBe(4)
    const visible = lang === 'zh' ? '套餐额度未估算' : 'No estimate'
    const names = receiptSummaries.map(s => {
      expect(s.textContent).toBe(visible)
      const label = s.getAttribute('aria-label') ?? ''
      expect(label.startsWith(visible), label).toBe(true)
      expect(label).toContain('OpenCode Go')
      expect(label).toContain('主号')
      expect(label).not.toContain('unlisted-private-model')
      return label
    })
    expect(new Set(names).size).toBe(receiptSummaries.length)

    // No duplicate <summary> accessible names across the entire home page
    const allSummaries = [...p.querySelectorAll('summary')].map(accessibleName)
    expect(new Set(allSummaries).size).toBe(allSummaries.length)
  })
})

describe('Rework 1 · zooming across 150%-400% (footScroll transitions) preserves focus inside panel-foot', () => {
  it.each([
    ['endpoints button', '[data-sfl="endpoints"]'],
    ['official balance switch', '[data-sfl="panel-foot"] [role="switch"]'],
  ])('keeps focus on %s across 150% -> 200% -> 300% -> 400% -> 200% -> 150%', async (_name, selector) => {
    setViewport(1280, 1024)
    const vv = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 1280, height: 1024 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })
    const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
    let trigY = 988
    vi.spyOn(d.trigger(), 'getBoundingClientRect').mockImplementation(() => new DOMRect(1000, trigY, 32, 28))
    await click(d.trigger())
    await act(async () => { await tick() })

    const p = d.panel()!
    const focusEl = p.querySelector<HTMLElement>(selector)!
    act(() => { focusEl.focus() })
    expect(document.activeElement).toBe(focusEl)

    const zoomSteps: Array<[number, boolean]> = [
      [1.5, false],
      [2, false],
      [3, true],
      [4, true],
      [2, false],
      [1.5, false],
    ]
    for (const [z, expectScroll] of zoomSteps) {
      const w = Math.round(1280 / z), h = Math.round(1024 / z)
      trigY = h - 36
      vv.width = w; vv.height = h
      setViewport(w, h)
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
        await new Promise(r => setTimeout(r, 40))
      })
      expect(p.getAttribute('data-sfl-foot-scroll'), `${z * 100}%`).toBe(String(expectScroll))
      const liveTarget = p.querySelector<HTMLElement>(selector)!
      expect(document.activeElement, `focus lost at ${z * 100}%`).toBe(liveTarget)
      expect(document.activeElement).not.toBe(p)
    }
  })
})

describe('Rework 2 · manage page puts fault status ahead of Shared across chats prefix while keeping non-fault prefix first', () => {
  it.each([
    ['HTTP 401 INVALID_CREDENTIAL', 'INVALID_CREDENTIAL', 'Invalid key', '密钥无效'],
    ['HTTP_403', 'HTTP_403', 'Access denied', '没权限'],
    ['MODEL_NOT_FOUND', 'MODEL_NOT_FOUND', 'Model not found', '找不到模型'],
    ['PAYMENT_REQUIRED', 'PAYMENT_REQUIRED', 'Insufficient balance', '余额不足'],
  ] as const)('places %s ahead of Shared across chats on manage page (zh & en)', async (epReason, meterReason, enWord, zhWord) => {
    const base = busyNarrowView()
    const faultView = {
      ...base,
      endpoints: statusesOf(base.endpointPlan, { 'go-c1': { state: 'cooldown', checkState: 'fail', reason: epReason } }),
      accounts: base.accounts.map(a => a.group === 'go-c'
        ? { ...a, usable: false, meter: { eligible: false, checkedAt: T0 - 5_000, reason: meterReason } }
        : a),
    }
    for (const lang of ['en', 'zh'] as const) {
      setLocale(lang)
      const d = await mountDock(container, faultView, { update: async () => ({}) })
      await click(d.trigger())
      await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
      const statusEl = d.panel()!.querySelector<HTMLElement>('[data-sfl="status"]')!
      const text = statusEl.textContent ?? ''
      const word = lang === 'en' ? enWord : zhWord
      const suffix = lang === 'en' ? ' · Shared across chats' : ' · 所有会话共用'
      expect(text.startsWith(`${word} · ${LONG_EN}`), text).toBe(true)
      expect(text.endsWith(suffix), text).toBe(true)
      d.unmount()
    }
  })

  it('also puts bad-tone fault (no usage readings yet) ahead of Shared across chats, while keeping healthy mute status prefixed', async () => {
    const base = makeView()
    const badOnly = makeView({
      endpoints: statusesOf(base.endpointPlan, {
        'go-1': { state: 'cooldown', checkState: 'fail', reason: 'PAYMENT_REQUIRED' },
        'ollama-1': { state: 'cooldown', checkState: 'fail', reason: 'HTTP_403' },
      }),
      meters: {
        go: { eligible: false, checkedAt: 0, reason: 'PAYMENT_REQUIRED' },
        ollama: { eligible: false, checkedAt: 0, reason: 'HTTP_403' },
      },
    })
    setLocale('en')
    const dBad = await mountDock(container, badOnly)
    await click(dBad.trigger())
    await click(dBad.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const statusEl = dBad.panel()!.querySelector('[data-sfl="status"]')!
    const badText = statusEl.textContent ?? ''
    expect(statusEl.getAttribute('data-tone')).toBe('bad')
    expect(badText.startsWith('Insufficient balance · Go'), badText).toBe(true)
    expect(badText.endsWith(' · Shared across chats'), badText).toBe(true)
    dBad.unmount()

    const dHealthy = await mountDock(container, makeView())
    await click(dHealthy.trigger())
    await click(dHealthy.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const okText = dHealthy.panel()!.querySelector('[data-sfl="status"]')?.textContent ?? ''
    expect(okText.startsWith('Shared across chats · Usage refreshed'), okText).toBe(true)
    dHealthy.unmount()
  })
})

describe('Rework 3 · update-failed page distinguishes both release page links with WCAG 2.5.3 aria-labels', () => {
  const accessibleName = (el: Element) => (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim()

  it.each(['zh', 'en'] as const)('gives unique aria-labels to update-by-hand and update-recovery release links in %s (with and without recovery backup)', async lang => {
    setLocale(lang)
    const visible = lang === 'zh' ? '发布页' : 'release page'

    for (const recovery of [undefined, { version: '0.9.16', folder: 'r1' }] as const) {
      const view = busyNarrowView({
        updates: { mode: 'notify', available: '0.9.18', notice: 'failed', ...recovery ? { recovery } : {} },
      })
      const d = await mountDock(container, view, { update: async () => ({}) })
      await click(d.trigger())
      const p = d.panel()!
      const handLink = p.querySelector<HTMLAnchorElement>('[data-sfl="update-by-hand"] a')!
      const recLink = p.querySelector<HTMLAnchorElement>('[data-sfl="update-recovery"] a')!
      expect(handLink.textContent).toBe(visible)
      expect(recLink.textContent).toBe(visible)

      const handLabel = accessibleName(handLink)
      const recLabel = accessibleName(recLink)
      expect(handLabel.startsWith(visible), handLabel).toBe(true)
      expect(recLabel.startsWith(visible), recLabel).toBe(true)
      expect(handLabel).toContain('0.9.18')
      expect(handLabel).not.toBe(recLabel)
      if (recovery) expect(recLabel).toContain('0.9.16')
      else expect(recLabel).toContain(lang === 'zh' ? '全部版本' : 'all releases')

      // All links inside updates section have unique accessible names
      const allUpdateLinks = [...p.querySelectorAll('[data-sfl="updates"] a')].map(accessibleName)
      expect(new Set(allUpdateLinks).size).toBe(allUpdateLinks.length)
      d.unmount()
    }
  })
})

describe('Track 3 (0.9.18) · restoring panel-foot focus at 300%/400% scrolls target into view without disturbing non-footer focus', () => {
  function spyScrollIntoView() {
    const calls: Array<{ el: Element; arg: unknown }> = []
    const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value(this: Element, arg?: unknown) { calls.push({ el: this, arg }) },
    })
    return {
      calls,
      clear: () => { calls.length = 0 },
      restore: () => {
        if (orig) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', orig)
        else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
      },
    }
  }

  async function mountZoomable() {
    setViewport(1280, 1024)
    const vv = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, width: 1280, height: 1024 })
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv })
    const d = await mountDock(container, busyNarrowView(), { update: async () => ({}) })
    let trigY = 988
    vi.spyOn(d.trigger(), 'getBoundingClientRect').mockImplementation(() => new DOMRect(1000, trigY, 32, 28))
    await click(d.trigger())
    await act(async () => { await tick() })
    const zoomTo = async (z: number) => {
      const w = Math.round(1280 / z), h = Math.round(1024 / z)
      trigY = h - 36
      vv.width = w; vv.height = h
      setViewport(w, h)
      await act(async () => {
        window.dispatchEvent(new Event('resize'))
        await new Promise(r => setTimeout(r, 40))
      })
    }
    return { d, p: d.panel()!, zoomTo }
  }

  it.each([
    ['endpoints button', '[data-sfl="endpoints"]'],
    ['official balance switch', '[data-sfl="panel-foot"] [role="switch"]'],
  ])('scrolls restored %s into view when entering 300%, shrinking to 400%, and skips scroll when returning to 200%', async (_name, selector) => {
    const spy = spyScrollIntoView()
    try {
      const { p, zoomTo } = await mountZoomable()
      const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
      const initial = p.querySelector<HTMLElement>(selector)!
      act(() => { initial.focus() })
      expect(document.activeElement).toBe(initial)
      spy.clear()

      // 200%: still fixed footer -> no scrollIntoView
      await zoomTo(2)
      expect(p.getAttribute('data-sfl-foot-scroll')).toBe('false')
      expect(document.activeElement).toBe(p.querySelector(selector))
      expect(spy.calls).toHaveLength(0)

      // 300%: transitions to footScroll=true -> restores focus and calls scrollIntoView({ block: 'nearest', inline: 'nearest' })
      await zoomTo(3)
      const at300 = p.querySelector<HTMLElement>(selector)!
      expect(p.getAttribute('data-sfl-foot-scroll')).toBe('true')
      expect(body.contains(at300)).toBe(true)
      expect(document.activeElement).toBe(at300)
      expect(spy.calls).toEqual([{ el: at300, arg: { block: 'nearest', inline: 'nearest' } }])

      // 400%: stays footScroll=true while panel shrinks -> keeps focused footer control scrolled into view
      spy.clear()
      await zoomTo(4)
      const at400 = p.querySelector<HTMLElement>(selector)!
      expect(p.getAttribute('data-sfl-foot-scroll')).toBe('true')
      expect(body.contains(at400)).toBe(true)
      expect(document.activeElement).toBe(at400)
      expect(spy.calls).toEqual([{ el: at400, arg: { block: 'nearest', inline: 'nearest' } }])

      // Back to 200%: transitions to footScroll=false (fixed footer) -> restores focus without scrollIntoView
      spy.clear()
      await zoomTo(2)
      const back200 = p.querySelector<HTMLElement>(selector)!
      expect(p.getAttribute('data-sfl-foot-scroll')).toBe('false')
      expect(body.contains(back200)).toBe(false)
      expect(document.activeElement).toBe(back200)
      expect(spy.calls).toHaveLength(0)
    } finally {
      spy.restore()
    }
  })

  it.each([
    ['endpoints button', '[data-sfl="endpoints"]'],
    ['official balance switch', '[data-sfl="panel-foot"] [role="switch"]'],
  ])('scrolls restored %s into view on direct 100% -> 400% zoom', async (_name, selector) => {
    const spy = spyScrollIntoView()
    try {
      const { p, zoomTo } = await mountZoomable()
      const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
      const initial = p.querySelector<HTMLElement>(selector)!
      act(() => { initial.focus() })
      spy.clear()

      await zoomTo(4)
      const target = p.querySelector<HTMLElement>(selector)!
      expect(p.getAttribute('data-sfl-foot-scroll')).toBe('true')
      expect(body.contains(target)).toBe(true)
      expect(document.activeElement).toBe(target)
      expect(spy.calls).toEqual([{ el: target, arg: { block: 'nearest', inline: 'nearest' } }])
    } finally {
      spy.restore()
    }
  })

  it.each([
    ['panel body route button', () => document.querySelector<HTMLElement>('[data-sfl="panel"] button[data-sfl-route]')!],
    ['panel body account button', () => document.querySelector<HTMLElement>('[data-sfl="panel"] [data-sfl="adjust-account"]')!],
    ['panel header refresh button', () => document.querySelector<HTMLElement>('[data-sfl="panel"] [data-sfl="refresh"]')!],
    ['external composer textarea outside panel', () => {
      const ta = document.createElement('textarea')
      ta.id = 'outside-composer'
      document.body.append(ta)
      return ta
    }],
  ])('never steals focus or scrolls .sfl-body when focus is on %s during 100% -> 300% -> 400% -> 200%', async (_name, getEl) => {
    const spy = spyScrollIntoView()
    try {
      const { p, zoomTo } = await mountZoomable()
      const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
      const focusEl = getEl()
      act(() => { focusEl.focus() })
      expect(document.activeElement).toBe(focusEl)
      body.scrollTop = 0
      spy.clear()

      for (const [z, expectScroll] of [[3, 'true'], [4, 'true'], [2, 'false']] as const) {
        await zoomTo(z)
        expect(p.getAttribute('data-sfl-foot-scroll')).toBe(expectScroll)
        expect(document.activeElement, `focus stolen at ${z * 100}%`).toBe(focusEl)
        expect(spy.calls, `unexpected scrollIntoView at ${z * 100}%`).toHaveLength(0)
        expect(body.scrollTop, `unexpected .sfl-body scroll at ${z * 100}%`).toBe(0)
      }
    } finally {
      spy.restore()
    }
  })

  it('clears subpixel bottom overhang inside .sfl-body after scrollIntoView so target fits strictly within body bounds', async () => {
    const spy = spyScrollIntoView()
    try {
      const { p, zoomTo } = await mountZoomable()
      const body = p.querySelector<HTMLElement>('[data-sfl="body"]')!
      vi.spyOn(body, 'getBoundingClientRect').mockReturnValue(new DOMRect(8, 76, 411, 218))
      const origGetRect = HTMLElement.prototype.getBoundingClientRect
      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this.dataset?.sfl === 'endpoints') return new DOMRect(200, 266.33 - body.scrollTop, 110, 28)
        return origGetRect.call(this)
      })
      try {
        const initial = p.querySelector<HTMLElement>('[data-sfl="endpoints"]')!
        act(() => { initial.focus() })
        body.scrollTop = 0
        spy.clear()

        await zoomTo(3)
        const target = p.querySelector<HTMLElement>('[data-sfl="endpoints"]')!
        expect(document.activeElement).toBe(target)
        expect(spy.calls).toEqual([{ el: target, arg: { block: 'nearest', inline: 'nearest' } }])
        expect(body.scrollTop).toBe(5)
        const rect = target.getBoundingClientRect(), bodyRect = body.getBoundingClientRect()
        expect(rect.top).toBeGreaterThanOrEqual(bodyRect.top)
        expect(rect.bottom).toBeLessThanOrEqual(bodyRect.bottom)
      } finally {
        rectSpy.mockRestore()
      }
    } finally {
      spy.restore()
    }
  })

  it('degrades gracefully when scrollIntoView is unavailable', async () => {
    const orig = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, writable: true, value: undefined })
    try {
      const { p, zoomTo } = await mountZoomable()
      const initial = p.querySelector<HTMLElement>('[data-sfl="endpoints"]')!
      act(() => { initial.focus() })
      await zoomTo(3)
      expect(document.activeElement).toBe(p.querySelector('[data-sfl="endpoints"]'))
      await zoomTo(4)
      expect(document.activeElement).toBe(p.querySelector('[data-sfl="endpoints"]'))
    } finally {
      if (orig) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', orig)
      else delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })
})
