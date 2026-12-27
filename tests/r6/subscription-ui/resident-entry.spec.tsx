// @vitest-environment jsdom
/** G03 0.2.16 · resident usage on the client: the panel header names the Host's background checks, the
 * composer strip shows one bar per account (height = tightest window left, never a number without a reading,
 * `stale` when old, `out`/`lim`/`low`/`bad` when something is wrong), and the entry keeps its existing snapshot
 * reads only while it can be seen. All views are in-memory LiveView objects: no Host, network or DSH session is
 * touched. */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,clock,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {quotaSpeech,stripLines} from '../../../subscription/client-quota.ts'
import type {LiveRoute} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,iso,makeView,mountDock,poll,setViewport,tick} from './fixture.tsx'
import {diagnoseRouteMeter,statusLine,quotaLines} from './served.ts'

let container:HTMLDivElement

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})

afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  Object.defineProperty(document,'hidden',{configurable:true,value:false})
  delete (window as {IntersectionObserver?:unknown}).IntersectionObserver
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const diagsOf=(v:LiveViewExt)=>({go:diagnoseRouteMeter(v,'go',T0),ollama:diagnoseRouteMeter(v,'ollama',T0)}) as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>
const base={error:'',viewAt:T0,refreshing:false,failure:null,switching:false}
const goAt=(used:[number,number,number],checkedAt=T0-5_000)=>({eligible:true,checkedAt,windows:[
  {key:'rolling',percent:used[0],resetsAt:iso(T0+3_600_000),status:'ok'},
  {key:'weekly',percent:used[1],resetsAt:iso(T0+86_400_000),status:'ok'},
  {key:'monthly',percent:used[2],resetsAt:iso(T0+86_400_000*10),status:'ok'},
]})

describe('面板头部 · 自动更新状态',()=>{
  it('says 自动更新 with the newest reading time while the Host checks by itself',()=>{
    const v=makeView()
    expect(statusLine({...base,view:v,diags:diagsOf(v)})).toEqual({text:'自动更新 · '+clock(T0-5_000),tone:'mute'})
  })
  it('refreshing and a failed manual refresh still take the line',()=>{
    const v=makeView()
    expect(statusLine({...base,view:v,diags:diagsOf(v),refreshing:true}).text).toBe('正在刷新用量…')
    expect(statusLine({...base,view:v,diags:diagsOf(v),failure:{kind:'refresh',text:'请稍后重试。'}}).text).toBe('刷新失败：请稍后重试。')
  })
  it('keeps the refresh button; its name and hover are the 「刷新用量」 the prompts point at',async()=>{
    const d=await mountDock(container,makeView())
    await click(d.trigger())
    const btn=d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!
    expect(btn.getAttribute('aria-label')).toBe('刷新用量')
    expect(btn.title).toBe('刷新用量')
  })
})

