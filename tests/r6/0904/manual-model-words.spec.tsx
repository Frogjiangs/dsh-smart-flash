// @vitest-environment jsdom
/** Xiaomi MiMo and Qianfan have no Flash 1214, which every new chat starts with. The chat, the panel and the add dialog say how
 * to pick one of their own models by hand, and never let that hide a real fault, a queue or a charge.
 * Real router, provider matching and wording. The accounts, keys and usage pages are made up; nothing is sent. */
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import type { AccountPlan } from '../../../subscription/account-plan.ts'
import { createChannelRegistry, otherModels } from '../../../subscription/channels.ts'
import { checkResult } from '../../../subscription/client-accounts-parts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import type { LiveViewExt } from '../../../subscription/client-live.tsx'
import { LIVE_CONTEXT_WINDOW } from '../../../subscription/compaction.ts'
import { failureOf } from '../../../subscription/endings.ts'
import { safeFailure, tell, toldOf } from '../../../subscription/failures.ts'
import { routeProfile } from '../../../subscription/host-providers-helpers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { cleanups, click, mountDock } from '../subscription-ui/fixture.tsx'

const MIMO = ['mimo-cn-personal', 'mimo-sgp', 'mimo-ams'] as const, [CN, SGP] = MIMO
const QIANFAN = 'baidu-qianfan-token-personal', QWEN = 'qwen-token-plan-individual-cn', KIMI = 'kimi-code-plan-cn'
const OFFICIAL = 'deepseek-api', GO = 'go', OLLAMA = 'ollama', SESSION = 'chat-1', HOUR = 3_600_000
const MIMO_MODEL = 'mimo-v2.6-flash', QIANFAN_MODEL = 'deepseek-v4.1-flash-1017', OLD_FLASH = 'deepseek-v4.1-flash-1214'
const LANGS = ['zh', 'en'] as const
type Lang = typeof LANGS[number]

const SAY = {
  tick: ['当前账号用不了 Flash 1214，请手动选择模型。请点输入栏的闪电，到「管理线路和账号」的「模型菜单里放哪些」勾选一个，再到模型菜单的「智能订阅」下面选它。',
    'Flash 1214 is unavailable for this account. Select one of its other models. Click the lightning icon in the input bar, tick a model under "Models in menu" in Manage routes & accounts, then select it under Smart Subscription in the model menu.'],
  choose: ['当前账号用不了 Flash 1214，请手动选择模型。请在输入栏的模型菜单里，选「智能订阅」下面你勾选过的模型，再发一次。',
    'Flash 1214 is unavailable for this account. Select one of its other models. Open the model menu in the input bar, select a model you ticked under Smart Subscription, and send again.'],
  consent: ['订阅账号还没确认，确认后还要手动选模型。请点输入栏的闪电，到「管理线路和账号」勾上它的确认，再勾选要用的模型，然后到模型菜单的「智能订阅」下面选它。',
    'A subscription account is not confirmed yet, and its model has to be selected by hand. Click the lightning icon in the input bar, confirm it under Manage routes & accounts and tick a model there, then select that model under Smart Subscription in the model menu.'],
  add: ['开着的套餐不能用 Flash 1214，DSH 里也没有它的其他模型。请到 DSH「设置 → 模型」给这个账号加上套餐支持的模型，再到「管理线路和账号」勾选。',
    'Your enabled plan cannot use Flash 1214, and DSH has none of its other models. Add a model from the plan to this account in DSH Settings → Models, then tick it in Manage routes & accounts.'],
} as const
/** The old advice. It cannot help: the plan has no Flash 1214 under any name. */
const RENAME = /核对模型名|找不到模型|Check the model name|Model not found/
const BY_HAND = /手动选|手选|by hand|one of its own models|Model not selected/

const windows = (percent = 5) => [{ key: 'rolling', percent, status: percent < 100 ? 'ok' : 'rate-limited', resetsAt: new Date(Date.now() + HOUR).toISOString() }]
const keyName = (ref: string) => 'KEY_' + ref.toUpperCase().replaceAll('-', '_')
const CORE: Record<string, [ref: string, baseURL: string, model: string]> = {
  [GO]: ['opencode-go', 'https://opencode.ai/inference/go/openai/v1', 'deepseek-v4.1-flash'],
  [OLLAMA]: ['ollama-cloud', 'https://ollama.com/v1', 'deepseek-v4.1-flash:1214'],
  [OFFICIAL]: ['deepseek', 'https://api.deepseek.com/v1', 'deepseek-flash'],
}

