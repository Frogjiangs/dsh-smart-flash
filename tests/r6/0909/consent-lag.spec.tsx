// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { observedAccount } from '../../../subscription/account-edit.ts'
import { accountsPlugin, openAddAccount } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { cleanups, click, makeView, mountDock, poll, T0 } from '../subscription-ui/fixture.tsx'

const ROUTE='qwen-token-plan-individual-cn', ID='added-cn', OTHER='other-cn', KEY='sk-sp-fixture-consent'
const profile=getCatalogProfile(ROUTE)!
const disposed:(()=>void)[]=[]
const by=<E extends HTMLElement=HTMLButtonElement>(id:string)=>document.querySelector<E>(`[data-sfl="${id}"]`)
const ok=(value:unknown)=>({ok:true,value})
const consent=(id:string)=>document.querySelector<HTMLInputElement>(`[data-sfl-endpoint="${id}"] [data-sfl="overage-consent-check"]`)

afterEach(()=>{
  for(const dispose of [...cleanups.splice(0),...disposed.splice(0)])dispose()
  document.body.replaceChildren();resetLocaleForTests();vi.restoreAllMocks()
})

async function input(element:HTMLInputElement|HTMLSelectElement,value:string){
  const select=element instanceof HTMLSelectElement
  await act(async()=>{
    Object.getOwnPropertyDescriptor(select?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value')!.set!.call(element,value)
    element.dispatchEvent(new Event(select?'change':'input',{bubbles:true}))
  })
}

async function save(){
  setLocale('zh')
  const unavailable={eligible:false,checkedAt:T0-4_000,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'}
  const base=makeView({meters:{go:unavailable,ollama:unavailable}})
  const plan=base.endpointPlan
  const state={committed:false,visible:false,rebound:false}
  const group={id:'added-group',route:ROUTE,label:'同名百炼',limit:2}
  const row={id:ID,group:group.id,route:ROUTE,label:group.label,limit:2,enabled:true,providerRef:ROUTE}
  const other={...row,id:OTHER,group:'other-group',providerRef:'other-provider'}
  const view=(present:boolean)=>{
    const rows=present?[other,state.rebound?{...row,providerRef:'replacement-provider'}:row]:[other]
    const groups=present?[{...group,id:other.group},group]:[{...group,id:other.group}]
    const status={kind:'off',confirm:true} as const
    return makeView({...base,
      endpointPlan:{...plan,revision:present?4:3,groups:[...plan.groups,...groups],endpoints:[...plan.endpoints,...rows]},
      endpoints:[...base.endpoints,...rows.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:2,state:'disabled' as const,status}))],
      accounts:groups.map((g,i)=>({route:ROUTE,group:g.id,label:g.label,limit:2,limitSource:'default',inFlight:0,usable:false,status,endpointIds:[rows[i]!.id]})),
      editEpochs:{[OTHER]:3,[ID]:state.rebound?5:4},
      channels:[{id:ROUTE,name:'百炼个人版',shortName:'百炼',defaultProvider:ROUTE,billing:'subscription',quota:'none',enabled:true,limit:2,limitSource:'default',enrollment:'opt-in',
        overageConsent:{kind:'bailian-personal-plan',confirmed:[]}}],
    })
  }
  const receipt=()=>{
    if(state.rebound)return
    const observed=observedAccount({kind:'changePlan',change:{remove:[ID]}},view(true))
    return {id:ID,generation:4,keyStamp:'initial',observed}
  }
  const rpc=vi.fn(async(_sid:string,cmd:{kind:string;inspectAddition?:boolean;prepareKey?:boolean})=>{
    if(cmd.kind==='accountCatalog')return ok(cmd.inspectAddition&&!cmd.prepareKey
      ?state.committed?{addition:receipt()}:{absent:true,keyStamp:'initial'}:{})
    if(cmd.kind==='changePlan'){
      state.committed=true
      return ok({...view(true),linkedAccount:{id:ID,generation:4}})
    }
    if(cmd.kind==='bindAccount')return ok({endpointId:ID,verified:false,reason:'UNSUPPORTED_QUOTA_KIND',addition:receipt()})
    throw Error('Unexpected command: '+cmd.kind)
  })
  const providers:Record<string,unknown>={},keys=new Set<string>()
  const set=vi.fn(async(ref:string,value:string)=>{expect(value).toBe(KEY);keys.add(ref);return ok(null)})
  accountsPlugin.apply({remote:{$host:{isLoopback:true},
    settings:{describe:async()=>ok({namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers}}]}),
      mutate:async(_ns:string,ops:{path:string[];value:unknown}[])=>{for(const op of ops)providers[op.path[1]!]=op.value;return ok(null)}},
    credentials:{describe:async(refs:string[])=>ok(Object.fromEntries(refs.map(ref=>[ref,{configured:keys.has(ref)}]))),set},
    llm:{listConfigurableProviders:async()=>ok(Object.keys(providers).map(provider=>({provider,displayName:'同名百炼',settingsNs:'llm-pi-ai'})))},
  },fiber:{},get:()=>({request:rpc}),sessions:{list:{getSnapshot:()=>({ids:['test-consent-lag']})}},slots:{inject(){}},
    effect:(subscribe:()=>()=>void)=>{disposed.push(subscribe())},
  } as never)
  const dock=await mountDock(document.body,view(false),{handler:cmd=>{
    expect(cmd.kind).toBe('read')
    return view(state.visible)
  }})
  await click(dock.trigger())
  await act(async()=>{expect(openAddAccount()).toBe(true)})
  await input(by<HTMLSelectElement>('acc-provider')!,ROUTE)
  await input(by<HTMLInputElement>('acc-key')!,KEY)
  await click(by('acc-submit')!)
  expect(state.committed).toBe(true)
  expect(dock.current().endpointPlan.endpoints.some(e=>e.id===ID)).toBe(false)
  expect(by('acc-confirm-account')).toBeTruthy()
  return {state,dock,rpc,set}
}

