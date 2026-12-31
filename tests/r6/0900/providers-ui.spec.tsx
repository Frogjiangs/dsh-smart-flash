// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AddAccountDialog } from '../../../subscription/client-accounts.tsx'
import { EndpointEditor } from '../../../subscription/client-endpoints.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { windowsOf } from '../../../subscription/client-live-helpers.ts'
import { QuotaProbeCard } from '../../../subscription/client-quota-probe.tsx'
import { planNoticeKey } from '../../../subscription/probe-format-i18n.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { defaultPlan } from '../subscription-ui/fixture.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let el: HTMLDivElement, root: Root
beforeEach(() => {
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  resetLocaleForTests()
})

const makeAccountsApi = () => ({
  remotes: {
    llm: { listConfigurableProviders: async () => ({ ok: true as const, value: [] }) },
    settings: {
      describe: async () => ({ ok: true as const, value: { namespaces: [{ ns: 'llm-pi-ai', revision: 1, value: { providers: {} } }] } }),
      mutate: async () => ({ ok: true as const, value: {} }),
    },
    credentials: { set: async () => ({ ok: true as const, value: {} }) },
  },
  host: async () => ({ models: null }),
})

async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('0900 UI: Add Account search, key pages, ToS one-liners & Go Teams warning', () => {
  it('searches StepFun, Chutes, MiniMax, Tencent & Ark by CN/EN/pinyin and shows keyPage + ToS + Go Teams', async () => {
    const api = makeAccountsApi()
    await act(async () => {
      setLocale('zh')
      root.render(<AddAccountDialog api={api} onClose={() => {}} subscriptions />)
    })
    await act(async () => { await Promise.resolve() })
    // Default selected opencode-go displays Go Teams warning & ToS
    expect(el.querySelector('[data-sfl="acc-plan-note"]')?.textContent).toMatch(/团队版（Go Teams）/)
    expect(el.querySelector('[data-sfl="acc-tos"]')?.textContent).toMatch(/多账号/)

    const search = el.querySelector<HTMLInputElement>('[data-sfl="acc-search"]')!
    // Short enough to be read whole at every width.
    expect(search.placeholder).toBe('名称、拼音、域名或链接')
    expect(search).toBeTruthy()

    for (const [q, wantRoute, wantKeyPage, wantTos] of [
      ['jieyue', 'stepfun-step-plan-cn', 'platform.stepfun.com/interface-key', /令牌轮换|密钥轮换/],
      ['chutes', 'chutes-subscription', 'chutes.ai/account/access/', /多订阅|多账号/],
      ['稀宇', 'minimax-m-plan-cn', 'platform.minimax.cn/console/plan', /交互式/],
      ['tengxun', 'tencent-tokenhub-personal', 'console.cloud.tencent.com/tokenhub/tokenplan/common', /非交互/],
      ['火山方舟', 'volcengine-ark-coding', 'console.volcengine.com/ark', /请求聚合/],
    ] as const) {
      await setInput(search, q)
      const select = el.querySelector<HTMLSelectElement>('[data-sfl="acc-provider"]')!
      if (select.options.length > 1) {
        expect(select.value, q).toBe('')
        expect(el.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!.disabled, q).toBe(true)
        await act(async () => {
          select.value = wantRoute
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
      }
      expect(select.value, q).toBe(wantRoute)
      expect(el.querySelector('[data-sfl="acc-key-page"]')?.textContent, q).toContain(wantKeyPage)
      expect(el.querySelector('[data-sfl="acc-tos"]')?.textContent, q).toMatch(wantTos)
    }

    // English locale shows English Go Teams & ToS without residual Chinese
    await act(async () => { setLocale('en') })
    await setInput(search, '')
    const select = el.querySelector<HTMLSelectElement>('[data-sfl="acc-provider"]')!
    await act(async () => {
      select.value = 'opencode-go'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(el.querySelector('[data-sfl="acc-plan-note"]')?.textContent).toMatch(/Go Teams turns on/i)
    expect(el.querySelector('[data-sfl="acc-tos"]')?.textContent).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

describe('0900 UI: Consent controls, Go Teams manage warning, window labels & Chutes blocked cards', () => {
  it('renders Go Teams notice and MiniMax / Tencent opt-in consent checkboxes dispatching setOverageConsent', async () => {
    const saved: any[] = []
    const saves: any = {
      of: () => undefined, any: () => false, failed: () => false, leave: () => {},
      save: vi.fn(async (_cell: string, cmd: any) => { saved.push(cmd); return { ok: true, view: { endpointPlan: defaultPlan() } } }),
    }
    const base = defaultPlan()
    const plan = {
      ...base,
      groups: [
        ...base.groups,
        { id: 'mm-g1', route: 'minimax-m-plan-cn', label: 'MiniMax CN', limit: 2 },
        { id: 'mm-g2', route: 'minimax-m-plan-cn', label: 'Second', limit: 2 },
        { id: 'th-g1', route: 'tencent-tokenhub-personal', label: 'TokenHub', limit: 2 },
      ],
      endpoints: [
        ...base.endpoints,
        { id: 'mm-1', group: 'mm-g1', route: 'minimax-m-plan-cn', label: 'MiniMax CN', limit: 2, enabled: true, providerRef: 'minimax-m-plan-cn' },
        { id: 'mm-2', group: 'mm-g2', route: 'minimax-m-plan-cn', label: 'Second', limit: 2, enabled: true, providerRef: 'mm-second' },
        { id: 'th-1', group: 'th-g1', route: 'tencent-tokenhub-personal', label: 'TokenHub', limit: 2, enabled: true, providerRef: 'tencent-tokenhub-personal' },
      ],
    }
    const routeMeta = {
      go: { name: 'OpenCode Go', defaultProvider: 'opencode-go', subscription: true },
      ollama: { name: 'Ollama Cloud', defaultProvider: 'ollama-cloud', subscription: true },
      'minimax-m-plan-cn': {
        name: 'MiniMax M Plan CN', defaultProvider: 'minimax-m-plan-cn', subscription: true,
        overageWarning: planNoticeKey(getCatalogProfile('minimax-m-plan-cn')!.overageWarning),
        overageConsent: { kind: 'minimax-credit-pack' as const, confirmed: ['mm-2'] },
      },
      'tencent-tokenhub-personal': {
        name: 'Tencent TokenHub Personal', defaultProvider: 'tencent-tokenhub-personal', subscription: true,
        overageWarning: planNoticeKey(getCatalogProfile('tencent-tokenhub-personal')!.overageWarning),
        overageConsent: { kind: 'tencent-personal-plan' as const, confirmed: [] },
      },
    }
    await act(async () => {
      setLocale('zh')
      root.render(<EndpointEditor plan={plan} statuses={[]} saves={saves} providers={[]} routeMeta={routeMeta}/>)
    })
    expect(el.querySelector('[data-sfl-parent="go"] [data-sfl="go-teams-warning"]')?.textContent).toMatch(/团队版默认开着/)
    // Where the user can confirm, nothing says that the plan is never used.
    for (const route of ['minimax-m-plan-cn', 'tencent-tokenhub-personal']) {
      const why = el.querySelector(`[data-sfl-parent="${route}"] [data-sfl="plan-warning"]`)?.textContent
      expect(why).toContain('没勾上确认的账号不会用')
      expect(why).not.toContain('都不会使用它')
    }
    // One box in each account's own card: the second MiniMax account is confirmed, the first is not.
    const boxOf = (id: string) => el.querySelector<HTMLInputElement>(`[data-sfl-endpoint="${id}"] [data-sfl="overage-consent-check"]`)!
    const mmCheck = boxOf('mm-1'), secondCheck = boxOf('mm-2'), thCheck = boxOf('th-1')
    expect(el.querySelectorAll('[data-sfl="overage-consent-check"]')).toHaveLength(3)
    expect(secondCheck.checked).toBe(true)
    expect(secondCheck.getAttribute('aria-label')).toBe('Second：我已在 MiniMax 后台关掉积分包自动扣除')
    expect(mmCheck.checked).toBe(false)
    expect(thCheck.checked).toBe(false)
    expect(el.querySelector('[data-sfl-parent="minimax-m-plan-cn"] [data-sfl="overage-consent"]')?.textContent).toContain('我已在 MiniMax 后台关掉积分包自动扣除')
    expect(el.querySelector('[data-sfl-parent="tencent-tokenhub-personal"] [data-sfl="overage-consent"]')?.textContent).toContain('我确认这是个人版，不是能开超额按量的企业版')

    await act(async () => { mmCheck.click() })
    await act(async () => { thCheck.click() })
    await act(async () => { secondCheck.click() })
    expect(saved).toEqual([
      { kind: 'setOverageConsent', endpoint: 'mm-1', allow: true },
      { kind: 'setOverageConsent', endpoint: 'th-1', allow: true },
      { kind: 'setOverageConsent', endpoint: 'mm-2', allow: false },
    ])
  })

  it('formats 4h and period quota windows in CN/EN and renders Chutes blocked cards clearly', async () => {
    const now = Date.UTC(2027, 0, 10, 12, 0, 0)
    const future = new Date(now + 2 * 3_600_000).toISOString()
    setLocale('zh')
    const zh = windowsOf({
      eligible: true, checkedAt: now,
      windows: [
        { key: 'monthly', percent: 25, status: 'ok', resetsAt: future },
        { key: '4h', percent: 30, status: 'ok', resetsAt: future },
        { key: 'period', percent: 50, status: 'ok', resetsAt: future },
      ],
    }, now)
    expect(zh.map(w => w.name)).toEqual(['4 小时', '本月', '套餐周期'])

    setLocale('en')
    const en = windowsOf({
      eligible: true, checkedAt: now,
      windows: [{ key: '4h', percent: 30, status: 'ok', resetsAt: future }],
    }, now)
    expect(en[0]!.name).toBe('4 hours')

    for (const [detailReason, zhRe, enRe] of [
      ['CHUTES_BALANCE_POSITIVE', /预充余额.*归零/, /positive prepaid balance.*\$0/i],
      ['CHUTES_INVOICE_ENABLED', /后付费发票/, /postpaid invoice billing/i],
      ['CHUTES_TIER_TOO_LOW', /低于 10 美元/, /under \$10/i],
      ['CHUTES_ME_FORBIDDEN', /账户读取权限/, /account-read permission/i],
    ] as const) {
      await act(async () => {
        root.render(<QuotaProbeCard lang="zh" result={{ ok: false, adapterId: 'chutes-subscription', reasonCode: 'METER_UNAVAILABLE', detailReason, billingGuard: 'warn-hybrid' }}/>)
      })
      expect(el.textContent, detailReason).toMatch(zhRe)
      await act(async () => {
        root.render(<QuotaProbeCard lang="en" result={{ ok: false, adapterId: 'chutes-subscription', reasonCode: 'METER_UNAVAILABLE', detailReason, billingGuard: 'warn-hybrid' }}/>)
      })
      expect(el.textContent, detailReason).toMatch(enRe)
    }
  })
})
