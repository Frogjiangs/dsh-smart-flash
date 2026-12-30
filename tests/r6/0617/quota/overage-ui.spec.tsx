// @vitest-environment jsdom
/** Each plan risk has its own notice: Ark postpaid overage, Alibaba paid packs, MiniMax credit packs, and Bailian's coding-tools-only rule. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
// @ts-ignore The published CLI has no declaration file.
import { runCli } from '../../../../scripts/smart-flash-cli.mjs'
import { createChannelRegistry, discoverChannels } from '../../../../subscription/channels.ts'
import { DiscoveredChannels } from '../../../../subscription/client-channels.tsx'
import { resetLocaleForTests, setLocale } from '../../../../subscription/client-i18n.ts'
import { QuotaProbeButton, QuotaProbeCard } from '../../../../subscription/client-quota-probe.tsx'
import { formatQuotaProbeResult, planNoticeKey } from '../../../../subscription/probe-format-i18n.mjs'
import { CATALOG_PROFILES_0615, getCatalogProfile } from '../../../../subscription/profiles/catalog-0615.mjs'
import { runQuotaReadProbe, type QuotaProbeOptions, type QuotaProbeResult } from '../../../../subscription/quota-probe.mjs'
import { cleanups, click, defaultPlan, makeView, mountDock } from '../../subscription-ui/fixture.tsx'
import { savedRow, secret } from './preview-host.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const ARK = 'volcengine-ark-coding', AGENT = 'volcengine-ark-agent', RAW = 'upstream-code-must-never-escape'
const LANGS = ['en', 'zh'] as const
// Written out by hand, so a wording change is reviewed here too.
const words = {
  arkCoding: { en: /Ark Coding Plan is reported to pause.*overage options are unverified.*neither automatic nor manual routing will use it/, zh: /现有资料称火山方舟 Coding Plan.*规则尚未核实.*自动和手动选路都不会使用它/ },
  ark: { en: /Ark may switch to postpaid billing.*cannot be confirmed online, so neither automatic nor manual routing will use it/, zh: /火山方舟.*后付费.*无法在线确认，因此自动和手动选路都不会使用它/ },
  pack: { en: /paid add-on packs.*neither automatic nor manual routing/, zh: /付费附加包.*自动和手动选路都不会使用/ },
  bailianPersonal: { en: /Bailian Token Plan Personal.*only after you confirm it/, zh: /阿里云百炼个人套餐.*勾上确认，才会用它/ },
  credit: { en: /MiniMax takes from your paid credit packs.*used only after you confirm it/, zh: /MiniMax.*接着扣你买的积分包.*勾上确认，才会用它/ },
  tools: { en: /Bailian Coding Plan is for interactive coding tools only/, zh: /百炼编程套餐仅限在交互式编程工具中使用/ },
}
type Notice = keyof typeof words
const marker = { arkCoding: 'plan-warning', ark: 'plan-warning', pack: 'paid-pack-warning', bailianPersonal: 'plan-warning', credit: 'plan-warning', tools: 'plan-warning' }
const CODES = ['paid-addon-packs-auto-deducted', 'verify-paid-addon-packs', 'verify-overage-postpaid', 'interactive-coding-tools-only',
  'paid-credit-packs-auto-deducted', 'ark-coding-overage-unconfirmed', RAW]

let el: HTMLDivElement, root: Root
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  act(() => root.unmount())
  document.body.replaceChildren()
  resetLocaleForTests()
})

/** The only notice inside `box`, with the right marker and none of the other products' words. */
function expectNotice(box: Element, want: Notice | undefined, lang: typeof LANGS[number]) {
  const notices = [...box.querySelectorAll('[data-sfl="paid-pack-warning"],[data-sfl="plan-warning"]')]
  expect(notices.map(n => n.getAttribute('data-sfl'))).toEqual(want ? [marker[want]] : [])
  for (const key of Object.keys(words) as Notice[]) expect(words[key][lang].test(notices[0]?.textContent ?? ''), key).toBe(key === want)
  for (const code of CODES) expect(box.innerHTML).not.toContain(code)
}

it('maps every catalog code to one notice and ignores anything else', () => {
  expect(CODES.map(planNoticeKey)).toEqual(['paidPack', 'paidPack', 'overagePostpaid', 'codingToolsOnly', 'paidCreditPack', 'arkCodingUnconfirmed', undefined])
  for (const code of ['toString', '__proto__', '', ' verify-overage-postpaid', null, 7, {}]) expect(planNoticeKey(code as string)).toBeUndefined()
  // A code added to the catalog without a notice would silently hide its risk.
  for (const p of CATALOG_PROFILES_0615) if (p.overageWarning) expect(planNoticeKey(p.overageWarning), p.id).toBeDefined()
})

