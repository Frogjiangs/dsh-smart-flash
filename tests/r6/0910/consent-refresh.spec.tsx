// @vitest-environment jsdom
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { observedAccount } from '../../../subscription/account-edit.ts'
import { accountsPlugin, openAddAccount } from '../../../subscription/client-accounts.tsx'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { cleanups, click, deferred, makeView, mountDock, poll, T0 } from '../subscription-ui/fixture.tsx'

const ROUTE='qwen-token-plan-individual-cn', ID='added-cn', OTHER='other-cn', KEY='sk-sp-fixture-consent'
const OLD=4, LINKED=6
type Epoch=number|'missing-map'|'missing-entry'
type PanelChange='same-generation-ref'|'other-id'|'locked'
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
  const base=makeView()
  const plan=base.endpointPlan
  const panel:{epoch:Epoch;change?:PanelChange}={epoch:OLD}
  const account={committed:false,change:''}
  const group={id:'added-group',route:ROUTE,label:'同名百炼',limit:2}
  const otherGroup={...group,id:'other-group'}
  const row={id:ID,group:group.id,route:ROUTE,label:group.label,limit:2,enabled:true,providerRef:ROUTE}
  const other={...row,id:OTHER,group:otherGroup.id,providerRef:'other-provider'}
  const view=(epoch:Epoch,change?:PanelChange)=>{
    const rows=[change==='other-id'?{...other,providerRef:ROUTE}:other,
      change==='same-generation-ref'?{...row,providerRef:'different-provider'}:row]
    const groups=[otherGroup,group],revision=typeof epoch==='number'&&Number.isSafeInteger(epoch)&&epoch>=0?epoch:OLD
    const status={kind:'off',confirm:true} as const
    return makeView({...base,
      endpointPlan:{...plan,revision,groups:[...plan.groups,...groups],endpoints:[...plan.endpoints,...rows]},
      endpoints:[...base.endpoints,...rows.map(e=>({...e,inFlight:0,groupInFlight:0,groupLimit:2,state:'disabled' as const,status}))],
      accounts:groups.map((g,i)=>({route:ROUTE,group:g.id,label:g.label,limit:2,limitSource:'default',inFlight:0,usable:false,status,endpointIds:[rows[i]!.id]})),
      editEpochs:epoch==='missing-map'?undefined:epoch==='missing-entry'?{[OTHER]:3}:{[OTHER]:3,[ID]:epoch},
      endpointsLocked:change==='locked',
      channels:[{id:ROUTE,name:'百炼个人版',shortName:'百炼',defaultProvider:ROUTE,billing:'subscription',quota:'none',enabled:true,limit:2,limitSource:'default',enrollment:'opt-in',
        overageConsent:{kind:'bailian-personal-plan',confirmed:[]}}],
    })
  }
  const receipt=()=>{
    if(account.change==='deleted'||account.change==='rebound')return
    const generation=account.change==='recreated'?LINKED+2:LINKED
    const observed=observedAccount({kind:'changePlan',change:{remove:[ID]}},view(generation))!
    return {id:ID,generation,keyStamp:account.change==='key'?'rotated':'initial',observed}
  }
  const rpc=vi.fn(async(_sid:string,cmd:{kind:string;inspectAddition?:boolean;prepareKey?:boolean})=>{
    if(cmd.kind==='accountCatalog')return ok(cmd.inspectAddition&&!cmd.prepareKey
      ?account.committed?{addition:receipt()}:{absent:true,keyStamp:'initial'}:{})
    if(cmd.kind==='changePlan'){
      account.committed=true
      return ok({...view(LINKED),linkedAccount:{id:ID,generation:LINKED}})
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
  },fiber:{},get:()=>({request:rpc}),sessions:{list:{getSnapshot:()=>({ids:['test-consent-refresh']})}},slots:{inject(){}},
    effect:(subscribe:()=>()=>void)=>{disposed.push(subscribe())},
  } as never)
  const dock=await mountDock(document.body,view(panel.epoch),{handler:cmd=>{
    expect(cmd.kind).toBe('read')
    return view(panel.epoch,panel.change)
  }})
  await click(dock.trigger())
  await act(async()=>{expect(openAddAccount()).toBe(true)})
  await input(by<HTMLSelectElement>('acc-provider')!,ROUTE)
  await input(by<HTMLInputElement>('acc-key')!,KEY)
  await click(by('acc-submit')!)
  expect(account.committed).toBe(true)
  expect(dock.current().endpointPlan.endpoints.find(e=>e.id===ID)?.providerRef).toBe(ROUTE)
  expect(dock.current().editEpochs?.[ID]).toBe(OLD)
  expect(by('acc-confirm-account')).toBeTruthy()
  rpc.mockClear()
  return {account,panel,dock,rpc,set}
}

