// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { SubscriptionDispatch, SubscriptionReceipt } from '../../../subscription/bridge-port.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { asLiveView, sessionFacts, type LiveReceiptExt, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { ReceiptList, receiptSets, SentFacts } from '../../../subscription/client-receipts.tsx'
import { MIN, world } from '../service/seat-decision-rig.ts'
import { cleanups, click, makeView, mountDock, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const last = '[data-sfl="last-used"]'
const hint = `${last} .sfl-fact-hint`
const rows = '[data-sfl="receipt-row"]'
const chat = 'handover-chat'
const first = {
  route: 'go', endpointId: 'go-1', provider: 'opencode-go', label: 'Fixture first account',
  model: 'deepseek-v4.1-flash-1214',
  at: T0, sentAt: T0, endedAt: T0, localSequence: 1, state: 'refused', refusal: 'request',
} satisfies LiveReceiptExt
const second = {
  route: 'ollama', endpointId: 'ollama-1', provider: 'ollama-cloud', label: 'Ollama Cloud',
  model: 'deepseek-v4.1-flash:1214',
  at: T0, sentAt: T0, endedAt: T0, localSequence: 2, state: 'refused', refusal: 'rate',
} satisfies LiveReceiptExt
const seen = {
  route: second.route, endpointId: second.endpointId, provider: second.provider,
  model: second.model, admittedAt: T0, state: 'refused',
} satisfies SubscriptionReceipt
const marked = { ...second, earlierRejection: true } satisfies LiveReceiptExt
const copy = {
  zh: {
    earlier: '先前有服务商拒绝了这条请求。', rate: '限流中', upstream: '线路故障', last: '上次对话请求',
    retrying: '正在换一条线路重试', answering: '正在答', queued: '正在排队', noResend: '不用重发',
    reply: '上次回答', cancelled: '已取消', title: '标题、摘要等',
  },
  en: {
    earlier: 'An earlier provider rejected this request.', rate: 'Rate limited', upstream: 'Route error', last: 'Last chat request',
    retrying: 'Retrying on another route', answering: 'Answering', queued: 'Queued', noResend: 'No need to resend',
    reply: 'Last reply', cancelled: 'Canceled', title: 'Titles, summaries and more',
  },
} as const
const resend = /请(?:稍后|到时|现在)再发|try again|please resend|resend now/i
const duplicatePayment = /重复(?:付费|扣费)|再次(?:付费|扣费)|double[- ]charg|charged? (?:again|twice)|pay (?:again|twice)/i

afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose()
  document.body.replaceChildren()
  resetLocaleForTests()
})

function render(view: LiveViewExt): HTMLElement {
  const facts = sessionFacts(view)
  const body = document.createElement('div')
  body.innerHTML = renderToStaticMarkup(<>
    <SentFacts view={view} facts={facts} waiting={!view.projection.active && !!view.projection.waiting} told={undefined}/>
    <ReceiptList view={view} facts={facts} sets={receiptSets(view)} jump={{ current: null }}
      position={{ top: 0, details: [], filter: 'all', more: false }}/>
  </>)
  return body
}

function viewOf(receipts: LiveReceiptExt[], projection: LiveViewExt['projection'] = { lastReceipt: seen }): LiveViewExt {
  return served(makeView({ receipts, projection, revision: 17 }), T0)
}

function textOf(panel: ParentNode, selector: string): string {
  return panel.querySelector(selector)?.textContent ?? ''
}

