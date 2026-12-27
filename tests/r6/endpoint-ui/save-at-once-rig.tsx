/** 「改完就存」考题的共用部分（不是考题本身）：真插件、真的存盘文件、真面板，几个窗口连着同一个插件。
 * 供应商和账号全是假的，回话都在内存里，不触网；这里不直接用新加的文件，旧版也能跑它。 */
import {act} from 'react'
import {readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createRoot} from 'react-dom/client'
import {vi} from 'vitest'
import {LocalEndpointStore} from '../../../src/endpoint-store.ts'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {Dock} from '../../../subscription/client.tsx'
import {asLiveView} from '../../../subscription/client-live.tsx'
import type {LiveCommand,LiveView} from '../../../subscription/contracts.ts'
import {LOG_DIR} from '../../../subscription/run-log.ts'
import {closeOpenHosts,makeAccountHost,type AccountHostOptions} from '../atk032/claude/harness.ts'
import {stateDir} from '../atk032/i/account-host.ts'
import {GO_MODEL,textReply} from '../service/host-fixture.ts'
import {cleanups,fakeDirectory,setViewport,tick} from '../subscription-ui/fixture.tsx'

const profile=(displayName:string,key:string,baseURL:string,model:string)=>
  ({displayName,apiKeyEnv:'TEST_ONLY_'+key,api:'openai-completions',baseURL,models:[{id:model,contextWindow:128_000,maxTokens:65_536}]})
const go=(name:string,key:string)=>profile(name,key,'https://opencode.ai/inference/go/openai/v1',GO_MODEL)
const paid=(name:string,key:string)=>profile(name,key,'https://api.deepseek.com/v1','deepseek-flash')
/** 官方余额的两个提供商：默认的甲、另一个乙。 */
export const JIA='deepseek',YI='deepseek-official'
export const OFFICIAL='deepseek-api-1'

/** Go 两个账号：「主号」一把密钥；「备用号」两把（甲、乙）。Ollama 一个。官方余额关着。DSH 里还有空着的 Go 四号。 */
const startPlan=(p:EndpointPlan):EndpointPlan=>{
  const named=<T extends {route:string;label:string}>(x:T):T=>({...x,label:({go:'主号',ollama:'Ollama 号'} as Record<string,string>)[x.route]??x.label})
  return {...p,
    groups:[...p.groups.map(named),{id:'go-two',route:'go',label:'备用号',limit:2}],
    endpoints:[...p.endpoints.map(named),
      {id:'go-2',label:'甲',route:'go',group:'go-two',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'go-3',label:'乙',route:'go',group:'go-two',limit:2,enabled:true,providerRef:'opencode-go-3'}]}
}

export async function world(change:(p:EndpointPlan)=>EndpointPlan=p=>p,more:AccountHostOptions={}) {
  /** 官方余额的假上游收到的请求用的是哪一家的密钥：每一条都是要扣钱的。 */
  const charged:string[]=[]
  const h=await makeAccountHost({
    signedIn:false,
    providers:{'opencode-go-2':go('Go 二号','GO2'),'opencode-go-3':go('Go 三号','GO3'),'opencode-go-4':go('Go 四号','GO4'),[JIA]:paid('官方甲','JIA'),[YI]:paid('官方乙','YI')},
    credentials:Object.fromEntries(['GO2','GO3','GO4','JIA','YI'].map(k=>['TEST_ONLY_'+k,'test-only-placeholder-'+k.toLowerCase()])),
    keyChatReply:call=>{
      charged.push(call.headers.authorization==='Bearer test-only-placeholder-jia'?JIA:call.headers.authorization==='Bearer test-only-placeholder-yi'?YI:'不认识')
      return textReply('deepseek-flash','ok')
    },
    ...more,
  })
  await h.invoke({kind:'saveEndpoints',plan:change(startPlan((await h.invoke()).endpointPlan))})
  const file=join(stateDir(h.host.home),'endpoints.sqlite')
  const plan=async()=>(await h.invoke()).endpointPlan
  const group=(p:EndpointPlan,id:string)=>p.groups.find(g=>g.id===id),key=(p:EndpointPlan,id:string)=>p.endpoints.find(e=>e.id===id)
  return {
    h,charged,plan,
    group:async(id:string)=>group(await plan(),id),key:async(id:string)=>key(await plan(),id),
    /** 磁盘上那一份：另开一个连接读，和插件手里的不是同一份。 */
    disk():EndpointPlan {const store=new LocalEndpointStore(file);try{return store.read()}finally{store.close()}},
    /** 别的程序占住存盘文件，什么都写不进去；返回放开它。 */
    lockDisk():()=>void {
      const db=new DatabaseSync(file)
      db.exec('BEGIN IMMEDIATE')
      let held=true
      const free=()=>{if(held){held=false;db.exec('ROLLBACK');db.close()}}
      cleanups.push(free)
      return free
    },
    /** 运行记录的原文；攒着没写盘的不在里面（h.unloadFlash 会写完）。 */
    log():string {const dir=join(stateDir(h.host.home),LOG_DIR);return readdirSync(dir).map(n=>readFileSync(join(dir,n),'utf8')).join('')},
  }
}
export type World=Awaited<ReturnType<typeof world>>