it('keeps the same action for the old generation, then focuses the linked account after a fresh check',async()=>{
  const {panel,dock,rpc,set}=await save()
  const verify=rpc.getMockImplementation()!
  const hold=deferred<void>()
  rpc.mockImplementation(async(...args)=>{await hold.promise;return verify(...args)})
  const link=by('acc-confirm-account')!
  const reads=dock.sent.length
  try{
    await act(async()=>{link.focus();link.click();link.click()})
    expect(link.disabled).toBe(false)
    expect(link.getAttribute('aria-busy')).toBe('true')
    expect(document.activeElement).toBe(link)
    expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  }finally{
    await act(async()=>hold.resolve())
  }
  expect(by('acc-confirm-account')).toBe(link)
  expect(document.activeElement).toBe(link)
  expect(link.textContent).toBe('重新核对')
  expect(by('acc-confirm-waiting')).toBeTruthy()
  expect(by('acc-confirm-changed')).toBeNull()
  expect(by('back')).toBeNull()
  expect(dock.sent.slice(reads).map(cmd=>cmd.kind)).toContain('read')
  const enter=(repeat:boolean)=>link.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat,bubbles:true,cancelable:true}))
  expect(enter(true)).toBe(false)
  expect(enter(false)).toBe(true)

  panel.epoch=LINKED
  await poll(T0+60_000)
  expect(dock.current().editEpochs?.[ID]).toBe(LINKED)
  expect(by('acc-confirm-account')).toBe(link)
  expect(by('back')).toBeNull()
  expect(rpc).toHaveBeenCalledTimes(1)

  await click(link)
  expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog','accountCatalog'])
  expect(by('add-account-dialog')).toBeNull()
  await act(async()=>vi.waitFor(()=>expect(document.activeElement?.getAttribute('data-sfl-endpoint')).toBe(ID)))
  expect(consent(ID)?.checked).toBe(false)
  expect(consent(OTHER)?.checked).toBe(false)
  expect(set).toHaveBeenCalledTimes(1)
  expect(dock.sent.every(cmd=>cmd.kind==='read')).toBe(true)
})

it.each(['deleted','rebound','recreated','key'])('refuses a fresh check after the account changed (%s)',async change=>{
  const {account,panel,dock,rpc,set}=await save()
  await click(by('acc-confirm-account')!)
  expect(by('acc-confirm-waiting')).toBeTruthy()
  account.change=change
  if(change==='key'){
    panel.epoch=LINKED
    await poll(T0+60_000)
    expect(dock.current().editEpochs?.[ID]).toBe(LINKED)
  }

  await click(by('acc-confirm-account')!)
  expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog','accountCatalog'])
  expect(by('add-account-dialog')).toBeTruthy()
  expect(by('acc-confirm-account')).toBeNull()
  expect(by('acc-confirm-changed')).toBeTruthy()
  expect(by('back')).toBeNull()
  expect(set).toHaveBeenCalledTimes(1)
  expect(dock.sent.every(cmd=>cmd.kind==='read')).toBe(true)
})

