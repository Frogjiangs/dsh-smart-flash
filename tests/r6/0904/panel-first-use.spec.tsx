// @vitest-environment jsdom
/** What the panel says around a first use. The real router (Lines) decides where a message goes and what the panel is given;
 * only the readings are made up. No Host, network, key or DSH session is touched. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { pickedNote } from '../../../subscription/client-home.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { diagnoseRouteMeter, routesOf, statusLine, type LiveViewExt } from '../../../subscription/client-live.tsx'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, offIn } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { cleanups, click, mountDock, fakeDirectory } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const TENCENT = 'tencent-tokenhub-personal', QWEN = 'qwen-token-plan-individual-cn', STEP = 'stepfun-step-plan-global', ZEN = 'zenmux-builder', OFFICIAL = 'deepseek-api'
const COMMAND = 'work-command'
const QIANFAN = 'baidu-qianfan-token-personal', OLD_FLASH = 'deepseek-v4.1-flash-1214', MANUAL_FLASH = 'deepseek-v4.1-flash-1017'
const LANGS = ['zh', 'en'] as const, SESSION = 'chat-1', HOUR = 3_600_000
const WAITING = /会自动再查|稍后自动刷新用量|待更新|Retrying automatically|Usage will refresh automatically|Update pending/
const REFRESH = /刷新用量|Refresh usage/
const NOT_PREPAID = /未核实为预付费|prepaid billing not verified/i

let container: HTMLDivElement
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  setLocale('zh')
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  document.body.replaceChildren()
  vi.restoreAllMocks()
  resetLocaleForTests()
})

type Reading = Partial<LiveBinding> | string
const windows = () => [{ key: 'rolling', percent: 5, status: 'ok', resetsAt: new Date(Date.now() + HOUR).toISOString() }]
const unmetered = { eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' }
const READS: Record<string, () => Reading> = {
  go: () => ({ eligible: true, windows: windows() }), ollama: () => ({ eligible: true, includedUsd: 10, allowanceUsd: 20 }),
  [OFFICIAL]: () => ({ eligible: true, balanceCny: 12 }),
  [STEP]: () => ({ eligible: true, quotaUnknown: true, prepaid: true }), [ZEN]: () => ({ eligible: true, quotaUnknown: true, reason: 'QUOTA_KEY_NOT_CONFIGURED' }),
}

/** Go and Ollama have their rows from the start, as in a new installation, and stay 「未接入」 unless named here. */
function desk(...added: string[]) { return deskAt(undefined, ...added) }
function deskAt(file: string | undefined, ...added: string[]) {
  const routes = [...new Set(['go', 'ollama', ...added])], refs: Record<string, string> = { go: 'opencode-go', ollama: 'ollama-cloud', [OFFICIAL]: 'deepseek' }
  const command = { api: 'openai-completions', apiKeyEnv: 'LAB_KEY', baseURL: 'https://api.commandcode.ai/provider/v1', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] }
  const ref = (route: string) => route === COMMAND ? COMMAND : refs[route] ?? getCatalogProfile(route)!.defaultProvider
  let plan = { revision: 1, groups: routes.map(route => ({ id: route + '-main', route, label: '默认账号', limit: 2 })),
    endpoints: routes.map(route => ({ id: route + '-1', route, group: route + '-main', label: '接入点 1', limit: 2, enabled: true, providerRef: ref(route), ...route === OFFICIAL ? { paidApproved: true } : {} })),
  } as unknown as EndpointPlan
  /** A string is a failed check with that reason, the way native.mjs reports it. */
  const reads: Record<string, () => Reading> = { ...READS }
  let configured: string[] | undefined = [OLD_FLASH]
  const errors: Record<string,string> = {}
  const target = (ep: { route: string }) => {
    if (errors[ep.route]) throw Error(errors[ep.route])
    if (!added.includes(ep.route)) throw Error('PROVIDER_NOT_CONFIGURED')
    if (ep.route === QIANFAN) throw Error('MODEL_NOT_CONFIGURED')
    if (ep.route === COMMAND) return { route: ep.route, provider: COMMAND, baseURL: command.baseURL, model: command.models[0]!.id }
    const p = getCatalogProfile(ep.route)
    return { route: ep.route, provider: ref(ep.route), baseURL: p?.exactBases[0] ?? 'https://' + ep.route + '.example/v1', model: p?.flash1214Ids[0] ?? p?.supportedModelIds[0] ?? 'deepseek-v4.1-flash' }
  }
  const lines = new Lines({
    file,
    configuredModels: () => configured?.map(id => ({ id })),
    registry: createChannelRegistry(() => added.includes(COMMAND) ? { [COMMAND]: command } : undefined), target, keyStamp: async ep => 'key of ' + ep.id,
    store: { read: () => structuredClone(plan), save: (next: EndpointPlan) => structuredClone(plan = { ...structuredClone(next), revision: plan.revision + 1 }) } as never,
    check: async ep => {
      const said = (reads[ep.route] ?? (() => unmetered))()
      if (typeof said === 'string') throw Error(said)
      return { ...target(ep), account: ep.group, checkedAt: Date.now(), ...said } as LiveBinding
    },
  })
  cleanups.push(() => lines.dispose())
  const acquire = () => lines.acquire(SESSION, new AbortController().signal, undefined, undefined, { until: Date.now(), noQuotaWait: true })
  return {
    lines, reads, errors, acquire, models: (next?: string[]) => { configured = next },
    view: () => lines.view(SESSION) as unknown as LiveViewExt,
    confirm: (route: string) => lines.setOverageConsent(route + '-1', true),
    turn: (route: string, enabled: boolean) => { const at = lines.endpointPlan(); lines.save({ ...at, endpoints: at.endpoints.map(e => e.route === route ? { ...e, enabled } : e) }) },
    /** Which line a message leaves with now. The seat is given back unused. */
    async goes(): Promise<string> {
      try { const seat = await acquire(); seat.finish({ state: 'unsent' }); return seat.route } catch { return 'nowhere' }
    },
    async refused(reason: 'auth' | 'quota') { (await acquire()).finish({ state: 'refused', reason }) },
    async panel(selected = true) {
      const dock = await mountDock(container, this.view(), { handler: async () => this.view(), directory: fakeDirectory(selected) })
      await click(dock.trigger())
      const at = (sel: string) => dock.panel()!.querySelector(sel)?.textContent ?? ''
      const shown = {
        note: at('[data-sfl="picked-note"]'), header: at('[data-sfl="status"]'), callout: at('[data-sfl="actionable-issue"]'),
        officialOn: dock.panel()!.querySelector('[data-sfl="official-row"] [role="switch"]')?.getAttribute('aria-checked'),
        cards: Object.fromEntries([...dock.panel()!.querySelectorAll<HTMLElement>('[data-sfl-line]')].map(el => [el.dataset.sflLine, el.textContent + ' ' + el.getAttribute('aria-label')])) as Record<string, string>,
        details: at('[data-sfl="capacity-section"]'), all: dock.panel()!.textContent ?? '',
      }
      dock.unmount()
      return shown
    },
  }
}
/** The header line alone, for the many combinations. */
function header(view: LiveViewExt): string {
  const diags = Object.fromEntries(routesOf(view).map(r => [r, diagnoseRouteMeter(view, r)]))
  return statusLine({ view, diags, error: '', viewAt: Date.now(), refreshing: false, failure: null, switching: false }).text
}

