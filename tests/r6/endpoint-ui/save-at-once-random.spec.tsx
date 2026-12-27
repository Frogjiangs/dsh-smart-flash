// @vitest-environment jsdom
/** 两个窗口交错着改，随机 100 局。真插件、真存盘、两个真面板；命令和回话都有快有慢，常常这边还没看到那边的改动就接着改。
 * 每一局完了：存着的每一格都等于最后一次改的那个值，没改过的一格不动；磁盘上、两边页面上都是这一份；每一下改动正好到服务那里一次。
 * 只有一条不演：同一格，一个窗口的还在路上，另一个窗口又改它（零点几秒里一个人在两个窗口做不到）。 */
import {act} from 'react'
import {afterEach,expect,it} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import {OFFICIAL,closeAll,openWindow,readAgain,typeInto,until,world,type Win} from './save-at-once-rig.tsx'

afterEach(closeAll)

// 平时一组，约 20 秒；动了存法再多跑几组。没修「改了又马上改回去」的那一版，五组都抓到了，最晚在第 42 局。
const ROUNDS=1,GAMES=100
const GROUPS=['go-main','go-two','ollama-main','deepseek-api-main']
const NAMES=['g:go-main:label','g:go-two:label','e:go-2:label','e:go-3:label','g:ollama-main:label','g:deepseek-api-main:label']
const LIMITS=['g:go-main:limit','g:ollama-main:limit','g:deepseek-api-main:limit']
const DAYS=['g:go-main:monthlyResetDay','g:go-two:monthlyResetDay','g:ollama-main:monthlyResetDay']
const REFS=['e:go-1:ref'],SWITCHES=['e:go-1:enabled','e:go-2:enabled','e:go-3:enabled','e:ollama-1:enabled']

/** 存着的一格现在是什么；页面上写的也是这个样子。 */
function stored(p:EndpointPlan,cell:string):string {
  const [kind,id,field]=cell.split(':') as ['g'|'e',string,string]
  const x=(kind==='g'?p.groups:p.endpoints).find(r=>r.id===id) as Record<string,unknown>
  return String(x[field==='ref'?'providerRef':field]??'')
}
/** 页面上该写着什么：默认的那家，下拉框里是「默认」，值是空的。 */
const onPage=(p:EndpointPlan,cell:string)=>REFS.includes(cell)&&stored(p,cell)==='opencode-go'?'':stored(p,cell)
/** 整份方案里这些格子以外的东西，一样都不能变。 */
const rest=(p:EndpointPlan)=>JSON.stringify([p.groups.map(({id,route})=>[id,route]),p.endpoints.map(({id,route,group,paidApproved})=>[id,route,group,paidApproved===true])])

function random(seed:number) {
  const next=()=>{seed=seed+0x6d2b79f5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}
  return {below:(n:number)=>Math.floor(next()*n),chance:(p:number)=>next()<p,of:<T,>(xs:readonly T[]):T=>xs[Math.floor(next()*xs.length)]!}
}
const nap=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms))
/** 这条命令改的是哪一格。 */
function cellOf(cmd:LiveCommand):string {
  if(cmd.kind==='setMonthlyResetDay')return `g:${cmd.groupId}:monthlyResetDay`
  // 0.6.0：订阅账号的上限统一走 setLimitMode，改的还是这个账号的 limit 一格。
  if(cmd.kind==='setLimitMode')return `g:${cmd.groupId}:limit`
  const c=(cmd as unknown as {change:{group?:string;key?:string;set:object}}).change,field=Object.keys(c.set)[0]!
  return c.group?`g:${c.group}:${field}`:`e:${c.key}:${field==='providerRef'?'ref':field}`
}

