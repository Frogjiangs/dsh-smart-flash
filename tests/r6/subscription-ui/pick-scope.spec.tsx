// @vitest-environment jsdom
/** 0.4.29 · 改选之前就看得到会带动几个任务、它们各在哪个账号、会不会一起扣费。真实 Dock / SettingsInfo，内存假宿主。
 * 人数由宿主给（followers，lines.ts）；子任务自己的会话没有这个面板（Dock 的 readOnly），宿主也拒绝它改线。 */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand,LiveFollowers} from '../../../subscription/contracts.ts'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {SettingsInfo,type SettingsHub} from '../../../subscription/client.tsx'
import {T0,acct,cleanups,click,describedText,goUsed,makeView,mountDock,ollamaLeft,planWithOfficial,poll,setViewport,statusesOf,tick,visibleText} from './fixture.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let host:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  host=document.createElement('div')
  document.body.append(host)
  setViewport(360,780)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const crew=(total:number,waiting=0,sending=0,accounts?:Record<string,number>):LiveFollowers=>({total,waiting,sending,
  ...accounts?{accounts:Object.entries(accounts).map(([group,count])=>({group,count}))}:{}})
const ACCOUNTS=[
  acct('go','go-main','主号',goUsed(20,30,40)),acct('ollama','ollama-main','Ollama 2',ollamaLeft(9)),
  {...acct('go','deepseek-api-main','默认账号',goUsed(0,0,0)),route:'deepseek-api' as const},
]
const official=(on:boolean,over:Partial<LiveViewExt>={}):LiveViewExt=>{
  const plan=planWithOfficial(on)
  return makeView({endpointPlan:plan,endpoints:statusesOf(plan),...over})
}
const scopeOf=(root:Element)=>root.querySelector<HTMLElement>('[data-sfl="pick-scope"]')
const segOf=(root:Element)=>root.querySelector<HTMLElement>('[data-sfl="pick-seg"]')!
async function openDock(view:LiveViewExt){
  const d=await mountDock(host,view)
  await click(d.trigger())
  return {...d,box:d.panel()!}
}

describe('面板：改选会带动谁',()=>{
  it('没有子任务时不多一行，也不再承诺只影响本会话',async()=>{
    const {box}=await openDock(official(true))
    expect(scopeOf(box)).toBeNull()
    expect(segOf(box).hasAttribute('aria-describedby')).toBe(false)
    expect(segOf(box).getAttribute('aria-label')).toBe('线路，换线路时，这个会话和它派出的任务一起换，已发出的消息不变')
    expect(box.textContent).not.toContain('只影响本会话')
  })

  it.each([
    ['旧服务没报账号',crew(3,0,2),'3 个任务，换线路时一起换。'],
    ['旧服务没报账号',crew(3,1,1),'3 个任务（1 个在排队），换线路时一起换。'],
    ['刚派出去还没发',crew(2,0,0,{}),'2 个任务，换线路时一起换。'],
    ['各在一处',crew(3,1,1,{'go-main':1,'ollama-main':1}),'3 个任务：1 个在「主号」，1 个在「Ollama 2」，1 个在排队。换线路时一起换。'],
    ['有的还没定',crew(4,1,1,{'go-main':2}),'4 个任务：2 个在「主号」，1 个在排队，1 个还没定账号。换线路时一起换。'],
    ['都在一处',crew(2,0,1,{'ollama-main':2}),'2 个任务都在「Ollama 2」，换线路时一起换。'],
    ['只有一个',crew(1,0,1,{'ollama-main':1}),'1 个任务在「Ollama 2」，换线路时一起换。'],
    ['都在排队',crew(2,2,0,{}),'2 个任务都在排队，换线路时一起换。'],
  ])('官方关着，%s：%o',async(_when,followers,text)=>{
    const {box}=await openDock(official(false,{accounts:ACCOUNTS,followers}))
    const line=scopeOf(box)!,seg=segOf(box)
    expect(line.textContent).toBe(text)
    expect(line.previousElementSibling,'紧跟在线路按钮下面').toBe(seg.parentElement)
    expect(describedText(seg)).toBe(text)
  })

  it.each([
    ['auto','点当前项不发送',[]],
    ['deepseek-api','改选不加确认',[{kind:'pick',value:'deepseek-api'}]],
  ] as const)('官方开着：没有一个在排队，也在点之前提醒会扣费；点 %s，%s',async(route,_what,picks)=>{
    const {box,sent}=await openDock(official(true,{followers:crew(2,0,1)}))
    expect(scopeOf(box)!.textContent).toBe('2 个任务，换线路时一起换。选「自动」或「官方」，任务也可能扣费。')
    await click(box.querySelector<HTMLElement>(`[data-sfl-route="${route}"]`)!)
    expect(sent.filter(c=>c.kind==='pick')).toEqual(picks)
  })

  it.each(['go','ollama','auto'] as const)('官方开着、现在选的是 %s：「自动」不够用时也走官方，提醒里要有它',async pick=>{
    const {box}=await openDock(official(true,{pick,followers:crew(1,1)}))
    expect(scopeOf(box)!.querySelector('.sfl-warn-text')!.textContent).toBe('选「自动」或「官方」，任务也可能扣费。')
  })

  it('有一个正在用官方余额：混在几个里也看得出来，标成警示色',async()=>{
    const {box}=await openDock(official(true,{accounts:ACCOUNTS,followers:crew(3,1,2,{'go-main':1,'deepseek-api-main':1})}))
    expect(scopeOf(box)!.textContent)
      .toBe('3 个任务：1 个在「主号」，1 个正在用官方余额，会扣费，1 个在排队。换线路时一起换。选「自动」或「官方」，任务也可能扣费。')
    expect([...scopeOf(box)!.querySelectorAll('.sfl-warn-text')].map(e=>e.textContent))
      .toEqual(['正在用官方余额，会扣费','选「自动」或「官方」，任务也可能扣费。'])
  })

  it('刚关掉官方余额，已经发出的那笔还在扣费：仍然写明',async()=>{
    const paying=ACCOUNTS.filter(a=>a.route!=='deepseek-api')
    const {box}=await openDock(official(false,{accounts:paying,followers:crew(1,0,1,{'deepseek-api-main':1})}))
    expect(scopeOf(box)!.textContent).toBe('1 个任务正在用官方余额，会扣费，换线路时一起换。')
    expect(scopeOf(box)!.querySelector('.sfl-warn-text')!.textContent).toBe('正在用官方余额，会扣费')
  })

  it.each([
    ['内部的默认名换成线路名',{'go-main':'默认额度组'},'1 个任务在「OpenCode Go」，换线路时一起换。'],
    ['两条线路有同名账号，带上线路名',{'go-main':'主号','ollama-main':'主号'},'1 个任务在「OpenCode Go 主号」，换线路时一起换。'],
    ['面板不认识这个账号就不猜',{},'1 个任务，换线路时一起换。'],
  ] as [string,Record<string,string>,string][])('账号怎么称呼：%s',async(_what,labels,text)=>{
    const accounts=ACCOUNTS.filter(a=>labels[a.group]).map(a=>({...a,label:labels[a.group]!}))
    const {box}=await openDock(official(false,{accounts,followers:crew(1,0,1,{'go-main':1})}))
    expect(scopeOf(box)!.textContent).toBe(text)
  })

  it('已经选了官方：直说它们也在扣费，不再写“改选后”',async()=>{
    const {box}=await openDock(official(true,{pick:'deepseek-api',followers:crew(4,1,2)}))
    expect(scopeOf(box)!.textContent).toBe('4 个任务也会用官方余额，同样扣费。')
  })

  it('自己也在等原账号时，扣费只各说一次',async()=>{
    const {box}=await openDock(official(true,{
      followers:crew(2,2),
      meters:{go:goUsed(100,30,30),ollama:ollamaLeft(0),'deepseek-api':{eligible:true,quotaUnknown:true,balanceCny:8,checkedAt:T0-5_000}},
      projection:{waiting:{reason:'capacity',route:'go',since:T0-15_000,until:T0+3*3_600_000},waitDetail:{paysFrom:T0+100_000}} as never,
    }))
    const section=box.querySelector('[data-sfl="pick-section"]')!
    expect(section.querySelector('[data-sfl="waiting"]')!.textContent!.match(/(?:会|可能)扣费/g)).toEqual(['可能扣费'])
    expect(visibleText(section).split('个任务').length-1).toBe(1)
  })

  it('人数随读数变，都做完就收起这一行',async()=>{
    const {box,setView}=await openDock(official(false,{followers:crew(2,2)}))
    setView(official(false,{followers:crew(1,0,1)}))
    await poll(T0+20_000)
    expect(scopeOf(box)!.textContent).toBe('1 个任务，换线路时一起换。')
    setView(official(false))
    await poll(T0+40_000)
    expect(scopeOf(box)).toBeNull()
    expect(segOf(box).hasAttribute('aria-describedby')).toBe(false)
  })
})