describe('Chat access and usage checks are separate', () => {
  const warned = /下一条可能用官方余额扣费|may charge your official balance/i
  const denied = /对话曾被拒|Chat was refused/i
  const exhausted = (route: string): Reading => {
    const resetsAt = new Date(Date.now()+HOUR).toISOString()
    return { eligible: false, reason: 'QUOTA_EXHAUSTED', ...(route === 'go'
      ? { windows: [{ key: 'rolling', percent: 100, status: 'exhausted', resetsAt }] }
      : { includedUsd: 0, allowanceUsd: 20, resetsAt }) } as Reading
  }
  it.each(['auth','region','permission'] as const)('keeps the balance warning after a usage refresh for %s', async reason => {
    const d = desk('go', OFFICIAL)
    await d.lines.refresh()
    const initial = await d.acquire()
    expect(initial.route).toBe('go')
    expect(initial.admit()).toBe(true)
    initial.finish({ state: 'refused', reason })
    expect((await d.panel()).callout).toMatch(warned)
    await d.lines.refresh()
    d.lines.invalidateProviders()
    await d.lines.refresh()
    for (const lang of LANGS) {
      setLocale(lang)
      const p = await d.panel()
      expect(p.callout).toMatch(warned)
      expect(p.cards.go).toMatch(denied)
      expect(p.cards.go).not.toMatch(/下一条用它|Up next/)
      expect(p.all).not.toMatch(/新对话先用 OpenCode Go|New chats start with OpenCode Go/)
    }
    const retry = await d.acquire()
    expect(retry.route).toBe('go')
    retry.finish({ state: 'ok' })
    const p = await d.panel()
    expect(p.callout).not.toMatch(warned)
    expect(p.cards.go).not.toMatch(denied)
  })
  it('keeps only the warning across a restart and clears it after the replacement key works', async () => {
    const folder = mkdtempSync(join(tmpdir(),'sf-access-'))
    cleanups.push(() => rmSync(folder,{recursive:true,force:true}))
    const open = () => deskAt(join(folder,'lines.json'),'go',OFFICIAL)
    const d = open()
    await d.lines.refresh()
    await d.refused('auth')
    d.lines.dispose()
    const next = open()
    await next.lines.refresh()
    expect((await next.panel()).callout).toMatch(warned)
    const retry = await next.acquire()
    expect(retry.route).toBe('go')
    retry.finish({ state: 'ok' })
    next.lines.dispose()
    const last = open()
    await last.lines.refresh()
    expect((await last.panel()).all).not.toMatch(warned)
  })
  it('does not use an auxiliary reply or a fresh reading as a chat success', async () => {
    const d = desk('go', OFFICIAL)
    await d.lines.refresh()
    await d.refused('auth')
    await d.lines.refresh()
    const title = await d.lines.acquire(SESSION,new AbortController().signal,undefined,'title',{until:Date.now(),noQuotaWait:true})
    expect(title.route).toBe('go')
    title.finish({ state:'ok' })
    expect((await d.panel()).callout).toMatch(warned)
    const next = await d.acquire()
    next.finish({ state:'unsent' })
    expect((await d.panel()).callout).toMatch(warned)
  })
  it('does not carry a late refusal to the replacement account', async () => {
    const d = desk('go', OFFICIAL)
    d.lines.trackBindings(eps => eps.map(e => ({ id:e.id, route:e.route, provider:e.providerRef!, ref:'ref-'+e.route })))
    await d.lines.refresh()
    const old = await d.acquire()
    expect(old.route).toBe('go')
    expect(old.admit()).toBe(true)
    d.lines.accountsChanged('ref-go')
    d.lines.invalidateProviders()
    old.finish({ state:'refused', reason:'auth' })
    expect((await d.panel()).callout).not.toMatch(warned)
    await d.lines.refresh()
    expect((await d.panel()).cards.go).not.toMatch(denied)
  })
  it('does not promise a reply without paid fallback or let unrelated saves resolve a refusal', async () => {
    const d = desk('go')
    d.lines.trackBindings(eps => eps.map(e => ({ id:e.id, route:e.route, provider:e.providerRef!, ref:'ref-'+e.route })))
    await d.lines.refresh()
    await d.refused('auth')
    d.lines.accountsChanged('ref-ollama')
    d.lines.invalidateProviders()
    await d.lines.refresh()
    const p = await d.panel()
    expect(p.cards.go).toMatch(denied)
    expect(p.all).not.toMatch(warned)
    d.lines.accountsChanged('ref-go')
    d.lines.invalidateProviders()
    await d.lines.refresh()
    // Saving is also emitted for the same key. The warning ends with a successful chat.
    expect((await d.panel()).cards.go).toMatch(denied)
    const retry = await d.acquire()
    expect(retry.admit()).toBe(true)
    retry.finish({state:'ok'})
    expect((await d.panel()).cards.go).not.toMatch(denied)
  })
  it.each(['go','ollama'])('retains the warning if the same rejected key is pasted again on %s',async route=>{
    const d = desk(route,OFFICIAL)
    d.lines.trackBindings(eps=>eps.map(e=>({ id:e.id, route:e.route, provider:e.providerRef!, ref:'ref-'+e.route })))
    await d.lines.refresh()
    await d.refused('auth')
    d.lines.accountsChanged('ref-'+route)
    d.lines.invalidateProviders()
    await d.lines.refresh()
    expect((await d.panel()).callout).toMatch(warned)
    const retry = await d.acquire()
    expect(retry.route).toBe(route)
    expect(retry.admit()).toBe(true)
    retry.finish({state:'ok'})
    expect((await d.panel()).callout).not.toMatch(warned)
  })
  it.each(['go','ollama'])('warns about an enabled balance if %s is held for a fresh usage reading',async route=>{
    const d = desk(route,OFFICIAL)
    d.lines.trackBindings(eps=>eps.map(e=>({ id:e.id, route:e.route, provider:e.providerRef!, ref:'slot-'+e.route })))
    d.reads[route] = () => exhausted(route)
    await d.lines.refresh()
    expect(d.view().routeStatus[route]?.kind).toBe('quota')
    d.reads[route] = ()=>'SERVICE_HTTP_503'
    d.lines.accountsChanged('slot-'+route)
    d.lines.invalidateProviders()
    await d.lines.refresh()
    expect(d.view().routeStatus[route]?.usagePending).toBe(true)
    const screens = []
    for(const lang of LANGS){
      setLocale(lang)
      screens.push(await d.panel())
    }
    expect(await d.goes()).toBe(OFFICIAL)
    for(const screen of screens){
      expect(screen.callout).toMatch(/官方余额.*扣费|charge your official balance/i)
      expect(screen.callout).toMatch(/刷新用量|Refresh usage/)
      expect(screen.cards[route]).not.toMatch(/额度用完|Quota exhausted|下一条用它|Up next/i)
    }
    d.reads[route]=READS[route]!
    await d.lines.refresh()
    expect(await d.goes()).toBe(route)
    expect((await d.panel()).callout).not.toMatch(/官方余额.*扣费|charge your official balance/i)
  })
  it.each(['go','ollama'])('discards the old amount after a key edit and keeps an exhaustion hold until rechecked on %s',async route=>{
    const d = desk(route)
    d.lines.trackBindings(eps=>eps.map(e=>({ id:e.id, route:e.route, provider:e.providerRef!, ref:'ref-'+e.route })))
    const unread = () => 'SERVICE_HTTP_503'
    const rotate = async () => {
      d.reads[route] = unread
      d.lines.accountsChanged('ref-'+route)
      d.lines.invalidateProviders()
      await d.lines.refresh()
    }
    await d.lines.refresh()
    expect(d.view().meters[route]?.eligible).toBe(true)
    await rotate()
    expect(d.view().meters[route]?.windows).toBeUndefined()
    expect(d.view().meters[route]?.includedUsd).toBeUndefined()
    d.reads[route] = () => exhausted(route)
    await d.lines.refresh()
    expect(d.view().routeStatus[route]?.kind).toBe('quota')
    await rotate()
    expect(d.view().routeStatus[route]).toMatchObject({kind:'quota',usagePending:true})
    expect(d.view().routeStatus[route]?.until).toBeUndefined()
    for (const lang of LANGS) {
      setLocale(lang)
      const card = (await d.panel()).cards[route]
      expect(card).toMatch(/还没读到用量|No usage data yet/)
      expect(card).not.toMatch(/额度用完|Quota exhausted|0%|约 .* 恢复|Back around/i)
    }
    expect(await d.goes()).toBe('nowhere')
    d.reads[route]=READS[route]!
    await d.lines.refresh()
    expect(await d.goes()).toBe(route)
  })
})

