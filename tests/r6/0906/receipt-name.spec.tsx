// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it } from 'vitest'
import { setLocale, resetLocaleForTests } from '../../../subscription/client-i18n.ts'
import { ReceiptList, receiptSets, SentFacts, SessionAccount } from '../../../subscription/client-receipts.tsx'
import { sessionFacts, type LiveReceiptExt } from '../../../subscription/client-live.tsx'
import { makeView, T0 } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'

afterEach(resetLocaleForTests)
function names(over:Partial<LiveReceiptExt>) {
  const row:LiveReceiptExt={route:'go',endpointId:'go-1',provider:'opencode-go',label:'OpenCode Go',at:T0-1000,sentAt:T0-990,
    state:'ok',input:10,output:2,...over}
  const view=served(makeView({receipts:[row]}),T0)
  const last=view.projection.lastReceipt
  if(last)view.projection={...view.projection,lastReceipt:{...last,admittedAt:row.sentAt!}}
  const el=document.createElement('div'),facts=sessionFacts(view)
  el.innerHTML=renderToStaticMarkup(<><SentFacts view={view} facts={facts} waiting={false} told={undefined}/>
    <ReceiptList view={view} facts={facts} sets={receiptSets(view)}
      jump={{current:null}} position={{top:0,details:[],filter:'all',more:false}}/></>)
  return ['[data-sfl="last-used"]','.sfl-receipt-head'].map(s=>el.querySelector(s)!.textContent!)
}

it.each(['zh','en'] as const)('distinguishes the default account from another account under the same route in %s',lang=>{
  setLocale(lang)
  const label=lang==='zh'?'默认账号':'Default account'
  for(const text of names({defaultAccount:true}))expect(text).toContain('OpenCode Go · '+label)
  for(const text of names({}))expect(text).not.toContain(label)
})

it.each(['zh','en'] as const)('names the preferred default account when the route has another account, %s',lang=>{
  setLocale(lang)
  const view=served(makeView(),T0),main=view.endpoints.find(e=>e.id==='go-1')!
  main.label='OpenCode Go'
  const group=view.endpointPlan.groups.find(g=>g.id==='go-main')!
  group.label='默认额度组'
  const text=()=>renderToStaticMarkup(<SessionAccount view={view} preferred={main} facts={sessionFacts(view)}/>)
  const name=lang==='zh'?'默认账号':'Default account'
  expect(text()).not.toContain(name)
  view.endpointPlan.groups.push({...group,id:'go-g2',label:'Work'})
  expect(text()).toContain('OpenCode Go · '+name)
  main.label='Personal'
  expect(text()).toContain('OpenCode Go · Personal')
  expect(text()).not.toContain(name)
})

it.each(['zh','en'] as const)('shows a verified rename next to the original alias in %s',lang=>{
  setLocale(lang)
  for(const text of names({label:'Laptop',currentLabel:'Home'})){
    expect(text).toContain('OpenCode Go · Laptop')
    expect(text).toContain(lang==='zh'?'现名 Home':'now Home')
  }
  for(const text of names({label:'Laptop'}))expect(text).not.toContain('Home')
})

it('does not attribute a different alias to an ambiguous reply',()=>{
  setLocale('zh')
  const first:LiveReceiptExt={route:'go',endpointId:'go-1',provider:'opencode-go',label:'Laptop',at:T0-10,state:'ok',input:10,output:2,currentLabel:'Home'}
  const view=served(makeView({receipts:[first,{...first,at:T0-20,currentLabel:'Other'}]}),T0)
  expect(sessionFacts(view).lastUsed?.currentLabel).toBeUndefined()
})