it.each<[id: string, want: Notice]>([
  [ARK, 'arkCoding'], [AGENT, 'ark'], ['qwen-token-plan-cn', 'pack'], ['qwen-bailian-token-global', 'pack'], ['qwen-token-plan-individual', 'bailianPersonal'],
  // The catalog code must win over the paid pack fallback for Bailian names.
  ['bailian-coding-cn', 'tools'],
])('%s gets the same notice in the CLI and the card, without a request', async (id, want) => {
  for (const lang of LANGS) {
    const fetchImpl = vi.fn()
    let result: QuotaProbeResult | undefined
    const cli = await runCli(['probe', id, '--lang', lang], {
      env: { SMART_FLASH_API_KEY: secret },
      runQuotaReadProbe: async (options: QuotaProbeOptions) => {
        return result = await runQuotaReadProbe({ ...options, fetchImpl })
      },
    })
    expect(cli).toMatchObject({ ok: false, reasonCode: 'UNSUPPORTED_QUOTA_KIND', billingGuard: 'warn-hybrid' })
    expect(cli.warning).toMatch(words[want][lang])
    expect(cli.lines).toContain(cli.warning)
    for (const hidden of CODES) expect(JSON.stringify(cli)).not.toContain(hidden)
    act(() => root.render(<QuotaProbeCard result={result!} lang={lang}/>))
    expectNotice(el, want, lang)
    // The billing line above the notice must not say that Ark charges Alibaba packs either.
    if (want === 'ark' || want === 'arkCoding') expect(cli.text + el.textContent).not.toMatch(words.pack[lang])
    expect(fetchImpl).not.toHaveBeenCalled()
  }
})

it('never prints an unknown code', () => {
  for (const lang of LANGS) {
    const result = { ok: false, adapterId: ARK, billingGuard: 'warn-hybrid' as const, overageWarning: RAW }
    expect(formatQuotaProbeResult(result, lang)).not.toHaveProperty('warning')
    act(() => root.render(<QuotaProbeCard result={result} lang={lang}/>))
    expectNotice(el, undefined, lang)
  }
})

it('labels each discovered provider by its own plan', () => {
  const rows = Object.fromEntries([ARK, 'qwen-token-plan-cn', 'mimo-cn-personal', 'minimax-m-plan-global'].map(id => [id, savedRow(id)]))
  const found = discoverChannels(rows, createChannelRegistry(() => rows))
  const items = [...found, { ...found.find(d => d.providerId === ARK)!, providerId: 'odd', overageWarning: RAW as never }]
  for (const lang of LANGS) {
    act(() => {
      setLocale(lang)
      root.render(<DiscoveredChannels items={items} unbound={undefined} locked={false} removals={new Map()} saves={{ of: () => undefined } as never}/>)
    })
    for (const [id, want] of [[ARK, 'arkCoding'], ['qwen-token-plan-cn', 'pack'], ['mimo-cn-personal', undefined], ['minimax-m-plan-global', 'credit'], ['odd', undefined]] as const)
      expectNotice(el.querySelector(`[data-sfl-discovered="${id}"]`)!, want, lang)
    for (const id of [ARK, 'qwen-token-plan-cn'] as const) {
      const card = el.querySelector(`[data-sfl-discovered="${id}"]`)!
      const reason = card.querySelector('[data-sfl="discovered-reason"]')!.textContent ?? ''
      expect(reason, id).not.toMatch(/发出去才知道够不够|until a request is sent/i)
      expect(card.textContent ?? '', id).toMatch(lang === 'en' ? /neither automatic nor manual routing will use/i : /自动和手动选路都不会使用/)
      if (lang === 'en') expect(card.textContent ?? '', id).not.toMatch(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/)
    }
  }
})