describe('Only claim what this configuration and the selected model can do', () => {
  it.each(['UNAPPROVED_PROVIDER_TARGET','INVALID_PROVIDER_BINDING'])('explains a changed subscription endpoint (%s) in chat and on the panel', async reason => {
    const d = desk('go')
    await d.lines.refresh()
    d.errors.go = reason
    d.lines.invalidateProviders()
    const v = d.view()
    expect(v.endpoints.find(e=>e.route==='go')?.status?.bindingMismatch).toBe(true)
    expect(v.endpoints.find(e=>e.route==='go')?.checkState).toBe('fail')
    await expect(d.acquire()).rejects.toThrow(/地址.*密钥.*地区.*重新接入/)
    for(const lang of LANGS){
      setLocale(lang)
      const panel=await d.panel()
      expect(panel.all).not.toMatch(/还没加订阅账号|No subscription accounts added|UNAPPROVED|INVALID_PROVIDER_BINDING/)
      expect(panel.callout).toMatch(lang==='zh'?/地址.*地区.*重新接入/:/URL.*region.*reconnect/i)
      expect(panel.cards.go).toMatch(lang==='zh'?/配置不符/:/configuration mismatch/i)
    }
    delete d.errors.go
    d.lines.invalidateProviders()
    await d.lines.refresh()
    expect(await d.goes()).toBe('go')
  })
  const repairs = [
    { issue: 'SUBSCRIPTION_TRAILING_SLASH', reason: { zh: /末尾有多余的斜杠/, en: /extra trailing slashes/i },
      repair: { zh: /设置 → 模型.*斜杠减到一个.*刷新用量/, en: /Settings → Models.*leave one slash.*refresh usage/i } },
    { issue: 'SUBSCRIPTION_MODEL_URL', reason: { zh: /模型的单独地址与套餐地址不一致/, en: /model URL differs from the plan URL/i },
      repair: { zh: /备份.*移除.*baseURL.*保留供应商地址.*刷新用量/, en: /back up.*remove the extra baseURL.*keep the provider URL.*refresh usage/i } },
  ] as const
  const paused = /自动使用官方余额已暂停|Auto use of Official Balance is paused/
  const retired = /千帆|Qianfan|1017|地区|region|SUBSCRIPTION_/
  it.each(['go', 'ollama'].flatMap(route => repairs.map(repair => ({ route, ...repair }))))(
    'protects official balance and shows the $issue repair for $route', async ({ route, issue, reason, repair }) => {
    const d = desk(route, OFFICIAL)
    await d.lines.refresh()
    d.errors[route] = issue
    d.lines.invalidateProviders()
    expect(d.view().manualPaymentFor).toBe(route)
    expect(d.view().manualPaymentIssue).toBe(issue)
    expect(d.view().autoMayBill).toBeUndefined()
    expect(d.view().nextAuto).toBeUndefined()
    expect(await d.goes()).toBe('nowhere')
    for (const lang of LANGS) {
      setLocale(lang)
      const screen = await d.panel()
      expect(screen.cards[route]).toMatch(reason[lang])
      expect(screen.callout).toMatch(reason[lang])
      expect(screen.callout).toMatch(repair[lang])
      expect(screen.callout).toMatch(paused)
      expect(screen.callout).not.toMatch(retired)
      expect(screen.callout).not.toMatch(/关掉官方余额|Turn off official balance/i)
      expect(screen.officialOn).toBe('true')
    }
    d.lines.pick(SESSION, OFFICIAL, 'user')
    expect(await d.goes()).toBe(OFFICIAL)
    expect((await d.panel()).callout).not.toMatch(paused)

    d.lines.pick(SESSION, 'auto', 'user')
    d.turn(route, false)
    expect(d.view().manualPaymentFor).toBeUndefined()
    expect(d.view().manualPaymentIssue).toBeUndefined()
    expect(d.view().autoMayBill).toBe(true)
    expect(await d.goes()).toBe(OFFICIAL)
    expect((await d.panel()).callout).not.toMatch(paused)

    d.turn(route, true)
    expect(d.view().manualPaymentIssue).toBe(issue)
    expect(await d.goes()).toBe('nowhere')
    d.turn(OFFICIAL, false)
    expect(d.lines.isOfficialEnabled(), 'ordinary edits preserve the payment switch').toBe(true)
    d.lines.save(offIn(d.lines.endpointPlan()), true)
    expect(d.lines.isOfficialEnabled()).toBe(false)
    expect(d.view().autoMayBill).toBeUndefined()
    const off = await d.panel()
    expect(off.officialOn).toBe('false')
    expect(off.callout).toMatch(repair.en)
    expect(await d.goes()).toBe('nowhere')
    delete d.errors[route]
    d.lines.invalidateProviders()
    await d.lines.refresh()
    expect(d.view().manualPaymentFor).toBeUndefined()
    expect(d.view().manualPaymentIssue).toBeUndefined()
    expect(await d.goes()).toBe(route)
    expect((await d.panel()).callout).not.toMatch(paused)
  })
  it('leaves the existing balance fallback and repair for other address formats', async () => {
    const d = desk('go', OFFICIAL)
    await d.lines.refresh()
    d.errors.go = 'SUBSCRIPTION_URL_FORMAT'
    d.lines.invalidateProviders()
    expect(d.view().manualPaymentIssue).toBeUndefined()
    expect(d.view().autoMayBill).toBe(true)
    expect(await d.goes()).toBe(OFFICIAL)
    const screen = await d.panel()
    expect(screen.callout).toMatch(/官方余额.*扣费.*关掉.*地址格式/)
    expect(screen.callout).not.toMatch(paused)
    expect(screen.officialOn).toBe('true')
  })
  it('labels the last subscription reply and hides predictions when another model is selected', async () => {
    const d=desk('go')
    await d.lines.refresh()
    const seat=await d.acquire()
    expect(seat.admit()).toBe(true)
    seat.finish({state:'ok'})
    for(const lang of LANGS){
      setLocale(lang)
      const other=await d.panel(false)
      expect(other.all).toMatch(lang==='zh'?/上次智能订阅回复/:/Last Smart Subscription reply/)
      expect(other.all).not.toMatch(/下一条用它|Up next|新对话先用|New chats start with|本会话首选|This session prefers/i)
      expect((await d.panel()).all).not.toMatch(/上次智能订阅回复|Last Smart Subscription reply/)
    }
  })
})