describe('输入栏入口 · 常驻剩余百分比',()=>{
  it('shows each line\'s own reading, one bar per account, and names both routes',()=>{
    const v=makeView({meters:{go:goAt([37,15,5]),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:12,allowanceUsd:20}}})
    const [go,ollama]=quotaLines(v,T0)
    expect(go!.accounts[0]).toMatchObject({left:63,kind:'ok'})
    expect(go!.pool).toBe(63)
    expect(ollama!.accounts[0]).toMatchObject({left:60,kind:'ok'})
    expect(ollama!.accounts[0]!.money).toMatchObject({now:'$12.00',of:'$20'})
    expect(quotaSpeech([go!,ollama!])).toContain('OpenCode Go 余 63%')
    expect(quotaSpeech([go!,ollama!])).toContain('Ollama Cloud 余 60%')
  })
  it('marks a full route as out and a line under a quarter as low',()=>{
    // Go full (Host: not eligible) is exhausted and counts as 0; Ollama's 20 % is low (<25 %).
    const v=makeView({meters:{go:{...goAt([100,15,5]),eligible:false},ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:4,allowanceUsd:20}}})
    const [go,ollama]=quotaLines(v,T0)
    expect(go!.accounts[0]).toMatchObject({kind:'out',left:0})
    expect(go!.accounts[0]!.health.word).toBe('额度用完')
    expect(ollama!.accounts[0]).toMatchObject({kind:'low',left:20})
    expect(ollama!.accounts[0]!.word?.text).toMatch(/^快用完/)
  })
  it('a fixed route shows its tightest window and the strip draws only that line',()=>{
    const v=makeView({pick:'go',meters:{go:goAt([10,72,20]),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:18,allowanceUsd:20}}})
    const lines=quotaLines(v,T0)
    const go=lines[0]!
    expect(go.accounts[0]).toMatchObject({left:28,kind:'ok'})
    expect(go.accounts[0]!.windows.find(w=>w.tight)?.name).toBe('本周')
    expect(stripLines(lines,'go').map(l=>l.route)).toEqual(['go'])
  })
  it('shows both lines as out when no route it uses can dispatch',()=>{
    const v=makeView({meters:{go:{...goAt([100,15,5]),eligible:false},ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20}}})
    const [go,ollama]=quotaLines(v,T0)
    expect(go!.accounts[0]).toMatchObject({kind:'out',left:0})
    expect(go!.pool).toBe(0)
    expect(ollama!.accounts[0]).toMatchObject({kind:'out',left:0})
    expect(ollama!.accounts[0]!.money).toMatchObject({now:'$0.00',of:'$20',left:0,kind:'out'})
    expect(ollama!.pool).toBe(0)
  })
  it('marks Ollama under $1 as low, like its meter in the panel',()=>{
    const v=makeView({pick:'ollama',meters:{ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:0.1,allowanceUsd:20}}})
    const lines=stripLines(quotaLines(v,T0),'ollama')
    expect(lines).toHaveLength(1)
    const o=lines[0]!.accounts[0]!
    expect(o.left).toBeCloseTo(0.5)
    expect(o.kind).toBe('low')
    expect(o.money).toMatchObject({now:'$0.10',of:'$20',kind:'low'})
  })
  it('sizes the trigger to content without a fixed 116px box, and keeps icon-only below 640px',()=>{
    const css=readFileSync(resolve(__dirname,'../../../subscription/client.css'),'utf8').replace(/\/\*[\s\S]*?\*\//g,'')
    expect(css).not.toMatch(/width:\s*116px/)
    expect(css).toMatch(/\.sfl-trigger\[data-sfl-selected=true\]\{width:auto;/)
    expect(css).toMatch(/@media \(max-width:640px\)\{\.sfl-trigger-text,\.sfl-trigger-pct\{display:none\}/)
    expect(css).toMatch(/\.sfl-trigger-pct\{flex:none;min-width:0;[^}]*font-variant-numeric:tabular-nums/)
  })
  it('never gives a number without a reading, and marks an old one stale',()=>{
    const none=makeView({meters:{}})
    for(const line of quotaLines(none,T0)){
      expect(line.accounts[0]!.left).toBeUndefined()
      expect(line.accounts[0]!.kind).toBe('unknown')
      expect(line.pool).toBeUndefined()
      expect(line.speech).toContain('还没读到用量')
    }
    const noTotal=makeView({pick:'ollama',meters:{ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:12}}})
    const noTotalOl=quotaLines(noTotal,T0).find(l=>l.route==='ollama')!.accounts[0]!
    expect(noTotalOl.left).toBeUndefined()
    expect(noTotalOl.kind).toBe('unknown')
    expect(noTotalOl.money).toMatchObject({now:'$12.00',kind:'unknown'})
    expect(noTotalOl.speech).toContain('套餐总额未知')
    const old=makeView({meters:{go:goAt([20,10,5],T0-300_000),ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:15,allowanceUsd:20}}})
    const [g,o]=quotaLines(old,T0)
    expect(g!.accounts[0]).toMatchObject({left:80,kind:'stale',stale:true})
    expect(g!.accounts[0]!.word).toEqual({text:'待更新',tone:'mute'})
    expect(g!.pool).toBe(80)
    expect(g!.poolKind).toBe('stale')
    expect(o!.accounts[0]).toMatchObject({left:75,kind:'stale',stale:true})
  })

  it('renders one bar per account in the trigger, greys old readings, marks empty lines out, and draws nothing without a reading',async()=>{
    const v=makeView({meters:{go:goAt([37,15,5]),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:12,allowanceUsd:20}}})
    const d=await mountDock(container,v)
    const cell=(group:string)=>d.trigger().querySelector<HTMLElement>(`.sfl-cell[data-sfl-cell="${group}"]`)
    expect(d.trigger().querySelector('.sfl-trigger-text')).toBeNull()
    expect(cell('go-main')!.dataset.kind).toBe('ok')
    expect(cell('go-main')!.style.getPropertyValue('--sfl-fill')).toBe('63.0%')
    expect(cell('ollama-main')!.dataset.kind).toBe('ok')
    expect(cell('ollama-main')!.style.getPropertyValue('--sfl-fill')).toBe('60.0%')
    expect(d.trigger().getAttribute('aria-label')).toContain('OpenCode Go 余 63%')
    expect(d.trigger().getAttribute('aria-label')).toContain('5 小时剩余 63%')
    expect(d.trigger().getAttribute('aria-label')).toContain('套餐剩余 $12.00 / $20.00')

    // Each poll() is the dock's own snapshot read (visibility wake), the clock moved past half the 15 s interval.
    d.setView(makeView({meters:{go:goAt([20,10,5],T0-300_000),ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:15,allowanceUsd:20}}}))
    await poll(T0+10_000)
    expect(cell('go-main')!.style.getPropertyValue('--sfl-fill')).toBe('80.0%')
    expect(cell('go-main')!.dataset.kind).toBe('stale')
    expect(cell('ollama-main')!.style.getPropertyValue('--sfl-fill')).toBe('75.0%')
    expect(cell('ollama-main')!.dataset.kind).toBe('stale')

    d.setView(makeView({meters:{go:{...goAt([100,15,5],T0+18_000),eligible:false},ollama:{eligible:false,checkedAt:T0+18_000,includedUsd:0,allowanceUsd:20}}}))
    await poll(T0+20_000)
    expect(d.trigger().querySelector('[data-sfl="chip-word"]')?.textContent).toBe('2 个额度用完')
    expect(d.trigger().querySelector('[data-sfl="chip-word"]')?.getAttribute('data-tone')).toBe('warn')
    expect(d.trigger().getAttribute('aria-label')).toContain('额度用完')
    expect(cell('go-main')!.dataset.kind).toBe('out')
    expect(cell('go-main')!.style.getPropertyValue('--sfl-fill')).toBe('0.0%')
    expect(cell('ollama-main')!.dataset.kind).toBe('out')
    // Both routes out: the empty cells say it, so no extra dot.
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()

    d.setView(makeView({meters:{}}))
    await poll(T0+30_000)
    expect(d.trigger().querySelector('.sfl-trigger-text')).toBeNull()
    expect(d.trigger().textContent).toBe('GoOllama')
    expect(cell('go-main')!.dataset.kind).toBe('unknown')
    expect(cell('go-main')!.style.getPropertyValue('--sfl-fill')).toBe('0.0%')
    expect(cell('ollama-main')!.dataset.kind).toBe('unknown')
    expect(d.trigger().getAttribute('aria-label')).toContain('还没读到用量')
    expect(d.trigger().textContent).not.toMatch(/\d%/)
  })
})

