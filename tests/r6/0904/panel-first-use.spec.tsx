// @vitest-environment jsdom
/** What the panel says around a first use. The real router (Lines) decides where a message goes and what the panel is given;
 * only the readings are made up. No Host, network, key or DSH session is touched. */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointPlan } from '../../../src/endpoints.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { pickedNote } from '../../../subscription/client-home.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { diagnoseRouteMeter, routesOf, statusLine, type LiveViewExt } from '../../../subscription/client-live.tsx'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { cleanups, click, mountDock } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const TENCENT = 'tencent-tokenhub-personal', QWEN = 'qwen-token-plan-individual-cn', STEP = 'stepfun-step-plan-global', ZEN = 'zenmux-builder', OFFICIAL = 'deepseek-api'
const COMMAND = 'work-command'
const QIANFAN = 'baidu-qianfan-token-personal', OLD_FLASH = 'deepseek-v4.1-flash-1214', MANUAL_FLASH = 'deepseek-v4.1-flash-1017'
const LANGS = ['zh', 'en'] as const, SESSION = 'chat-1', HOUR = 3_600_000
const WAITING = /会自动再查|稍后自动更新|待更新|Retrying automatically|Will update automatically|Update pending/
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
function desk(...added: string[]) {
  const routes = [...new Set(['go', 'ollama', ...added])], refs: Record<string, string> = { go: 'opencode-go', ollama: 'ollama-cloud', [OFFICIAL]: 'deepseek' }
  const command = { api: 'openai-completions', apiKeyEnv: 'LAB_KEY', baseURL: 'https://api.commandcode.ai/provider/v1', models: [{ id: 'deepseek/deepseek-v4.1-flash' }] }
  const ref = (route: string) => route === COMMAND ? COMMAND : refs[route] ?? getCatalogProfile(route)!.defaultProvider
  let plan = { revision: 1, groups: routes.map(route => ({ id: route + '-main', route, label: '默认账号', limit: 2 })),
    endpoints: routes.map(route => ({ id: route + '-1', route, group: route + '-main', label: '接入点 1', limit: 2, enabled: true, providerRef: ref(route), ...route === OFFICIAL ? { paidApproved: true } : {} })),
  } as unknown as EndpointPlan
  /** A string is a failed check with that reason, the way native.mjs reports it. */
  const reads: Record<string, () => Reading> = { ...READS }
  let configured: string[] | undefined = [OLD_FLASH]
  const target = (ep: { route: string }) => {
    if (!added.includes(ep.route)) throw Error('PROVIDER_NOT_CONFIGURED')
    if (ep.route === QIANFAN) throw Error('MODEL_NOT_CONFIGURED')
    if (ep.route === COMMAND) return { route: ep.route, provider: COMMAND, baseURL: command.baseURL, model: command.models[0]!.id }
    const p = getCatalogProfile(ep.route)
    return { route: ep.route, provider: ref(ep.route), baseURL: p?.exactBases[0] ?? 'https://' + ep.route + '.example/v1', model: p?.flash1214Ids[0] ?? p?.supportedModelIds[0] ?? 'deepseek-v4.1-flash' }
  }
  const lines = new Lines({
    configuredModels: () => configured?.map(id => ({ id })),
    registry: createChannelRegistry(() => added.includes(COMMAND) ? { [COMMAND]: command } : {}), target, keyStamp: async ep => 'key of ' + ep.id,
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
    lines, reads, acquire, models: (next?: string[]) => { configured = next },
    view: () => lines.view(SESSION) as unknown as LiveViewExt,
    confirm: (route: string) => lines.setOverageConsent(route + '-1', true),
    turn: (route: string, enabled: boolean) => { const at = lines.endpointPlan(); lines.save({ ...at, endpoints: at.endpoints.map(e => e.route === route ? { ...e, enabled } : e) }) },
    /** Which line a message leaves with now. The seat is given back unused. */
    async goes(): Promise<string> {
      try { const seat = await acquire(); seat.finish({ state: 'unsent' }); return seat.route } catch { return 'nowhere' }
    },
    async refused(reason: 'auth' | 'quota') { (await acquire()).finish({ state: 'refused', reason }) },
    async panel() {
      const dock = await mountDock(container, this.view(), { handler: async () => this.view() })
      await click(dock.trigger())
      const at = (sel: string) => dock.panel()!.querySelector(sel)?.textContent ?? ''
      const shown = {
        note: at('[data-sfl="picked-note"]'), header: at('[data-sfl="status"]'), callout: at('[data-sfl="actionable-issue"]'),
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
    expect(p.header).toMatch(/^StepFun 未核实为预付费 · \d\d:\d\d 的用量$/)
    expect(p.cards[STEP]).toContain('暂不使用 · 未核实为预付费')
    expect(p.all).not.toMatch(WAITING)
    expect(p.callout).toBe('')
    // Go's own missing reading is retried, and only that is said to be.
    d.reads.go = () => 'SERVICE_HTTP_503'
    await d.lines.refresh()
    p = await d.panel()
    expect(p.header).toMatch(/^StepFun 未核实为预付费 · Go 待更新 .*稍后自动更新$/)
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
    expect(p.header).toMatch(/管理密钥无效.*Go 待更新.*稍后自动更新/)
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
    expect(header(d.view())).toMatch(/^自动更新 · /)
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
