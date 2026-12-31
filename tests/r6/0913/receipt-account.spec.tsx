// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { pickedNote } from '../../../subscription/client-home.tsx'
import { FactName, activitySpeech } from '../../../subscription/client-receipts.tsx'
import { pickName, sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { defaultPlan, makeView, statusesOf, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

afterEach(resetLocaleForTests)

const route = 'cmd-a'
const first: LiveReceiptExt = {
  route, endpointId: 'cmd-a-1', provider: 'cmd-a', label: 'Primary', guideId: 'command-code',
  at: T0 - 15, sentAt: T0 - 15, endedAt: T0 - 10, state: 'ok', input: 10, output: 2,
}
const second = { ...first, endpointId: 'cmd-a-2', provider: 'cmd-b', label: 'Backup' }

function render(rows: LiveReceiptExt[], removed = false, guideId = 'command-code') {
  const plan = defaultPlan()
  for (const row of removed ? [second] : [first, second]) {
    const group = row.endpointId + '-group'
    plan.groups.push({ id: group, route, label: row.label, limit: 1 })
    plan.endpoints.push({ group, id: row.endpointId, route, label: row.label, limit: 1, enabled: true, providerRef: row.provider })
  }
  const view = served(makeView({ pick: route, picked: { by: 'user', at: T0 },
    endpointPlan: plan, endpoints: statusesOf(plan), receipts: rows }), T0)
  const name = removed ? 'Backup' : 'Primary'
  view.channels.push({ id: route, name, shortName: name, guideId, billing: 'subscription', quota: 'command-code',
    enabled: true, limit: 2, limitSource: 'default', defaultProvider: removed ? 'cmd-b' : 'cmd-a' })
  const last = sessionFacts(view).lastUsed!
  const element = document.createElement('div')
  element.innerHTML = renderToStaticMarkup(<FactName view={view} fact={last}/>)
  return { last, name: element.textContent, speech: activitySpeech(view, undefined, last, 'idle').at(-1),
    selection: pickedNote(view), menu: pickName(route, view) }
}

it.each(['zh', 'en'] as const)('distinguishes the selected route and the responding account in %s', locale => {
  setLocale(locale)
  const live = render([second])
  expect(live.menu).toBe('Command Code')
  expect(live.selection).toContain('Command Code')
  expect(live.selection).not.toContain('Primary')
  expect(live.name).toBe('Command Code · Backup')
  expect(live.speech).toContain(live.name)
  const history = render([{ ...first, endpointRemoved: true }], true)
  expect(history.selection).toBe(live.selection)
  expect(history.name).toBe(locale === 'zh' ? 'Command Code · Primary（已移除）' : 'Command Code · Primary (Removed)')
  expect(history.speech).toContain(history.name)
  expect(history.speech).not.toContain('Backup')
})

it('does not apply a new catalog match or the current nickname to an older unknown address', () => {
  setLocale('en')
  const result = render([{ ...first, guideId: '' }], true, 'command-code')
  expect(result.name).toBe('Primary')
  expect(result.speech).toBe('Last used Primary')
})

it('does not infer a historical account from two indistinguishable receipts', () => {
  const result = render([second, { ...second, label: 'Earlier', endpointRemoved: true }])
  expect(result.last.label).toBeUndefined()
  expect(result.last.endpointRemoved).toBeUndefined()
  expect(result.speech).not.toMatch(/Primary|Backup|Earlier/)
})

it('does not borrow the current account name when a built-in route has ambiguous receipts', () => {
  const row = { ...first, route: 'go', endpointId: 'go-1', provider: 'opencode-go', guideId: undefined }
  const view = served(makeView({ receipts: [row, { ...row, label: 'Uncertain' }] }), T0)
  expect(sessionFacts(view).lastUsed?.label).toBeUndefined()
  const lacking = { ...view, receipts: [] }
  expect(sessionFacts(lacking).lastUsed?.label).toBeUndefined()
  expect(activitySpeech(lacking, undefined, sessionFacts(lacking).lastUsed, 'idle').at(-1)).not.toContain('Go 主接入')
})
