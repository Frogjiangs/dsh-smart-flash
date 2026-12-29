// @vitest-environment jsdom
/** The same plans as the user meets them: one click from the card to the box that confirms it, one meaning in every place
 * that speaks of MiniMax, and times a person can read. */
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { gt } from '../../../subscription/client-gateway-i18n.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { resetTime } from '../../../subscription/client-live-helpers.ts'
import { activePickIssue, capacityOf, diagnoseRouteMeter, routesOf, type LiveViewExt } from '../../../subscription/client-live.tsx'
import { QuotaProbeCard } from '../../../subscription/client-quota-probe.tsx'
import { formatQuotaProbeResult, PROBE_I18N } from '../../../subscription/probe-format-i18n.mjs'
import { cleanups, click, makeView, mountDock, T0, visibleText } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const MINIMAX = 'minimax-m-plan-cn', LANGS = ['zh', 'en'] as const, HOUR = 3_600_000
let container: HTMLDivElement
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  vi.spyOn(Date, 'now').mockReturnValue(T0)
  setLocale('zh')
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  resetLocaleForTests()
})

/** Go works; two MiniMax accounts, one with two keys, and nobody confirmed them. */
function unconfirmed(): LiveViewExt {
  const base = served(makeView(), T0), status = { kind: 'off', confirm: true }
  const groups = ['a', 'b'].map(g => ({ id: 'mm-' + g, route: MINIMAX, label: 'MiniMax ' + g, limit: 2 }))
  const rows = [['1', 'a'], ['2', 'b'], ['3', 'b']].map(([n, g]) => ({ id: 'mm-key-' + n, group: 'mm-' + g, route: MINIMAX, label: 'Key ' + n, limit: 2, enabled: true, providerRef: 'mm-' + n }))
  return { ...base,
    endpointPlan: { ...base.endpointPlan, groups: [...base.endpointPlan.groups, ...groups], endpoints: [...base.endpointPlan.endpoints, ...rows] },
    endpoints: [...base.endpoints, ...rows.map(r => ({ ...r, inFlight: 0, groupInFlight: 0, groupLimit: 2, state: 'disabled', status }))],
    groups: [...base.groups, ...groups.map(g => ({ ...g, limitSource: 'default', limitMode: 'auto', inFlight: 0 }))],
    channels: [...base.channels, { id: MINIMAX, name: 'MiniMax M Plan CN', shortName: 'MiniMax CN', billing: 'unknown', quota: 'minimax', enabled: true, limit: 2, limitSource: 'default',
      enrollment: 'opt-in', overageWarning: 'paid-credit-packs-auto-deducted', overageConsent: { kind: 'minimax-credit-pack', confirmed: [] } }],
    accounts: [...base.accounts, ...groups.map(g => ({ route: MINIMAX, group: g.id, label: g.label, endpointIds: rows.filter(r => r.group === g.id).map(r => r.id),
      limit: 2, limitSource: 'default', inFlight: 0, usable: false, status }))],
    routeStatus: { ...base.routeStatus, [MINIMAX]: status },
  } as unknown as LiveViewExt
}