describe('设置页：引导、快捷切换和反馈',()=>{
  async function settings(view:LiveViewExt){
    const picks:LiveCommand[]=[]
    const dock={sessionId:'sess-scope',open:()=>{}}
    const hub:SettingsHub={
      currentDock:()=>dock,subscribe:()=>()=>{},registerDock:()=>()=>{},
      call:async(_id,command)=>{
        if(command.kind!=='pick')return served(view)
        picks.push(command)
        return served({...view,pick:command.value})
      },
    }
    const root=createRoot(host)
    cleanups.push(()=>act(()=>root.unmount()))
    await act(async()=>{root.render(<SettingsInfo hub={hub}/>);await tick()})
    return {
      picks,group:()=>host.querySelector<HTMLElement>('[data-sfl="settings-pick"]')!,
      pick:(value:string)=>click(host.querySelector<HTMLElement>(`[data-sfl="settings-pick-btn"][data-sfl-pick="${value}"]`)!),
      feedback:()=>host.querySelector('[data-sfl="settings-feedback"]')!.textContent!,
    }
  }

  it('没有子任务：引导照实说，反馈不多话',async()=>{
    const s=await settings(makeView())
    expect(scopeOf(host)).toBeNull()
    expect(s.group().getAttribute('aria-label')).toContain('它派出的任务')
    expect(host.querySelector('[data-sfl="guide-route"]')!.textContent).toContain('本会话和它派出的任务从后续请求起一起换')
    expect(host.textContent).not.toContain('只影响本会话')
    await s.pick('go')
    expect(s.feedback()).toBe('已切换当前会话的下次选路为「OpenCode Go」。')
  })

  it('有子任务且官方开着：快捷切换旁先说明，切完说清几个一起换',async()=>{
    const s=await settings(official(true,{followers:crew(2,1)}))
    expect(scopeOf(host)!.textContent).toBe('2 个任务（1 个在排队），换线路时一起换。选「自动」或「官方」，任务也可能扣费。')
    expect(describedText(s.group())).toBe(scopeOf(host)!.textContent)
    expect(s.picks).toEqual([])
    await s.pick('ollama')
    expect(s.feedback()).toBe('已切换当前会话的下次选路为「Ollama Cloud」。2 个任务一起换，已发出的请求不变。')
  })
})
