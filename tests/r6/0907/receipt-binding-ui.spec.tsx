// @vitest-environment jsdom
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { GO_CHAT_URL } from '../../../subscription/channels.ts'
import { Dock } from '../../../subscription/client.tsx'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { ReceiptList, receiptSets, SentFacts, SessionAccount } from '../../../subscription/client-receipts.tsx'
import { asLiveView, sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { ownerRpc } from '../channels/owner-rpc.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'
import { cleanups, fakeDirectory, makeView, setViewport, T0, tick } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

const LAST='[data-sfl="last-used"]', ROW='[data-sfl="receipt-row"]'
const ENDPOINT='go-1', GROUP='go-main', OLD='opencode-go', NEW='opencode-go-4'
const ALIAS='Work account', MODEL='deepseek-v4.1-flash'
const RECEIPT={
  route:'go',endpointId:ENDPOINT,provider:OLD,label:ALIAS,model:MODEL,
  at:T0-2000,sentAt:T0-1000,endedAt:T0,state:'ok',input:10,output:2,
} as const

let close:(()=>Promise<void>)|undefined
afterEach(async()=>{
  for(const cleanup of cleanups.splice(0).reverse())cleanup()
  document.body.replaceChildren()
  try { await close?.() } finally {close=undefined;resetLocaleForTests()}
})

function until(check:()=>unknown,description:string) {
  return vi.waitFor(async()=>{expect(await check(),description).toBeTruthy()},{timeout:8_000,interval:4})
}

async function rebindPanel() {
  const sid='owner-main',client=new Context()
  const host=await hostFixture(call=>textReply(call.body.model,'SUB-REPLY'),{
    providers:{[NEW]:{displayName:'Go 四号',apiKeyEnv:'TEST_ONLY_GO4',api:'openai-completions',
      baseURL:GO_CHAT_URL,models:[{id:MODEL,contextWindow:128_000,maxTokens:65_536}]}},
    credentials:{TEST_ONLY_GO4:'test-only-placeholder-go4'},
  })
  close=async()=>{try {await client.fiber.dispose()} finally {await host.close()}}
  await host.ctx.plugin(Flash,{keepAwake:{platform:'linux'}} as never)
  await host.create(sid)
  const invoke=await ownerRpc(host,client,sid)
  const view=()=>invoke({kind:'read'})
  const plan=(await view()).endpointPlan
  await invoke({kind:'saveEndpoints',plan:{...plan,
    groups:plan.groups.map(g=>g.id===GROUP?{...g,label:ALIAS}:g),
    endpoints:plan.endpoints.map(e=>({...e,enabled:e.id===ENDPOINT,
      ...(e.id===ENDPOINT?{label:ALIAS,providerRef:OLD}:{})})),
  }})
  const disk=()=>{
    const store=new LocalEndpointStore(join(host.home,'state','smart-flash-subscriptions','endpoints.sqlite'))
    try {return store.read()} finally {store.close()}
  }
  const send=async()=>{
    const signal=AbortSignal.timeout(4_000)
    try {
      const prepared=await host.ctx.llm.prepareCall({provider:LIVE_PROVIDER,model:LIVE_MODEL,maxTokens:64},signal)
      for await(const _ of prepared.stream({...prepared.config,sessionId:SessionId(sid),signal,messages:[
        createUserMessage({source:{kind:'user'},content:[{type:'text',text:'TEST_ONLY hello'}]}),
      ]})) { /* Drain the real request so its receipt has settled. */ }
      return {error:undefined}
    } catch(error) {return {error}}
  }

  const now=Date.now
  let offset=0
  const clock=vi.spyOn(Date,'now').mockImplementation(()=>now()+offset)
  cleanups.push(()=>clock.mockRestore())
  const readAgain=async()=>{
    offset+=6_000
    await act(async()=>{window.dispatchEvent(new Event('focus'));await tick()})
  }
  setViewport(1280,820)
  const container=document.body.appendChild(document.createElement('div'))
  const root=createRoot(container)
  cleanups.push(()=>{act(()=>root.unmount());container.remove()})
  const channel=async(cmd:LiveCommand)=>asLiveView(await invoke(cmd))
  await act(async()=>{root.render(<Dock id={sid} channel={channel} directory={fakeDirectory(true)} readOnly={false}/>);await tick()})
  const trigger=()=>container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
  const panel=()=>document.getElementById(trigger().getAttribute('aria-controls')??'')
  const find=<T extends HTMLElement=HTMLElement,>(selector:string)=>panel()?.querySelector<T>(selector)??null
  const click=async(control:string|HTMLElement)=>{
    const el=typeof control==='string'?find(control):control
    if(!el||el.closest('[hidden]'))throw Error('Missing visible update control '+control)
    await act(async()=>{el.focus();el.click();await tick()})
  }
  await until(()=>!trigger().disabled,'panel trigger enabled')
  await click(trigger())
  await until(()=>find('[data-sfl="endpoints"]'),'home panel visible')
  return {host,view,disk,send,readAgain,panel,find,click}
}

function preview(last:LiveReceiptExt&{state:'ok';model:string;sentAt:number},receipts:LiveReceiptExt[]=[last]) {
  const view=served(makeView({receipts}),T0)
  view.projection={...view.projection,lastReceipt:{route:last.route,endpointId:last.endpointId,provider:last.provider,
    model:last.model,admittedAt:last.sentAt,state:last.state,input:last.input,output:last.output}}
  const el=document.createElement('div'),facts=sessionFacts(view)
  el.innerHTML=renderToStaticMarkup(<>
    <SentFacts view={view} facts={facts} waiting={false} told={undefined}/>
    <SessionAccount view={view} facts={facts} preferred={view.endpoints.find(e=>e.id===last.endpointId)}/>
    <ReceiptList view={view} facts={facts} sets={receiptSets(view)} jump={{current:null}}
      position={{top:0,details:[],filter:'all',more:false}}/>
  </>)
  return el
}

it.each([['zh','换绑前','已完成'],['en','Previous binding','Completed']] as const)(
  'shows a verified previous binding on the home summary and in the recent list (%s)',(lang,marker,result)=>{
    setLocale(lang)
    const el=preview({...RECEIPT,bindingChanged:true})
    for(const selector of [LAST,ROW]){
      const text=el.querySelector(selector)?.textContent
      expect(text).toContain(ALIAS)
      expect(text).toContain(marker)
      expect(text).toContain(result)
    }
    expect(el.querySelector('[data-sfl="session-account"]')?.textContent).toContain(marker)
  })

it('keeps same-time rows separate, and leaves the summary unmarked for an ambiguous projection',()=>{
  setLocale('en')
  const previous={...RECEIPT,bindingChanged:true,localSequence:1}
  const current={...RECEIPT,localSequence:2}
  const el=preview(current,[previous,current])
  expect(el.querySelector(LAST)?.textContent).toContain('Last reply OpenCode Go')
  expect(el.querySelector(LAST)?.textContent).not.toContain('Previous binding')
  const rows=Array.from(el.querySelectorAll(ROW))
  expect(rows).toHaveLength(2)
  expect(rows[0]?.textContent).not.toContain('Previous binding')
  expect(rows[1]?.textContent).toContain('Previous binding')
  expect(preview({...current,provider:NEW},[previous,{...current,provider:NEW}]).querySelector(LAST)?.textContent)
    .not.toContain('Previous binding')
})

it('retains renames, confirmed Ollama matches, and a real official payment label',()=>{
  setLocale('zh')
  const rename=preview({...RECEIPT,currentLabel:'Current alias'})
  for(const selector of [LAST,ROW]){
    expect(rename.querySelector(selector)?.textContent).toContain('现名 Current alias')
    expect(rename.querySelector(selector)?.textContent).not.toContain('换绑前')
  }
  const matching=preview({...RECEIPT,route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',bindingChanged:false})
  expect(matching.textContent).not.toContain('换绑前')
  const official=preview({...RECEIPT,route:'deepseek-api',endpointId:'deepseek-api-1',provider:'deepseek',
    label:'DeepSeek 官方余额',balancePick:'specified',bindingChanged:true})
  expect(official.querySelector(`${LAST} [data-sfl="official-badge"]`)?.textContent).toBe('官方余额')
  expect(official.querySelector(`${ROW} [data-sfl="receipt-official"]`)?.textContent).toBe('官方余额')
  expect(official.querySelector(`${ROW} [data-sfl="balance-pick"]`)?.textContent).toContain('指定线路')
  expect(official.querySelector(ROW)?.textContent).toContain('换绑前')
})

it('marks the old reply after a same-name rebind in the real panel and host',async()=>{
  setLocale('zh')
  const a=await rebindPanel()
  const ready=async()=> (await a.view()).endpoints.some(e=>e.id===ENDPOINT&&e.state==='ready')
  const lastProvider=()=>a.find(LAST)?.querySelector('[title]')?.getAttribute('title')
  const history=()=>Array.from(a.panel()!.querySelectorAll(ROW)).map(row=>row.textContent??'')
  await a.click('[data-sfl="refresh"]')
  await until(ready,'old binding ready')
  expect((await a.send()).error).toBeUndefined()
  await a.readAgain()
  await until(()=>lastProvider()===`${ENDPOINT} · ${OLD}`,'old reply displayed')
  expect(a.find(LAST)?.textContent).not.toContain('换绑前')

  await a.click('[data-sfl="endpoints"]')
  const group=a.find(`[data-sfl-group-edit="${GROUP}"] [data-sfl="account-open"]`)!
  if(group.getAttribute('aria-expanded')==='false')await a.click(group)
  const select=a.find<HTMLSelectElement>(`[data-sfl-field="e:${ENDPOINT}:ref"]`)!
  if(![...select.options].some(option=>option.value===NEW))throw Error('Missing option '+NEW)
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(select,NEW)
    select.dispatchEvent(new Event('change',{bubbles:true}))
    await tick()
  })
  await until(()=>a.disk().endpoints.find(e=>e.id===ENDPOINT)?.providerRef===NEW,'new binding saved')
  await a.click('[data-sfl="back"]')
  await a.click('[data-sfl="refresh"]')
  await a.readAgain()
  await until(ready,'new binding ready')
  expect(a.host.requests).toHaveLength(1)
  expect(lastProvider()).toBe(`${ENDPOINT} · ${OLD}`)
  expect(a.find(LAST)?.textContent).toContain('换绑前')
  expect(history()).toEqual([expect.stringContaining('换绑前')])

  expect((await a.send()).error).toBeUndefined()
  await a.readAgain()
  await until(()=>lastProvider()===`${ENDPOINT} · ${NEW}`,'new reply displayed')
  expect(a.host.requests).toHaveLength(2)
  expect(a.find(LAST)?.textContent).not.toContain('换绑前')
  expect(history()).toHaveLength(2)
  const [latest,previous]=history()
  expect(latest).toContain(ALIAS)
  expect(latest).not.toContain('换绑前')
  expect(previous).toContain('换绑前')
})
