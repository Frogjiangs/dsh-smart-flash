// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { observedAccount } from '../../../subscription/account-edit.ts'
import { accountsPlugin, openAddAccount } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import type { LiveView } from '../../../subscription/contracts.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { cleanups, click, makeView, mountDock, T0 } from '../subscription-ui/fixture.tsx'

const ROUTE='qwen-token-plan-individual-cn', ID='new-cn', OTHER='other-cn', REF=ROUTE
const KEY='sk-sp-test-direct-confirmation'
const profile=getCatalogProfile(ROUTE)!
const missing={eligible:false,checkedAt:T0-4_000,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'}
const clean: (()=>void)[]=[]
const by=<E extends HTMLElement=HTMLButtonElement>(id:string,root:ParentNode=document)=>root.querySelector<E>(`[data-sfl="${id}"]`)
const ok=(value:unknown)=>({ok:true,value})
const withKey=(key:string)=>({displayName:'同名百炼',api:profile.api,baseURL:profile.exactBases[0],models:[{id:profile.supportedModelIds[0]}],apiKeyEnv:key})

afterEach(()=>{
  for(const dispose of cleanups.splice(0))dispose()
  for(const dispose of clean.splice(0))dispose()
  document.body.replaceChildren();resetLocaleForTests();vi.restoreAllMocks()
})

async function input(element: HTMLInputElement|HTMLSelectElement,value:string){
  const select=element instanceof HTMLSelectElement
  await act(async()=>{
    Object.getOwnPropertyDescriptor(select?HTMLSelectElement.prototype:HTMLInputElement.prototype,'value')!.set!.call(element,value)
    element.dispatchEvent(new Event(select?'change':'input',{bubbles:true}))
  })
}

async function open(saved=false,legacy=false,rotateOnLink=false){
  setLocale('zh')
  const base=makeView({meters:{go:missing,ollama:missing}})
  const settings:Record<string,unknown>=saved?{[REF]:withKey('SAVED_KEY')}:{}
  const keys=new Set(saved?['SAVED_KEY']:[])
  const discovered:LiveView['discovered']=saved?[{providerId:REF,route:ROUTE,name:'同名百炼',model:profile.supportedModelIds[0]!,
    billing:'subscription',quota:'none',status:'opt-in-required',bound:false,limit:2,limitSource:'default'}]:undefined
  const plan=base.endpointPlan
  const group={id:'added-group',route:ROUTE,label:'同名百炼',limit:2}
  const row={id:ID,group:group.id,route:ROUTE,label:group.label,limit:2,enabled:true,providerRef:REF}
  const other={...row,id:OTHER,group:'other-group',providerRef:'other-provider'}
  const state={linked:false,approved:false,change:''}
  const made=()=>{
    if(!state.linked)return {...base,discovered}
    const status={kind:'off',confirm:true} as const
    const selected=state.change==='deleted'?[]:[state.change==='rebound'?{...row,providerRef:'replacement-provider'}:row]
    const rows=[other,...selected],groups=[{...group,id:other.group},...selected.map(()=>group)]
    return makeView({
      ...base,
      endpointPlan:{...plan,revision:3,groups:[...plan.groups,...groups],endpoints:[...plan.endpoints,...rows]},
      endpoints:[...base.endpoints,...rows.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:2,state:'disabled' as const,status}))],
      accounts:groups.map((g,i)=>({route:ROUTE,group:g.id,label:g.label,limit:2,limitSource:'default',inFlight:0,usable:false,status,endpointIds:[rows[i]!.id]})),
      editEpochs:{[OTHER]:3,[ID]:state.change==='recreated'?5:4},
      channels:[{id:ROUTE,name:'百炼个人版',shortName:'百炼',defaultProvider:REF,billing:'subscription',quota:'none',enabled:true,limit:2,limitSource:'default',enrollment:'opt-in',
        overageConsent:{kind:'bailian-personal-plan',confirmed:state.approved||state.change==='confirmed'?[ID]:[]}}],
    })
  }
  const receipt=()=>{
    if(legacy)return
    const view=made(),observed=observedAccount({kind:'changePlan',change:{remove:[ID]}},view)
    if(!observed||observed==='?'||!view.endpointPlan.endpoints.some(e=>e.id===ID&&e.providerRef===REF))return
    return {id:ID,generation:view.editEpochs![ID]!,keyStamp:state.change==='key'?'rotated':'initial',observed}
  }
  const rpc=vi.fn(async(_sid:string,cmd:{kind:string;inspectAddition?:boolean;prepareKey?:boolean})=>{
    if(cmd.kind==='accountCatalog')return ok(cmd.inspectAddition&&!cmd.prepareKey
      ?state.linked?{addition:receipt()}:{absent:true,keyStamp:'initial'}:{})
    if(cmd.kind==='changePlan'){
      state.linked=true
      if(rotateOnLink)state.change='key'
      return ok({...made(),linkedAccount:{id:ID,generation:4}})
    }
    if(cmd.kind==='bindAccount')return ok({endpointId:ID,verified:false,reason:'UNSUPPORTED_QUOTA_KIND',addition:receipt()})
    throw Error('Unexpected account command: '+cmd.kind)
  })
  const set=vi.fn(async(ref:string,value:string)=>{expect(value).toBe(KEY);keys.add(ref);return ok(null)})
  accountsPlugin.apply({remote:{$host:{isLoopback:true},
    settings:{describe:async()=>ok({namespaces:[{ns:'llm-pi-ai',revision:1,value:{providers:settings}}]}),
      mutate:async(_ns:string,ops:{path:string[];value:unknown}[])=>{for(const op of ops)settings[op.path[1]!]=op.value;return ok(null)}},
    credentials:{describe:async(refs:string[])=>ok(Object.fromEntries(refs.map(ref=>[ref,{configured:keys.has(ref)}]))),set},
    llm:{listConfigurableProviders:async()=>ok(Object.keys(settings).map(provider=>({provider,displayName:'同名百炼',settingsNs:'llm-pi-ai'})))},
  },fiber:{},get:()=>({request:rpc}),sessions:{list:{getSnapshot:()=>({ids:['test-consent']})}},slots:{inject(){}},
    effect:(subscribe:()=>()=>void)=>{clean.push(subscribe())},
  } as never)
  const dock=await mountDock(document.body,made(),{handler:cmd=>{
    if(cmd.kind==='setOverageConsent'){expect(cmd.endpoint).toBe(ID);state.approved=cmd.allow}
    return made()
  }})
  await click(dock.trigger())
  if(saved){await act(async()=>{expect(openAddAccount()).toBe(true)});await click(by('acc-reuse')!)}
  else{
    await click(by('setup-add')!)
    await input(by<HTMLSelectElement>('acc-provider')!,ROUTE)
    await input(by<HTMLInputElement>('acc-key')!,KEY)
    await click(by('acc-submit')!)
  }
  expect(by('acc-status')?.textContent).toMatch(/确认/)
  return {state,dock,rpc,set,settings}
}