let container: HTMLDivElement
const open: Lines[] = []
beforeEach(() => { container = document.createElement('div'); document.body.append(container); setLocale('zh') })
afterEach(() => {
  for (const fn of cleanups.splice(0)) act(() => fn())
  for (const l of open.splice(0)) l.dispose()
  document.body.replaceChildren()
  resetLocaleForTests()
})

/** One DSH. Go and Ollama have their rows from the start; an account is behind them only when named here. */
function desk(...added: string[]) {
  const providers: Record<string, { baseURL: string; models: { id: string }[] }> = {}
  const plan: EndpointPlan = structuredClone(defaultEndpoints()), refs: Record<string, string> = {}
  for (const route of added) {
    const core = CORE[route], p = getCatalogProfile(route), ref = refs[route] = core?.[0] ?? p!.defaultProvider!
    providers[ref] = { apiKeyEnv: keyName(ref), api: 'openai-completions', baseURL: core?.[1] ?? p!.exactBases[0]!,
      models: core ? [{ id: core[2] }] : p!.supportedModelIds.map(id => ({ id })) } as never
    if (plan.endpoints.some(e => e.route === route)) continue
    plan.groups.push({ id: 'g-' + route, route, label: '默认账号', limit: 2 } as never)
    plan.endpoints.push({ id: route, route, group: 'g-' + route, label: '接入点 1', limit: 2, enabled: true, providerRef: ref,
      ...route === OFFICIAL ? { paidApproved: true } : {} } as never)
  }
  let kept = plan
  const ticked = new Set<string>(), reads: Record<string, () => object | string> = {}
  const registry = createChannelRegistry(() => providers as never, () => kept.endpoints as never)
  const target = (ep: never, model?: string) => {
    const { target: { ref, ...t } } = routeProfile(() => providers as never, ep, registry, undefined, model === undefined ? undefined
      : (profile, name) => otherModels(profile, registry.matchProvider(name, profile), name, LIVE_CONTEXT_WINDOW).get(model))
    return { ...t, provider: ref }
  }
  const lines = new Lines({
    registry, target, models: () => [...ticked],
    configuredModels: (ep: { providerRef?: string }) => providers[ep.providerRef!]?.models,
    store: { read: () => structuredClone(kept), save: (next: EndpointPlan) => structuredClone(kept = { ...structuredClone(next), revision: kept.revision + 1 }) },
    keyStamp: async (ep: { providerRef?: string }) => 'stamp ' + ep.providerRef,
    check: async (ep: { route: string; group: string }) => {
      const said = reads[ep.route]?.() ?? (getCatalogProfile(ep.route)?.meterMode === 'none' ? { quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' } : { windows: windows() })
      if (typeof said === 'string') throw Error(said)
      const plan = getCatalogProfile(ep.route), models = providers[refs[ep.route]!]?.models
      const own = plan && models && (!plan.flash1214Ids.length || (plan.overageConsent === 'bailian-personal-plan'
        && !models.some(m => plan.flash1214Ids.includes(m.id)))) ? models[0]?.id : undefined
      return { ...target(ep as never, own), account: ep.group, checkedAt: Date.now(), eligible: true, ...said }
    },
  } as never)
  open.push(lines)
  lines.trackBindings(rows => rows.filter(e => e.providerRef).map(e => ({ id: e.id, provider: e.providerRef!, route: e.route, ref: keyName(e.providerRef!) })))
  const send = (model?: string, options: object = {}) => lines.acquire(SESSION, new AbortController().signal, undefined, undefined, { until: Date.now(), noQuotaWait: true, ...model ? { model } : {}, ...options })
  return {
    lines, reads, ticked, send, provider: (route: string) => providers[refs[route]!]!,
    /** Which line a message leaves with now. The seat is given back unused. */
    goes: (model?: string) => send(model).then(seat => { seat.finish({ state: 'unsent' }); return seat.route }, () => 'nowhere'),
    async says(model?: string): Promise<[zh: string, en: string]> {
      const error = await send(model).then(seat => { seat.finish({ state: 'unsent' }); throw Error('it was taken by ' + seat.route) }, (e: Error & { code?: string }) => e)
      expect(error.code, error.message).toBe('SMART_FLASH_LIVE_NO_ROUTE')
      const [zh, en] = LANGS.map(l => safeFailure(failureOf(error), [], [], l).message)
      expect(en).not.toMatch(/[\u3000-\u30ff\u4e00-\u9fff\uff00-\uffef]/)
      return [zh!, en!]
    },
    edit(route: string, enabled: boolean) { const at = lines.endpointPlan(); lines.save({ ...at, endpoints: at.endpoints.map(e => e.route === route ? { ...e, enabled } : e) }) },
    async panel(lang: Lang = 'zh') {
      setLocale(lang)
      const view = () => lines.view(SESSION) as unknown as LiveViewExt
      const dock = await mountDock(container, view(), { handler: async () => view() })
      await click(dock.trigger())
      const panel = dock.panel()!, box = panel.querySelector('[data-sfl="actionable-issue"]')
      const shown = { header: panel.querySelector('[data-sfl="status"]')?.textContent ?? '', callout: box?.textContent ?? '',
        button: box?.querySelector('button')?.dataset.sfl, all: panel.textContent ?? '' }
      dock.unmount()
      if (lang === 'en') expect(shown.header + shown.callout).not.toMatch(/[\u4e00-\u9fff]/)
      return shown
    },
  }
}
async function ready(...added: string[]) { const d = desk(...added); await d.lines.refresh(); return d }

describe('A MiMo plan alone', () => {
  it.each(MIMO)('%s: tick a model, then select it, and the message goes out', async route => {
    const d = await ready(route)
    expect(await d.says()).toEqual(SAY.tick)
    for (const lang of LANGS) {
      const p = await d.panel(lang)
      expect(p.callout).toMatch(lang === 'zh' ? /不能用 Flash 1214.*「模型菜单里放哪些」勾选一个.*「智能订阅」下面选它/ : /can’t use Flash 1214.*Tick a model under “Models in menu”.*under Smart Subscription/)
      expect(p.button).toBe('issue-endpoints')
      expect(p.all).not.toMatch(RENAME)
      expect(p.all).not.toMatch(/线路不可用|Route unavailable/)
      expect(p.header).not.toMatch(/稍后自动刷新用量|Usage will refresh automatically|稍后自动更新|Will update automatically/)
    }
    d.ticked.add(MIMO_MODEL)
    expect(await d.says()).toEqual(SAY.choose)
    for (const lang of LANGS) {
      const p = await d.panel(lang)
      expect(p.callout).toMatch(lang === 'zh' ? /选「智能订阅」下面你勾选过的模型/ : /select a model you ticked under Smart Subscription/)
      expect(p.callout).not.toMatch(/管理线路和账号|Manage routes/)
      expect(p.button).toBeUndefined()
    }
    expect(await d.goes(MIMO_MODEL)).toBe(route)
    expect(await d.goes(), 'Flash 1214 still goes nowhere: no other model is sent instead').toBe('nowhere')
  })
  it('a tick for another plan’s model is not one of its own', async () => {
    const d = await ready(CN)
    d.ticked.add('qwen4-max')
    expect(await d.says()).toEqual(SAY.tick)
  })
  it('DSH has none of the plan’s models: add one there first', async () => {
    const d = await ready(CN)
    d.ticked.add(MIMO_MODEL)
    for (const models of [[], [{ id: 'my-model' }], [{ id: OLD_FLASH }]]) {
      d.provider(CN).models = models
      expect(await d.says()).toEqual(SAY.add)
      for (const lang of LANGS) {
        const p = await d.panel(lang)
        expect(p.callout).toMatch(lang === 'zh' ? /「设置 → 模型」给这个账号加上套餐支持的模型/ : /Add a model from the plan to this account in DSH Settings → Models/)
        expect(p.button).toBe('issue-settings')
      }
    }
    d.provider(CN).models = [{ id: MIMO_MODEL }]
    expect(await d.says()).toEqual(SAY.choose)
  })
  it('its address in DSH is not the plan’s: nobody is told to tick or add a model', async () => {
    const d = await ready(CN)
    d.provider(CN).baseURL = 'https://api.xiaomimimo.com/v1'
    expect((await d.says())[0]).not.toMatch(BY_HAND)
    expect((await d.panel()).callout).not.toMatch(BY_HAND)
  })
  it('two such plans: the panel names the one nearest to a reply', async () => {
    const d = await ready(CN, SGP)
    d.provider(CN).models = [{ id: 'mimo-v2.6-pro' }]
    expect((await d.panel()).callout).toMatch(/MiMo Token Plan CN 不能用.*勾选一个/)
    d.ticked.add(MIMO_MODEL)
    expect((await d.panel()).callout).toMatch(/MiMo Token Plan SGP 不能用.*你勾选过的模型/)
    expect(await d.says()).toEqual(SAY.choose)
  })
})

describe('Bailian individual account without Flash 1214 in its local model list', () => {
  const short = async (id: string, ...beside: string[]) => {
    const d = desk(id, ...beside)
    d.provider(id).models = [{ id: QIANFAN_MODEL }]
    await d.lines.refresh()
    return d
  }

  it.each([QWEN, 'qwen-token-plan-individual'])('points %s to confirmation, tick, then manual selection', async route => {
    const d = await short(route)
    expect(await d.says()).toEqual(SAY.consent)
    await d.lines.setOverageConsent(route, true)
    await d.lines.refresh()
    expect(await d.says()).toEqual(SAY.tick)
    for (const lang of LANGS) {
      const p = await d.panel(lang)
      expect(p.callout).toMatch(lang === 'zh' ? /勾选一个.*智能订阅/ : /Tick a model.*Smart Subscription/)
      expect(p.all).not.toMatch(RENAME)
    }
    d.ticked.add(QIANFAN_MODEL)
    expect(await d.says()).toEqual(SAY.choose)
    expect(await d.goes(QIANFAN_MODEL)).toBe(route)
    await d.lines.setOverageConsent(route, false)
    expect(await d.says()).toEqual(SAY.consent)
    expect(await d.goes(QIANFAN_MODEL)).toBe('nowhere')
  })

  it('keeps a usable subscription first and leaves explicitly configured 1214 alone', async () => {
    const d = await short(QWEN, GO)
    await d.lines.setOverageConsent(QWEN, true)
    await d.lines.refresh()
    expect(await d.goes()).toBe(GO)
    const connected = await ready(QWEN)
    await connected.lines.setOverageConsent(QWEN, true)
    await connected.lines.refresh()
    expect(await connected.goes()).toBe(QWEN)
    expect((await connected.panel()).all).not.toMatch(BY_HAND)
  })

  it.each(LANGS)('warns about an explicitly enabled official fallback and names the alternative (%s)', async lang => {
    const d = await short(QWEN, OFFICIAL)
    await d.lines.setOverageConsent(QWEN, true)
    await d.lines.refresh()
    const p = await d.panel(lang)
    expect(p.callout).toMatch(lang === 'zh' ? /下一条会用官方余额，会扣费.*手动选它的模型.*不想扣费/ : /will charge your official balance.*select one of its own models.*To avoid charges/)
    expect(p.button).toBe('issue-official-off')
    expect(await d.goes()).toBe(OFFICIAL)
    d.ticked.add(QIANFAN_MODEL)
    expect(await d.goes(QIANFAN_MODEL)).toBe(QWEN)
  })
})

describe('A Qianfan plan alone', () => {
  it('confirm, tick, select: each step is named, and again once the confirmation is withdrawn', async () => {
    const d = await ready(QIANFAN)
    expect(await d.says()).toEqual(SAY.consent)
    for (const lang of LANGS) {
      const p = await d.panel(lang)
      expect(p.callout).toMatch(lang === 'zh' ? /待确认.*勾上确认/ : /not confirmed yet.*after you confirm it/)
      expect(p.all).not.toMatch(RENAME)
    }
    await d.lines.setOverageConsent(QIANFAN, true)
    await d.lines.refresh()
    expect(await d.says()).toEqual(SAY.tick)
    expect((await d.panel()).callout).toMatch(/Qianfan.*不能用 Flash 1214.*勾选一个/)
    d.ticked.add(QIANFAN_MODEL)
    expect(await d.says()).toEqual(SAY.choose)
    expect(await d.goes(QIANFAN_MODEL)).toBe(QIANFAN)
    await d.lines.setOverageConsent(QIANFAN, false)
    expect(await d.says()).toEqual(SAY.consent)
    expect((await d.says(QIANFAN_MODEL))[0]).toBe('订阅账号还没确认。请点输入栏的闪电，到「管理线路和账号」勾上它的确认。')
  })
  it('without a model of the plan, confirming would not help yet', async () => {
    const d = await ready(QIANFAN)
    d.provider(QIANFAN).models = [{ id: 'my-model' }]
    expect(await d.says()).toEqual(SAY.add)
  })
  it.each([[[OLD_FLASH]], [[OLD_FLASH, QIANFAN_MODEL]]])('an upgraded entry with %j keeps its own notice and never charges by itself', async ids => {
    const d = await ready(QIANFAN, OFFICIAL)
    d.provider(QIANFAN).models = ids.map(id => ({ id }))
    expect(await d.goes()).toBe('nowhere')
    expect((await d.says())[0]).toBe('千帆个人版尚未核实 Flash 1214，这条消息没有使用官方余额。若套餐包含 Flash 1017，请在 DSH「设置 → 模型」添加 deepseek-v4.1-flash-1017 并手动选择。')
    const p = await d.panel()
    expect(p.callout).toMatch(/尚未核实 Flash 1214，不会自动使用官方余额.*1017/)
    expect(p.all).not.toMatch(/下一条会用官方余额|可能用官方余额扣费/)
  })
})

describe('Beside other accounts', () => {
  it('a working subscription takes the message, and its way back stays', async () => {
    const d = await ready(GO, CN)
    expect(await d.goes()).toBe(GO)
    expect((await d.panel()).callout).toBe('')
    d.lines.pick(SESSION, CN, 'user')
    expect(await d.goes()).toBe(GO)
    for (const lang of LANGS) {
      const p = await d.panel(lang)
      expect(p.callout).toMatch(lang === 'zh' ? /勾选一个.*也可以切回「自动」/ : /Tick a model.*switch to Auto/)
      expect(p.button).toBe('issue-pick-auto')
    }
  })
  it('a refused key is said, on either account', async () => {
    const d = await ready(GO, CN)
    ;(await d.send()).finish({ state: 'refused', reason: 'auth' })
    const [zh] = await d.says()
    expect(zh).toMatch(/密钥无效.*核对密钥/)
    expect(zh).not.toMatch(BY_HAND)
    expect(zh).not.toMatch(RENAME)
  })
  it.each(['SERVICE_HTTP_401', 'INVALID_CREDENTIAL'])('its own key is refused (%s): that comes before picking a model', async code => {
    const d = desk(CN)
    d.reads[CN] = () => code
    await d.lines.refresh()
    const [zh, en] = await d.says()
    expect(zh).toMatch(/密钥无效.*核对密钥/)
    expect(en).toMatch(/key/i)
    const p = await d.panel()
    expect(p.callout).toMatch(/密钥无效.*核对密钥/)
    expect(p.all).not.toMatch(BY_HAND)
    delete d.reads[CN]
    await d.lines.refresh()
    expect(await d.says()).toEqual(SAY.tick)
  })
  it('a check of its billing comes first too', async () => {
    const d = desk(CN)
    d.reads[CN] = () => 'SUBSCRIPTION_UNPROVEN'
    await d.lines.refresh()
    expect((await d.says())[0]).toMatch(/计费状态需要核对/)
    expect((await d.panel()).callout).toMatch(/计费待核对/)
  })
  it('a used-up or limited Go keeps its queue and its own words', async () => {
    const d = await ready(GO, CN)
    ;(await d.send()).finish({ state: 'refused', reason: 'rate' })
    const [limited] = await d.says()
    expect(limited).toMatch(/限流中/)
    expect(limited).not.toMatch(/勾选|核对模型名/)
    const stop = new AbortController(), waiting = d.lines.acquire(SESSION, stop.signal).catch(() => 'stopped')
    await new Promise(r => setTimeout(r, 0))
    expect(d.lines.waiting(SESSION)?.reason).toBe('rate_limited')
    stop.abort()
    await waiting
    d.reads[GO] = () => ({ eligible: false, windows: windows(100) })
    await d.lines.refresh()
    const [used] = await d.says()
    expect(used).toMatch(/额度用完/)
    expect(used).not.toMatch(/勾选|核对模型名/)
  })
  it('Go just failed and there is nowhere to hand over to: what to do about Go is said, nothing about names', async () => {
    const d = await ready(GO, CN), route = d.lines.endpointPlan().endpoints.find(e => e.route === GO)!
    const then = failureOf(await d.send(undefined, { exclude: [GO], excludeEndpoints: [route.id] }).catch(e => e))
    const from = { code: 'RATE_LIMIT', status: 429, message: 'too many requests' }
    expect(toldOf(then).noLine).toBeDefined()
    const said = safeFailure(tell({ ...from }, { from, then })).message
    expect(said).toMatch(/^这条线路限流中，多半是请求太频繁。请稍后再发。/)
  })
  it('an Ollama account with a wrong model name still has that name to check', async () => {
    const d = await ready(OLLAMA, CN)
    d.provider(OLLAMA).models = [{ id: 'gemma5' }]
    expect((await d.says())[0]).toBe('这条线路暂时用不了（找不到模型）。请到 DSH「设置 → 模型」核对模型名，改好后再发一次。')
  })
  it('an account that only waits for its confirmation answers with Flash 1214, so it comes first', async () => {
    const d = await ready(QWEN, CN)
    expect((await d.says())[0]).toBe('订阅账号还没确认。请点输入栏的闪电，到「管理线路和账号」勾上它的确认。')
  })
  it.each(LANGS)('an official balance that is on still pays, and the panel still warns (%s)', async lang => {
    const d = await ready(CN, OFFICIAL)
    expect(await d.goes()).toBe(OFFICIAL)
    const p = await d.panel(lang)
    expect(p.callout).toMatch(lang === 'zh' ? /下一条会用官方余额，会扣费.*手动选它的模型.*不想扣费/ : /will charge your official balance.*select one of its own models.*To avoid charges/)
    expect(p.callout).not.toMatch(/自动切回|switch back automatically/)
    expect(p.button).toBe('issue-official-off')
  })
  it('switched off is still switched off', async () => {
    const d = await ready(CN)
    d.edit(CN, false)
    expect((await d.says())[0]).toBe('没有开着的订阅账号。请点输入栏的闪电，到「管理线路和账号」打开一个。')
  })
  it('a plan Smart Flash never sends with is not offered for picking', async () => {
    expect((await (await ready(KIMI)).says())[0]).not.toMatch(BY_HAND)
  })
})

describe('Right after adding the account', () => {
  const plan = (route: string) => ({ subscription: route, displayName: '我的账号' }) as unknown as AccountPlan
  const text = (route: string, bound: object, lang: Lang) => { setLocale(lang); const s = checkResult(plan(route), bound); return s.kind === 'idle' ? '' : s.text() }
  it.each(MIMO)('%s: usage was checked, and a model has to be selected', route => {
    expect(text(route, { verified: true }, 'zh')).toBe('已加上「我的账号」。已查到用量。它不能用 Flash 1214，要手动选模型：到「管理线路和账号」的「模型菜单里放哪些」勾选一个，再到模型菜单的「智能订阅」下面选它。')
    expect(text(route, { verified: true }, 'en')).toMatch(/Usage check passed\. It can’t use Flash 1214\. Tick a model .* select it under Smart Subscription/)
    expect(text(route, { verified: true }, 'en')).not.toMatch(/ready to use/)
    expect(text(route, { verified: true, reason: 'QUOTA_LOW' }, 'zh')).toBe('已加上「我的账号」。额度用完，暂时不会用它。')
    expect(text(route, { verified: false, reason: 'SERVICE_HTTP_401' }, 'zh')).toMatch(/密钥没通过检查/)
    expect(text(route, { verified: false, reason: 'SERVICE_HTTP_503' }, 'zh')).toMatch(/没查到额度/)
  })
  it('Qianfan: confirm, tick and select', () => {
    const bound = { verified: false, reason: 'UNSUPPORTED_QUOTA_KIND' }
    expect(text(QIANFAN, bound, 'zh')).toBe('「我的账号」已加上，还没开始用。请点输入栏的闪电，到「管理线路和账号」勾上它的确认，再勾选要用的模型，然后到模型菜单的「智能订阅」下面选它。')
    expect(text(QIANFAN, bound, 'en')).toMatch(/confirm it in Manage routes & accounts\. Tick a model there too, then select it under Smart Subscription/)
  })
  it('keeps prepaid confirmation and usage readings distinct', () => {
    const prepaid = { verified: true }
    const route = 'stepfun-step-plan-global'
    expect(text(route, prepaid, 'zh')).toMatch(/已核实为预付费.*不提供用量读数.*勾上它的确认/)
    expect(text(route, prepaid, 'en')).toMatch(/Prepaid billing confirmed.*does not report usage.*confirm it/)
  })
  it('describes usage checks for plans with Flash 1214', () => {
    expect(text('stepfun-step-plan-cn', { verified: true }, 'zh')).toBe('已加上「我的账号」。已查到用量。')
    expect(text(GO, { verified: true }, 'zh')).toBe('已加上「我的账号」。已查到用量。用 1214 前先在 Privacy › Regions 选 Global。')
    expect(text(QWEN, { verified: false, reason: 'UNSUPPORTED_QUOTA_KIND' }, 'zh')).toBe('「我的账号」已加上，还没开始用。请点输入栏的闪电，到「管理线路和账号」勾上它的确认。')
  })
})
