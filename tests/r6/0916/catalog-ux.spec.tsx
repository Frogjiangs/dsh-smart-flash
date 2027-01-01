// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AddAccountDialog, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { PlanGuideDetails, PlanSummary } from '../../../subscription/client-plan-guide.tsx'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { click } from '../subscription-ui/fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const UNVERIFIED_PLANS = [
  'synthetic', 'chutes-subscription', 'venice-subscription', 'baidu-qianfan-token-personal',
  'zenmux-builder', 'kimi-code-plan-cn', 'kimi-code-plan-global', 'volcengine-ark-coding', 'volcengine-ark-agent',
] as const
const NANOGPT_FLAT_MODELS = [
  'deepseek/deepseek-v4-flash-latest',
  'deepseek/deepseek-v4-flash-latest:thinking',
  'deepseek/deepseek-v4-flash-latest-thinking',
  'deepseek-v4-flash-latest',
  'deepseek-v4-flash-latest:thinking',
  'deepseek-v4-flash-latest-thinking',
] as const
const NANOGPT_UNVERIFIED_MODELS = [
  undefined,
  'flash-1214',
  'deepseek-v4.1-flash-1214',
  'deepseek/deepseek-v4.1-flash-1214',
  'deepseek/deepseek-v4.1-flash-1214:thinking',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4.1-flash:thinking',
] as const

let el: HTMLDivElement
let root: Root

let nowMs = Date.parse('2026-12-30T02:00:00Z')

beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
  setLocale('zh')
  nowMs = Date.parse('2026-12-30T02:00:00Z')
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
})

afterEach(() => {
  act(() => root.unmount())
  el.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetLocaleForTests()
})

const sel = <E extends HTMLElement = HTMLElement>(id: string) => el.querySelector<E>('[data-sfl="' + id + '"]')
const showSummary = (route: string, model?: string) => act(() => root.render(<PlanSummary route={route} model={model} />))

async function openDialog(lang: 'zh' | 'en', providers: Record<string, unknown> = {}, route?: string) {
  act(() => setLocale(lang))
  const forbidden = vi.fn(async () => { throw Error('Unexpected I/O') })
  vi.stubGlobal('fetch', forbidden)
  const api: AccountsApi = {
    host: vi.fn(async (cmd: unknown) => (cmd as { kind?: string }).kind === 'accountCatalog' ? { models: [] } : forbidden()),
    remotes: {
      llm: {
        listConfigurableProviders: async () => ({
          ok: true,
          value: Object.entries(providers).map(([provider, p]) => ({
            provider, displayName: (p as { displayName?: string }).displayName ?? provider, settingsNs: 'llm-pi-ai',
          })),
        }),
      },
      settings: {
        describe: async () => ({ ok: true, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers } }] } }),
        mutate: forbidden,
      },
      credentials: { set: forbidden },
    },
  }
  await act(async () => root.render(<AddAccountDialog api={api} subscriptions route={route} onClose={() => {}} />))
}

async function setField(id: string, value: string) {
  const node = sel<HTMLInputElement | HTMLSelectElement>(id)!
  const select = node instanceof HTMLSelectElement
  const proto = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(node, value)
    node.dispatchEvent(new Event(select ? 'change' : 'input', { bubbles: true }))
  })
}