describe('入口可见时保持读本机快照',()=>{
  it('reads every 15 s while the window is visible, stops when hidden, and only ever reads',async()=>{
    vi.useFakeTimers({toFake:['setInterval','clearInterval']})
    const d=await mountDock(container,makeView())
    const reads=()=>d.sent.filter(c=>c.kind==='read').length
    const first=reads()
    expect(first).toBe(1)
    await act(async()=>{vi.advanceTimersByTime(15_000);await tick()})
    expect(reads()).toBe(first+1)
    Object.defineProperty(document,'hidden',{configurable:true,value:true})
    await act(async()=>{vi.advanceTimersByTime(45_000);await tick()})
    expect(reads()).toBe(first+1)
    expect(d.sent.every(c=>c.kind==='read')).toBe(true)
  })
  it('stops when the entry itself is not on screen (session kept behind another) and resumes when shown',async()=>{
    const observers:{cb:(e:{isIntersecting:boolean}[])=>void}[]=[]
    ;(window as {IntersectionObserver?:unknown}).IntersectionObserver=class {
      cb:(e:{isIntersecting:boolean}[])=>void
      constructor(cb:(e:{isIntersecting:boolean}[])=>void){this.cb=cb;observers.push(this)}
      observe(){} disconnect(){}
    }
    vi.useFakeTimers({toFake:['setInterval','clearInterval']})
    const d=await mountDock(container,makeView())
    const reads=()=>d.sent.filter(c=>c.kind==='read').length
    expect(observers.length).toBeGreaterThan(0)
    await act(async()=>{for(const o of observers)o.cb([{isIntersecting:false}]);await tick()})
    const before=reads()
    await act(async()=>{vi.advanceTimersByTime(60_000);await tick()})
    expect(reads()).toBe(before)
    vi.spyOn(Date,'now').mockReturnValue(T0+60_000)
    await act(async()=>{for(const o of observers)o.cb([{isIntersecting:true}]);await tick()})
    expect(reads()).toBe(before+1)
    await act(async()=>{vi.advanceTimersByTime(15_000);await tick()})
    expect(reads()).toBe(before+2)
  })
})