it.each([false,true])('opens the newly linked account with the same label without confirming it (saved=%s)',async saved=>{
  const {dock,rpc,set,state}=await open(saved)
  const jump=by('acc-confirm-account')
  expect(jump).toBeTruthy()
  await click(jump!)
  expect(by('add-account-dialog')).toBeNull()
  const consent=(id:string)=>dock.panel()!.querySelector<HTMLInputElement>(`[data-sfl-endpoint="${id}"] [data-sfl="overage-consent-check"]`)!
  expect(consent(ID).closest('[data-sfl-group-edit]')?.querySelector('[data-sfl="account-open"]')?.getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement?.closest('[data-sfl-group-edit]')?.getAttribute('data-sfl-group-edit')).toBe('added-group')
  await act(async()=>vi.waitFor(()=>expect(document.activeElement?.getAttribute('data-sfl-endpoint')).toBe(ID)))
  expect(consent(ID).checked).toBe(false)
  expect(dock.sent.some(c=>c.kind==='setOverageConsent')).toBe(false)
  expect(rpc.mock.calls.at(-1)?.[1]).toMatchObject({kind:'accountCatalog',inspectAddition:true})
  expect(set).toHaveBeenCalledTimes(saved?0:1)
  await click(consent(ID))
  expect(state.approved).toBe(true)
  expect(consent(ID).checked).toBe(true)
  expect(consent(OTHER).checked).toBe(false)
})

it('keeps text and account-card navigation when the host does not provide an addition receipt',async()=>{
  const {dock,state}=await open(false,true)
  expect(by('acc-confirm-account')).toBeNull()
  expect(by('acc-status')?.textContent).toContain('管理线路和账号')
  await click(by('acc-done')!)
  await click(by('confirm-account',dock.panel()!.querySelector('[data-sfl-account="added-group"]')!)!)
  expect(document.activeElement?.closest('[data-sfl-group-edit]')?.getAttribute('data-sfl-group-edit')).toBe('added-group')
  expect(state.approved).toBe(false)
})

it('does not offer the direct action when a saved key changes during linking',async()=>{
  const {dock,set}=await open(true,false,true)
  expect(by('acc-confirm-account')).toBeNull()
  expect(by('acc-status')?.textContent).toContain('管理线路和账号')
  expect(set).not.toHaveBeenCalled()
  expect(dock.sent.some(c=>c.kind==='setOverageConsent')).toBe(false)
})

it('does not move to the account after its profile changed without a binding edit',async()=>{
  const {settings,rpc,dock}=await open()
  settings[REF]={...(settings[REF] as object),baseURL:'https://different.invalid/v1'}
  const before=rpc.mock.calls.length
  await click(by('acc-confirm-account')!)
  expect(by('acc-confirm-changed')).toBeTruthy()
  expect(rpc.mock.calls).toHaveLength(before)
  expect(dock.sent.some(c=>c.kind==='setOverageConsent')).toBe(false)
})

it('keeps the dialog when another window already confirmed that account',async()=>{
  const {state,dock}=await open()
  state.change='confirmed'
  await click(by('refresh',dock.panel()!)!)
  await click(by('acc-confirm-account')!)
  expect(by('acc-confirm-changed')).toBeTruthy()
  expect(by('back',dock.panel()!)).toBeNull()
  expect(dock.sent.some(c=>c.kind==='setOverageConsent')).toBe(false)
})

it.each(['deleted','rebound','recreated','key'])('leaves the dialog open when the linked account has changed elsewhere (%s)',async change=>{
  const {dock,state,rpc}=await open()
  state.change=change
  const before=rpc.mock.calls.length
  expect(by('acc-confirm-account')).toBeTruthy()
  await click(by('acc-confirm-account')!)
  expect(by('add-account-dialog')).toBeTruthy()
  expect(by('acc-confirm-changed')?.textContent).toMatch(/核对/)
  expect(by('back',dock.panel()!)).toBeNull()
  expect(rpc.mock.calls.slice(before).map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  expect(dock.sent.some(c=>c.kind==='setOverageConsent')).toBe(false)
})