for (const lang of ['zh', 'en'] as const) {
  const en = lang === 'en'

  it(lang + ' · PlanSummary reminds about unverified peak rules for plans without peak schedules', () => {
    setLocale(lang)
    for (const route of UNVERIFIED_PLANS) {
      const model = getCatalogProfile(route)?.supportedModelIds[0]
      showSummary(route, model)
      const text = sel('plan-time')?.textContent ?? ''
      expect(text, route).toMatch(en ? /peak.*unverified|unverified.*peak/i : /尚未核实.*高峰|未核实.*高峰/)
      if (en) expect(text, route).not.toMatch(/[\u4e00-\u9fff]/)
    }
    for (const hidden of ['custom-5', 'deepseek-official', '']) {
      showSummary(hidden)
      expect(sel('plan-time'), hidden).toBeNull()
    }
  })

  it(lang + ' · PlanSummary is model-aware for NanoGPT and never contradicts the six 1x v4-flash-latest variants', () => {
    setLocale(lang)
    for (const model of [...NANOGPT_FLAT_MODELS, 'DEEPSEEK/DEEPSEEK-V4-FLASH-LATEST:THINKING']) {
      showSummary('nanogpt-subscription', model)
      const text = sel('plan-time')?.textContent ?? ''
      expect(text, model).toMatch(en ? /all-day.*×1/i : /全天.*×1/)
      expect(text, model).not.toMatch(en ? /unverified|unconfirmed/i : /未核实/)
    }
    for (const model of NANOGPT_UNVERIFIED_MODELS) {
      showSummary('nanogpt-subscription', model)
      const text = sel('plan-time')?.textContent ?? ''
      expect(text, String(model)).toMatch(en ? /peak.*unverified/i : /尚未核实.*高峰/)
      expect(text, String(model)).toMatch(/v4-flash-latest/)
      expect(text, String(model)).toMatch(/1×|×1/)
      if (en) expect(text, String(model)).not.toMatch(/[\u4e00-\u9fff]/)
    }
    // Past 90-day expiry: stop quoting ×1 for both flat and unverified NanoGPT models.
    nowMs = Date.parse('2027-04-01T02:00:00Z')
    showSummary('nanogpt-subscription', 'deepseek/deepseek-v4-flash-latest')
    expect(sel('plan-time')?.textContent).toMatch(en ? /expired/i : /过期/)
    expect(sel('plan-time')?.textContent).not.toContain('×')
    showSummary('nanogpt-subscription', 'deepseek/deepseek-v4.1-flash-1214')
    expect(sel('plan-time')?.textContent).toMatch(en ? /peak.*unverified/i : /尚未核实.*高峰/)
    expect(sel('plan-time')?.textContent).not.toMatch(/1×|×1/)
  })

  it(lang + ' · AddAccountDialog distinguishes MiMo SGP vs AMS outside details and marks Chinese-only overseas links in English', async () => {
    await openDialog(lang)
    await setField('acc-provider', 'xiaomi-token-plan-sgp')
    const sgpNote = sel('acc-plan-note')?.textContent ?? ''
    const sgpKeyLabel = sel('acc-key-page')?.textContent ?? ''
    expect(sel<HTMLDetailsElement>('acc-details')?.open).toBe(false)
    expect(sgpNote).toMatch(en ? /Singapore.*token-plan-sgp/ : /新加坡.*token-plan-sgp/)
    expect(sgpKeyLabel).toContain('mimo.mi.com/docs/zh-CN/tokenplan/Token Plan/quick-access')
    if (en) {
      expect(sgpKeyLabel).toContain('(Chinese)')
      expect(el.textContent).not.toMatch(/[\u4e00-\u9fff]/)
    } else {
      expect(sgpKeyLabel).not.toContain('(Chinese)')
    }

    await setField('acc-provider', 'xiaomi-token-plan-ams')
    const amsNote = sel('acc-plan-note')?.textContent ?? ''
    const amsKeyLabel = sel('acc-key-page')?.textContent ?? ''
    expect(amsNote).toMatch(en ? /Amsterdam.*token-plan-ams/ : /阿姆斯特丹.*token-plan-ams/)
    expect(amsNote).not.toBe(sgpNote)
    if (en) expect(amsKeyLabel).toContain('(Chinese)')

    // Check embedded links inside PlanGuideDetails without hideLink too.
    act(() => root.render(<PlanGuideDetails route="mimo-sgp" embedded />))
    const links = [...el.querySelectorAll<HTMLAnchorElement>('[data-sfl="plan-official-links"] a')]
    expect(links).toHaveLength(4)
    for (const a of links) {
      if (a.href.includes('/zh-CN/')) {
        expect(a.getAttribute('hreflang')).toBe('zh-CN')
        if (en) expect(a.textContent).toContain('(Chinese)')
        else expect(a.textContent).not.toContain('(Chinese)')
      } else {
        expect(a.href).toBe('https://mimo.mi.com/docs/en/price/token-plan')
        expect(a.textContent).not.toContain('(Chinese)')
      }
    }
  })
}

it('PlanSummary updates reactively on locale change and reflects the selected NanoGPT model in AddAccountDialog', async () => {
  showSummary('zenmux-builder', 'deepseek/deepseek-v4.1-flash')
  expect(sel('plan-time')?.textContent).toContain('尚未核实')
  act(() => setLocale('en'))
  expect(sel('plan-time')?.textContent).toMatch(/unverified/i)

  // Existing NanoGPT account configured only with a v4-flash-latest model shows all-day 1x outside details.
  await openDialog('zh', {
    'nanogpt-subscription': {
      displayName: 'NanoGPT',
      baseURL: 'https://api.nano-gpt.com/api/v1',
      api: 'openai-completions',
      apiKeyEnv: 'NANO_KEY',
      models: [{ id: 'deepseek/deepseek-v4-flash-latest' }],
    },
  }, 'nanogpt-subscription')
  expect(sel<HTMLDetailsElement>('acc-details')?.open).toBe(false)
  expect(sel('plan-time')?.textContent).toContain('全天扣额 ×1')
})

it('AddAccountDialog blocks company roots in custom mode, allows valid subpaths, and handles 阶跃stepplan search', async () => {
  await openDialog('zh', {
    'custom-2': {
      displayName: '备用1号',
      baseURL: 'https://gateway.example/v1',
      api: 'openai-completions',
      apiKeyEnv: 'OWN_KEY',
      models: [{ id: 'own-model' }],
    },
  })
  await setField('acc-search', '阶跃stepplan')
  const options = Array.from(sel<HTMLSelectElement>('acc-provider')!.options, o => o.value).filter(Boolean).sort()
  expect(options).toEqual(['stepfun-step-plan-cn', 'stepfun-step-plan-global'])
  expect(sel<HTMLSelectElement>('acc-provider')!.value).toBe('')

  await setField('acc-search', '2号')
  expect(sel('acc-search-empty')).toBeTruthy()
  await setField('acc-search', '备用1号')
  expect(sel<HTMLSelectElement>('acc-provider')!.value).toBe('custom-2')

  await click(sel('acc-mode-custom')!)
  await setField('acc-name', 'Custom test')
  await setField('acc-custom-model', 'model-a')
  for (const rootUrl of ['https://aliyun.com', 'https://baidu.com', 'https://tencent.com', 'https://volcengine.com', 'https://mi.com']) {
    await setField('acc-custom-url', rootUrl)
    expect(sel<HTMLInputElement>('acc-key')!.disabled, rootUrl).toBe(true)
    expect(sel<HTMLButtonElement>('acc-submit')!.disabled, rootUrl).toBe(true)
    expect(sel('acc-detected'), rootUrl).toBeTruthy()
  }
  await setField('acc-custom-url', 'https://mi.com/v1')
  expect(sel<HTMLInputElement>('acc-key')!.disabled).toBe(false)
  expect(sel<HTMLButtonElement>('acc-submit')!.disabled).toBe(false)
})