it('keeps quota checks separate from Flash routing on discovered cards', () => {
  const ids = ['qwen-token-plan-cn', 'qwen-bailian-token-global', ARK,
    'qwen-token-plan-individual', 'mimo-cn-personal', 'nanogpt-subscription', 'minimax-m-plan-global']
  const rows = Object.fromEntries(ids.map(id => [id, savedRow(id)]))
  const found = discoverChannels(rows, createChannelRegistry(() => rows))
  const coding = { ...found[0]!, providerId: 'legacy', route: 'bailian-coding-cn', model: 'glm-5',
    status: 'opt-in-required' as const, overageWarning: 'interactive-coding-tools-only' as const }
  for (const lang of LANGS) {
    act(() => {
      setLocale(lang)
      root.render(<DiscoveredChannels items={[...found, coding]} unbound={undefined} locked={false}
        removals={new Map()} saves={{ of: () => undefined } as never}/>)
    })
    expect(el.querySelectorAll('[data-sfl-discovered]')).toHaveLength(ids.length + 1)
    expect(el.querySelector('[data-sfl="join-provider"]')).toBeNull()
    expect(el.textContent).not.toMatch(/Add to routing|发出去才知道|until a request is sent|启用选路前|before enabling routing/)
    expect(el.querySelector('[data-sfl-discovered="legacy"]')!.textContent).toContain('Flash 1214')
    for (const id of ids.slice(0, 3)) expect(el.querySelector('[data-sfl-discovered="' + id + '"] [data-sfl="add-provider"]')).toBeNull()
    for (const id of ids.slice(3)) expect(el.querySelector('[data-sfl-discovered="' + id + '"] [data-sfl="add-provider"]')).toBeTruthy()
    if (lang === 'en') expect(el.textContent).not.toMatch(/[\u3400-\u9fff]/)
  }
})

it('labels each enrolled plan on the accounts page', async () => {
  const base = defaultPlan()
  const plans = [[ARK, 'arkCoding', 'ark-coding-overage-unconfirmed'], [AGENT, 'ark', 'verify-overage-postpaid'], ['qwen-token-plan-cn', 'pack', 'paid-addon-packs-auto-deducted'],
    ['bailian-coding-cn', 'tools', 'interactive-coding-tools-only'], ['bailian-coding-plan', undefined, RAW]] as const
  const view = makeView({
    endpointPlan: {
      ...base,
      groups: [...base.groups, ...plans.map(([route]) => ({ id: route + '-main', route, label: 'Lab', limit: 2 }))],
      endpoints: [...base.endpoints, ...plans.map(([route]) =>
        ({ id: route + '-1', label: 'Lab', route, group: route + '-main', limit: 2, enabled: true, providerRef: route }))],
    },
    channels: plans.map(([route, , code]) => ({
      id: route, name: getCatalogProfile(route)!.name, shortName: getCatalogProfile(route)!.shortName, defaultProvider: route,
      billing: 'unknown', enrollment: 'opt-in', quota: 'none', enabled: true, limit: 2, limitSource: 'default', overageWarning: code as never,
    })),
  })
  for (const lang of LANGS) {
    act(() => setLocale(lang))
    const box = document.createElement('div')
    document.body.append(box)
    const dock = await mountDock(box, view)
    await click(dock.trigger())
    await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    for (const [route, want] of plans) expectNotice(dock.panel()!.querySelector(`[data-sfl-parent="${route}"]`)!, want, lang)
    for (const fn of cleanups.splice(0)) act(() => { fn() })
    document.body.replaceChildren(el)
  }
})

it.each<[providerRef: string, route: string | undefined, want: Notice | undefined]>([
  [ARK, undefined, 'arkCoding'], [ARK + '-2', undefined, 'arkCoding'], [AGENT, undefined, 'ark'], ['qwen-token-plan-cn-2', undefined, 'pack'],
  // The bound route decides. A name chosen by the user must not turn Ark into an Alibaba plan, or the reverse.
  ['qwen-lab', ARK, 'arkCoding'], ['qwen-lab', AGENT, 'ark'], [ARK, 'qwen-token-plan-cn', 'pack'], ['qwen-lab', 'nanogpt-subscription', undefined],
  // Similar names are not catalog plans.
  ['qwen-lab', undefined, undefined], ['volcengine', undefined, undefined], ['minimax', undefined, undefined],
  ['qwen-token-plan-individual', undefined, 'bailianPersonal'], ['minimax-m-plan-cn-2', undefined, 'credit'],
])('saved name %s on route %s picks only the matching notice', (providerRef, route, want) => {
  const api = { host: vi.fn(), remotes: { settings: { describe: vi.fn() }, llm: { listConfigurableProviders: vi.fn() } } }
  for (const lang of LANGS) {
    act(() => {
      setLocale(lang)
      root.render(<QuotaProbeButton api={api} providerRef={providerRef} route={route} accountName="lab"/>)
    })
    expectNotice(el, want, lang)
  }
  act(() => root.render(<QuotaProbeButton api={api} providerRef={providerRef} route={route} accountName="lab" warningShown/>))
  expectNotice(el, undefined, 'zh')
  expect(api.host).not.toHaveBeenCalled()
})