describe.each(['zh', 'en'] as const)('same-request handover panel (%s)', locale => {
  const words = copy[locale]

  function expectFailure(panel: ParentNode, reason: string) {
    const note = textOf(panel, hint)
    expect(textOf(panel, last)).toContain(words.last)
    expect(textOf(panel, last)).toContain('Ollama')
    expect(note).toContain(words.earlier)
    expect(note).toContain(reason)
    expect(panel.querySelector(hint)?.closest('[hidden], [aria-hidden="true"]')).toBeNull()
    expect(textOf(panel, last)).not.toMatch(/OpenCode Go|Fixture first account|opencode-go/i)
    expect(note).not.toMatch(duplicatePayment)
    if (locale === 'en') expect(note).not.toMatch(/\p{Script=Han}/u)
  }

  it.each([
    { initial: 400, terminal: 429, reason: 'rate' },
    { initial: 413, terminal: 500, reason: 'upstream' },
  ] as const)('shows both reasons for $initial → $terminal on the last chat request', async ({ initial, terminal, reason }) => {
    setLocale(locale)
    const w = await world({ lines: { go: 1, go2: 1, ol: 1, pay: 1 } })
    try {
      await w.settle(chat, 'go')
      w.zero()
      const request = await w.say(chat)
      await w.last(chat).drop({ code: 'HTTP_ERROR', status: initial, message: 'fixture first-provider body' })
      const retry = render(asLiveView(await w.panel(chat)))
      expect(textOf(retry, hint)).toContain(words.retrying)
      expect(textOf(retry, hint)).toContain(words.noResend)
      expect(textOf(retry, hint)).not.toMatch(resend)
      expect(textOf(retry, hint)).not.toContain(words.earlier)

      await w.last(chat).drop({
        code: 'HTTP_ERROR', status: terminal, message: 'fixture latest-provider body', providerRetryAfterMs: 10 * MIN,
      })
      expect([request.end, request.said]).toEqual(['error', ''])
      expect(w.posts.map(({ line, paid }) => [line, paid])).toEqual([['go', false], ['ol', false]])
      const view = asLiveView(await w.panel(chat))
      const [initialReceipt, terminalReceipt] = view.receipts.slice(-2)
      expect(initialReceipt).toMatchObject({ route: 'go', refusal: 'request' })
      expect(terminalReceipt).toMatchObject({ route: 'ollama', refusal: reason, earlierRejection: true })
      expect(typeof terminalReceipt?.sentAt).toBe('number')
      expect(initialReceipt?.sentAt).toBe(terminalReceipt?.sentAt)
      const panel = render(view)
      expectFailure(panel, words[reason])
      expect(textOf(panel, hint)).not.toMatch(/fixture .*provider body/)
      expect(Array.from(panel.querySelectorAll(rows)).every(row => !row.textContent?.includes(words.earlier))).toBe(true)

      await w.aux(chat)
      expect(w.last(chat).purpose).toBe('session-title')
      await w.last(chat).ok()
      const afterTitle = render(asLiveView(await w.panel(chat)))
      expectFailure(afterTitle, words[reason])
      expect(textOf(afterTitle, `${rows}[data-sfl-aux="true"]`)).toContain(words.title)
      expect(w.paid(chat)).toBe(0)
    } finally {
      await w.close()
    }
  })

  it.each(['success', 'cancel'] as const)('does not leave a handover hint after retry %s', async ending => {
    setLocale(locale)
    const w = await world({ lines: { go: 1, ol: 1, pay: 1 } })
    try {
      await w.settle(chat, 'go')
      w.zero()
      const request = await w.say(chat)
      await w.last(chat).refuse(400)
      expect(w.posts.map(({ line, paid }) => [line, paid])).toEqual([['go', false], ['ol', false]])
      if (ending === 'success') await w.last(chat).ok()
      else await request.stop()
      expect(request.end).toBe(ending === 'success' ? 'stop' : 'aborted')
      const view = asLiveView(await w.panel(chat))
      const panel = render(view)
      expect(textOf(panel, last)).toContain(ending === 'success' ? words.reply : words.cancelled)
      expect(textOf(panel, last)).not.toContain(words.earlier)
      expect(view.receipts.some(row => row.earlierRejection)).toBe(false)
    } finally {
      await w.close()
    }
  })

  it('does not borrow a marker from a separate request at the same time or from an auxiliary session', () => {
    setLocale(locale)
    const auxiliary = { ...marked, auxiliary: true, localSequence: 3 } satisfies LiveReceiptExt
    const otherMain = { ...marked, provider: 'other-ollama-account', localSequence: 4 } satisfies LiveReceiptExt
    const auxiliaryProjection = { lastReceipt: seen }
    const panel = render(viewOf([first, second, auxiliary, otherMain], { lastReceipt: seen, auxiliary: auxiliaryProjection }))
    expect(textOf(panel, last)).toContain(words.last)
    expect(textOf(panel, last)).not.toContain(words.earlier)
    expect(textOf(panel, `${rows}[data-sfl-aux="true"]`)).toContain(words.title)
    const auxiliaryOnly = render(viewOf([auxiliary], { auxiliary: auxiliaryProjection }))
    expect(auxiliaryOnly.querySelector(last)).toBeNull()
    expect(auxiliaryOnly.textContent).not.toContain(words.earlier)
    expectFailure(render(viewOf([first, marked, auxiliary], { lastReceipt: seen, auxiliary: auxiliaryProjection })), words.rate)
  })

  it('does not use a marker when two same-time main receipts fit the host projection', () => {
    setLocale(locale)
    const other = { ...second, localSequence: 3 } satisfies LiveReceiptExt
    const panel = render(viewOf([first, marked, other]))
    expect(textOf(panel, last)).toContain(words.last)
    expect(textOf(panel, last)).not.toContain(words.earlier)
  })

  it('waits for the next chat request without carrying over the old handover explanation', () => {
    setLocale(locale)
    const active = {
      route: first.route, endpointId: first.endpointId, provider: first.provider, model: first.model, admittedAt: T0 + 1,
    } satisfies SubscriptionDispatch
    const pending = {
      route: active.route, endpointId: active.endpointId, provider: active.provider, model: active.model, label: first.label,
      at: active.admittedAt, sentAt: active.admittedAt, state: 'pending', localSequence: 3,
    } satisfies LiveReceiptExt
    const running = render(viewOf([first, marked, pending], { lastReceipt: seen, lastDispatch: active, active }))
    const queued = render(viewOf([first, marked], { lastReceipt: seen, waiting: { reason: 'capacity', since: T0 + 1 } }))
    for (const [panel, state] of [[running, words.answering], [queued, words.queued]] as const) {
      const advice = textOf(panel, hint)
      expect(advice).toContain(state)
      expect(advice).toContain(words.noResend)
      expect(advice).not.toContain(words.earlier)
      expect(advice).not.toMatch(resend)
      expect(advice).not.toMatch(duplicatePayment)
    }
  })

  it('recovers the explanation from a Dock refresh at the same view revision', async () => {
    setLocale(locale)
    const legacyView = viewOf([first, second])
    const currentView = viewOf([first, marked])
    const dock = await mountDock(document.body, legacyView)
    await click(dock.trigger())
    expect(textOf(dock.panel()!, last)).toContain(words.last)
    expect(textOf(dock.panel()!, last)).not.toContain(words.earlier)
    dock.setView(currentView)
    await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!)
    expect(dock.sent.at(-1)).toEqual({ kind: 'refresh' })
    expectFailure(dock.panel()!, words.rate)
  })
})
