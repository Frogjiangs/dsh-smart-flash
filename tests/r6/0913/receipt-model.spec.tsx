// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import * as catalog from '../../../subscription/accounts.ts'
import { noteReceiptModel, noteReceiptResult } from '../../../subscription/receipt-binding.ts'
import { ReceiptList, receiptSets, SentFacts } from '../../../subscription/client-receipts.tsx'
import { sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { T0, makeView } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

afterEach(() => { vi.restoreAllMocks(); resetLocaleForTests() })

function receipt(model: string, over: Partial<LiveReceiptExt> = {}) {
  const row: LiveReceiptExt = { route: 'go', endpointId: 'go-2', provider: 'opencode-go-2', label: 'Home',
    at: T0, sentAt: T0, state: 'ok', input: 8, output: 4, ...over }
  noteReceiptModel(row, model)
  return row
}

const installed = 'listed-on-this-host'
function provide() {
  return vi.spyOn(catalog, 'builtinCatalogOf').mockImplementation(provider => provider === 'opencode-go'
    ? [{ id: installed, name: 'Private display alias' }] : undefined)
}

function text(rows: LiveReceiptExt[], model: string) {
  const view = served(makeView({ receipts: rows }), T0)
  Object.assign(view.projection.lastReceipt!, { model, admittedAt: T0 })
  const facts = sessionFacts(view), root = document.createElement('div')
  root.innerHTML = renderToStaticMarkup(<><SentFacts view={view} facts={facts} waiting={false} told={undefined}/>
    <ReceiptList view={view} facts={facts} sets={receiptSets(view)} jump={{current:null}}
      position={{top:0,details:[],filter:'all',more:false}}/></>)
  return { last: root.querySelector('[data-sfl="last-used"]')?.textContent,
    model: root.querySelector('[data-sfl="receipt-model"]')?.textContent, html: root.innerHTML }
}

it.each(['zh','en'] as const)('retains the exact public model sent, independently of the current menu (%s)', locale => {
  setLocale(locale)
  const catalogRead = provide()
  const sent = receipt(installed)
  expect(sent.model).toBe(installed)
  catalogRead.mockReturnValue(undefined)
  const result = text([sent], installed)
  expect(result.last).toContain(installed)
  expect(result.model).toContain(installed)
  expect(result.html).not.toContain('Private display alias')
  expect(text([sent], 'changed-offer').last).not.toContain(installed)
  expect(text([sent, { ...sent }], installed).last).not.toContain(installed)
})

it.each(['private-internal-name', 'lab/' + installed, installed.toUpperCase()])('does not accept a typed ID or a near match (%s)', name => {
  provide()
  const row = receipt(name)
  expect(row).not.toHaveProperty('model')
  expect(text([row], name).html).not.toContain(name)
})

it('does not apply another route’s installed catalog, or keep the name of an unsent request', () => {
  provide()
  expect(receipt(installed, { route: 'custom-team', guideId: '' })).not.toHaveProperty('model')
  expect(receipt(installed, { route: 'ollama' })).not.toHaveProperty('model')
  const row = receipt(installed)
  noteReceiptResult(row, { state: 'unsent' }, { admitted: true, paid: false, main: true, gateway: false })
  expect(row).not.toHaveProperty('model')
  expect(row).not.toHaveProperty('builtinModel')
})
