// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { asLiveView, sessionFacts, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { ReceiptList, receiptSets, SentFacts } from '../../../subscription/client-receipts.tsx'
import { world } from '../service/seat-decision-rig.ts'
import { makeView, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const last = '[data-sfl="last-used"]'
const copy = {
  zh: { request: '上次对话请求', reply: '上次回答', inactiveRequest: '上次智能订阅请求',
    inactiveReply: '上次智能订阅回复', refused: '被拒绝', title: '标题、摘要等', completed: '已完成' },
  en: { request: 'Last chat request', reply: 'Last reply', inactiveRequest: 'Last Smart Subscription request',
    inactiveReply: 'Last Smart Subscription reply', refused: 'Rejected', title: 'Titles, summaries and more', completed: 'Completed' },
} as const

afterEach(resetLocaleForTests)

function render(view: LiveViewExt, inactive = false) {
  const facts = sessionFacts(view)
  const body = document.createElement('div')
  body.innerHTML = renderToStaticMarkup(<>
    <SentFacts view={view} facts={facts} waiting={false} told={undefined} inactive={inactive}/>
    <ReceiptList view={view} facts={facts} sets={receiptSets(view)} jump={{ current: null }}
      position={{ top: 0, details: [], filter: 'all', more: false }}/>
  </>)
  return body
}

function expectLabel(panel: HTMLElement, text: string) {
  const label = panel.querySelector(last + ' .sfl-fact-label')
  expect(label?.textContent).toBe(text)
  expect(label?.closest('[aria-hidden="true"], [hidden]')).toBeNull()
}

it('keeps a completed title separate when the first chat on the selected route is refused', async () => {
  const w = await world({ lines: { go: 1, ol: 1 } })
  const chat = 'first-chat'
  try {
    await w.pick(chat, 'go')
    await w.pick(chat, 'ollama')
    await w.edit(rows => { rows.get('go')!.enabled = false })
    await w.aux(chat)
    expect(w.last(chat)).toMatchObject({ line: 'ol', purpose: 'session-title' })
    await w.last(chat).ok()
    const titleOnly = asLiveView(await w.panel(chat))
    expect(render(titleOnly).querySelector(last)).toBeNull()

    const job = await w.say(chat)
    expect(w.last(chat).line).toBe('ol')
    await w.last(chat).refuse(401)
    expect(job.said).toBe('')
    expect(w.paid(chat)).toBe(0)

    const view = asLiveView(await w.panel(chat))
    for (const lang of ['zh', 'en'] as const) {
      setLocale(lang)
      const panel = render(view), words = copy[lang]
      expectLabel(panel, words.request)
      expect(panel.querySelector(last)?.textContent).toContain(words.refused)
      expect(panel.querySelector(last)?.textContent).not.toContain(words.completed)
      const title = panel.querySelector('[data-sfl="receipt-row"][data-sfl-aux="true"]')
      expect(title?.textContent).toContain(words.title)
      expect(title?.textContent).toContain(words.completed)
    }
  } finally {
    await w.close()
  }
})

it.each(['cancelled', 'unknown', 'ok'] as const)('uses the correct summary label for %s with or without the model selected', state => {
  const view = served(makeView({ projection: { lastReceipt: {
    route: 'ollama', endpointId: 'ollama-1', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214',
    admittedAt: T0, state,
  } } }), T0)
  for (const lang of ['zh', 'en'] as const) {
    setLocale(lang)
    const words = copy[lang]
    expectLabel(render(view), state === 'ok' ? words.reply : words.request)
    expectLabel(render(view, true), state === 'ok' ? words.inactiveReply : words.inactiveRequest)
  }
})