describe('An account nobody confirmed', () => {
  it.each(LANGS)('a withdrawal waiting for disk is visible on its own account in %s, with no saved announcement', async lang => {
    setLocale(lang)
    const id = 'mm-key-1'
    const setup = (pending: boolean) => {
      const view = unconfirmed()
      return { ...view, channels: view.channels.map(c => c.id === MINIMAX ? { ...c,
        overageConsent: { ...c.overageConsent!, confirmed: pending ? [] : [id], pending: pending ? [id] : [] },
      } : c) }
    }
    const dock = await mountDock(container, setup(false), { handler: (cmd, cur) => cmd.kind === 'setOverageConsent' ? setup(true) : cur })
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const card = () => dock.panel()!.querySelector<HTMLElement>('[data-sfl-group-edit="mm-a"]')!
    const toggle = () => card().querySelector<HTMLInputElement>('[data-sfl="overage-consent-check"]')!
    expect(toggle().checked).toBe(true)
    await click(toggle())
    expect([toggle().checked, toggle().disabled]).toEqual([false, true])
    expect(card().querySelector('[data-sfl="overage-consent-note"]')?.textContent).toMatch(lang === 'zh' ? /取消确认.*没存上/ : /removed.*retry/i)
    expect([...dock.panel()!.querySelectorAll('[role="status"]')].map(e => e.textContent)).not.toContain(lang === 'zh' ? '已保存' : 'Saved')
    expect(dock.panel()!.querySelector<HTMLInputElement>('[data-sfl-group-edit="mm-b"] [data-sfl="overage-consent-check"]')?.disabled).toBe(false)
  })
  it.each([['mm-a', 1], ['mm-b', 2]] as const)('%s: one click on its card opens the boxes that confirm it', async (group, boxes) => {
    const dock = await mountDock(container, unconfirmed())
    await click(dock.trigger())
    const row = () => dock.panel()!.querySelector<HTMLElement>(`[data-sfl-account="${group}"]`)!
    expect(visibleText(row())).toContain('待确认')
    expect(row().querySelector('.sfl-sr')!.textContent).not.toContain('还没读到用量')
    const go = row().querySelector<HTMLButtonElement>('[data-sfl="confirm-account"]')!
    expect([go.textContent, go.getAttribute('aria-label')]).toEqual(['去确认', `去确认 MiniMax ${group.at(-1)}`])
    await click(go)
    const card = dock.panel()!.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"]`)!
    const found = [...card.querySelectorAll<HTMLInputElement>('[data-sfl="overage-consent-check"]')]
    expect(found).toHaveLength(boxes)
    expect(found.every(box => !box.closest('[hidden]'))).toBe(true)
    // The keyboard is on that card, not on the box: agreeing takes a click of its own.
    expect(card.contains(document.activeElement) && document.activeElement !== found[0]).toBe(true)
    expect(found.some(box => box.checked)).toBe(false)
    await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    expect(row().contains(document.activeElement)).toBe(true)
  })

  it('is never called switched off, whether Auto or its own line is picked', async () => {
    for (const lang of LANGS) {
      setLocale(lang)
      const view = { ...unconfirmed(), pick: MINIMAX } as LiveViewExt
      const diags = Object.fromEntries(routesOf(view).map(r => [r, diagnoseRouteMeter(view, r, T0)]))
      const issue = activePickIssue(view, diags, capacityOf(view), T0)!
      expect(issue.summary).toMatch(lang === 'zh' ? /待确认/ : /not confirmed/)
      expect(issue.summary + issue.next).not.toMatch(/停用|disabled/)
      const dock = await mountDock(container, view)
      await click(dock.trigger())
      const parent = dock.panel()!.querySelector(`[data-sfl="topology"] [data-sfl-parent="${MINIMAX}"]`)!
      expect(parent.textContent).toMatch(lang === 'zh' ? /待确认/ : /Not confirmed/)
      expect(parent.textContent).not.toMatch(/已停用|Disabled/)
      for (const fn of cleanups.splice(0)) act(() => fn())
    }
  })

  it('takes no part in how messages are split', async () => {
    const dock = await mountDock(container, unconfirmed())
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(dock.panel()!.querySelector('[data-sfl="share-policy"]')!.textContent).not.toContain('MiniMax')
  })
})

describe('What is said about MiniMax', () => {
  it('nowhere that it is never used: it is, once the account is confirmed', () => {
    for (const lang of LANGS) {
      const text = PROBE_I18N[lang].paidCreditPack
      expect(text).not.toMatch(/都不会使用它|neither automatic nor manual/)
      expect(text).toMatch(lang === 'zh' ? /积分包.*「管理线路和账号」.*确认，才会用它/ : /credit packs.*only after you confirm.*Manage routes and accounts/)
      expect(PROBE_I18N[lang].tencentPersonalUnmetered).toMatch(lang === 'zh' ? /个人版.*「管理线路和账号」.*确认，才会用它/ : /Personal plan.*only after you confirm.*Manage routes and accounts/)
      // The gateway page, when the only account is not confirmed or used up.
      setLocale(lang)
      expect(gt('err_NO_ELIGIBLE_MODEL')).toMatch(lang === 'zh' ? /待确认.*额度用完.*「管理线路和账号」/ : /not confirmed.*used up.*Manage routes and accounts/)
    }
  })
})

describe('When a quota resets', () => {
  const at = { soon: T0 + 3 * HOUR, week: T0 + 60 * HOUR, far: Date.UTC(2027, 0, 15, 12), past: T0 - 1 }
  const result = (resetsAt: string, over: object = {}) => ({ ok: true, adapterId: 'stepfun', windows: [{ key: 'monthly', status: 'ok', percent: 10, resetsAt, ...over }] })

  it('the quota card says it in the words of the panel', () => {
    const root = createRoot(container)
    for (const lang of LANGS) {
      act(() => setLocale(lang))
      for (const ms of Object.values(at)) {
        const iso = new Date(ms).toISOString()
        act(() => root.render(<QuotaProbeCard result={result(iso)} lang={lang}/>))
        const text = container.querySelector('[data-sfl="quota-probe-window"]')!.textContent!
        expect(text).toContain(resetTime(ms, T0)!)
        expect(text).not.toMatch(/\d{4}-\d\d-\d\d|T\d\d:|Z\b/)
        // The CLI prints the same line, and its --json keeps the exact time.
        const f = formatQuotaProbeResult(result(iso), lang)
        expect(f.text).toContain(text)
        expect(f.windows[0]!.resetsAt).toBe(iso)
      }
    }
    act(() => root.unmount())
  })
  it('a refill reads the same way, and a time nobody can read is left out', () => {
    const refill = new Date(at.soon).toISOString()
    expect(formatQuotaProbeResult(result('', { nextRefillAt: refill }), 'zh').windows[0]!.summary).toMatch(/^每月额度剩余 90%（\d\d:\d\d 补充）$/)
    expect(formatQuotaProbeResult(result('', { nextRefillAt: refill }), 'en').windows[0]!.summary).toMatch(/^Monthly 90% remaining \(Refills at \d\d:\d\d\)$/)
    expect(formatQuotaProbeResult(result('soon'), 'en').windows[0]!.summary).toBe('Monthly 90% remaining')
  })
})
