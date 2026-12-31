import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {Checks,MemoryStore,plan,signal,useClock} from '../routing/harness.ts'
import {liteRouter,targetOf} from '../lite-router.ts'
import {SMALL_WINDOW} from '../../../subscription/compaction.ts'
import {localizeHostText} from '../../../subscription/host-locale.ts'
import {statusHealth} from '../../../subscription/client-health.ts'
import {resetLocaleForTests,setLocale} from '../../../subscription/client-i18n.ts'

let r:ReturnType<typeof liteRouter>
beforeEach(()=>useClock())
afterEach(()=>{r?.dispose();resetLocaleForTests();vi.useRealTimers()})
async function start(small:number|undefined,alternative=false,billing=false){
  const ids=alternative?['small','big']:['small']
  const p=plan(ids.map(id=>({id,limit:2,route:'go'})),ids.map(id=>({id,group:id,limit:2,route:'go',providerRef:'provider-'+id})))
  if(billing){
    p.groups.push({id:'paid',route:'deepseek-api',label:'Paid',limit:2})
    p.endpoints.push({id:'paid',group:'paid',route:'deepseek-api',providerRef:'deepseek',label:'Paid',limit:2,enabled:true,paidApproved:true})
  }
  const checks=new Checks()
  r=liteRouter(new MemoryStore(p),async(e,s)=>e.route==='deepseek-api'?
    {...targetOf(e),account:'fake-wallet',checkedAt:Date.now(),eligible:true,balanceCny:8}:checks.check(e,s),
    undefined,{contextWindow:e=>e.id==='small'?small:1_000_000})
  await r.refresh(signal())
  return {view:()=>r.view('desk'),set:(n:number)=>{small=n}}
}
it.each([64_000,127_999])('a known window of %d cannot serve DSH, but a native tool can still use it',async size=>{
  const d=await start(size)
  const route=d.view().endpoints.find(e=>e.id==='small')!
  expect(route.state).not.toBe('ready')
  expect(route.status).toMatchObject({kind:'model',windowTooSmall:true})
  expect(d.view().nextAuto).toBeUndefined()
  expect(d.view().capacity.totalUsableLimit).toBe(0)
  await expect(r.acquire('desk',signal(),undefined,undefined,{primary:true})).rejects.toThrow()
  const tool=r.tryGatewaySeat({ids:new Set(['small']),sessionId:'ephemeral-aux:gateway:1',deadline:Date.now()+60_000})
  expect(tool?.admit()).toBe(true)
  tool!.finish({state:'ok'})
  d.set(128_000)
  expect(d.view().nextAuto?.route).toBe('go')
  const seat=await r.acquire('desk',signal(),undefined,undefined,{primary:true})
  expect(seat.admit()).toBe(true)
  seat.finish({state:'ok'})
})
it.each([128_000,1_000_000,undefined,0])('accepts known good or unreported windows (%s)',async n=>{
  const d=await start(n)
  expect(d.view().nextAuto?.route).toBe('go')
  expect(d.view().endpoints.find(e=>e.id==='small')?.state).toBe('ready')
})
it('previews the same alternative that an actual short message can use',async()=>{
  const d=await start(64_000,true)
  expect(d.view().nextAuto?.group).toBe('big')
  expect(d.view().capacity.totalUsableLimit).toBe(2)
  const seat=await r.acquire('desk',signal(),undefined,undefined,{primary:true})
  expect(seat.endpointId).toBe('big')
  seat.finish({state:'cancelled'})
})
it('previews a paid fallback in an eligible chat and never offers it for a T3 task',async()=>{
  const d=await start(64_000,false,true)
  expect(d.view().nextAuto?.route).toBe('deepseek-api')
  expect(r.view('t3-job').nextAuto).toBeUndefined()
})
it('explains the minimum and recovery entirely in the host language',()=>{
  const help=localizeHostText(SMALL_WINDOW.join('。')+'。','en')
  expect(help).toMatch(/128,000 tokens.*DSH Settings.*another account/)
  expect(help).not.toMatch(/[\u4e00-\u9fff]/)
})
it.each(['en','zh'] as const)('names the short context instead of a missing model (%s)',async lang=>{
  setLocale(lang)
  const d=await start(64_000)
  const health=statusHealth(d.view().routeStatus.go)
  expect(health.state).toBe('unavailable')
  expect(health.text).toMatch(lang==='zh'?/窗口/:/context/i)
})
