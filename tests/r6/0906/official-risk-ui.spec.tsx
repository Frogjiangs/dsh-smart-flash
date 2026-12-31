// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {resetLocaleForTests,setLocale} from '../../../subscription/client-i18n.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {cleanups,click,makeView,mountDock,planWithOfficial,setViewport,T0} from '../subscription-ui/fixture.tsx'
import {rig,type Rig} from '../routing/harness.ts'

let host:HTMLDivElement
const fixtures:Rig[]=[]
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,760)
  host=document.createElement('div')
  document.body.append(host)
})
afterEach(()=>{
  for(const close of cleanups.splice(0))close()
  for(const f of fixtures.splice(0))f.router.dispose()
  document.body.replaceChildren()
  resetLocaleForTests()
  vi.restoreAllMocks()
})

function model(on=true){
  const f=rig(planWithOfficial(on))
  fixtures.push(f)
  return f.router
}

it('exposes permission for automatic spending only in a conversation that can use it',()=>{
  const r=model()
  expect(r.view('chat').autoMayBill).toBe(true)
  expect(r.view('chat','another-model').autoMayBill).toBeUndefined()
  expect(r.view('t3-work').autoMayBill).toBeUndefined()
  expect(r.view('').autoMayBill).toBeUndefined()
  expect(model(false).view('chat').autoMayBill).toBeUndefined()
  r.pick('chat','go')
  expect(r.view('chat').autoMayBill).toBeUndefined()
  r.pick('chat','auto')
  expect(r.view('chat').autoMayBill).toBe(true)
})

const fresh=(over:Partial<LiveViewExt>={})=>makeView({endpointPlan:planWithOfficial(true),autoMayBill:true,
  nextAuto:{route:'go',group:'go-main',label:'Go 主组',reason:'它排第一，有空位'},...over})
const risk=(el:Element)=>el.querySelector('[data-sfl="entry-auto-cost"]')
const official=(el:Element)=>el.querySelector('[data-sfl="entry-payg"]')

it.each(['zh','en'] as const)('marks possible cost before a stale idle reading could be relied on (%s)',async locale=>{
  setLocale(locale)
  const d=await mountDock(host,fresh()),el=d.trigger()
  expect(risk(el)?.textContent).toBe(locale==='zh'?'可能扣费':'May charge')
  expect(official(el)).toBeNull()
  expect(el.dataset.sflPayg).toBeUndefined()
  const why=locale==='zh'?/可能.*官方余额.*扣费/:/may charge your official balance/i
  expect(el.title).toMatch(why)
  expect(el.getAttribute('aria-label')).toMatch(why)
  expect(d.sent.map(x=>x.kind)).toEqual(['read'])
  await click(el)
  expect(d.panel()!.querySelector('[data-sfl="auto-next"]')!.textContent).toMatch(why)
})

it('retains the warning on a conversation that waits for its preferred subscription first',async()=>{
  const d=await mountDock(host,fresh({preferredEndpoint:'go-1'}))
  expect(risk(d.trigger())?.textContent).toBe('可能扣费')
  expect(official(d.trigger())).toBeNull()
})
it('keeps the existing Official mark for a paid prediction, without two badges',async()=>{
  const d=await mountDock(host,fresh({nextAuto:{route:'deepseek-api',label:'官方余额',group:'deepseek-api-main',reason:'订阅账号都在忙或不可用，临时走官方余额'}}))
  expect(official(d.trigger())?.textContent).toBe('官方')
  expect(risk(d.trigger())).toBeNull()
})
it('does not confuse a possible bill with a subscription answering or a protected wait',async()=>{
  for(const projection of [
    {active:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'flash',admittedAt:T0}},
    {waiting:{reason:'capacity',route:'go',since:T0-1000,until:T0+60_000},waitDetail:{position:1,ahead:0,waitsFor:{endpointId:'go-1',until:T0+60_000},paysFrom:T0+60_000}},
  ]){
    const d=await mountDock(host,fresh({projection:projection as never,preferredEndpoint:'go-1'}))
    expect(risk(d.trigger())).toBeNull()
    expect(official(d.trigger())).toBeNull()
    d.unmount()
  }
})
it('does not warn when the host rules out an automatic charge or a subscription is selected',async()=>{
  for(const over of [{autoMayBill:undefined},{pick:'go'},{manualPaymentFor:'go'},{model:{id:'alt',name:'Alternate'}}]){
    const d=await mountDock(host,fresh(over as Partial<LiveViewExt>))
    expect(risk(d.trigger())).toBeNull()
    d.unmount()
  }
})

it.each(['zh','en'] as const)('a short subscription retry is a possible charge, not an immediate billed pick (%s)',async locale=>{
  setLocale(locale)
  const plan=planWithOfficial(true)
  const f=rig({...plan,endpoints:plan.endpoints.filter(e=>e.route!=='ollama')})
  fixtures.push(f)
  const seat=await f.router.acquire('prior',new AbortController().signal,undefined,undefined,{primary:true})
  expect(seat.endpointId).toBe('go-1')
  expect(seat.admit()).toBe(true)
  seat.finish({state:'refused',reason:'rate',retryMs:1_000})
  const view=f.router.view('new')
  expect(view.autoMayBill).toBe(true)
  expect(view.nextAuto).toBeUndefined()
  const d=await mountDock(host,makeView(view))
  expect(risk(d.trigger())?.textContent,d.trigger().getAttribute('aria-label')??'').toBe(locale==='zh'?'可能扣费':'May charge')
  expect(official(d.trigger())).toBeNull()
  await click(d.trigger())
  expect(d.panel()!.textContent).toMatch(locale==='zh'?/可能从官方余额扣费/:/official balance may be charged/i)
  expect(d.panel()!.textContent).toMatch(locale==='zh'?/关掉官方余额/:/turn off official balance/i)
  expect(d.panel()!.textContent).not.toMatch(/新对话会用官方余额|下一条会用官方余额|New chats will use Official Balance|next message will charge/i)
})
