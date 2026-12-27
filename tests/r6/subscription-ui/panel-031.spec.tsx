// @vitest-environment jsdom
/** 0.3.1 · what the owner asked for on 12-18: every account is in sight once the panel opens, no long hover texts
 * anywhere on the entry or the panel, and the 0.2.27 wording stays. In-memory LiveView objects only. */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveAccountMeter,LiveMeter} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {pickedNote} from '../../../subscription/client-home.tsx'
import {T0,cleanups,click,defaultPlan,iso,key,makeView,mountDock,poll,setViewport,statusesOf,tick} from './fixture.tsx'

const HOUR=3_600_000
let container:HTMLDivElement

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280,800)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const go=(used:number,over:Partial<LiveMeter>={}):LiveMeter=>({eligible:used<100,checkedAt:T0-5_000,windows:[
  {key:'rolling',percent:used,resetsAt:iso(T0+HOUR),status:'ok'},
  {key:'weekly',percent:20,resetsAt:iso(T0+48*HOUR),status:'ok'},
  {key:'monthly',percent:30,resetsAt:iso(T0+240*HOUR),status:'ok'},
],...over})
const acct=(group:string,label:string,meter:LiveMeter,usable=true,route='go'):LiveAccountMeter=>
  ({route,group,label,meter,limit:2,limitSource:'default',inFlight:0,usable})
const ollama:LiveMeter={eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20}
const many=(n:number):LiveAccountMeter[]=>Array.from({length:n},(_,i)=>acct('go-'+(i+1),'Go '+(i+1)+' 号',go(5+i*3)))
const withAccounts=(accounts:LiveAccountMeter[],over:Partial<LiveViewExt>={})=>
  makeView({accounts:[...accounts,acct('ollama-main','Ollama Cloud',ollama,true,'ollama')],...over})

describe('0.3.1 · 点开面板就看到各账号',()=>{
  it('every account of every many-account line shows on open, without a second click',async()=>{
    const v=makeView({accounts:[...many(4),
      ...['a','b','c'].map(k=>acct('ollama-'+k,'Ollama '+k,ollama,true,'ollama'))]})
    const d=await mountDock(container,v)
    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelectorAll('[data-sfl-line="go"] [data-sfl-account]')).toHaveLength(4)
    expect(p.querySelectorAll('[data-sfl-line="ollama"] [data-sfl-account]')).toHaveLength(3)
  })

  it('keeps row counts and order through a poll',async()=>{
    const v=makeView({accounts:[...many(4),
      ...['a','b','c'].map(k=>acct('ollama-'+k,'Ollama '+k,ollama,true,'ollama'))]})
    const d=await mountDock(container,v)
    await click(d.trigger())
    const snapshot=()=>{
      const p=d.panel()!
      return {
        go:[...p.querySelectorAll('[data-sfl-line="go"] [data-sfl-account]')].map(n=>n.getAttribute('data-sfl-account')),
        ollama:[...p.querySelectorAll('[data-sfl-line="ollama"] [data-sfl-account]')].map(n=>n.getAttribute('data-sfl-account')),
      }
    }
    const before=snapshot()
    expect(before).toEqual({go:['go-1','go-2','go-3','go-4'],ollama:['ollama-a','ollama-b','ollama-c']})
    await poll(T0+10_000)
    expect(d.panel()).not.toBeNull()
    expect(snapshot()).toEqual(before)
  })

  it('one Esc closes the panel, with the focus inside it or lost to the page',async()=>{
    const d=await mountDock(container,withAccounts(many(3)))
    await click(d.trigger())
    key(d.panel()!,'Escape')
    await act(async()=>{await tick()})
    expect(d.panel()).toBeNull()

    await click(d.trigger())
    act(()=>(document.activeElement as HTMLElement).blur())
    if(document.activeElement===document.body)key(document.body,'Escape')
    else key(document.activeElement!,'Escape')
    await act(async()=>{await tick()})
    expect(d.panel()).toBeNull()
  })
})

