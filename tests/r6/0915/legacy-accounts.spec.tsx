// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { BAILIAN_TEAM_PROVIDER_IDS } from '../../../subscription/profiles/bailian-profiles.mjs'
import { discoverChannels } from '../../../subscription/channels.ts'
import { DiscoveredChannels } from '../../../subscription/client-channels.tsx'
import { planAccount } from '../../../subscription/account-plan.ts'
import { reusableCopy, savedStep } from '../../../subscription/client-account-saved.tsx'
import { AccountCardButton, AddAccountDialog, type AccountsApi } from '../../../subscription/client-accounts.tsx'
import { reasonOf } from '../../../subscription/client-accounts-parts.tsx'
import { UNVERIFIABLE_PLAN } from '../../../subscription/profiles/builtin.ts'
import { EndpointEditor } from '../../../subscription/client-endpoints.tsx'
import { useSaves } from '../../../subscription/client-cells.tsx'
import { setLocale, resetLocaleForTests, tr } from '../../../subscription/client-i18n.ts'
import { withLegacySubscription } from '../service/legacy-ark.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let box: HTMLDivElement, root: Root
beforeEach(() => {
  box = document.body.appendChild(document.createElement('div'))
  root = createRoot(box)
})
afterEach(() => {
  act(() => root.unmount())
  box.remove()
  resetLocaleForTests()
})

function Editor({ route, enabled }: { route: string; enabled: boolean }) {
  const saves = useSaves(async () => { throw Error('No save expected') })
  const plan = withLegacySubscription(defaultEndpoints(), route)
  plan.endpoints.at(-1)!.enabled = enabled
  const statuses = plan.endpoints.map(row => ({
    ...row, inFlight: 0, groupInFlight: 0, groupLimit: row.limit, state: 'disabled' as const,
    status: { kind: 'off' as const, ...enabled ? { unsupportedPlan: true as const } : {} },
  }))
  return <EndpointEditor plan={plan} statuses={statuses} saves={saves} onAddAccount={()=>{}}
    providers={[{ id: route, route, name: 'Original' }, { id: 'other-id', route, name: 'Other' }]}
    routeMeta={{ [route]: { name: 'Old', defaultProvider: route, subscription: true } }}/>
}

function OldCard({route}:{route:string}){
  const saves = useSaves(async () => { throw Error('No save expected') })
  const p = getCatalogProfile(route)!
  const items = discoverChannels({[route]:{apiKeyEnv:'OLD_QWEN',api:p.api,baseURL:p.exactBases[0],models:[{id:'deepseek-v4-flash-0731'}]}})
  return <DiscoveredChannels items={items} unbound={undefined} locked={false} removals={new Map()} saves={saves}/>
}

