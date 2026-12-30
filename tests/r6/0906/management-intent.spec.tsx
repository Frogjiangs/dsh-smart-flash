// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {DiscoveredChannels} from '../../../subscription/client-channels.tsx'
import {discoverChannels,type DiscoveredChannel} from '../../../subscription/channels.ts'
import {changePlan,type PlanChange} from '../../../subscription/plan-change.ts'
import {CATALOG_SUBSCRIPTION_PLANS as plans} from '../../../subscription/profiles/builtin.ts'
import {getCatalogProfile} from '../../../subscription/profiles/catalog-0615.mjs'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let el:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-30T02:00:00Z'))
  el=document.createElement('div')
  document.body.append(el)
  root=createRoot(el)
})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests();vi.restoreAllMocks()})
const id='my-work-account'
const empty=()=>({revision:1,groups:[],endpoints:[]})
function row(route:string){
  const p=plans.find(p=>p.route===route)!
  return discoverChannels({[id]:{displayName:'Work',apiKeyEnv:'WORK_KEY',baseURL:p.baseURL,api:p.api,models:p.models.map(m=>({...m}))}})[0]!
}
function draw(items:DiscoveredChannel[]){
  const save=vi.fn()
  act(()=>root.render(<DiscoveredChannels items={items} locked={false} unbound={undefined}
    removals={new Map()} saves={{of:()=>undefined,save} as never}/>))
  return save
}
const button=()=>el.querySelector<HTMLButtonElement>('[data-sfl="add-provider"],[data-sfl="join-provider"]')
for(const lang of ['zh','en'] as const){
  it.each(['nanogpt-subscription','venice-subscription','chutes-subscription','stepfun-step-plan-cn','mimo-ams','minimax-m-plan-global'])(
    lang+' · refuses a stale action for %s when another window repurposes the same account',route=>{
      setLocale(lang)
      const seen=row(route), save=draw([seen])
      expect(button()).toBeTruthy()
      act(()=>button()!.click())
      expect(save).toHaveBeenCalledTimes(1)
      const action:PlanChange=save.mock.calls[0]![1].change
      const moved=row(route==='chutes-subscription'?'nanogpt-subscription':'chutes-subscription')
      for(const current of [moved,{...seen,model:'different'},{...seen,billing:'payg' as const},{...seen,elsewhere:true}]){
        const state=empty()
        expect(()=>changePlan(state,action,[current])).toThrow()
        expect(state).toEqual(empty())
      }
      expect(action).toEqual({addProvider:id,expected:{route,model:seen.model,billing:seen.billing}})
      expect(changePlan(empty(),action,[seen]).endpoints).toMatchObject([{route,providerRef:id}])
    })
}
it.each(plans.filter(p=>!p.joinable))('rejects a quota-only or reference-only plan at both entry points ($route)',plan=>{
  const d=row(plan.route)
  draw([d])
  expect(button()).toBeNull()
  const expected={route:d.route,model:d.model,billing:d.billing}
  for(const intent of [{addProvider:id},{addProvider:id,expected}])expect(()=>changePlan(empty(),intent,[d])).toThrow()
})
it('accepts a dedicated settings row only as shown, including when it changes to a regular row',()=>{
  const dedicated={...row('nanogpt-subscription'),elsewhere:true}
  const save=draw([dedicated])
  act(()=>button()!.click())
  const cmd=save.mock.calls[0]![1].change
  expect(cmd.expected.elsewhere).toBe(true)
  expect(changePlan(empty(),cmd,[dedicated]).endpoints[0]?.providerRef).toBe(id)
  expect(()=>changePlan(empty(),cmd,[{...dedicated,elsewhere:false}])).toThrow()
})
it('keeps the previous command form for eligible accounts and refuses pay-as-you-go entries',()=>{
  const d=row('nanogpt-subscription')
  expect(getCatalogProfile(d.route!)?.billingBoundary).toBe('requires-proof')
  expect(changePlan(empty(),{addProvider:id},[d]).endpoints[0]?.providerRef).toBe(id)
  const current={...d,billing:'payg' as const}
  draw([current])
  expect(button()).toBeNull()
  expect(()=>changePlan(empty(),{addProvider:id},[current])).toThrow()
})
