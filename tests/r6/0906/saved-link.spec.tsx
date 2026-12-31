// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {AddAccountDialog,type AccountsApi} from '../../../subscription/client-accounts.tsx'
import {setLocale,resetLocaleForTests} from '../../../subscription/client-i18n.ts'
import {CATALOG_SUBSCRIPTION_PLANS as plans} from '../../../subscription/profiles/builtin.ts'
import {discoverChannels,isReusableDiscovered,type DiscoveredChannel} from '../../../subscription/channels.ts'
import {subscriptionOf} from '../../../subscription/account-plan.ts'
import {changePlan,type PlanChange} from '../../../subscription/plan-change.ts'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {getCatalogProfile} from '../../../subscription/profiles/catalog-0615.mjs'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let el:HTMLDivElement,root:Root
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-30T03:00:00Z'))
  el=document.createElement('div');document.body.append(el);root=createRoot(el)
})
afterEach(()=>{act(()=>root.unmount());el.remove();resetLocaleForTests();vi.restoreAllMocks()})
const get=(id:string)=>el.querySelector<HTMLInputElement>('[data-sfl="acc-'+id+'"]')!
const click=async(id:string)=>act(async()=>get(id).click())
async function fill(id:string,value:string){
  const field=get(id)
  await act(async()=>{
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!.call(field,value)
    field.dispatchEvent(new Event(field.tagName==='SELECT'?'change':'input',{bubbles:true}))
  })
}
const prefixes:Record<string,string>={'bearer-tp':'tp-','bearer-sk-sp':'sk-sp-','bearer-sk-ss-v1':'sk-ss-v1-','bearer-sk-tp':'sk-tp-','bearer-sk-cp':'sk-cp-'}
const proofPlans=plans.filter(p=>p.joinable&&getCatalogProfile(p.route)?.billingBoundary==='requires-proof')
const profile=(p:typeof plans[number])=>({displayName:p.name,baseURL:p.baseURL,api:p.api,apiKeyEnv:'STORED_KEY',models:p.models.map(m=>({...m}))})

