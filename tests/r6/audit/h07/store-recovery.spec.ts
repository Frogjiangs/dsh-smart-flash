/** H07-R1 · 磁盘上的「管理线路和账号」配置损坏或来自更新版本。
 * 原记录原样另存、不被改写；以只读方式启动（全部接入点停用，不派发）；只有「用默认重建」才写入。
 * 0.2.16 写的配置退回 0.2.15 仍能打开（fixtures/endpoint-store-0215.ts 是 0.2.15 随包的同一份存储代码）。 */
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {ENDPOINTS_KEPT,LocalEndpointStore} from '../../../../src/endpoint-store.ts'
import {defaultEndpoints,validateEndpoints} from '../../../../src/endpoints.ts'
import {LocalEndpointStore as Store0215} from './fixtures/endpoint-store-0215.ts'

let dir='',file=''
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'h07-store-'));file=join(dir,'endpoints.sqlite')})
afterEach(()=>{rmSync(dir,{recursive:true,force:true})})

function storeRaw(rev:number,body:string):void {
  new LocalEndpointStore(file).close()
  const db=new DatabaseSync(file)
  db.prepare('UPDATE endpoint_config SET rev=?,body=? WHERE singleton=1').run(rev,body)
  db.close()
}
const rawBody=():{rev:number;body:string}=>{
  const db=new DatabaseSync(file)
  const row=db.prepare('SELECT rev,body FROM endpoint_config WHERE singleton=1').get() as {rev:number;body:string}
  db.close()
  return {rev:row.rev,body:row.body}
}
const kept=():string[]=>{
  const db=new DatabaseSync(file)
  const rows=db.prepare('SELECT body FROM endpoint_config_kept').all() as {body:string}[]
  db.close()
  return rows.map(r=>r.body)
}
const newer=():string=>{
  const plan={...defaultEndpoints(),revision:7}
  return JSON.stringify({...plan,endpoints:plan.endpoints.map(e=>({...e,weight:2}))})
}

describe('H07-R1 · 配置损坏或来自更新版本',()=>{
  for(const [name,body] of [['newer-version',newer()],['truncated',newer().slice(0,40)]] as const){
    it('starts read-only on a '+name+' plan: nothing dispatched, nothing rewritten, a verbatim copy kept',()=>{
      storeRaw(7,body)
      const store=new LocalEndpointStore(file,defaultEndpoints())
      expect(store.unreadable).toBe(true)
      const plan=store.read()
      expect(validateEndpoints(plan)).toEqual(plan)
      expect(plan.revision).toBe(7)
      expect(plan.endpoints.filter(e=>e.enabled)).toEqual([])
      expect(()=>store.save({...defaultEndpoints(),revision:7})).toThrow(ENDPOINTS_KEPT)
      store.close()
      expect(rawBody()).toEqual({rev:7,body})
      expect(kept()).toEqual([body])
      // Opening again does not stack copies.
      new LocalEndpointStore(file,defaultEndpoints()).close()
      expect(kept()).toEqual([body])
    })
  }

  it('writes only on 「用默认重建」, keeping the original copy',()=>{
    storeRaw(7,newer())
    const store=new LocalEndpointStore(file,defaultEndpoints())
    const rebuilt=store.rebuild()
    expect(store.unreadable).toBe(false)
    expect(rebuilt).toEqual({...defaultEndpoints(),revision:8})
    expect(store.save(rebuilt).revision).toBe(9)
    store.close()
    expect(kept()).toEqual([newer()])
  })

  it('leaves a readable plan alone on rebuild',()=>{
    const store=new LocalEndpointStore(file,defaultEndpoints())
    const saved=store.save(store.read())
    expect(store.rebuild()).toEqual(saved)
    store.close()
  })

  it('writes plans that 0.2.15 still opens after a downgrade',()=>{
    const store=new LocalEndpointStore(file,defaultEndpoints())
    const plan=store.read()
    const saved=store.save({...plan,endpoints:plan.endpoints.map(e=>e.id==='go-1'?{...e,label:'主力',providerRef:'go-team-b'}:e)})
    store.close()
    const old=new Store0215(file,defaultEndpoints())
    expect(old.read()).toEqual(saved)
    expect(old.save(saved).revision).toBe(saved.revision+1)
    old.close()
  })
})
