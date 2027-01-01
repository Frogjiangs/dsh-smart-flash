/** F06 0.2.3 · shared jsdom helpers for the subscription popover specs (not a spec itself). Every view is a
 * plain LiveView-shaped object in memory: no Host, network, account or DSH session is touched. */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {vi} from 'vitest'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {validateEndpoints,type EndpointPlan,type EndpointStatus} from '../../../src/endpoints.ts'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveAccountMeter,type LiveCommand,type LiveMeter} from '../../../subscription/contracts.ts'
import type {CellCommand} from '../../../subscription/client-cells.tsx'
import {changePlan} from '../../../subscription/plan-change.ts'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {Dock} from '../../../subscription/client.tsx'
import type {GatewayCall} from '../../../subscription/gateway-contract.ts'
import type {UpdateAction} from '../../../subscription/update-contract.ts'
import {fixtureView,served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

export const T0=Date.UTC(2026,11,16,8,30,0)
export const iso=(ms:number)=>new Date(ms).toISOString()
export const tick=()=>new Promise<void>(r=>setTimeout(r,0))

export function defaultPlan(over:Partial<EndpointPlan>={}):EndpointPlan {
  return {
    revision:2,
    groups:[
      {id:'go-main',route:'go',label:'Go 主组',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama 主组',limit:3},
      {id:'official-main',route:'official',label:'官方占位',limit:1},
    ],
    endpoints:[
      {id:'go-1',label:'Go 主接入',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'ollama-1',label:'Ollama 主接入',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
      {id:'official-1',label:'官方占位',route:'official',group:'official-main',limit:1,enabled:false},
    ],
    ...over,
  }
}

export function statusesOf(plan:EndpointPlan,over:Record<string,Partial<EndpointStatus>&{reason?:string;checkState?:string}>={}):EndpointStatus[] {
  return plan.endpoints.map(e=>{
    const g=plan.groups.find(x=>x.id===e.group)
    return {
      ...e,inFlight:0,groupInFlight:0,groupLimit:g?.limit??0,
      state:e.enabled?'ready':'disabled',...(over[e.id]??{}),
    } as EndpointStatus
  })
}

/** Fresh readings: Go used 15 / 30 / 20 % (85 / 70 / 80 % left), Ollama $18.50 of $20.00 left. */
export function makeView(over:Partial<LiveViewExt>={}):LiveViewExt {
  const endpointPlan=over.endpointPlan??defaultPlan()
  return fixtureView({
    endpointPlan,
    endpoints:over.endpoints??statusesOf(endpointPlan),
    pick:'auto',
    meters:{
      go:{
        eligible:true,checkedAt:T0-5_000,
        windows:[
          {key:'rolling',percent:15,resetsAt:iso(T0+3_600_000),status:'ok'},
          {key:'weekly',percent:30,resetsAt:iso(T0+86_400_000),status:'ok'},
          {key:'monthly',percent:20,resetsAt:iso(T0+86_400_000*10),status:'ok'},
        ],
      },
      ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:18.5,allowanceUsd:20},
    },
    receipts:[],
    ...over,
  })
}

// ── 0.3.2 小条 A / 面板 B：3 个 Go 号＋2 个 Ollama 号 ──
/** Go 号：三个窗口的已用百分比。 */
export const goUsed=(rolling:number,weekly:number,monthly:number,over:Partial<LiveMeter>={}):LiveMeter=>({eligible:weekly<100&&rolling<100,checkedAt:T0-5_000,windows:[
  {key:'rolling',percent:rolling,resetsAt:iso(T0+3_600_000),status:'ok'},
  {key:'weekly',percent:weekly,resetsAt:iso(T0+48*3_600_000),status:'ok'},
  {key:'monthly',percent:monthly,resetsAt:iso(T0+240*3_600_000),status:'ok'},
],...over})
export const ollamaLeft=(bal:number,total=20):LiveMeter=>({eligible:bal>=1,checkedAt:T0-5_000,includedUsd:bal,allowanceUsd:total})
export const acct=(route:'go'|'ollama',group:string,label:string,meter:LiveMeter,over:Partial<LiveAccountMeter>={}):LiveAccountMeter=>
  ({route,group,label,meter,limit:2,limitSource:'default',inFlight:0,usable:true,...over})

/** 3 个 Go 号（a、b、c，方案里就是这个顺序）＋ 2 个 Ollama 号。 */
export function plan3():EndpointPlan {
  const base=defaultPlan()
  return {revision:3,
    groups:[
      {id:'go-a',route:'go',label:'主号',limit:2},{id:'go-b',route:'go',label:'备用',limit:2},{id:'go-c',route:'go',label:'三号',limit:2},
      {id:'ol-1',route:'ollama',label:'Ollama 1',limit:3},{id:'ol-2',route:'ollama',label:'Ollama 2',limit:3},
      ...base.groups.filter(g=>g.route==='official')],
    endpoints:[
      {id:'go-a1',label:'主号',route:'go',group:'go-a',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'go-b1',label:'备用',route:'go',group:'go-b',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'go-c1',label:'三号',route:'go',group:'go-c',limit:2,enabled:true,providerRef:'opencode-go-3'},
      {id:'ol-11',label:'Ollama 1',route:'ollama',group:'ol-1',limit:3,enabled:true,providerRef:'ollama-cloud'},
      {id:'ol-21',label:'Ollama 2',route:'ollama',group:'ol-2',limit:3,enabled:true,providerRef:'ollama-cloud-2'},
      ...base.endpoints.filter(e=>e.route==='official')],
  }
}
export function view3(meters:{a:LiveMeter;b:LiveMeter;c:LiveMeter;o1?:LiveMeter;o2?:LiveMeter},over:Parameters<typeof makeView>[0]={},status:Parameters<typeof statusesOf>[1]={}) {
  const p=plan3()
  return makeView({endpointPlan:p,endpoints:statusesOf(p,status),
    // 故意打乱宿主给的顺序：面板和小条必须按方案顺序 a、b、c。
    accounts:[acct('go','go-c','三号',meters.c),acct('go','go-a','主号',meters.a),acct('go','go-b','备用',meters.b),
      acct('ollama','ol-1','Ollama 1',meters.o1??ollamaLeft(18.1,25)),acct('ollama','ol-2','Ollama 2',meters.o2??ollamaLeft(22,25))],
    ...over})
}

/** 默认方案再加一条 DeepSeek 官方余额线（开关由 on 定）。 */
export function planWithOfficial(on:boolean):EndpointPlan {
  const p=defaultPlan()
  return {...p,groups:[...p.groups,{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}],
    endpoints:[...p.endpoints,{id:'deepseek-api-1',label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,
      enabled:on,...on?{paidApproved:true}:{},providerRef:'deepseek'}]}
}

/** 假宿主收到 setOfficial 后照做的方案变化：版本 +1；关：所有官方行一起关；开：只开指定行（默认第一行官方）。 */
export function setOfficialIn(plan:EndpointPlan,on:boolean,id?:string):EndpointPlan {
  const rows=plan.endpoints.filter(e=>e.route==='deepseek-api')
  const pick=on?(id===undefined?rows[0]:rows.find(e=>e.id===id)):undefined
  return {...plan,revision:plan.revision+1,endpoints:plan.endpoints.map(e=>
    e.route!=='deepseek-api'?e:!on?{...e,enabled:false,paidApproved:false}:e===pick?{...e,enabled:true,paidApproved:true}:e)}
}

/** 假宿主收到「改一格」后的方案：用服务自己的 changePlan，照样验过；版本 +1。 */
export function changedIn(plan:EndpointPlan,cmd:CellCommand):EndpointPlan {
  const next=cmd.kind==='changePlan'?changePlan(plan,cmd.change):cmd.kind==='setMonthlyResetDay'?{...plan,groups:plan.groups.map(({monthlyResetDay,...g})=>{
    const day=g.id===cmd.groupId?cmd.monthlyResetDay:monthlyResetDay
    return {...g,...day?{monthlyResetDay:day}:{}}
  })}:plan
  return {...validateEndpoints(next),revision:plan.revision+1}
}

export function fakeDirectory(selected=true):ModelDirectory {
  const listeners=new Set<()=>void>()
  const snapshot={
    status:'ready' as const,pending:null,
    current:selected?{provider:LIVE_PROVIDER,model:LIVE_MODEL}:{provider:'deepseek',model:'deepseek-chat'},
    groups:[
      {id:LIVE_PROVIDER,name:'智能订阅',models:[{id:LIVE_MODEL,name:'Flash 1214'}]},
      {id:'deepseek',name:'DeepSeek',models:[{id:'deepseek-chat',name:'Chat'}]},
    ],
  }
  return {
    load:vi.fn(async()=>undefined),
    store:{getSnapshot:()=>snapshot as never,subscribe:(l:()=>void)=>{listeners.add(l);return ()=>{listeners.delete(l)}}},
  } as unknown as ModelDirectory
}

export function setViewport(width:number,height=720):void {
  Object.defineProperty(document.documentElement,'clientWidth',{configurable:true,value:width})
  Object.defineProperty(document.documentElement,'clientHeight',{configurable:true,value:height})
  Object.defineProperty(window,'innerWidth',{configurable:true,writable:true,value:width})
  Object.defineProperty(window,'innerHeight',{configurable:true,writable:true,value:height})
}

export interface Deferred<T> {promise:Promise<T>;resolve:(value:T)=>void;reject:(error:unknown)=>void}
export function deferred<T>():Deferred<T> {
  let resolve!:(value:T)=>void,reject!:(error:unknown)=>void
  const promise=new Promise<T>((res,rej)=>{resolve=res;reject=rej})
  return {promise,resolve,reject}
}

export type Handler=(cmd:LiveCommand,current:LiveViewExt)=>Promise<LiveViewExt>|LiveViewExt

export const cleanups:(()=>void)[]=[]

/** Mounts one Dock for session `id`. Without a handler the fake Host applies picks and changed cells in memory. */
export async function mountDock(container:HTMLElement,initial:LiveViewExt,opts:{handler?:Handler;id?:string;directory?:ModelDirectory;gateway?:GatewayCall;update?:(action:UpdateAction)=>Promise<unknown>}={}) {
  let current=initial
  const sent:LiveCommand[]=[]
  const channel=vi.fn(async(cmd:LiveCommand)=>{
    sent.push(cmd)
    if(opts.handler){
      current=await opts.handler(cmd,current)
      return asLiveView(served(current))
    }
    if(cmd.kind==='pick')current={...current,pick:cmd.value}
    const plan=cmd.kind==='changePlan'||cmd.kind==='setMonthlyResetDay'?changedIn(current.endpointPlan,cmd)
      :cmd.kind==='setOfficial'?setOfficialIn(current.endpointPlan,cmd.on,cmd.id):undefined
    if(plan)current={...current,endpointPlan:plan,endpoints:statusesOf(plan)}
    return asLiveView(served(current))
  })
  const directory=opts.directory??fakeDirectory(true)
  const host=document.createElement('div')
  container.append(host)
  const root:Root=createRoot(host)
  await act(async()=>{
    root.render(<Dock id={opts.id??'sess-f06'} channel={channel} directory={directory} readOnly={false} gateway={opts.gateway} update={opts.update}/>)
    await tick()
  })
  let unmounted=false
  const unmount=()=>{
    if(unmounted)return
    unmounted=true
    act(()=>root.unmount())
    host.remove()
  }
  cleanups.push(unmount)
  return {
    channel,sent,root,directory,unmount,
    trigger:()=>host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
    panel:()=>document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]'),
    setView:(next:LiveViewExt)=>{current=next},
    current:()=>current,
  }
}

export async function click(el:HTMLElement):Promise<void> {
  await act(async()=>{
    el.click()
    await tick()
  })
}

export function key(target:EventTarget,k:string,opts:{isComposing?:boolean;keyCode?:number;shiftKey?:boolean}={}):KeyboardEvent {
  const ev=new KeyboardEvent('keydown',{key:k,bubbles:true,cancelable:true,isComposing:opts.isComposing??false,shiftKey:opts.shiftKey??false})
  if(opts.keyCode!==undefined)Object.defineProperty(ev,'keyCode',{value:opts.keyCode})
  act(()=>{target.dispatchEvent(ev)})
  return ev
}

/** A local poll as the dock does it when the window becomes visible again (moves the mocked clock forward). */
export async function poll(at:number):Promise<void> {
  vi.spyOn(Date,'now').mockReturnValue(at)
  await act(async()=>{
    document.dispatchEvent(new Event('visibilitychange'))
    await tick()
  })
}

/** Visible text only: screen-reader descriptions removed. */
export function visibleText(el:Element):string {
  const copy=el.cloneNode(true) as Element
  copy.querySelectorAll('.sfl-sr').forEach(n=>n.remove())
  return copy.textContent??''
}

export function describedText(el:Element):string {
  const id=el.getAttribute('aria-describedby')
  return id?document.getElementById(id)?.textContent??'':''
}