describe('A line picked by hand', () => {
  it('is called the only one exactly while no other subscription answers for it', async () => {
    const d = desk('go', TENCENT)
    await d.lines.refresh()
    d.lines.pick(SESSION, TENCENT, 'user')
    const said = async (lang: typeof LANGS[number]) => { setLocale(lang); return (await d.panel()).note }

    expect(await d.goes()).toBe('go')
    expect(await said('zh')).toMatch(/^你在 \d\d:\d\d 把线路改成了优先用 Tencent TokenHub Personal；它还没确认，先用别的订阅账号$/)
    expect(await said('en')).toMatch(/^You switched route to prefer Tencent TokenHub Personal at \d\d:\d\d\. It is not confirmed yet, so other subscriptions are used for now$/)

    await d.confirm(TENCENT)
    expect(await d.goes()).toBe(TENCENT)
    expect(await said('zh')).toMatch(/^你在 \d\d:\d\d 把线路改成了只用 Tencent TokenHub Personal$/)
    expect(await said('en')).toMatch(/^You switched route to Tencent TokenHub Personal only at \d\d:\d\d$/)

    // Used up: the message waits for it. Go is free and still does not take it.
    await d.refused('quota')
    expect(await d.goes()).toBe('nowhere')
    expect(await said('zh')).toMatch(/只用 Tencent TokenHub Personal$/)

    await d.lines.refresh()
    await d.refused('auth')
    expect(await d.goes()).toBe('go')
    expect(await said('zh')).toMatch(/优先用 Tencent TokenHub Personal；它现在用不了，先用别的订阅账号$/)
    expect(await said('en')).toMatch(/It cannot be used now, so other subscriptions/)

    await d.lines.refresh()
    expect(await d.goes()).toBe(TENCENT)
    expect(await said('zh')).toMatch(/只用 Tencent TokenHub Personal$/)
    d.turn(TENCENT, false)
    expect(await d.goes()).toBe('go')
    expect(await said('zh')).toMatch(/优先用 .*它现在用不了/)
  })
  it('does not promise another subscription when there is none', async () => {
    const d = desk(TENCENT)
    await d.lines.refresh()
    d.lines.pick(SESSION, TENCENT, 'user')
    expect(await d.goes()).toBe('nowhere')
    expect((await d.panel()).note).toMatch(/^你在 \d\d:\d\d 把线路改成了优先用 Tencent TokenHub Personal；它还没确认$/)
  })
  it('leaves Auto and a working line as they were', async () => {
    const d = desk('go', TENCENT)
    await d.lines.refresh()
    d.lines.pick(SESSION, 'go', 'user')
    expect(await d.goes()).toBe('go')
    expect((await d.panel()).note).toMatch(/把线路改成了只用 OpenCode Go$/)
    d.lines.pick(SESSION, 'auto', 'user')
    expect((await d.panel()).note).toMatch(/把线路改成了「自动」$/)
    // Callers that know only the pick, not the accounts, keep the old sentence.
    expect(pickedNote({ pick: 'go', picked: { by: 'user', at: Date.now() } })).toMatch(/只用 OpenCode Go$/)
  })
})

