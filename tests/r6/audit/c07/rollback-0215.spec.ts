/** C07 · 升级与退回：用 0.2.15 发布包里原样的存储代码（release/desktop-0.2.15/smart-flash/lib/index.js，
 * 不是 h07 那份引用当前 validateEndpoints 的副本）读写同一个 endpoints.sqlite。
 * 覆盖：0.2.15 的自定义配置升到 0.2.16 原样读出；0.2.16 加第二个账号（独立额度 / 共用额度）、
 * 「用默认重建」后退回 0.2.15 仍能打开且内容一致。不启动 DSH，不读任何 Key。 */
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {LocalEndpointStore} from '../../../../src/endpoint-store.ts'
import {defaultEndpoints,type EndpointPlan} from '../../../../src/endpoints.ts'
import {bindEndpoint} from '../../../../subscription/accounts.ts'

type Old={read():EndpointPlan;save(p:EndpointPlan):EndpointPlan;close():void}
type OldModule={LocalEndpointStore:new(file:string,initial?:EndpointPlan)=>Old;validateEndpoints:(v:unknown)=>EndpointPlan}

/** The 0.2.15 bundle's own contracts, endpoints and endpoint-store sections, evaluated as shipped. */
function load0215():OldModule {
  const bundle=readFileSync(join(process.cwd(),'..','release','desktop-0.2.15','smart-flash','lib','index.js'),'utf8')
  const start=bundle.indexOf('var ROUTES = ')
  const classAt=bundle.indexOf('var LocalEndpointStore = class')
  const end=bundle.indexOf('\n// subscription/',classAt)
  expect(start).toBeGreaterThan(0);expect(classAt).toBeGreaterThan(start);expect(end).toBeGreaterThan(classAt)
  const code=bundle.slice(start,end)
  return new Function('DatabaseSync',code+'\nreturn {LocalEndpointStore,validateEndpoints};')(DatabaseSync) as OldModule
}
const old=load0215()

// index.ts planForDesktop(), copied: it is not exported.
function planForDesktop():EndpointPlan {
  const plan=defaultEndpoints()
  for(const ep of plan.endpoints){
    if(ep.route==='official'){ep.enabled=false;continue}
    ep.providerRef=ep.route==='go'?'opencode-go':'ollama-cloud'
    ep.label=ep.route==='go'?'OpenCode Go':'Ollama Cloud'
  }
  return plan
}

let dir='',file=''
beforeEach(()=>{dir=mkdtempSync(join(tmpdir(),'c07-rollback-'));file=join(dir,'endpoints.sqlite')})
afterEach(()=>{rmSync(dir,{recursive:true,force:true})})

describe('C07 · 0.2.15 ⇄ 0.2.16 endpoints.sqlite',()=>{
  it('0.2.15 custom plan (aliases, labels, limits, disabled rows) reads back unchanged in 0.2.16',()=>{
    const s15=new old.LocalEndpointStore(file,planForDesktop())
    const base=s15.read()
    const custom:EndpointPlan={...base,
      groups:[...base.groups.map(g=>g.route==='go'?{...g,limit:3,label:'主账号'}:g),{id:'go-team',route:'go',label:'团队',limit:1}],
      endpoints:[...base.endpoints.map(e=>e.route==='ollama'?{...e,enabled:false}:e),
        {id:'go-team-1',route:'go',group:'go-team',label:'团队 Key',limit:1,enabled:true,providerRef:'opencode-go-team'}]}
    const saved=s15.save(custom)
    s15.close()
    const s16=new LocalEndpointStore(file,planForDesktop())
    expect(s16.unreadable).toBe(false)
    expect(s16.read()).toEqual(saved)
    s16.close()
  })

  for(const share of [false,true]){
    it(`0.2.16 second account (share=${share}) then downgrade: 0.2.15 opens it, same plan`,()=>{
      const s16=new LocalEndpointStore(file,planForDesktop())
      const bound=bindEndpoint(s16.read(),{kind:'bindAccount',route:'go',ref:'opencode-go-2',label:'OpenCode Go 2',source:'opencode-go',share})
      const third=bindEndpoint(s16.save(bound),{kind:'bindAccount',route:'ollama',ref:'ollama-cloud-2',label:'Ollama Cloud 2',source:'ollama-cloud',share})
      const saved=s16.save(third)
      s16.close()
      const s15=new old.LocalEndpointStore(file,planForDesktop())
      expect(s15.read()).toEqual(saved)
      // …and 0.2.15 can still save over it, which 0.2.16 then reads.
      const again=s15.save({...s15.read(),endpoints:s15.read().endpoints.map(e=>e.id==='go-2'?{...e,enabled:false}:e)})
      s15.close()
      const back=new LocalEndpointStore(file,planForDesktop())
      expect(back.unreadable).toBe(false)
      expect(back.read()).toEqual(again)
      back.close()
    })
  }

  it('unreadable plan kept + 「用默认重建」 in 0.2.16, then downgrade: 0.2.15 starts on the rebuilt plan',()=>{
    new LocalEndpointStore(file,planForDesktop()).close()
    const db=new DatabaseSync(file)
    db.prepare('UPDATE endpoint_config SET rev=5,body=? WHERE singleton=1').run('{"revision":5,"groups":[')
    db.close()
    const s16=new LocalEndpointStore(file,planForDesktop())
    expect(s16.unreadable).toBe(true)
    const rebuilt=s16.rebuild()
    s16.close()
    const s15=new old.LocalEndpointStore(file,planForDesktop())
    expect(s15.read()).toEqual(rebuilt)
    s15.close()
  })

  it('0.2.16 never writes while the plan is unreadable, so a downgrade sees the original bytes',()=>{
    new LocalEndpointStore(file,planForDesktop()).close()
    const body='{"revision":5,"groups":['
    const db=new DatabaseSync(file)
    db.prepare('UPDATE endpoint_config SET rev=5,body=? WHERE singleton=1').run(body)
    db.close()
    const s16=new LocalEndpointStore(file,planForDesktop())
    expect(()=>s16.save(bindEndpoint(s16.read(),{kind:'bindAccount',route:'go',ref:'opencode-go-2',label:'x',source:'opencode-go',share:false}))).toThrow()
    s16.close()
    const raw=new DatabaseSync(file)
    expect((raw.prepare('SELECT body FROM endpoint_config').get() as {body:string}).body).toBe(body)
    raw.close()
  })
})
