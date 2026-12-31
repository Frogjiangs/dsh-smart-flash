import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {DEFAULT_REGISTRY} from '../../../subscription/channels.ts'
import {Lines} from '../../../subscription/lines.ts'
import {LOG_DIR,localDay,localStamp,logFileOf} from '../../../subscription/run-log.ts'
import {createSavings} from '../../../subscription/savings.ts'
import {Checks,MemoryStore,plan,signal} from '../routing/harness.ts'
import {targetOf} from '../lite-router.ts'

const A='SYNTHETIC_SHARED_A',B='SYNTHETIC_SHARED_B'
const day=new Date(2026,9,14,12).getTime()
const usage={cacheReadTokens:1000,inputTokens:200,outputTokens:30}
let root:string,lines:Lines,stats:ReturnType<typeof createSavings>
beforeEach(()=>{
  root=mkdtempSync(join(tmpdir(),'sf-account-recovery-'))
  vi.useFakeTimers({toFake:['Date']})
  vi.setSystemTime(day)
})
afterEach(()=>{
  stats?.dispose()
  lines?.dispose()
  vi.useRealTimers()
  rmSync(root,{recursive:true,force:true})
})

async function start(second:string,logs=false){
  const refs:Record<string,string>={x:A,y:second,z:'OTHER_KEY_IN_X'}
  const store=new MemoryStore(plan([{id:'one',route:'go',limit:3},{id:'two',route:'go',limit:2}],
    Object.keys(refs).map(id=>({id,group:id==='y'?'two':'one',providerRef:'provider-'+id,route:'go',limit:2}))))
  lines=new Lines({store,check:new Checks().check,registry:DEFAULT_REGISTRY,target:targetOf,onSettlement:(...args)=>stats.settle(...args)})
  // A cold read may predate the first snapshot of the user's bindings.
  lines.usageAccounts()
  lines.trackBindings(eps=>eps.filter(e=>e.id in refs).map(e=>({id:e.id,route:e.route,provider:e.providerRef!,ref:refs[e.id]!})))
  if(logs){
    const line=(ep:string,fields:object)=>JSON.stringify({t:localStamp(day-1000),k:'req',route:'go',ep,s:'old',...fields})
    mkdirSync(join(root,LOG_DIR))
    writeFileSync(join(root,LOG_DIR,logFileOf(localDay(day))),[line('x',{res:'fail'}),line('y',{res:'ok',hop:1,in:1200,cr:1000,out:30})].join('\n'))
  }
  stats=createSavings(root,undefined,()=>lines.usageAccounts())
  await lines.refresh(signal())
  await stats.ready
  const step={}
  const send=async(id:string)=>{
    const seat=await lines.acquire('session-'+id,signal(),undefined,undefined,{primary:true,excludeEndpoints:Object.keys(refs).filter(k=>k!==id)})
    expect(seat.endpointId).toBe(id)
    seat.bindStep?.(step)
    expect(seat.admit()).toBe(true)
    return seat
  }
  return {send,change:(id:string,ref:string)=>{refs[id]=ref;lines.accountsChanged()}}
}

function verify(n:number){
  const items=stats.view().savings!.month
  expect(items.reduce((a,item)=>a+item.rescued,0)).toBe(n)
  expect(items.reduce((a,item)=>a+item.read,0)).toBe(1000)
  expect(JSON.stringify(stats.view())).not.toContain('SYNTHETIC_SHARED_')
  stats.dispose()
  expect(readFileSync(join(root,'savings.v1.json'),'utf8')).not.toContain('SYNTHETIC_SHARED_')
}

it.each([
  [A,'x',0],[A,'z',0],[B,'x',1],[A.toLowerCase(),'x',1],
] as const)('counts actual switches from %s via %s',async(second,from,n)=>{
  const f=await start(second)
  const first=await f.send(from)
  first.finish({state:'refused',reason:'upstream'})
  const last=await f.send('y')
  last.finish({state:'ok',usage})
  verify(n)
})

it('uses the identity at send time even if a row gets rebound before the failure arrives',async()=>{
  const f=await start(B),old=await f.send('x')
  f.change('x',B)
  old.finish({state:'refused',reason:'upstream'})
  const last=await f.send('y')
  last.finish({state:'ok',usage})
  verify(1)
})
it.each([[A,0],[B,1]] as const)('applies the same rule when rebuilding from the run log (%s)',async(second,n)=>{
  await start(second,true)
  verify(n)
})
it('does not invent a same-route rescue from run logs before bindings report key refs',async()=>{
  const store=new MemoryStore(plan([{id:'one',route:'go',limit:3},{id:'two',route:'go',limit:2}],
    ['x','y'].map(id=>({id,group:id==='y'?'two':'one',providerRef:'provider-'+id,route:'go',limit:2}))))
  lines=new Lines({store,check:new Checks().check,registry:DEFAULT_REGISTRY,target:targetOf,onSettlement:(...args)=>stats.settle(...args)})
  const line=(ep:string,fields:object)=>JSON.stringify({t:localStamp(day-1000),k:'req',route:'go',ep,s:'old',...fields})
  mkdirSync(join(root,LOG_DIR))
  writeFileSync(join(root,LOG_DIR,logFileOf(localDay(day))),[line('x',{res:'fail'}),line('y',{res:'ok',hop:1,in:1200,cr:1000,out:30})].join('\n'))
  stats=createSavings(root,undefined,()=>lines.usageAccounts())
  await stats.ready
  verify(0)
})
