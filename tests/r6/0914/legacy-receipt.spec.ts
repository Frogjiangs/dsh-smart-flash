// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { activitySpeech } from '../../../subscription/client-receipts.tsx'
import { sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { makeView, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

afterEach(resetLocaleForTests)

const row: LiveReceiptExt = {
  at: T0 - 10, route: 'legacy-custom', provider: 'legacy-custom', endpointId: 'row-1',
  label: 'Shared label', state: 'ok', input: 120, output: 23, cacheRead: 10,
}

function display(rows: LiveReceiptExt[]) {
  const view = served(makeView({ receipts: rows }), T0)
  view.channels.push({ id: row.route, name: 'Different today', shortName: 'Current menu',
    billing: 'subscription', quota: 'command-code', enabled: true, limit: 1,
    limitSource: 'default', defaultProvider: row.provider })
  const last = sessionFacts(view).lastUsed!
  return { last, text: activitySpeech(view, undefined, last, 'idle').at(-1) }
}

it.each(['en', 'zh'] as const)('keeps a shared historical label but never borrows private details in %s', locale => {
  setLocale(locale)
  const { text, last } = display([row, { ...row, at: T0 - 11, currentLabel: 'Later', cacheRead: 70, endpointRemoved: true }])
  expect(last.label).toBe('Shared label')
  expect(text).toContain('Shared label')
  expect(text).not.toMatch(/Different today|Current menu|Later|Removed|已移除/)
  for (const field of ['currentLabel', 'cacheRead', 'endpointRemoved', 'builtinModel', 'bindingChanged', 'refusal'])
    expect(last).not.toHaveProperty(field)
})

it('does not pick one of two custom account names, even when the newest time coincides with dispatch', () => {
  const { last, text } = display([row, { ...row, at: T0 - 11, label: 'Different before' }])
  expect(last.label).toBeUndefined()
  expect(text).not.toMatch(/Different|Current menu|Shared label/)
})