describe('0.3.1 · 没有悬停小作文',()=>{
  // Account ids (「ollama-1 · ollama-cloud」) are the longest thing left; a sentence never fits.
  const MAX=26
  const longTitles=(root:ParentNode)=>[...root.querySelectorAll('[title]')].map(e=>e.getAttribute('title')!)
    .filter(t=>t.length>MAX||/[，。；！？]/.test(t))
  const plan=defaultPlan()
  const fault='上游连续出错，已暂停这条线路一段时间，恢复后会自动接着发送排队的请求'
  const views:Record<string,LiveViewExt>={
    '多账号全部正常':withAccounts(many(6)),
    '限流、密钥无效、旧读数':withAccounts([
      acct('go-a','Go 主号',go(40)),
      acct('go-b','Go 备用号',{...go(50),eligible:false,reason:'触发限流（429），冷却后自动恢复'},false),
      acct('go-c','Go 公司号',{eligible:false,checkedAt:T0-5_000,reason:'凭据无效或无权查询额度'},false),
      acct('go-d','Go 旧读数',go(45,{checkedAt:T0-3*HOUR})),
    ]),
    '线路故障与试探':makeView({
      endpoints:statusesOf(plan,{
        'go-1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+30_000,reason:fault},
        'ollama-1':{probing:true,inFlight:1,reason:fault} as never,
      }),
      meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'UPSTREAM_FAULT'},ollama},
      projection:{waiting:{reason:'rate_limited',route:'go',since:T0-10_000,until:T0+110_000}},
    }),
    '等额度、自动理由、压缩与保温':makeView({
      nextAuto:{route:'go',group:'go-main',label:'Go 主号',reason:'本月还剩 80%，剩得最多；和其他账号相近时轮着用，忙的时候换下一个'},
      speedNote:'Ollama 更快（1.0 秒，Go 4.5 秒开始回答），急的时候可以手动改选',
      projection:{waiting:{reason:'quota_reset',route:'go',since:T0,until:T0+2*HOUR}},
      compaction:{preset:'compact',declaredWindow:256_000,lineWindow:1_000_000,triggerTokens:190_464},
      keepWarm:{on:true,measured:true,sessions:1,maxSessions:3,minContextTokens:30_000,maxIdleMs:7_200_000,warms:4},
      keepAwake:{enabled:true,state:'idle'},goalResume:{on:true},
    }),
  }
  for(const [name,view] of Object.entries(views))it(name,async()=>{
    const d=await mountDock(container,view)
    expect(d.trigger().hasAttribute('title')).toBe(false)
    // What the hover used to say is still there for screen readers.
    expect(d.trigger().getAttribute('aria-label')!.length).toBeGreaterThan(20)
    await click(d.trigger())
    const p=d.panel()!
    expect(longTitles(p)).toEqual([])
    await click(p.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
    for(const own of p.querySelectorAll('.sfl-head,.sfl-awake-setting,[data-sfl="advanced-concurrency"]'))expect(longTitles(own)).toEqual([])
  })
})

describe('0.3.1 · 说明文字沿用 0.2.27',()=>{
  it('names who changed the line in plain words',()=>{
    const at=new Date().setHours(11,20,0,0)
    expect(pickedNote({pick:'ollama',picked:{by:'t3',at}})).toBe('自动任务在 11:20 把线路改成了只用 Ollama')
    expect(pickedNote({pick:'ollama',picked:{by:'user',at}})).toBe('你在 11:20 把线路改成了只用 Ollama')
    expect(pickedNote({pick:'ollama',picked:{at}})).toBe('在 11:20 把线路改成了只用 Ollama')
    // 选择会留过重启：不是今天选的，要带上日期。
    expect(pickedNote({pick:'ollama',picked:{by:'user',at:new Date(2025,11,16,11,20).getTime()}})).toBe('你在 12月16日 11:20 把线路改成了只用 Ollama')
  })
  it.each(['client-live.tsx','client-panel.tsx','client-home.tsx','client-manage.tsx','client-receipts.tsx','client-differences.tsx','client-line-details.tsx','client.tsx','client-channels.tsx','client-ui.tsx'])('%s keeps the retired phrases out',file=>{
    const src=readFileSync(resolve(process.cwd(),'subscription',file),'utf8')
    expect(src).not.toContain('↻')
    expect(src).not.toContain('隔一会儿再试')
  })
})
