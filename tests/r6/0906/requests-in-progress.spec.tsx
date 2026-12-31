import {createRef} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {plan,rig,useClock,warm,type Rig} from '../routing/harness.ts'
import {capacityOf,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {quotaLines,stripLines} from '../../../subscription/client-quota.ts'
import {QuotaBlock} from '../../../subscription/client-home-parts.tsx'
import {TopologyView} from '../../../subscription/client-line-details.tsx'
import {resetLocaleForTests,setLocale} from '../../../subscription/client-i18n.ts'

const same='SYNTHETIC_KEY_X',other='SYNTHETIC_KEY_Y'
let f:Rig
beforeEach(()=>useClock())
afterEach(()=>{f?.router.dispose();resetLocaleForTests();vi.useRealTimers()})
async function hold(ref=same){
  const names=['one','two']
  f=rig(plan(names.map(id=>({id,route:'go',limit:2})),names.map(id=>({id,route:'go',group:id,providerRef:'p-'+id,limit:2}))))
  const {router:r}=f
  r.trackBindings(eps=>eps.filter(e=>e.route==='go').map(e=>({id:e.id,provider:e.providerRef!,route:e.route,ref:e.id==='one'?same:ref})))
  await warm(f)
  const seats=[1,2].map(s=>{
    const seat=r.tryGatewaySeat({ids:new Set(['two']),sessionId:'ephemeral-aux:gateway:'+s,deadline:Date.now()+60_000})!
    expect(seat.admit()).toBe(true)
    return seat
  })
  function page(){
    const view=r.view('desk') as LiveViewExt,cap=capacityOf(view),now=Date.now(),line=quotaLines(view,now,cap).find(l=>l.route==='go')!
    const home=renderToStaticMarkup(<QuotaBlock line={line} openManage={()=>{}}/>)
    const detail=renderToStaticMarkup(<TopologyView view={view} cap={cap} now={now} detailsRef={createRef()} onToggle={()=>{}}/>)
    expect(JSON.stringify(view)+home+detail).not.toContain('SYNTHETIC_KEY')
    return {line,cap,home,detail,shown:line.accounts.reduce((sum,a)=>sum+(a.inFlight??0),0)}
  }
  return {page,finish:()=>seats.pop()!.finish({state:'cancelled'}),move:()=>{ref=other;r.accountsChanged()},
    remove:()=>{const p=r.endpointPlan();r.save({...p,endpoints:p.endpoints.filter(e=>e.id!=='two'),groups:p.groups.filter(g=>g.id!=='two')})}}
}

it('keeps detached calls in the route total and in their original shared account',async()=>{
  const d=await hold()
  d.remove()
  for(const n of [2,1,0]){
    const {line,shown,cap,detail}=d.page()
    expect(cap.routes.go?.inFlight).toBe(n)
    expect(detail).toContain('data-sfl-parent-cap="go">在跑 '+n+'/2')
    expect(shown).toBe(n)
    expect(line.accounts).toHaveLength(1)
    expect(line.accounts[0]).toMatchObject({group:'one',inFlight:n})
    if(n)d.finish()
  }
})

it.each(['zh','en'] as const)('shows removed work separately without adding a quota, button or balance (%s)',async locale=>{
  setLocale(locale)
  const d=await hold(other)
  d.remove()
  for(const n of [2,1]){
    const {line,home,cap,shown}=d.page()
    expect(shown).toBe(n)
    expect(cap.routes.go).toMatchObject({inFlight:n,effectiveLimit:2})
    expect(line.accounts.find(a=>a.group==='one')?.inFlight).toBe(0)
    expect(home).toContain('data-sfl="finishing"')
    expect(home).toContain(locale==='zh'?'收尾':'finishing')
    expect(home.match(/data-sfl="adjust-account"/g)).toHaveLength(1)
    expect(stripLines([line],'auto')[0]?.accounts).toHaveLength(1)
    d.finish()
  }
  expect(d.page().home).not.toContain('data-sfl="finishing"')
  expect(d.page().line.accounts).toHaveLength(1)
})

it('attributes a request once after an alias moves to an independent key',async()=>{
  const d=await hold()
  d.move()
  for(const n of [2,1,0]){
    const {shown,cap,line}=d.page()
    expect(cap.routes.go?.inFlight).toBe(n)
    expect(shown).toBe(n)
    expect(line.accounts.find(a=>a.group==='one')?.inFlight).toBe(n)
    expect(line.accounts.find(a=>a.group==='two')?.inFlight).toBe(0)
    if(n)d.finish()
  }
})