describe('A previous default model retired on upgrade', () => {
  it.each(LANGS)('does not charge an already enabled balance or say that it will (%s)', async lang => {
    setLocale(lang)
    const d = desk(QIANFAN, OFFICIAL)
    await d.lines.refresh()
    expect(d.view().manualPaymentFor).toBe(QIANFAN)
    expect(d.view().nextAuto).toBeUndefined()
    expect(await d.goes()).toBe('nowhere')
    const p = await d.panel()
    expect(p.callout).toMatch(/1017/)
    expect(p.callout).toMatch(lang === 'zh' ? /不会自动使用官方余额/ : /won’t automatically charge/i)
    expect(p.all).not.toMatch(/下一条会用官方余额|可能用官方余额扣费|will charge your official balance|May charge your official balance/i)
    d.lines.pick(SESSION, OFFICIAL, 'user')
    expect(await d.goes()).toBe(OFFICIAL)
    expect((await d.panel()).callout).not.toMatch(/1017/)
  })
  it('keeps eligible subscriptions and restores the normal rule after the old entry is turned off', async () => {
    const d = desk('go', QIANFAN, OFFICIAL)
    await d.lines.refresh()
    expect(await d.goes()).toBe('go')
    expect(d.view().nextAuto?.route).toBe('go')
    d.turn('go', false)
    expect(await d.goes()).toBe('nowhere')
    d.turn(QIANFAN, false)
    expect(await d.goes()).toBe(OFFICIAL)
    expect(d.view().manualPaymentFor).toBeUndefined()
  })
  it('checks again before a reserved paid request leaves, including while providers are loading', async () => {
    const d = desk(QIANFAN, OFFICIAL)
    d.models([MANUAL_FLASH])
    await d.lines.refresh()
    expect(d.view().manualPaymentFor).toBeUndefined()
    for (const missing of [undefined, [], [MANUAL_FLASH, OLD_FLASH]]) {
      const seat = await d.acquire()
      expect(seat.route).toBe(OFFICIAL)
      d.models(missing)
      expect(seat.admit()).toBe(false)
      seat.finish({ state: 'unsent' })
      expect(await d.goes()).toBe('nowhere')
      d.models([MANUAL_FLASH])
    }
    expect(await d.goes()).toBe(OFFICIAL)
  })
})