export async function closeAll():Promise<void> {
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren()
  await closeOpenHosts()
}

const pause=(ms:number)=>act(async()=>{await new Promise(r=>setTimeout(r,ms))})
export async function until(check:()=>unknown,what:string,ms=8_000):Promise<void> {
  const end=performance.now()+ms
  while(!await check()){
    if(performance.now()>end)throw new Error('等不到：'+what)
    await pause(4)
  }
}
/** 等一会儿，看有没有不该发生的事。 */
export const quiet=(ms=60)=>pause(ms)

let shift=0
/** 时钟往前拨，面板当场再读一次：平时是几秒后自己读。 */
export async function readAgain():Promise<void> {
  const real=Date.now
  if(!vi.isMockFunction(Date.now)){
    const spy=vi.spyOn(Date,'now').mockImplementation(()=>real.call(Date)+shift)
    cleanups.push(()=>{spy.mockRestore();shift=0})
  }
  shift+=6_000
  await act(async()=>{window.dispatchEvent(new Event('focus'));await tick()})
}

export function typeInto(el:HTMLInputElement,text:string):void {
  act(()=>el.focus())
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,text)
    el.dispatchEvent(new Event('input',{bubbles:true}))
  })
}
export function press(el:EventTarget,key:string,init:KeyboardEventInit={}):KeyboardEvent {
  const ev=new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...init})
  act(()=>{el.dispatchEvent(ev)})
  return ev
}
const WRITES=new Set<LiveCommand['kind']>(['saveEndpoints','changePlan' as LiveCommand['kind'],'setMonthlyResetDay','setOfficial'])

/** 开一个窗口，停在「管理线路和账号」。`pass` 可以把命令或回话拦下来：没送到、送到了没回、晚回。 */
export async function openWindow(w:World,opts:{sid?:string;page?:'manage'|'home';width?:number}={}) {
  const sid=opts.sid??w.h.sid
  setViewport(opts.width??1280,820)
  if(sid!==w.h.sid)await w.h.host.create(sid)
  const sent:LiveCommand[]=[],hold:{pass?:(cmd:LiveCommand,send:()=>Promise<LiveView>)=>Promise<LiveView>}={}
  const channel=async(cmd:LiveCommand)=>{
    sent.push(cmd)
    const send=()=>w.h.invoke(cmd,sid)
    return asLiveView(await (hold.pass?hold.pass(cmd,send):send()))
  }
  const box=document.createElement('div')
  document.body.append(box)
  const root=createRoot(box)
  await act(async()=>{root.render(<Dock id={sid} channel={channel} directory={fakeDirectory(true)} readOnly={false}/>);await tick()})
  cleanups.push(()=>{act(()=>root.unmount());box.remove()})
  const trigger=()=>box.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
  const panel=()=>document.getElementById(trigger().getAttribute('aria-controls')??'')
  const find=<T extends HTMLElement=HTMLElement>(sel:string)=>panel()?.querySelector<T>(sel)??null
  const $=<T extends HTMLElement=HTMLElement>(sel:string):T=>{
    const el=find<T>(sel)
    if(!el||el.closest('[hidden]'))throw new Error('没有看得见的 '+sel)
    return el
  }
  const click=async(sel:string|HTMLElement)=>{
    const el=typeof sel==='string'?$(sel):sel
    // 真的点一下会先离开正在打字的格子。
    await act(async()=>{el.focus();el.click();await tick()})
  }
  const cell=<T extends HTMLElement=HTMLInputElement>(key:string)=>$<T>(`[data-sfl-field="${key}"]`)
  const win={
    sid,sent,hold,trigger,panel,find,$,click,cell,
    writes:()=>sent.filter(c=>WRITES.has(c.kind)),
    text:()=>panel()?.textContent??'',
    field:(key:string)=>cell<HTMLElement>(key).closest<HTMLElement>('.sfl-field')!,
    open:async(group:string)=>{
      const b=$(`[data-sfl-group-edit="${group}"] [data-sfl="account-open"]`)
      if(b.getAttribute('aria-expanded')==='false')await click(b)
    },
    /** 打字，再离开这一格。 */
    put:async(key:string,text:string)=>{const el=cell(key);typeInto(el,text);await act(async()=>{el.blur();await tick()})},
    choose:async(key:string,value:string)=>{
      const el=cell<HTMLSelectElement>(key)
      if(![...el.options].some(o=>o.value===value))throw new Error('下拉里没有 '+value)
      await act(async()=>{
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(el,value)
        el.dispatchEvent(new Event('change',{bubbles:true}))
        await tick()
      })
    },
    officialSwitch:()=>$<HTMLButtonElement>(`[data-sfl-endpoint="${OFFICIAL}"] button[role="switch"]`),
  }
  await until(()=>!trigger().disabled,'按钮能点')
  await click(trigger())
  await until(()=>find('[data-sfl="endpoints"]'),'首页')
  if(opts.page!=='home'){
    await click('[data-sfl="endpoints"]')
    await until(()=>find('[data-sfl="endpoint-editor"]'),'管理页')
  }
  return win
}
export type Win=Awaited<ReturnType<typeof openWindow>>
