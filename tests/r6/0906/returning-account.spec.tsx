// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {CATALOG_SUBSCRIPTION_PLANS as plans,type CatalogAddPlan} from '../../../subscription/profiles/builtin.ts'
import {guideFor} from '../../../subscription/profiles/plan-guide.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let container:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-30T02:00:00Z'))
  container=document.createElement('div')
  document.body.append(container)
  root=createRoot(container)
})
afterEach(()=>{act(()=>root.unmount());container.remove();resetLocaleForTests();vi.restoreAllMocks()})
const ui=(name:string)=>container.querySelector<HTMLElement>('[data-sfl="'+name+'"]')
const writes=()=>{throw new Error('opening plan help must not save anything')}

async function open(plan:CatalogAddPlan,overrides:Record<string,unknown>={},id=plan.provider,first=false){
  const providers=first?{}:{[id]:{apiKeyEnv:'DEMO_KEY',api:plan.api,baseURL:plan.baseURL,models:plan.models,...overrides}}
  const host=vi.fn(async(c:unknown)=>(c as {kind?:string}).kind==='accountCatalog'?{models:[]}:writes())
  const api:AccountsApi={host,remotes:{
    llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:provider,settingsNs:'llm-pi-ai'}))})},
    settings:{describe:async()=>({ok:true,value:{namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}}),mutate:writes},
    credentials:{set:writes},
  }}
  await act(async()=>root.render(<AddAccountDialog api={api} subscriptions route={id} onClose={()=>{}}/>))
  expect((ui('acc-provider') as HTMLSelectElement).value).toBe(id)
  expect(host.mock.calls.every(([c])=>(c as {kind?:string}).kind==='accountCatalog')).toBe(true)
}

for(const lang of ['zh','en'] as const){
  it.each(plans)(lang+' · another account for $provider keeps the matching help and the copied model',async plan=>{
    setLocale(lang)
    await open(plan)
    const details=ui('acc-details')!
    expect(details).toBeTruthy()
    expect(details.textContent).toContain(plan.baseURL)
    expect(details.textContent).toContain(plan.model)
    expect(ui('plan-fees')).toBeTruthy()
    expect(ui('plan-hours')).toBeTruthy()
    expect(ui('plan-reference')?.textContent).toContain(guideFor(plan.route)!.asOf)
    expect(ui('acc-key-page')?.querySelector('a')?.href).toMatch(/^https:\/\//)
    const key=guideFor(plan.route)!.links.find(l=>l.kind==='key')!
    const label=ui('acc-key-page')!.textContent!
    if(!plan.core){
      if(plan.route==='zenmux-builder')expect(label).toMatch(/密钥与用量|Keys and usage/)
      else if(key.direct)expect(label).toMatch(/获取密钥|Get a key/)
      else{
        expect(label).not.toMatch(/获取密钥|Get a key/)
        expect(label).toMatch(/密钥说明|控制台|套餐页|Key guide|Console|Plan page/)
      }
      if(['command-code','synthetic'].includes(plan.route))expect(ui('acc-key-page')?.querySelector('a')?.href).toBe(key.href)
    }
    if(plan.route==='chutes-subscription'){
      expect(ui('acc-plan-note')?.textContent).toMatch(/不要.*充值|do not (?:add|top up|buy)/i)
      expect(ui('acc-plan-note')?.textContent).toMatch(/新订|new subscription/i)
    }
    if(plan.route==='nanogpt-subscription')expect(ui('acc-tos')?.textContent).toMatch(/个人.*非商用|personal.*non-commercial/i)
    if(plan.joinable)expect(details.textContent).not.toMatch(/暂不能用|unavailable for Smart Flash/i)
    if(!plan.joinable)expect(details.textContent).toMatch(/暂不能用|unavailable for Smart Flash/i)
    if(!guideFor(plan.route)?.rate)expect(ui('plan-missing')?.textContent).toMatch(/每百万|per million/i)
    if(lang==='en')expect(details.textContent).not.toMatch(/[\u4e00-\u9fff]/)
    expect((ui('acc-key') as HTMLInputElement).value).toBe('')
  })
}
it.each(plans.filter(p=>p.route.startsWith('mimo-')))('leads to key help for $route and keeps the separate price link',async plan=>{
  const guide=guideFor(plan.route)!
  await open(plan,{},plan.provider,true)
  const key=guide.links.find(l=>l.kind==='key')!
  expect(ui('acc-key-page')?.querySelector('a')?.href).toBe(key.href)
  const prices=guide.links.find(l=>l.kind==='pricing')!
  expect(ui('plan-official-links')?.querySelector('a[href="'+prices.href+'"]')).toBeTruthy()
  expect(container.querySelectorAll('a[href="'+key.href+'"]')).toHaveLength(1)
})
const step=plans.find(p=>p.route==='stepfun-step-plan-cn')!
it('uses verified plan details on a renamed source',async()=>{
  await open(step,{},'step-personal')
  expect(ui('acc-details')?.textContent).toContain(step.baseURL)
  expect(ui('acc-key-page')?.querySelector('a')?.href).toBe('https://platform.stepfun.com/interface-key')
})
it.each([
  {baseURL:'https://custom.example/private-path'},
  {api:'anthropic-messages'},
  {models:[{id:'private-model-alias'}]},
  {models:[{id:step.model,baseURL:'https://custom.example/private-path'}]},
])('never attributes an incompatible copy to the named plan (%j)',async patch=>{
  await open(step,patch)
  expect(ui('acc-details')).toBeNull()
  expect(ui('acc-key-page')).toBeNull()
  expect(container.textContent).not.toMatch(/private-path|private-model-alias/)
})