describe('A StepFun account that is not prepaid', () => {
  it.each(LANGS)('keeps its reason after the confirmation and after every later check (%s)', async lang => {
    setLocale(lang)
    const d = desk(STEP)
    d.reads[STEP] = () => 'BILLING_DENIED'
    await d.lines.refresh()
    const before = await d.panel()
    expect(before.cards[STEP]).toMatch(NOT_PREPAID)
    expect(before.callout).toMatch(NOT_PREPAID)
    expect(before.all).not.toMatch(WAITING)
    await d.confirm(STEP)
    // The first failed check has no older reading. Each later one is marked stale and must say the same.
    for (let check = 0; check < 3; check++) {
      expect(await d.goes()).toBe('nowhere')
      const p = await d.panel()
      for (const text of [p.header, p.callout, p.cards[STEP]]) expect(text, 'check ' + check).toMatch(NOT_PREPAID)
      expect(p.all, 'check ' + check).not.toMatch(WAITING)
      expect(p.details).toMatch(NOT_PREPAID)
      expect(p.callout).toMatch(lang === 'zh' ? /请检查账号类型，再点「刷新用量」/ : /Check the account type, then click Refresh usage/)
      await d.lines.refresh()
    }
    d.lines.pick(SESSION, STEP, 'user')
    expect((await d.panel()).note).toMatch(lang === 'zh' ? /优先用 StepFun.*；它未核实为预付费$/ : /prefer StepFun.*\. It is not verified as prepaid$/)
  })
  it('says so next to a line that works, and Go still answers', async () => {
    const d = desk('go', STEP)
    d.reads[STEP] = () => 'BILLING_DENIED'
    await d.confirm(STEP)
    await d.lines.refresh()
    expect(await d.goes()).toBe('go')
    let p = await d.panel()
    expect(p.header).toMatch(/^未核实为预付费 · StepFun · \d\d:\d\d 的用量$/)
    expect(p.cards[STEP]).toContain('暂不使用 · 未核实为预付费')
    expect(p.all).not.toMatch(WAITING)
    expect(p.callout).toBe('')
    // Go's own missing reading is retried, and only that is said to be.
    d.reads.go = () => 'SERVICE_HTTP_503'
    await d.lines.refresh()
    p = await d.panel()
    expect(p.header).toMatch(/^未核实为预付费 · StepFun · Go 待更新 .*稍后自动刷新用量$/)
    expect(p.cards[STEP]).not.toMatch(WAITING)
  })
  it('does not call a check that failed for another reason a verdict', async () => {
    const d = desk(STEP)
    await d.confirm(STEP)
    expect(await d.goes()).toBe(STEP)
    d.reads[STEP] = () => 'SERVICE_HTTP_503'
    await d.lines.refresh()
    let p = await d.panel()
    expect([p.header, p.cards[STEP]]).toEqual([expect.stringContaining('会自动再查'), expect.stringContaining('会自动再查')])
    expect(p.all).not.toMatch(NOT_PREPAID)
    d.reads[STEP] = () => 'BILLING_DENIED'
    await d.lines.refresh()
    expect((await d.panel()).header).toMatch(NOT_PREPAID)
    d.reads[STEP] = READS[STEP]!
    await d.lines.refresh()
    p = await d.panel()
    expect(await d.goes()).toBe(STEP)
    expect(p.all).not.toMatch(NOT_PREPAID)
  })
  it('warns that the official balance pays, without promising that the subscription comes back', async () => {
    const d = desk(STEP, OFFICIAL)
    d.reads[STEP] = () => 'BILLING_DENIED'
    await d.confirm(STEP)
    await d.lines.refresh()
    expect(await d.goes()).toBe(OFFICIAL)
    const { callout } = await d.panel()
    expect(callout).toMatch(/下一条会用官方余额，会扣费.*订阅账号未核实为预付费，暂不使用/)
    expect(callout).not.toContain('订阅恢复后自动切回')
  })
})

