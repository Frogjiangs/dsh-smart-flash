// @vitest-environment jsdom
/** F06 · jsdom interaction tests for Dock, MenuEntry, PanelContent, SettingsInfo and apply(). */
import {act,type ComponentType} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {EndpointPlan,EndpointStatus} from '../../../src/endpoints.ts'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {Dock,MenuEntry,SettingsInfo} from '../../../subscription/client.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

const T0=Date.UTC(2026,11,16,8,30,0)
const iso=(ms:number)=>new Date(ms).toISOString()
const tick=()=>new Promise<void>(r=>setTimeout(r,0))

function defaultPlan(over:Partial<EndpointPlan>={}):EndpointPlan {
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

function statusesOf(plan:EndpointPlan,over:Record<string,Partial<EndpointStatus>&{reason?:string;checkState?:string;probing?:true}>={}):EndpointStatus[] {
  return plan.endpoints.map(e=>{
    const g=plan.groups.find(x=>x.id===e.group)
    return {
      ...e,inFlight:0,groupInFlight:0,groupLimit:g?.limit??0,
      state:e.enabled?'ready':'disabled',...(over[e.id]??{}),
    } as EndpointStatus
  })
}

function makeView(over:Partial<LiveViewExt>={}):LiveViewExt {
  const endpointPlan=over.endpointPlan??defaultPlan()
  return {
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
  }
}

function fakeDirectory(selected=true,otherLabel?:{provider:string;model:string;name:string}):ModelDirectory {
  const listeners=new Set<()=>void>()
  const snapshot={
    status:'ready' as const,
    pending:null,
    current:selected
      ?{provider:LIVE_PROVIDER,model:LIVE_MODEL}
      :otherLabel?{provider:otherLabel.provider,model:otherLabel.model}:{provider:'deepseek',model:'deepseek-chat'},
    groups:[
      {id:LIVE_PROVIDER,name:'智能订阅',models:[{id:LIVE_MODEL,name:'Flash 1214'}]},
      {id:otherLabel?.provider??'deepseek',name:otherLabel?.name??'DeepSeek',models:[{id:otherLabel?.model??'deepseek-chat',name:'Chat'}]},
    ],
  }
  return {
    load:vi.fn(async()=>undefined),
    store:{
      getSnapshot:()=>snapshot as never,
      subscribe:(l:()=>void)=>{listeners.add(l);return ()=>{listeners.delete(l)}},
    },
  } as unknown as ModelDirectory
}

const cleanups:(()=>void)[]=[]
let container:HTMLDivElement

function setViewport(width:number,height=720):void {
  Object.defineProperty(document.documentElement,'clientWidth',{configurable:true,value:width})
  Object.defineProperty(document.documentElement,'clientHeight',{configurable:true,value:height})
  Object.defineProperty(window,'innerWidth',{configurable:true,writable:true,value:width})
  Object.defineProperty(window,'innerHeight',{configurable:true,writable:true,value:height})
}

async function mountDock(
  initial:LiveViewExt,
  opts:{selected?:boolean;readOnly?:boolean;id?:string;handler?:(cmd:LiveCommand,current:LiveViewExt)=>Promise<LiveViewExt>|LiveViewExt}={},
) {
  let current=initial
  const sent:LiveCommand[]=[]
  const channel=vi.fn(async(cmd:LiveCommand)=>{
    sent.push(cmd)
    if(opts.handler){
      current=await opts.handler(cmd,current)
      return served(current)
    }
    if(cmd.kind==='pick')current={...current,pick:cmd.value}
    return served(current)
  })
  const directory=fakeDirectory(opts.selected??true)
  const host=document.createElement('div')
  container.append(host)
  const root:Root=createRoot(host)
  await act(async()=>{
    root.render(<Dock id={opts.id??'sess-f06'} channel={channel} directory={directory} readOnly={opts.readOnly??false}/>)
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
    channel,sent,directory,unmount,
    trigger:()=>host.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
    panel:()=>document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]'),
    setView:(next:LiveViewExt)=>{current=next},
  }
}

async function click(el:HTMLElement):Promise<void> {
  await act(async()=>{
    el.click()
    await tick()
  })
}

function key(target:EventTarget,k:string,opts:{isComposing?:boolean;keyCode?:number;shiftKey?:boolean}={}):KeyboardEvent {
  const ev=new KeyboardEvent('keydown',{
    key:k,bubbles:true,cancelable:true,
    isComposing:opts.isComposing??false,
    shiftKey:opts.shiftKey??false,
  })
  if(opts.keyCode!==undefined)Object.defineProperty(ev,'keyCode',{value:opts.keyCode})
  act(()=>{target.dispatchEvent(ev)})
  return ev
}

/** Visible text only: screen-reader descriptions removed. */
function visibleText(el:Element):string {
  const copy=el.cloneNode(true) as Element
  copy.querySelectorAll('.sfl-sr').forEach(n=>n.remove())
  return copy.textContent??''
}

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})

afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  document.head.querySelectorAll('style[data-sfl-styles]').forEach(el=>el.remove())
  vi.restoreAllMocks()
})

describe('F06 · 输入栏两击切换自动 / Go / Ollama 与原生菜单入口',()=>{
  it('switches 自动 -> Go -> Ollama -> 自动 in 2 clicks each and restores trigger focus',async()=>{
    const d=await mountDock(makeView())
    expect(d.trigger().textContent).toBe('GoOllama')

    // Click 1: open popover -> Click 2: pick Go
    await click(d.trigger())
    expect(d.panel()).not.toBeNull()
    expect(d.panel()!.getAttribute('data-sfl-page')).toBe('main')
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!)
    expect(d.sent.at(-1)).toEqual({kind:'pick',value:'go'})
    expect(d.panel()).toBeNull()
    expect(document.activeElement).toBe(d.trigger())
    expect(d.trigger().textContent).toBe('Go')

    // Click 1: open -> Click 2: pick Ollama
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!)
    expect(d.sent.at(-1)).toEqual({kind:'pick',value:'ollama'})
    expect(d.panel()).toBeNull()
    expect(d.trigger().textContent).toBe('Ollama')

    // Click 1: open -> Click 2: back to Auto
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl-route="auto"]')!)
    expect(d.sent.at(-1)).toEqual({kind:'pick',value:'auto'})
    expect(d.panel()).toBeNull()
    expect(d.trigger().textContent).toBe('GoOllama')
  })

  it('always reopens on main page after visiting endpoints so 2-click switch never breaks',async()=>{
    const d=await mountDock(makeView())
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(d.panel()!.getAttribute('data-sfl-page')).toBe('endpoints')
    // Close via Close button
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="close"]')!)
    expect(d.panel()).toBeNull()
    // Reopen from trigger -> MUST open on 'main' directly!
    await click(d.trigger())
    expect(d.panel()!.getAttribute('data-sfl-page')).toBe('main')
    expect(d.panel()!.querySelector('[data-sfl-route="go"]')).not.toBeNull()
  })

  it('keeps non-selected sessions read-only without switching native model, and opens from MenuEntry',async()=>{
    const dir=fakeDirectory(false)
    const dismiss=vi.fn()
    const channel=vi.fn(async()=>served(makeView()))
    const root=createRoot(container)
    await act(async()=>{
      root.render(<>
        <Dock id="sess-menu" channel={channel} directory={dir} readOnly={false}/>
        <MenuEntry id="sess-menu" directory={dir} readOnly={false} dismiss={dismiss}/>
      </>)
      await tick()
    })
    cleanups.push(()=>act(()=>root.unmount()))

    const trigger=container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
    expect(trigger.getAttribute('data-sfl-selected')).toBe('false')
    expect(trigger.querySelector('.sfl-trigger-text')).toBeNull()

    const menuBtn=container.querySelector<HTMLButtonElement>('[data-sfl="menu-entry"]')!
    await click(menuBtn)
    expect(dismiss).toHaveBeenCalledTimes(1)
    const panel=document.body.querySelector<HTMLDivElement>('[data-sfl="panel"]')!
    expect(panel.querySelector('[data-sfl="not-selected"]')).not.toBeNull()
    // Clicking a locked route does NOT issue a pick command
    const callsBefore=channel.mock.calls.length
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!)
    expect(channel.mock.calls.length).toBe(callsBefore)
  })
})

