import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {createGatewayLeases} from '../../../subscription/gateway-leases.ts'
import {openPoolStore} from '../../../subscription/harness/pool-store.mjs'
import type {Seat} from '../../../subscription/lines.ts'
import {plan,rig,useClock,warm} from '../routing/harness.ts'

beforeEach(()=>useClock())
afterEach(()=>vi.useRealTimers())

it.each([true,false])('counts uncertain gateway work on the correct reference after restart · shared=%s',async shared=>{
  const ids=['first','second']
  const f=rig(plan(ids.map(id=>({id,route:'go',limit:2})),
    ids.map(id=>({id,group:id,route:'go',providerRef:'p-'+id,limit:2}))))
  const {router}=f
  router.trackBindings(eps=>eps.filter(e=>e.route==='go').map(e=>({
    id:e.id,route:e.route,provider:e.providerRef!,ref:shared||e.id==='first'?'OFFLINE_SHARED_A':'OFFLINE_SHARED_B',
  })))
  const root=mkdtempSync(join(tmpdir(),'sf-shared-ledger-')),file=join(root,'pool.sqlite')
  let db=openPoolStore(file,{busyTimeoutMs:0})
  const rows=()=>router.gatewayRows().map(r=>({...r,eligible:r.usable,account:r.ep.id,key:r.ep.id}))
  const routes={rows,recheck:()=>true} as never
  try{
    await warm(f)
    const now=Date.now(),old=db.bootOwner(now) as {epoch:number}
    createGatewayLeases(db,old.epoch,router,routes).sync()
    for(const n of [1,2]){
      const a=db.acquireLease({attemptId:'old-'+n,scope:'s',requestId:'prior-'+n,attemptNo:1,accountId:'first',host:'gateway',deadline:now+60000},now) as {ok:boolean;lease:{leaseId:string}}
      expect(a.ok).toBe(true)
      expect(db.armLease(a.lease.leaseId,old.epoch,now)).toMatchObject({ok:true})
    }
    db.close()
    db=openPoolStore(file,{busyTimeoutMs:0})
    const boot=db.bootOwner(now) as {epoch:number},gate=createGatewayLeases(db,boot.epoch,router,routes)
    gate.sync()
    expect(db.getSnapshot().uncertain).toBe(2)
    const row=rows().find(r=>r.ep.id==='second')!
    const seat={admit:()=>true,finish(){}} as unknown as Seat
    const next=()=>gate.reserve(seat,{...row,scope:'s'} as never,{requestId:'new',deadline:now+60000} as never)
    if(shared)expect(next).toThrow('BUSY')
    else expect(next).not.toThrow()
    db.close()
    expect(readFileSync(file).includes('OFFLINE_SHARED_')).toBe(false)
  }finally{
    if(!db.isClosed)db.close()
    router.dispose()
    rmSync(root,{recursive:true,force:true})
  }
})