it.each([ZEN, 'stepfun-step-plan-cn'])('%s shows the reason for a billing denial', async route => {
  const d = desk(route)
  d.reads[route] = () => 'BILLING_DENIED'
  if (route === ZEN) await d.confirm(route)
  await d.lines.refresh()
  expect(await d.goes()).toBe('nowhere')
  const p = await d.panel()
  expect(p.all).not.toMatch(NOT_PREPAID)
  expect(p.all).not.toMatch(WAITING)
  expect(p.callout).toContain('核对套餐和超额计费设置')
  expect(p.cards[route]).toContain('核对账号')
  expect(p.cards[route]).toMatch(/计费|套餐范围/)
})

describe('Answered usage checks that need attention', () => {
  it.each([
    ['nanogpt-subscription', 'FORBIDDEN', '用量查询被拒', 'Usage check denied'],
    ['nanogpt-subscription', 'SUBSCRIPTION_UNPROVEN', '计费待核对', 'Check billing'],
    ['chutes-subscription', 'CHUTES_ME_FORBIDDEN', '用量查询被拒', 'Usage check denied'],
    ['chutes-subscription', 'CHUTES_INVOICE_ENABLED', '套餐或余额待核对', 'Check plan or balance'],
    ['chutes-subscription', 'CHUTES_NO_SUBSCRIPTION', '套餐或余额待核对', 'Check plan or balance'],
    ['venice-subscription', 'VENICE_USD_BALANCE_POSITIVE', '套餐或余额待核对', 'Check plan or balance'],
    [ZEN, 'AUTH_INVALID', '管理密钥无效', 'Invalid management key'],
    [ZEN, 'SERVICE_HTTP_403', '用量查询被拒', 'Usage check denied'],
  ] as const)('%s %s: the status, action and account agree', async (route, code, zh, en) => {
    const d = desk(route)
    d.reads[route] = () => code
    if (route === ZEN) await d.confirm(route)
    for (const lang of LANGS) {
      setLocale(lang)
      await d.lines.refresh()
      expect(await d.goes()).toBe('nowhere')
      const p = await d.panel(), reason = lang === 'zh' ? zh : en
      expect(p.header).toContain(reason)
      expect(p.callout).toContain(reason)
      expect(p.callout).toMatch(/管理线路和账号|Manage routes and accounts|核对|Check|Replace/)
      expect(p.all).not.toMatch(WAITING)
      expect(p.cards[route]).toMatch(/暂不使用|Not used for now/)
      expect(p.all).not.toContain(code)
    }
  })
  it('keeps a real denial ahead of confirmation, but only asks for the management key after confirmation', async () => {
    const d = desk(ZEN)
    d.reads[ZEN] = () => 'FORBIDDEN'
    await d.lines.refresh()
    expect((await d.panel()).callout).toContain('用量查询被拒')
    d.reads[ZEN] = () => 'AUTH_INVALID'
    await d.lines.refresh()
    expect((await d.panel()).callout).toContain('待确认')
    await d.confirm(ZEN)
    expect((await d.panel()).callout).toContain('管理密钥无效')
  })
  it('continues to retry a timeout and an unreadable Command Code reply', async () => {
    const d = desk(COMMAND)
    expect(d.view().channels.find(c => c.id === COMMAND)?.quota).toBe('command-code')
    for (const code of ['SERVICE_HTTP_503', 'SUBSCRIPTION_UNPROVEN']) {
      d.reads[COMMAND] = () => code
      await d.lines.refresh()
      const p = await d.panel()
      expect(p.header).toMatch(WAITING)
      expect(p.all).not.toMatch(/计费待核对|管理密钥无效|用量查询被拒/)
    }
  })
  it('distinguishes a rejected account from another route waiting for new data', async () => {
    const d = desk('go', ZEN)
    d.reads[ZEN] = () => 'AUTH_INVALID'
    await d.confirm(ZEN)
    await d.lines.refresh()
    expect(await d.goes()).toBe('go')
    let p = await d.panel()
    expect(p.header).toContain('管理密钥无效')
    expect(p.all).not.toMatch(WAITING)
    expect(p.callout).toBe('')
    d.reads.go = () => 'SERVICE_HTTP_503'
    await d.lines.refresh()
    p = await d.panel()
    expect(p.header).toMatch(/管理密钥无效.*Go 待更新.*稍后自动刷新用量/)
    expect(p.cards[ZEN]).not.toMatch(WAITING)
    d.reads[ZEN] = READS[ZEN]!
    await d.lines.refresh()
    expect((await d.panel()).all).not.toContain('管理密钥无效')
  })
  it('never promises automatic recovery when a confirmed subscription needs attention and the balance would pay', async () => {
    const d = desk('nanogpt-subscription', OFFICIAL)
    d.reads['nanogpt-subscription'] = () => 'FORBIDDEN'
    await d.lines.refresh()
    expect(await d.goes()).toBe(OFFICIAL)
    const p = await d.panel()
    expect(p.callout).toContain('下一条会用官方余额，会扣费')
    expect(p.callout).not.toContain('订阅恢复后自动切回')
    expect(p.header).toContain('用量查询被拒')
  })
})