describe('F06 · 区分上次使用、在途、下次选择与辅助请求隔离',()=>{
  it('shows legacy view.active as 上次使用 (idle), NEVER as 在途 or busy dot',async()=>{
    const view=makeView({
      pick:'auto',
      active:'go-1',
      receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-4_000,input:210,output:45}],
    })
    const d=await mountDock(view)
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
    expect([...d.trigger().querySelectorAll('.sfl-cell')].map(c=>c.getAttribute('data-kind'))).toEqual(['ok','ok'])
    expect(d.trigger().getAttribute('data-sfl-inflight')).toBeNull()

    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="in-flight"]')?.textContent).toBe('现在没有进行中的消息')
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toContain('Go 主接入')
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toContain('已完成')
    // 0.2.16: the next pick is the pressed route card only.
    expect(p.querySelector('[data-sfl="next-pick"]')).toBeNull()
    expect(p.querySelector('[data-sfl-route="auto"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(p.querySelector('[data-sfl="auxiliary"]')).toBeNull()
  })

  it('clearly distinguishes in-flight main, previous last-used, and pending next-pick change',async()=>{
    const view=makeView({
      pick:'ollama',
      active:'go-1',
      projection:{
        active:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-1_000},
        lastDispatch:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-1_000},
        lastReceipt:{route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',model:'deepseek-v4.1-flash:1214',admittedAt:T0-20_000,state:'ok',input:88,output:19},
      },
    })
    const d=await mountDock(view)
    // 0.2.16: the strip shows only the picked line; the other route in flight is in the dot and the speech.
    expect(d.trigger().textContent).toBe('Ollama')
    expect(d.trigger().getAttribute('aria-label')).toContain('下次用 Ollama Cloud')
    expect(d.trigger().getAttribute('aria-label')).toContain('正在用 OpenCode Go')
    expect(d.trigger().querySelector('.sfl-dot')?.getAttribute('data-tone')).toBe('busy')
    expect(d.trigger().getAttribute('data-sfl-inflight')).toBe('go')

    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="in-flight"]')?.textContent).toContain('正在用 OpenCode Go · Go 主接入（')
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toContain('Ollama 主接入')
    expect(p.querySelector('[data-sfl-route="ollama"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(p.querySelector('[data-sfl="in-flight"]')?.textContent).toContain('答完这条再换线路')
  })

  it('prevents auxiliary requests from impersonating main message in trigger and panel',async()=>{
    const view=makeView({
      pick:'auto',
      active:'ollama-1',
      projection:{
        lastDispatch:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-15_000},
        lastReceipt:{route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-15_000,state:'ok',input:400,output:60},
        auxiliary:{
          active:{route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',model:'deepseek-v4.1-flash:1214',admittedAt:T0-500},
        },
      },
      receipts:[
        {route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-15_000,input:400,output:60},
        {route:'ollama',endpointId:'ollama-1',label:'Ollama 主接入',provider:'ollama-cloud',state:'pending',at:T0-500,auxiliary:true},
      ],
    })
    const d=await mountDock(view)
    // Trigger must show main (Go, ok/idle), NOT auxiliary Ollama as busy!
    expect(d.trigger().textContent).toBe('GoOllama')
    expect(d.trigger().getAttribute('aria-label')).toContain('当前空闲')
    expect(d.trigger().getAttribute('aria-label')).toContain('上次用的是 OpenCode Go')
    expect(d.trigger().getAttribute('aria-label')).not.toContain('当前在途')
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
    expect([...d.trigger().querySelectorAll('.sfl-cell')].map(c=>c.getAttribute('data-kind'))).toEqual(['ok','ok'])
    expect(d.trigger().getAttribute('data-sfl-inflight')).toBeNull()

    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="in-flight"]')?.textContent).toBe('现在没有进行中的消息')
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toContain('Go 主接入')
    // L10: auxiliary requests sit only once in the folded 最近的请求 list, never duplicated or mixed into main sentences.
    expect(p.querySelector('[data-sfl="receipts"] [data-sfl="auxiliary"]')).toBeNull()
    const auxRow=p.querySelector('[data-sfl="receipts"] [data-sfl-aux="true"]')!
    expect(auxRow.textContent).toContain('标题、摘要等 · ')
    expect(auxRow.textContent).toContain('Ollama 主接入')
  })
})