describe('入口跟随输入栏控制行收起（H12 F1）',()=>{
  it('folds to icon and dot first when the row cannot hold every control expanded, and does not flip back',async()=>{
    // A composer row as DSH lays it out: [left chips][native model][entry]; geometry stubbed (jsdom has no layout).
    const row=container
    const left=document.createElement('div'),native=document.createElement('div')
    row.append(left,native)
    let rowWidth=800
    const trigger=()=>row.querySelector<HTMLElement>('[data-sfl="trigger"]')
    const entryWidth=()=>trigger()?.dataset.sflFold==='true'?37:116
    vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
      const width=this===row?rowWidth:this===left?200:this===native?(row.hasAttribute('data-model-compact')?32:150)
        :this===trigger()||this.contains(trigger())?entryWidth():0
      return {width,height:28,top:0,left:0,right:width,bottom:28,x:0,y:0,toJSON(){}} as DOMRect
    })
    const original=window.getComputedStyle.bind(window)
    vi.spyOn(window,'getComputedStyle').mockImplementation(((el:Element)=>el===row
      ?{containerType:'inline-size',paddingLeft:'8px',paddingRight:'8px',columnGap:'12px'}:original(el)) as typeof window.getComputedStyle)
    const sizes:(()=>void)[]=[]
    ;(window as {ResizeObserver?:unknown}).ResizeObserver=class {
      constructor(cb:()=>void){sizes.push(cb)}
      observe(){} disconnect(){}
    }
    vi.spyOn(window,'requestAnimationFrame').mockImplementation(cb=>{queueMicrotask(()=>cb(0));return 1})
    const resize=async(width:number)=>{rowWidth=width;await act(async()=>{for(const cb of sizes)cb();await tick()})}

    const d=await mountDock(container,makeView())
    await resize(800)
    expect(d.trigger().dataset.sflFold).toBeUndefined()
    expect(d.trigger().querySelector('.sfl-cell')).not.toBeNull()

    // 200 + 150 + 116 + 2×12 = 490 > 420 − 16: the entry folds, the native name keeps its room.
    await resize(420)
    expect(d.trigger().dataset.sflFold).toBe('true')
    // DSH then measures with the entry folded and keeps its name; a later check must not unfold the entry.
    row.removeAttribute('data-model-compact')
    await resize(420)
    expect(d.trigger().dataset.sflFold).toBe('true')
    // Even while DSH shows only its icon, the choice is made on the expanded row.
    row.setAttribute('data-model-compact','')
    await resize(420)
    expect(d.trigger().dataset.sflFold).toBe('true')
    expect(row.hasAttribute('data-model-compact')).toBe(true)
    row.removeAttribute('data-model-compact')

    await resize(520)
    expect(d.trigger().dataset.sflFold).toBeUndefined()
    delete (window as {ResizeObserver?:unknown}).ResizeObserver
  })
})