describe('A plan without any quota lookup', () => {
  it.each([QWEN, TENCENT])('%s: the header does not ask for a refresh, before or after one', async route => {
    const d = desk(route)
    await d.confirm(route)
    for (let round = 0; round < 2; round++) {
      for (const lang of LANGS) {
        setLocale(lang)
        const { header: text } = await d.panel()
        expect(text).toBe(lang === 'zh' ? '套餐不提供余量查询，请到服务商控制台看' : 'This plan has no quota lookup. Check the provider console.')
      }
      await d.lines.refresh()
    }
    expect(await d.goes()).toBe(route)
  })
  it('is not mixed up with a reading that is only missing', async () => {
    const d = desk('go', QWEN)
    await d.confirm(QWEN)
    // Nothing has read Go yet, and a refresh does.
    expect(header(d.view())).toMatch(REFRESH)
    d.reads.go = () => 'SERVICE_HTTP_503'
    await d.lines.refresh()
    expect(header(d.view())).toMatch(/^Go 待更新 · 没读到用量，会自动再查$/)
    d.reads.go = READS.go!
    await d.lines.refresh()
    expect(header(d.view())).toMatch(/^用量已刷新 · /)
  })
  it('beside a plan whose lookup is only not set up, says that no reading is available', async () => {
    const d = desk(QWEN, ZEN)
    await d.confirm(QWEN)
    await d.confirm(ZEN)
    await d.lines.refresh()
    expect(header(d.view())).toBe('暂无可用的余量读数')
  })
  it('a custom line without a lookup is only called unknown', () => {
    const route = 'my-custom', view = served({ ...desk(QWEN).view() } as LiveViewExt)
    const row = { id: 'c-1', group: 'c', route, label: 'C', limit: 2, enabled: true, providerRef: 'c' }
    view.endpointPlan.endpoints = [...view.endpointPlan.endpoints.filter(e => e.route !== QWEN), row]
    view.accounts = []
    delete view.routeStatus[QWEN]
    view.channels = [{ ...view.channels[0]!, id: route, name: 'C', shortName: 'C', billing: 'subscription', quota: 'none', enabled: true }]
    view.routeStatus[route] = { kind: 'ok' }
    expect(header(view)).toBe('查不到额度，发出去才知道够不够')
  })
})
