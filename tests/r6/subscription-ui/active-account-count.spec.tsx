// @vitest-environment jsdom
/** 0.4.16 · 主面板 Go 主号的在跑读数：同一账号两把 Key 的并发只按账号汇总一次，
 * 成员上重复的 groupInFlight 不相加；一把闲一把忙时按 1 条显示，与 Key 的先后无关。
 * 0.6.0 起账号行写成「在跑/上限」，上限也是账号的，不按 Key 翻倍。
 * 只挂 jsdom 主面板，全部数据来自内存视图，不触碰 Host、网络、账号或会话。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {
  T0,acct,cleanups,click,goUsed,makeView,mountDock,ollamaLeft,setViewport,statusesOf,visibleText,
} from './fixture.tsx'
import {expectAccountActivity} from './account-activity.ts'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,800)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  act(()=>{for(const fn of cleanups.splice(0))fn()})
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

/** g1 一个账号两把 Key，各上限 2，账号合计上限 4；activeFirst 只交换两把 Key 的先后。 */
function sharedPlan(activeFirst:boolean):EndpointPlan {
  const first={id:'g1-1',label:'主密钥',route:'go' as const,group:'g1',limit:2,enabled:true,providerRef:'opencode-go'}
  const second={...first,id:'g1-2',label:'工作密钥',providerRef:'opencode-go-2'}
  return {
    revision:7,
    groups:[
      {id:'g1',route:'go',label:'主号',limit:4},
      {id:'o1',route:'ollama',label:'Ollama 1',limit:3},
    ],
    endpoints:[
      ...(activeFirst?[second,first]:[first,second]),
      {id:'o1-1',label:'Ollama 1',route:'ollama',group:'o1',limit:3,enabled:true,providerRef:'ollama-cloud'},
    ],
  }
}

/** both=true：两把 Key 各在跑 1 条，成员重复报 groupInFlight=2、账号 inFlight=2；
 * both=false：固定工作密钥 g1-2 在跑 1 条，只交换出现顺序。 */
function sharedView(opts:{activeFirst:boolean;both:boolean}) {
  const plan=sharedPlan(opts.activeFirst)
  const count=opts.both?2:1
  const status=opts.both
    ?{
      'g1-1':{inFlight:1,groupInFlight:2,groupLimit:4,checkState:'ok'},
      'g1-2':{inFlight:1,groupInFlight:2,groupLimit:4,checkState:'ok'},
    }
    :{
      'g1-1':{inFlight:0,groupInFlight:1,groupLimit:4,checkState:'ok'},
      'g1-2':{inFlight:1,groupInFlight:1,groupLimit:4,checkState:'ok'},
    }
  return makeView({
    endpointPlan:plan,
    endpoints:statusesOf(plan,status),
    groups:plan.groups.map(g=>({
      ...g,limit:g.id==='g1'?4:g.limit,inFlight:g.id==='g1'?count:0,
      limitSource:'default' as const,limitMode:'auto' as const,
    })),
    accounts:[
      acct('go','g1','主号',goUsed(20,30,10),{limit:4,inFlight:count}),
      acct('ollama','o1','Ollama 1',ollamaLeft(36.2,50),{limit:3,inFlight:0}),
    ],
  })
}

describe('0.4.16 主面板 · 账号行在跑条数',()=>{
  it.each([
    {both:true, activeFirst:true, running:2},
    {both:false,activeFirst:true, running:1},
    {both:false,activeFirst:false,running:1},
  ])('主号的两把密钥只计一次（都忙=$both，工作密钥在前=$activeFirst），在跑 $running 条',async scenario=>{
    const dock=await mountDock(container,sharedView(scenario))
    await click(dock.trigger())
    const row=dock.panel()!.querySelector('[data-sfl-account="g1"]')!
    expectAccountActivity(row,scenario.running,4,'在跑')
    const text=visibleText(row).replace(/\s+/g,'')
    expect(text).toContain('主号')
    expect(text).not.toMatch(/4\/\d|\/8/)
    expect(text.match(/在跑/g)).toHaveLength(1)
  })
})