it('rejects a panel generation that is ahead of the verified receipt',async()=>{
  const {panel,dock,rpc}=await save()
  panel.epoch=LINKED+2
  await poll(T0+60_000)
  expect(dock.current().editEpochs?.[ID]).toBe(LINKED+2)
  const reads=dock.sent.length
  await click(by('acc-confirm-account')!)
  expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  expect(by('acc-confirm-changed')).toBeTruthy()
  expect(by('back')).toBeNull()
  expect(dock.sent).toHaveLength(reads)
})

it.each(['missing-map','missing-entry',-1] as const)('keeps manual checks available while the visible account generation is unavailable (%s)',async epoch=>{
  const {panel,dock,rpc}=await save()
  panel.epoch=epoch
  await poll(T0+60_000)
  expect(dock.current().editEpochs?.[ID]).toBe(epoch===-1?-1:undefined)
  expect(dock.current().endpointPlan.endpoints.some(e=>e.id===ID)).toBe(true)
  const link=by('acc-confirm-account')!,reads=dock.sent.length
  link.focus()
  for(const attempts of [1,2]){
    await click(link)
    expect(by('acc-confirm-account')).toBe(link)
    expect(document.activeElement).toBe(link)
    expect(link.textContent).toBe('重新核对')
    expect(by('acc-confirm-waiting')).toBeTruthy()
    expect(by('acc-confirm-changed')).toBeNull()
    expect(by('back')).toBeNull()
    expect(rpc).toHaveBeenCalledTimes(attempts)
    expect(dock.sent).toHaveLength(reads+attempts)
  }

  panel.epoch=LINKED
  await poll(T0+120_000)
  expect(dock.current().editEpochs?.[ID]).toBe(LINKED)
  expect(by('acc-confirm-account')).toBe(link)
  expect(by('back')).toBeNull()
  expect(rpc).toHaveBeenCalledTimes(2)
  await click(link)
  expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog','accountCatalog','accountCatalog'])
  expect(by('add-account-dialog')).toBeNull()
  await act(async()=>vi.waitFor(()=>expect(document.activeElement?.getAttribute('data-sfl-endpoint')).toBe(ID)))
  expect(consent(ID)?.checked).toBe(false)
  expect(consent(OTHER)?.checked).toBe(false)
  expect(dock.sent.every(cmd=>cmd.kind==='read')).toBe(true)
})

it.each([
  {epoch:-2},{epoch:LINKED+.5},{epoch:NaN},
  {epoch:LINKED,change:'same-generation-ref'},
  {epoch:'missing-entry',change:'other-id'},
  {epoch:LINKED,change:'other-id'},
] satisfies {epoch:Epoch;change?:PanelChange}[])('rejects a conflicting or invalid panel snapshot (%j)',async ({epoch,change})=>{
  const {panel,dock,rpc}=await save()
  panel.epoch=epoch
  panel.change=change
  await poll(T0+60_000)
  const reads=dock.sent.length
  await click(by('acc-confirm-account')!)
  expect(rpc.mock.calls.map(([,cmd])=>cmd.kind)).toEqual(['accountCatalog'])
  expect(by('acc-confirm-changed')).toBeTruthy()
  expect(by('back')).toBeNull()
  expect(dock.sent).toHaveLength(reads)
})

it('does not jump or refresh when the panel locks during the host check',async()=>{
  const {panel,dock,rpc}=await save()
  const verify=rpc.getMockImplementation()!,hold=deferred<void>()
  rpc.mockImplementation(async(...args)=>{await hold.promise;return verify(...args)})
  let reads:number
  try{
    await click(by('acc-confirm-account')!)
    expect(rpc).toHaveBeenCalledTimes(1)
    panel.epoch='missing-entry'
    panel.change='locked'
    await poll(T0+60_000)
    expect(dock.current().endpointsLocked).toBe(true)
    expect(by('acc-confirm-account')).toBeNull()
    reads=dock.sent.length
  }finally{
    await act(async()=>hold.resolve())
  }
  expect(by('add-account-dialog')).toBeTruthy()
  expect(by('back')).toBeNull()
  expect(dock.sent).toHaveLength(reads)
})