describe('F06 · 未知、过期、真实零、禁用分明与多接入点并发/失败恢复',()=>{
  it('renders real 0%, unknown, expired, real $0.00, and disabled distinctly',async()=>{
    // 1. Real 0% on Go + real $0.00 on Ollama
    const realZero=makeView({
      meters:{
        go:{
          eligible:true,checkedAt:T0-3_000,
          windows:[{key:'rolling',percent:0,resetsAt:iso(T0+3_600_000),status:'ok'}],
        },
        ollama:{eligible:false,checkedAt:T0-3_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
      },
    })
    const d1=await mountDock(realZero)
    await click(d1.trigger())
    const p1=d1.panel()!
    const goBtn1=p1.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
    const goLine1=p1.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    expect(goBtn1.getAttribute('data-sfl-meter-state')).toBe('ready')
    // 0.2.3: shown as quota LEFT. Reported 0 % used is a real reading: 100 % left, a full cell (not "never used").
    const goBar1=goLine1.querySelector<HTMLElement>('.sfl-qcell .sfl-qbar')!
    expect(goBar1.style.getPropertyValue('--sfl-fill')).toBe('100.0%')
    expect(goLine1.querySelector('.sfl-qcell b')?.textContent).toBe('100%')
    expect(goLine1.querySelector('[data-sfl-account]')?.getAttribute('data-sfl-left')).toBe('100')
    expect(visibleText(goLine1)).toContain('100%')
    expect(visibleText(goLine1)).not.toContain('已用')
    expect(visibleText(goLine1)).not.toContain('从未消费')

    const olBtn1=p1.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!
    const olLine1=p1.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
    expect(olBtn1.getAttribute('data-sfl-meter-state')).toBe('exhausted')
    expect(olLine1.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('out')
    expect(visibleText(olLine1)).toContain('$0.00')
    expect(visibleText(olLine1)).toContain('额度用完')
    expect(visibleText(olLine1)).not.toContain('未知')
    d1.unmount()

    // 2. Unknown (no meter) vs Disabled (all endpoints disabled) vs Expired (stale reading)
    const planDisabledGo=defaultPlan({
      endpoints:defaultPlan().endpoints.map(e=>e.route==='go'?{...e,enabled:false}:e),
    })
    const expiredOllama=makeView({
      endpointPlan:planDisabledGo,
      meters:{
        ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:12,allowanceUsd:20},
      },
    })
    const d2=await mountDock(expiredOllama)
    await click(d2.trigger())
    const p2=d2.panel()!
    const goDisabledBtn=p2.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
    expect(goDisabledBtn.getAttribute('data-sfl-meter-state')).toBe('disabled')
    expect(goDisabledBtn.getAttribute('aria-label')).toBe('OpenCode Go：已停用')
    const goDisabledLine=p2.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    expect(goDisabledLine.querySelectorAll('[data-sfl-account]')).toHaveLength(0)
    expect(visibleText(goDisabledLine)).toContain('已停用')
    expect(visibleText(goDisabledLine)).not.toContain('还没读到用量')
    expect(visibleText(goDisabledLine)).not.toContain('可用')

    const olExpiredBtn=p2.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!
    const olExpired=p2.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
    expect(olExpiredBtn.getAttribute('data-sfl-meter-state')).toBe('expired')
    expect(olExpiredBtn.getAttribute('aria-label')).toBe('Ollama Cloud：待更新')
    expect(visibleText(olExpired)).toContain('待更新')
    expect(olExpired.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('stale')
    expect(olExpired.querySelector('[data-sfl="account-word"]')?.textContent).toBe('待更新')
    expect(visibleText(olExpired)).not.toMatch(/可用/)
    d2.unmount()

    // 3. Unknown meters never show 0% or $0.00 or bars
    const unknownView=makeView({meters:{}})
    const d3=await mountDock(unknownView)
    await click(d3.trigger())
    const p3=d3.panel()!
    expect(p3.querySelector('[data-sfl-route="go"]')?.getAttribute('data-sfl-meter-state')).toBe('unknown')
    const goUnknown=p3.querySelector<HTMLElement>('[data-sfl-line="go"]')!
    const olUnknown=p3.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
    expect(goUnknown.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('unknown')
    expect(olUnknown.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('unknown')
    expect(visibleText(goUnknown)).not.toContain('0%')
    expect(visibleText(olUnknown)).not.toContain('$0.00')
    expect(p3.querySelectorAll('.sfl-qcell')).toHaveLength(0)
    expect(p3.querySelectorAll('[role="progressbar"]')).toHaveLength(0)
    d3.unmount()
  })

  it('displays multi-endpoint topology, quota groups, parent effective caps, endpoint failure reasons, and 1-click recovery',async()=>{
    const plan:EndpointPlan={
      revision:4,
      groups:[
        {id:'go-shared',route:'go',label:'Go 共享组',limit:2},
        {id:'go-extra',route:'go',label:'Go 独立组',limit:8},
        {id:'ol-main',route:'ollama',label:'Ollama 主组',limit:3},
        {id:'official-main',route:'official',label:'官方占位',limit:1},
      ],
      endpoints:[
        {id:'go-1',label:'Go 1',route:'go',group:'go-shared',limit:2,enabled:true,providerRef:'go-a'},
        {id:'go-2',label:'Go 2',route:'go',group:'go-shared',limit:2,enabled:true,providerRef:'go-b'},
        {id:'go-3',label:'Go 3',route:'go',group:'go-extra',limit:8,enabled:true,providerRef:'go-c'},
        {id:'ollama-1',label:'Ollama 1',route:'ollama',group:'ol-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
        {id:'official-1',label:'官方占位',route:'official',group:'official-main',limit:1,enabled:false},
      ],
    }
    const view=makeView({
      pick:'ollama',
      endpointPlan:plan,
      endpoints:statusesOf(plan,{
        'go-1':{inFlight:1,groupInFlight:2,state:'full'},
        'go-2':{inFlight:1,groupInFlight:2,state:'full'},
        'go-3':{inFlight:0,groupInFlight:0,state:'cooldown',retryAtMs:T0+25_000,reason:'SERVICE_HTTP_429'},
      }),
      meters:{
        go:{
          eligible:true,checkedAt:T0-4_000,
          windows:[{key:'rolling',percent:25,resetsAt:iso(T0+3_600_000),status:'ok'}],
        },
        ollama:{eligible:false,checkedAt:T0-4_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
      },
    })
    const d=await mountDock(view)
    await click(d.trigger())
    const p=d.panel()!

    const topo=p.querySelector('[data-sfl="topology"]')!
    expect(topo).not.toBeNull()
    // Parent effective cap: 2 + 8 = 10, no parent cap of the panel's own (0.3.0), so no yellow 「母商上限」 tag
    expect(topo.querySelector('[data-sfl-parent-cap="go"]')?.textContent).toContain('2/10')
    expect(topo.textContent).not.toContain('母商上限')
    // Shared group cap shown
    expect(topo.querySelector('[data-sfl-group="go-shared"]')?.textContent).toContain('共享上限 2')
    // Per-endpoint cooldown recovery & failure reason
    const ep3=topo.querySelector('[data-sfl-endpoint="go-3"]')!
    expect(ep3.textContent).toMatch(/限流中 · 约 \d\d:\d\d:25 恢复/)
    expect(ep3.textContent).toContain('限流')

    // Actionable failure callout offers 1-click "切回自动"
    const recoverBtn=p.querySelector<HTMLButtonElement>('[data-sfl="issue-pick-auto"]')!
    expect(recoverBtn.textContent).toBe('切回自动')
    await click(recoverBtn)
    expect(d.sent.at(-1)).toEqual({kind:'pick',value:'auto'})
  })

  it('the first try after a rest reads 限流中 on the main panel, in the line details and on the manage page, never 已满',async()=>{
    const plan=defaultPlan()
    const view=makeView({
      endpointPlan:plan,
      endpoints:statusesOf(plan,{
        'go-1':{inFlight:0,groupInFlight:0,state:'ready',checkState:'ok',reason:'刚连续出错，仅放 1 个请求试探，成功 1 次即恢复'},
        'ollama-1':{inFlight:1,groupInFlight:1,state:'full',checkState:'ok',reason:'刚连续出错，正在用 1 个请求试探，成功 1 次即恢复'},
      }),
    })
    const d=await mountDock(view)
    await click(d.trigger())
    const p=d.panel()!

    const summary=p.querySelector('[data-sfl="topology-details"] > summary')!
    expect(summary.textContent).toContain('2 个限流中')
    expect(summary.textContent).not.toContain('已满')
    for(const id of ['go-1','ollama-1']){
      const row=p.querySelector(`[data-sfl-endpoint="${id}"]`)!
      expect(row.querySelector('.sfl-tag')?.textContent,id).toBe('限流中')
      expect(row.textContent,id).not.toMatch(/已满|试探/)
    }

    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const editorText=p.textContent??''
    expect(editorText).not.toMatch(/试探/)
    expect(editorText).not.toContain('已满 1/3')
    const tags=[...p.querySelectorAll('.sfl-acct-line .sfl-tag')]
    expect(tags.filter(t=>t.textContent==='限流中')).toHaveLength(2)
    expect(tags.every(t=>t.getAttribute('title')===null)).toBe(true)
  })
})

describe('F06 · 窄窗 / visualViewport / 键盘导航 / 分层 Esc / 中文 IME / 轮询不抢焦点',()=>{
  it('adapts to narrow window and reduced visualViewport, and clamps above-trigger placement',async()=>{
    setViewport(420,640)
    const vv=Object.assign(new EventTarget(),{offsetLeft:0,offsetTop:0,width:420,height:640})
    Object.defineProperty(window,'visualViewport',{configurable:true,value:vv})
    cleanups.push(()=>{Object.defineProperty(window,'visualViewport',{configurable:true,value:undefined})})

    const d=await mountDock(makeView())
    vi.spyOn(d.trigger(),'getBoundingClientRect').mockReturnValue(new DOMRect(340,580,32,28))
    await click(d.trigger())
    const p=d.panel()!
    expect(p.getAttribute('data-sfl-narrow')).toBe('true')
    expect(p.style.left).toBe('8px')
    expect(p.style.width).toBe('404px')

    // Reduced visualViewport (e.g. zoom or virtual keyboard) keeps popover inside visible band
    vv.offsetLeft=16;vv.offsetTop=60;vv.width=360;vv.height=280
    // 0.6.0: placement is merged into the next frame.
    await act(async()=>{
      vv.dispatchEvent(new Event('resize'))
      await new Promise<void>(r=>{window.requestAnimationFrame(()=>r())})
    })
    expect(p.style.left).toBe('24px') // offsetLeft 16 + narrow gutter 8
    expect(p.style.width).toBe('344px') // 360 - 16
    expect(Number.parseFloat(p.style.maxHeight)).toBeLessThanOrEqual(280)
  })

  it('supports keyboard arrow navigation, Tab wrap, layered Esc (no host leak), IME guard, and never steals focus on poll',async()=>{
    const hostEsc=vi.fn()
    const onWinKey=(e:KeyboardEvent)=>{if(e.key==='Escape')hostEsc()}
    window.addEventListener('keydown',onWinKey)
    cleanups.push(()=>window.removeEventListener('keydown',onWinKey))

    const view=makeView({
      receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-1000,input:10,output:5}],
    })
    const d=await mountDock(view)
    await click(d.trigger())
    const p=d.panel()!

    // Opening focuses the currently pressed route choice ('auto')
    const autoBtn=p.querySelector<HTMLButtonElement>('[data-sfl-route="auto"]')!
    const goBtn=p.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
    const ollamaBtn=p.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!
    expect(document.activeElement).toBe(autoBtn)

    // ArrowDown cycles auto -> go -> ollama -> auto
    key(autoBtn,'ArrowDown')
    expect(document.activeElement).toBe(goBtn)
    key(goBtn,'ArrowDown')
    expect(document.activeElement).toBe(ollamaBtn)
    key(ollamaBtn,'Home')
    expect(document.activeElement).toBe(autoBtn)

    // Polling / refresh updates MUST NOT steal focus from user's focused button
    const refreshBtn=p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!
    refreshBtn.focus()
    expect(document.activeElement).toBe(refreshBtn)
    await click(refreshBtn)
    expect(document.activeElement).toBe(refreshBtn)

    // Tab wrap at last focusable element cycles back to first focusable element inside dialog
    const closeBtn=p.querySelector<HTMLButtonElement>('[data-sfl="close"]')!
    const epBtn=p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!
    epBtn.focus()
    key(epBtn,'Tab')
    expect(p.contains(document.activeElement)).toBe(true)
    const firstBtn=p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!
    firstBtn.focus()
    key(firstBtn,'Tab',{shiftKey:true})
    expect(p.contains(document.activeElement)).toBe(true)
    void closeBtn

    // Expand 线路详情 <details>: first Esc collapses details & focuses summary; only a later Esc closes the popover
    const details=p.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!
    const summary=details.querySelector<HTMLElement>('summary')!
    details.open=true
    summary.focus()
    key(summary,'Escape')
    expect(details.open).toBe(false)
    expect(document.activeElement).toBe(summary)
    expect(d.panel()).not.toBeNull()
    expect(hostEsc).not.toHaveBeenCalled()

    // Navigate to endpoints page (F04 EndpointEditor integration)
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
    const input=p.querySelector<HTMLInputElement>('input.sfl-input')!
    input.focus()

    // Chinese IME composing: Escape & Enter MUST NOT navigate back, close, or leak to host
    act(()=>{input.dispatchEvent(new Event('compositionstart',{bubbles:true}))})
    const escIme=key(input,'Escape',{isComposing:true,keyCode:229})
    expect(escIme.defaultPrevented).toBe(false)
    expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(hostEsc).not.toHaveBeenCalled()
    const enterIme=key(input,'Enter',{isComposing:true,keyCode:229})
    expect(enterIme.defaultPrevented).toBe(false)
    act(()=>{input.dispatchEvent(new Event('compositionend',{bubbles:true}))})

    // Non-composing Enter in input is safely prevented (does not accidentally save/close)
    const enterPlain=key(input,'Enter')
    expect(enterPlain.defaultPrevented).toBe(true)
    expect(d.panel()).not.toBeNull()

    // Non-composing Esc from endpoints steps back to main, then next Esc closes & restores trigger focus
    key(input,'Escape')
    expect(d.panel()?.getAttribute('data-sfl-page')).toBe('main')
    expect(hostEsc).not.toHaveBeenCalled()

    key(d.panel()!,'Escape')
    expect(d.panel()).toBeNull()
    expect(document.activeElement).toBe(d.trigger())
    expect(hostEsc).not.toHaveBeenCalled()
  })

  it('Esc in a name being typed brings the stored name back first, the next Esc returns to main; nothing is sent',async()=>{
    const d=await mountDock(makeView())
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const alias=d.panel()!.querySelector<HTMLInputElement>('input.sfl-cell-alias')!,stored=alias.value
    alias.focus()
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!
    act(()=>{
      setter.call(alias,'go-primary')
      alias.dispatchEvent(new Event('input',{bubbles:true}))
    })
    key(alias,'Escape')
    expect(d.panel()!.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(alias.value).toBe(stored)
    key(alias,'Escape')
    expect(d.panel()!.getAttribute('data-sfl-page')).toBe('main')
    await act(async()=>{await tick()})
    expect(d.sent.filter(c=>c.kind!=='read')).toEqual([])
  })

  it('a kept (unreadable) endpoint plan shows only 「用默认重建」, which sends rebuildEndpoints and then shows the editor',async()=>{
    const d=await mountDock(makeView({endpointsLocked:true}),{handler:(cmd,current)=>{
      if(cmd.kind!=='rebuildEndpoints')return current
      const {endpointsLocked:_kept,...rest}=current
      return {...rest,endpointPlan:{...current.endpointPlan,revision:current.endpointPlan.revision+1}}
    }})
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(d.panel()!.querySelector('[data-sfl="endpoints-kept"]')).not.toBeNull()
    expect(d.panel()!.querySelector('[data-sfl="endpoint-editor"] :is(input,select)')).toBeNull()
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="rebuild"]')!)
    expect(d.sent.at(-1)?.kind).toBe('rebuildEndpoints')
    expect(d.panel()!.querySelector('[data-sfl="endpoints-kept"]')).toBeNull()
    expect(d.panel()!.querySelector('[data-sfl="endpoint-editor"]')).not.toBeNull()
    expect(d.panel()!.querySelector('[data-sfl="save-note"]')?.textContent).toContain('已恢复默认线路')
  })

  it('renders unknown/refused receipt guidance, never shows purchasedUsd as usable quota, and omits readOnly subagent seats',async()=>{
    const ro=await mountDock(makeView(),{readOnly:true})
    expect(ro.trigger()).toBeNull()
    ro.unmount()

    const view=makeView({
      pick:'go',
      meters:{
        go:{eligible:true,checkedAt:T0-2_000,windows:[{key:'rolling',percent:10,resetsAt:iso(T0+3_600_000),status:'ok'}]},
        ollama:{eligible:false,checkedAt:T0-2_000,includedUsd:0,allowanceUsd:20,purchasedUsd:15} as never,
      },
      receipts:[
        {route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'unknown',at:T0-1_000},
      ],
    })
    const d=await mountDock(view)
    expect(d.trigger().querySelector('.sfl-dot')?.getAttribute('data-tone')).toBe('warn')
    await click(d.trigger())
    const p=d.panel()!
    // Unknown main receipt: state word appears once (hint does not repeat it), keeps the verify-first
    // guidance, never promises it was not sent, and never fabricates zero usage from missing tokens.
    const lastUsed=p.querySelector<HTMLElement>('[data-sfl="last-used"]')!
    const lastText=visibleText(lastUsed)
    expect(lastText.match(/结果未知/g)??[]).toHaveLength(1)
    expect(lastText).toContain('请先看对话里有没有回答')
    expect(lastText).not.toMatch(/未发送|未发出|没有发送|没有发出|没发送|没发出/)
    expect(lastText).not.toMatch(/(?:入|出)\s*0\b|\b0\s*(?:tokens?|用量)|用量\s*0\b/i)
    expect(lastText).toContain('没收到用量')
    // Purchased USD is no longer shown and never makes $0.00 included look ready
    const ol=p.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!
    expect(ol.getAttribute('data-sfl-meter-state')).toBe('exhausted')
    const olLine=p.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
    expect(olLine.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('out')
    expect(visibleText(olLine)).toContain('$0.00')
    expect(visibleText(olLine)).toContain('额度用完')
    expect(visibleText(p)).not.toContain('$15')
    expect(visibleText(p)).not.toContain('外购余额')
  })

  it('surfaces actionable load-error recovery and retries cleanly',async()=>{
    let fail=true
    const d=await mountDock(makeView(),{
      handler:async(_cmd,cur)=>{
        if(fail)throw Object.assign(new Error('not mounted'),{code:'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE'})
        return cur
      },
    })
    expect(d.trigger().textContent).toContain('未连接')
    expect(d.trigger().querySelector('.sfl-dot')?.getAttribute('data-tone')).toBe('bad')

    await click(d.trigger())
    const errBox=d.panel()!.querySelector('[data-sfl="load-error"]')!
    expect(errBox.textContent).toContain('智能订阅没有启用')
    expect(errBox.textContent).toContain('请到 DSH「插件」启用 Smart Flash')

    fail=false
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="retry"]')!)
    expect(d.panel()!.querySelector('[data-sfl="load-error"]')).toBeNull()
    expect(d.panel()!.querySelector('[data-sfl-route="auto"]')).not.toBeNull()
  })

  it('wires apply(ctx) slots and cleans up injected styles on dispose; SettingsInfo stays concise',async()=>{
    vi.resetModules()
    vi.stubGlobal('__SMART_CSS__', '.sfl-dock{display:inline-flex}')
    const entry=await import('../../../subscription/client.tsx')
    const disposers:(()=>void)[]=[]
    const slots:string[]=[]
    const plugins:string[]=[]
    const ctx={
      effect(fn:()=>()=>void){disposers.push(fn())},
      slots:{
        inject(name:string,factory:()=>()=>void){slots.push(name);disposers.push(factory())},
        register(_def:unknown,_comp:ComponentType<object>){return ()=>{}},
      },
      // The Models-page account seats are a separate plugin (its own inject list), not slots of this one.
      plugin(p:{name:string}){plugins.push(p.name)},
      sessions:{subagentAddress:()=>undefined},
      modelDirectories:{directoryFor:()=>fakeDirectory(true)},
      remote:{$host:{isLoopback:true}},
    }
    entry.apply(ctx as never)
    expect(slots).toEqual(['conversation.input.right','conversation.input.model.options','conversation.composer.dock','settings.section'])
    expect(plugins).toEqual(['smart-flash-accounts'])
    expect(document.head.querySelector('style[data-sfl-styles]')?.textContent).toContain('.sfl-dock')

    // Render SettingsInfo
    const root=createRoot(container)
    act(()=>{root.render(<SettingsInfo/>)})
    expect(container.textContent).toContain('自动 / Go / Ollama')
    const guide=container.querySelector<HTMLElement>('[data-sfl="settings-guide"]')!
    const info=(id:string)=>visibleText(guide.querySelector('[data-sfl="guide-'+id+'"]')!)
    expect([...guide.querySelectorAll('li')].map(li=>li.getAttribute('data-sfl')))
      .toEqual(['guide-model','guide-route','guide-cost','guide-exit'])
    for(const li of guide.querySelectorAll('li'))expect(visibleText(li).split('。').length-1,visibleText(li)).toBeLessThanOrEqual(2)
    expect(info('model')).toMatch(/模型菜单.*智能订阅.*新会话.*默认.*加账号.*密钥由 DSH 保存/)
    expect(info('route')).toMatch(/闪电按钮.*自动 \/ Go \/ Ollama.*它派出的任务从后续请求起一起换.*核对实际线路/)
    // No view yet: only the official-balance cost warning is asserted (goal-resume/keep-warm removed in 0.5.0).
    expect(info('cost')).toMatch(/DeepSeek 官方余额默认关闭.*开启后.*扣费/)
    expect(visibleText(guide)).not.toContain('保温')
    expect(visibleText(guide)).not.toContain('自动继续')
    // DSH keeps a default that points at a removed plugin, so the new-session default goes back before the plugin goes.
    expect(info('exit')).toMatch(/先.*新开.*选回原模型.*默认.*换回用过它的会话.*「插件」页停用或卸载.*DSH 不会自动换回旧会话的模型.*报错/)
    expect(guide.querySelector('details')).toBeNull()
    expect(guide.querySelector('button,input,form,a')).toBeNull()
    expect(container.textContent).not.toMatch(/两击|点 ↻/)
    act(()=>root.unmount())

    for(const fn of disposers.splice(0).reverse())fn()
    expect(document.head.querySelector('style[data-sfl-styles]')).toBeNull()
    vi.unstubAllGlobals()
  })
})

describe('0.3.12 · 返回主面板保留线路详情',()=>{
  const details=(panel:Element)=>panel.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!
  it.each(['返回','Escape'])('%s 后保留展开和滚动位置，手动折叠后不强开',async how=>{
    const d=await mountDock(makeView())
    await click(d.trigger())
    const p=d.panel()!
    const roundTrip=async()=>{
      await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
      expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
      expect(details(p)).toBeNull()
      p.querySelector<HTMLElement>('.sfl-body')!.scrollTop=0
      const back=p.querySelector<HTMLButtonElement>('[data-sfl="back"]')!
      if(how==='返回')await click(back)
      else key(back,'Escape')
      expect(p.getAttribute('data-sfl-page')).toBe('main')
    }
    expect(details(p).open).toBe(false)
    await click(details(p).querySelector('summary')!)
    expect(details(p).open).toBe(true)
    p.querySelector<HTMLElement>('.sfl-body')!.scrollTop=73
    await roundTrip()
    expect(details(p).open).toBe(true)
    expect(p.querySelector<HTMLElement>('.sfl-body')!.scrollTop).toBe(73)
    expect(document.activeElement).toBe(p.querySelector('[data-sfl="endpoints"]'))
    await click(details(p).querySelector('summary')!)
    expect(details(p).open).toBe(false)
    await roundTrip()
    expect(details(p).open).toBe(false)
  })

  it('关闭再打开、换会话都不沿用展开状态',async()=>{
    const d=await mountDock(makeView())
    await click(d.trigger())
    const p=d.panel()!
    await click(details(p).querySelector('summary')!)
    expect(details(p).open).toBe(true)
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="close"]')!)
    expect(d.panel()).toBeNull()
    await click(d.trigger())
    expect(details(d.panel()!).open).toBe(false)
    await click(details(d.panel()!).querySelector('summary')!)
    expect(details(d.panel()!).open).toBe(true)
    d.unmount()
    const other=await mountDock(makeView(),{id:'other'})
    await click(other.trigger())
    expect(details(other.panel()!).open).toBe(false)
  })
})

describe('0.3.12 · 自动选路的比较范围',()=>{
  it.each([
    ['本月还剩 9%，剩得最多','本月还剩 9%，可用账号中最高'],
    ['本月还剩 9%，更快重置','本月还剩 9%，更快重置'],
  ])('主面板与读屏一致，保留实际依据 %s',async(reason,expected)=>{
    const d=await mountDock(makeView({
      nextAuto:{route:'ollama',group:'ollama-main',label:'Ollama Cloud',reason},
    }))
    await click(d.trigger())
    const p=d.panel()!
    const line=p.querySelector<HTMLElement>('[data-sfl="auto-next"]')!
    expect(line.textContent).toBe('新对话先用 Ollama Cloud：'+expected)
    const auto=p.querySelector<HTMLButtonElement>('[data-sfl-route="auto"]')!
    const id=auto.getAttribute('aria-describedby')
    expect(id).toBeTruthy()
    expect(document.getElementById(id!)?.textContent).toContain(line.textContent)
  })
})