it('keeps keyboard focus and starts just one check while the account list is late',async()=>{
  const {rpc,set}=await save()
  const verify=rpc.getMockImplementation()!
  const hold=Promise.withResolvers<void>()
  rpc.mockImplementation(async(...args)=>{await hold.promise;return verify(...args)})
  rpc.mockClear()
  const link=by('acc-confirm-account')!
  try{
    await act(async()=>{link.focus();link.click();link.click()})
    expect(link.disabled).toBe(false)
    expect(link.getAttribute('aria-disabled')).toBe('true')
    expect(link.getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(link)
    await click(link)
    expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  }finally{
    await act(async()=>{hold.resolve()})
  }
  expect(by('acc-confirm-account')).toBe(link)
  expect(document.activeElement).toBe(link)
  expect(link.textContent).toBe('重新核对')
  expect(link.getAttribute('aria-disabled')).not.toBe('true')
  expect(link.getAttribute('aria-busy')).not.toBe('true')
  const enter=(repeat:boolean)=>link.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat,bubbles:true,cancelable:true}))
  expect(enter(true)).toBe(false)
  expect(enter(false)).toBe(true)
  expect(set).toHaveBeenCalledTimes(1)
})

it('keeps the action when the saved account has not reached the panel, then goes to that account on a fresh click',async()=>{
  const {state,dock,rpc,set}=await save()
  const before=rpc.mock.calls.length
  const reads=dock.sent.length
  await click(by('acc-confirm-account')!)
  expect(rpc.mock.calls.slice(before).map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  expect(by('acc-confirm-account')?.textContent).toBe('重新核对')
  expect(by('acc-confirm-waiting')?.textContent).toContain('面板还没显示')
  expect(by('acc-confirm-changed')).toBeNull()
  expect(by('back')).toBeNull()
  expect(dock.sent.slice(reads).map(cmd=>cmd.kind)).toContain('read')
  state.visible=true
  await poll(T0+60_000)
  expect(dock.current().endpointPlan.endpoints.some(e=>e.id===ID)).toBe(true)
  expect(by('add-account-dialog')).toBeTruthy()
  const again=rpc.mock.calls.length
  await click(by('acc-confirm-account')!)
  expect(rpc.mock.calls.slice(again).map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  expect(by('add-account-dialog')).toBeNull()
  await act(async()=>vi.waitFor(()=>expect(document.activeElement?.getAttribute('data-sfl-endpoint')).toBe(ID)))
  expect(consent(ID)!.checked).toBe(false)
  expect(consent(OTHER)!.checked).toBe(false)
  expect(set).toHaveBeenCalledTimes(1)
  expect(dock.sent.every(cmd=>cmd.kind==='read')).toBe(true)
})

it.each([false,true])('refuses a reassigned receipt while the panel lacks that account (after waiting=%s)',async waited=>{
  const {state,dock,rpc,set}=await save()
  if(waited){
    await click(by('acc-confirm-account')!)
    expect(by('acc-confirm-waiting')).toBeTruthy()
  }
  state.rebound=true
  const before=rpc.mock.calls.length
  await click(by('acc-confirm-account')!)
  expect(rpc.mock.calls.slice(before).map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  expect(dock.sent.every(cmd=>cmd.kind==='read')).toBe(true)
  expect(by('add-account-dialog')).toBeTruthy()
  expect(by('acc-confirm-account')).toBeNull()
  expect(by('acc-confirm-changed')).toBeTruthy()
  expect(by('back')).toBeNull()
  expect(dock.current().endpointPlan.endpoints.some(e=>e.id===ID)).toBe(false)
  expect(set).toHaveBeenCalledTimes(1)
})