const copies=plans.filter(p=>p.joinable&&p.optIn&&!subscriptionOf(p.provider,profile(p)))
async function setup(p:typeof plans[number],lang:'zh'|'en',own=false){
  setLocale(lang)
  const providers:Record<string,ReturnType<typeof profile>>={[p.provider]:profile(p)}
  const keys=new Set(['STORED_KEY'])
  let plan:EndpointPlan={revision:1,endpoints:[],groups:[]}
  const effective:Record<string,unknown>={}
  function describe(){
    const user=structuredClone(providers),expanded=structuredClone(providers)
    for(const [id,profile] of Object.entries(expanded)){
      if(id!==p.provider)Object.assign(profile,{headers:{},defaultMaxTokens:8192,
        models:profile.models.map(m=>({...m,compat:m.compat??{}}))},effective)
    }
    return {ok:true as const,value:{namespaces:[{ns:'llm-pi-ai',revision:1,user:{providers:user},value:{providers:expanded}}]}}
  }
  const discover=()=>discoverChannels(providers)
  const writes:unknown[]=[],changes:PlanChange[]=[]
  const host=vi.fn(async(c:unknown)=>{
    const cmd=c as {kind:string;change:PlanChange}
    if(cmd.kind==='accountCatalog')return {models:p.models}
    if(cmd.kind!=='changePlan')throw new Error(cmd.kind)
    changes.push(cmd.change)
    plan=changePlan(plan,cmd.change,discover())
    const id=plan.endpoints[0]?.id
    return {endpointPlan:plan,...id?{editEpochs:{[id]:7},linkedAccount:{id,generation:7}}:{}}
  })
  const api:AccountsApi={host,remotes:{
    llm:{listConfigurableProviders:async()=>({ok:true,value:Object.keys(providers).map(provider=>({provider,displayName:providers[provider]!.displayName,settingsNs:'llm-pi-ai'}))})},
    settings:{
      describe:async()=>describe(),
      mutate:async(_ns,ops)=>{
        for(const op of ops as {path:string[];value:ReturnType<typeof profile>}[])providers[op.path[1]!]=op.value
        writes.push(ops)
        return {ok:true,value:{}}
      },
    },
    credentials:{
      describe:async refs=>({ok:true,value:Object.fromEntries(refs.map(k=>[k,{configured:keys.has(k)}]))}),
      set:async k=>{keys.add(k);return {ok:true,value:null}},
    },
  }}
  await act(async()=>root.render(<AddAccountDialog api={api} subscriptions view={{discovered:discover()}} route={own?p.provider:undefined} onClose={()=>{}}/>))
  return {keys,providers,effective,discover,writes,changes,host,plan:()=>plan}
}
type Environment=Awaited<ReturnType<typeof setup>>
const copy=async(p:typeof plans[number],lang:'zh'|'en')=>{
  const f=await setup(p,lang,true)
  expect(get('dsh-only')).toBeNull()
  await fill('key',(prefixes[getCatalogProfile(p.route)!.credentialKind]??'')+'test-fixture-1002')
  await click('submit')
  expect(f.writes).toHaveLength(1)
  expect(f.keys.size).toBe(2)
  expect(f.changes).toHaveLength(0)
  const id=Object.keys(f.providers).find(key=>key!==p.provider)!
  return {f,id}
}
async function linkAndUndo(f:Environment,id:string,lang:'zh'|'en'){
  const row=f.discover().find(d=>d.providerId===id)!
  const before=structuredClone(f.providers),keys=new Set(f.keys)
  expect(get('reuse')?.disabled).toBe(false)
  await click('reuse')
  expect(f.changes).toEqual([{addProvider:id,expected:{route:row.route,model:row.model,billing:row.billing}}])
  expect(f.plan().endpoints.map(e=>e.providerRef)).toEqual([id])
  expect(get('status').textContent).toMatch(/已接入|Linked/)
  const product=getCatalogProfile(row.guideId??row.route??'')
  const chat=get('chat-status')?.textContent
  expect(chat).toContain(lang==='zh'?'未发送对话，模型能否回复仍待验证。':'No chat was sent. Model replies still need verification.')
  if(product?.overageConsent||product?.billingBoundary==='requires-proof')expect(chat).not.toMatch(/消耗额度|may use quota/)
  else expect(chat).toMatch(lang==='zh'?/消耗额度/:/may use quota/)
  expect(get('status').textContent).not.toMatch(/已查到用量|Usage check passed/)
  await click('unlink')
  expect(f.plan().endpoints).toHaveLength(0)
  expect(f.providers).toEqual(before)
  expect(f.keys).toEqual(keys)
}
for(const lang of ['zh','en'] as const){
  const nano=plans.find(p=>p.route==='nanogpt-subscription')!
  const zh=lang==='zh'
  it.each([
    ['website','https://nano-gpt.com','anthropic-messages',nano.model],
    ['protocol',nano.baseURL,'anthropic-messages',nano.model],
    ['model',nano.baseURL,nano.api,'fixture-model'],
    ['unlisted','https://plan.example/v1',nano.api,'fixture-model'],
    ['quota','https://api.kimi.com/coding/v1',nano.api,'k3.2-flash'],
  ] as const)(lang+' · explains a DSH-only copy before asking for a key and after saving it (%s)',async(kind,baseURL,api,id)=>{
    const p={...nano,provider:'custom-1',name:'Fixture',baseURL,api,models:[{id}]}
    const f=await setup(p,lang,true)
    const before=structuredClone(f.providers[p.provider])
    const note=get('dsh-only'),key=get('key')
    expect(note?.textContent).toMatch(zh?/只.*DSH.*Smart Flash 不会/:/only in DSH.*Smart Flash (?:will not|won’t)/i)
    expect(note.compareDocumentPosition(key)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(key.getAttribute('aria-describedby')?.split(' ')).toContain(note.id)
    expect(f.writes).toHaveLength(0)
    await fill('key',(kind==='quota'?'sk-kimi-':'')+'offline-fixture')
    await click('submit')
    expect(get('dsh-only')).toBeNull()
    expect(get('done')).toBe(document.activeElement)
    expect(get('open-models')?.disabled).toBe(false)
    expect(get('reuse')).toBeNull()
    const status=get('status').textContent!
    expect(status).not.toContain('offline-fixture')
    if(kind==='website')expect(status).toMatch(zh?/推荐配置/:/Presets/)
    else if(kind==='protocol'||kind==='model')expect(status).toMatch(zh?/协议.*模型/:/protocol.*model/i)
    else expect(status).not.toMatch(/可接入|已有账号|推荐配置|Saved accounts|link it|Presets/i)
    expect(f.providers[p.provider]).toEqual(before)
    const copy=Object.keys(f.providers).find(key=>key!==p.provider)!
    expect(f.providers[copy]).toMatchObject({baseURL,api,models:[{id}]})
    expect(f.writes).toHaveLength(1)
    expect(f.keys.size).toBe(2)
    expect(f.changes).toEqual([])
  })
  it.each([true,false])(lang+' · gives the right next step without connecting a custom entry (listed %s)',async listed=>{
    const f=await setup(nano,lang)
    await click('mode-custom')
    await fill('name','My other account')
    await fill('custom-url',listed?nano.baseURL:'https://plan.example/v1')
    await fill('custom-api',nano.api)
    await fill('custom-model',nano.model)
    await fill('key','fixture-account')
    await click('submit')
    expect(get('status')?.textContent).toMatch(zh?/已保存到 DSH.*未加入/:/Saved in DSH.*routing stays off/i)
    expect(get('open-models')?.disabled).toBe(false)
    const suggested=zh?/已有账号/:/Saved accounts|under Saved/i
    expect(suggested.test(get('status').textContent!)).toBe(listed)
    expect(get('reuse')).toBeNull()
    expect(f.writes).toHaveLength(1)
    expect(f.keys.size).toBe(2)
    expect(f.changes).toEqual([])
  })
  it.each(proofPlans)(lang+' · reuses a configured $route with a visible check before chat and without soliciting a key',async p=>{
    const f=await setup(p,lang)
    expect(get('saved')?.value).toBe(p.provider)
    expect(get('key')).toBeNull()
    expect(el.textContent).toMatch(lang==='zh'?/仅扣订阅/:/subscription-only/i)
    await linkAndUndo(f,p.provider,lang)
    expect(f.writes).toHaveLength(0)
  })
  it.each(copies)(lang+' · links the new copy of $route in place only on a separate click',async p=>{
    const {f,id}=await copy(p,lang)
    expect(get('status')?.textContent).toMatch(lang==='zh'?/已保存到 DSH/:/saved in DSH/i)
    expect(el.textContent).not.toMatch(/重新打开|reopen Add account/i)
    expect([f.providers[id]!.displayName,id].some(s=>el.textContent?.includes(s))).toBe(true)
    expect(get('done')).toBeTruthy()
    const product=getCatalogProfile(p.route)!
    if(product.overageConsent)expect(el.textContent).toMatch(lang==='zh'?/付款条件/:/billing terms/i)
    if(product.billingBoundary==='requires-proof')expect(el.textContent).toMatch(lang==='zh'?/仅扣订阅/:/subscription-only/i)
    if(!product.flash1214Ids.length)expect(el.textContent).toMatch(lang==='zh'?/勾选.*模型/:/enable a model/i)
    await linkAndUndo(f,id,lang)
    expect(f.writes).toHaveLength(1)
    expect(f.host.mock.calls.map(([c])=>(c as {kind:string}).kind)).toEqual(['accountCatalog','changePlan','changePlan'])
  })
}
it.each([
  {baseURL:'https://another.example/v1'}, {apiKeyEnv:'UNRELATED_KEY'}, {api:'anthropic-messages'},
  {headers:{'x-extra':'different'}},
])('rejects an effective override even if the saved layer still matches (%o)',async override=>{
  const {f}=await copy(proofPlans[0]!,'zh')
  Object.assign(f.effective,override)
  await click('reuse')
  expect(get('status').textContent).toContain('已更改')
  expect(f.changes).toHaveLength(0)
})
it.each(['address','key'])('rejects a copy changed after it was shown (%s)',async change=>{
  const {f,id}=await copy(proofPlans[0]!,'zh')
  if(change==='key')f.keys.delete(f.providers[id]!.apiKeyEnv)
  else f.providers[id]!.baseURL='https://lab.example/v1'
  await click('reuse')
  expect(get('status').textContent).toContain('已更改')
  expect(f.changes).toHaveLength(0)
})
it('does not treat a plan name as verification or enable balance, unsupported, missing-model or linked cases',()=>{
  expect(proofPlans.map(p=>p.route).sort()).toEqual(['chutes-subscription','nanogpt-subscription','venice-subscription'])
  for(const p of plans){
    const [item]=discoverChannels({[p.provider]:profile(p)})
    if(!p.joinable)expect(isReusableDiscovered(item!),p.provider).toBe(false)
    if(!proofPlans.includes(p))continue
    expect(isReusableDiscovered(item!)).toBe(true)
    for(const patch of [{model:undefined},{model:'unknown'},{billing:'payg'},{quota:'none'},{status:'excluded'},{elsewhere:true},{bound:true},{route:'official'}] as Partial<DiscoveredChannel>[]){
      expect(isReusableDiscovered({...item!,...patch})).toBe(false)
    }
  }
})