for (const lang of ['zh', 'en'] as const) {
  it.each(BAILIAN_TEAM_PROVIDER_IDS)(lang+' · changing an old model alone cannot enable %s',route=>{
    setLocale(lang)
    act(()=>root.render(<OldCard route={route}/>))
    const card = box.querySelector<HTMLElement>(`[data-sfl-discovered="${route}"]`)!
    const reason = card.querySelector('[data-sfl="discovered-reason"]')!.textContent
    expect(reason).toMatch(lang==='zh'?/无法确认只扣订阅额度/:/cannot verify subscription-only billing/i)
    expect(reason).not.toMatch(/0731|核对模型名|settings.*models/i)
    expect(card.querySelector('[data-sfl="paid-pack-warning"]')).toBeTruthy()
    expect(card.querySelector('[data-sfl="add-provider"],[data-sfl="join-provider"]')).toBeNull()
  })

  it.each([...BAILIAN_TEAM_PROVIDER_IDS, 'volcengine-ark-agent', 'volcengine-ark-coding'])(
    lang + ' · permits disabling and removing %s but never opening or duplicating it', route => {
      setLocale(lang)
      for (const enabled of [true, false]) {
        act(() => root.render(<Editor route={route} enabled={enabled}/>))
        const line = box.querySelector<HTMLElement>(`[data-sfl-parent="${route}"]`)!
        const toggle = line.querySelector<HTMLButtonElement>('[role="switch"]')!
        expect(toggle.getAttribute('aria-checked')).toBe(String(enabled))
        expect(toggle.disabled).toBe(!enabled)
        expect(line.querySelector('[data-sfl="add-account"],[data-sfl="add-endpoint"]')).toBeNull()
        expect(line.querySelector<HTMLButtonElement>('[data-sfl="remove-endpoint"]')?.disabled).toBe(false)
        expect(line.textContent).not.toMatch(/待更新|刷新用量|正在重读|reading it again|Update pending/i)
        if (enabled) expect(line.textContent).toContain(lang === 'zh' ? '不支持接入' : 'Unsupported')
        expect(line.querySelector('[data-sfl="plan-unsupported"]')?.textContent).toMatch(lang==='zh'?/无法确认只扣订阅额度/:/cannot verify subscription-only billing/i)
      }
    })

  it.each(BAILIAN_TEAM_PROVIDER_IDS)(lang + ' · keeps DSH saving and warns before the key, after saving and before linking %s', async route => {
    setLocale(lang)
    const p = getCatalogProfile(route)!
    const profile = { api: p.api, baseURL: p.exactBases[0], models: [{ id: p.flash1214Ids[0] }], displayName: 'Team', apiKeyEnv: 'FIXTURE' }
    const noWrite = async (): Promise<never> => { throw Error('No write permitted') }
    const copy = planAccount({route,displayName:'Team',profile},{route:route+'-2',name:'Copy'},undefined)
    expect(copy.subscription).toBeUndefined()
    expect(reusableCopy(copy)).toBeUndefined()
    const warning = lang==='zh'?/团队版.*个人版|个人版.*团队版/:/Team.*Personal|Personal.*Team/i
    const accounts = (providers:Record<string,typeof profile>): AccountsApi => ({host: async () => ({models:[]}), remotes:{
      llm: { listConfigurableProviders: async () => ({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:provider,settingsNs:'llm-pi-ai'}))}) },
      settings: { describe: async () => ({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}), mutate:noWrite },
      credentials: { set:noWrite },
    }})
    const api=accounts({[route]:profile})
    for(const subscriptions of [true, false]){
      await act(async () => root.render(<AddAccountDialog key={String(subscriptions)} route={route} api={api} subscriptions={subscriptions} onClose={()=>{}}/>))
      const input=box.querySelector<HTMLInputElement>('[data-sfl="acc-key"]')!
      expect(input.disabled).toBe(false)
      const note=box.querySelector<HTMLElement>('[data-sfl="acc-team-copy"]')!
      expect(note?.textContent).toMatch(warning)
      expect(box.querySelector('[data-sfl="acc-dsh-only"]')).toBeNull()
      expect(note.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(note.id)
      const saved=savedStep(copy,false,subscriptions,[])
      expect(saved.kind==='done'&&saved.text()).toMatch(warning)
    }
    act(() => root.render(<AccountCardButton configured provider={{provider:route}}/>))
    expect(box.querySelector('[data-sfl="add-account-card"]')).toBeTruthy()

    const only = {[copy.route]:{...profile,displayName:'A copy'}}
    const discovered=discoverChannels(only)
    expect(discovered[0]?.enabled).toBe(false)
    await act(async () => root.render(<AddAccountDialog key="only" api={accounts(only)} subscriptions view={{discovered}} onClose={()=>{}}/>))
    expect(box.querySelector('[data-sfl="acc-saved"]')).toBeNull()
    await act(async () => box.querySelector<HTMLButtonElement>('[data-sfl="acc-mode-saved"]')!.click())
    const select=box.querySelector<HTMLSelectElement>('[data-sfl="acc-saved"]')!
    expect(select.value).toBe('')
    await act(async () => {select.value=copy.route; select.dispatchEvent(new Event('change',{bubbles:true}))})
    expect(box.querySelector('[data-sfl="acc-team-copy"]')?.textContent).toMatch(warning)

    const mixed = {...only, personal:{...profile,displayName:'Z personal',apiKeyEnv:'OTHER'}}
    await act(async () => root.render(<AddAccountDialog key="mixed" api={accounts(mixed)} subscriptions
      view={{discovered:discoverChannels(mixed)}} onClose={()=>{}}/>))
    expect(box.querySelector<HTMLSelectElement>('[data-sfl="acc-saved"]')?.value).toBe('personal')
    expect(box.querySelector('[data-sfl="acc-team-copy"]')).toBeNull()
  })
}

it('translates the full refusal, including the recovery action', () => {
  setLocale('en')
  const warning=tr('这个套餐无法确认只扣订阅额度，Smart Flash 暂不支持接入。请点输入栏的闪电，添加其他可用的订阅账号。')
  expect(warning).not.toMatch(/[\u4e00-\u9fff]/)
  expect(warning).toMatch(/subscription-only billing.*lightning/i)
  expect(reasonOf(Error(UNVERIFIABLE_PLAN))).toMatch(/cannot verify subscription-only billing/i)
  setLocale('zh')
  expect(reasonOf(Error(UNVERIFIABLE_PLAN))).toBe(UNVERIFIABLE_PLAN)
})