it.each(Array.from({length:ROUNDS},(_,i)=>i+1))('第 %i 组 100 局',async round=>{
  const w=await world(),windows=[await openWindow(w),await openWindow(w,{sid:'second-window'})] as const,r=random(round*7919),late=random(round*104729)
  for(const a of windows)for(const g of GROUPS)await a.open(g)
  /** 还没回话的：哪个窗口、哪一格、几次。 */
  const away=new Map<string,number>()
  const count=(who:number,cell:string,n:number)=>away.set(who+cell,(away.get(who+cell)??0)+n)
  let arrived=0
  windows.forEach((a,who)=>{a.hold.pass=async(cmd,send)=>{
    if(late.chance(.4))await nap(late.below(4))
    const read=cmd.kind==='read'
    if(!read)arrived++
    const view=await send()
    if(late.chance(read?.7:.5))await nap(late.below(8))
    if(!read)count(who,cellOf(cmd),-1)
    return view
  }})
  const shown=(a:Win,cell:string)=>cell.endsWith(':enabled')
    ?a.$(`[data-sfl-endpoint="${cell.split(':')[1]}"] button[role="switch"]`).getAttribute('aria-checked')!:a.cell(cell).value
  let serial=0
  /** 多半是这一格最近没用过的值，看得出是谁改的；四次里有一次改回上一个值，前一下常常还在路上。 */
  const used=new Map<string,string[]>()
  const next=(cell:string)=>{
    const last=used.get(cell)??[]
    let to:string
    if(last.length>1&&r.chance(.25))to=last[1]!
    else do to=NAMES.includes(cell)?'名'+ ++serial:LIMITS.includes(cell)?String(1+ ++serial%9000):r.chance(.2)?'':String(1+r.below(31))
    while(last.includes(to))
    used.set(cell,[to,...last.filter(x=>x!==to)].slice(0,6))
    return to
  }
  // 本机 --here（SF_LOCAL=1）在最低优先级能效核上 8 并发跑真 SQLite+jsdom，单局多步串行写盘偶发超 8s；集群仍严格保持 8s。
  const waitMs=process.env.SF_LOCAL==='1'?24_000:8_000
  for(let game=0;game<GAMES;game++){
    const start=await w.plan(),want=new Map([...NAMES,...LIMITS,...DAYS,...REFS,...SWITCHES].map(c=>[c,stored(start,c)])),played:string[]=[]
    const before=arrived
    let made=0,last:readonly [number,string]|undefined
    for(let step=3+r.below(6);step>0;step--){
      // 三次里有一次接着改刚才那一格，前一下常常还没回话。
      const [who,cell]=last&&r.chance(.33)?last:[r.below(2),r.of([...NAMES,...NAMES,...LIMITS,...DAYS,...REFS,...SWITCHES])] as const,a=windows[who]!
      if(away.get((1-who)+cell))continue
      // 上限这一格正在存时是只读的，人打不进去。
      if(LIMITS.includes(cell)&&a.cell(cell).readOnly)continue
      const button=SWITCHES.includes(cell)?a.$(`[data-sfl-endpoint="${cell.split(':')[1]}"] button[role="switch"]`):undefined
      if(button?.getAttribute('aria-disabled')==='true')continue
      const now=shown(a,cell),to=button?String(now!=='true'):REFS.includes(cell)?now===''?'opencode-go-4':'':next(cell)
      if(to===now)continue
      made++
      last=[who,cell]
      count(who,cell,1)
      played.push(`${who?'乙':'甲'} ${cell}=${to}`)
      want.set(cell,to)
      if(button)await act(async()=>button.click())
      else if(REFS.includes(cell))await a.choose(cell,to)
      else{
        typeInto(a.cell(cell),to)
        if(r.chance(.2))await act(()=>nap(1))
        await act(async()=>a.cell(cell).blur())
      }
      if(r.chance(.35))await act(()=>nap(r.below(6)))
      if(r.chance(.15))await readAgain()
    }
    const say=`第 ${round} 组第 ${game+1} 局：${played.join('，')}`
    await until(()=>[...away.values()].every(n=>n===0)&&arrived-before>=made,say,waitMs)
    const plan=await w.plan()
    expect(Object.fromEntries([...want.keys()].map(c=>[c,stored(plan,c)])),say).toEqual(Object.fromEntries(want))
    expect(rest(plan),say).toBe(rest(start))
    // 只有一把密钥的账号，密钥跟着账号叫、跟着它的上限。
    for(const g of ['go-main','ollama-main'])for(const f of ['label','limit'] as const)
      expect(plan.endpoints.find(e=>e.group===g)![f],say).toBe(plan.groups.find(x=>x.id===g)![f])
    expect(arrived-before,say).toBe(made)
    expect(plan.endpoints.find(e=>e.id===OFFICIAL)!.enabled,say).toBe(false)
    if(game%10===9||game===GAMES-1){
      expect({...w.disk(),revision:0},say).toEqual({...plan,revision:0})
      await readAgain()
      for(const a of windows)await until(()=>[...want.keys()].every(c=>shown(a,c)===onPage(plan,c)),say+'：页面和存着的一样',waitMs)
      for(const a of windows)expect(a.panel()!.querySelectorAll('[role="alert"]'),say).toHaveLength(0)
    }
  }
},240_000)
