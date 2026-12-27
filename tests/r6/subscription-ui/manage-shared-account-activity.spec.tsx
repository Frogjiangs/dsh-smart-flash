// @vitest-environment jsdom
/** 0.4.15 · 同一订阅账号下两把 Key 共用额度时，管理页账号行按账号汇总在跑，Key 行保留各自状态。
 * 只挂 jsdom 管理页，全部数据来自内存夹具，不触碰 Host、网络、账号或会话。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {
  T0,acct,cleanups,click,goUsed,makeView,mountDock,ollamaLeft,setViewport,statusesOf,visibleText,
} from './fixture.tsx'

const BAD_KEY='Key 无效（401）'
const compact=(s:string)=>s.replace(/\s+/g,'')

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,800)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function openManage(d:Awaited<ReturnType<typeof mountDock>>):Promise<HTMLElement>{
  if(!d.panel())await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

const lineOf=(p:HTMLElement,group:string):HTMLElement=>{
  const el=p.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"] .sfl-acct-line`)
  if(!el)throw new Error('missing account line '+group)
  return el
}
const statusOf=(el:HTMLElement):string=>(el.querySelector('[data-sfl="endpoint-status"]')?.textContent??'').trim()
const keyStatus=(el:HTMLElement):string=>compact(statusOf(el))

/** 点开账号展开区，确认 DOM 真展开后再查各 Key 行。 */
async function openKeys(p:HTMLElement,group:string):Promise<HTMLElement>{
  const toggle=lineOf(p,group).querySelector<HTMLButtonElement>('[data-sfl="account-open"]')
  if(!toggle)throw new Error('missing account toggle '+group)
  if(toggle.getAttribute('aria-expanded')!=='true')await click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  const edit=p.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"] .sfl-acct-edit`)
  if(!edit)throw new Error('missing account edit '+group)
  expect(edit.hidden).toBe(false)
  return edit
}
const keyRow=(edit:HTMLElement,id:string):HTMLElement=>{
  const el=edit.querySelector<HTMLElement>(`[data-sfl-endpoint="${id}"]`)
  if(!el)throw new Error('missing key row '+id)
  return el
}

/** g1 一个账号两把 Key，各自上限 2，本地合计上限 4；实时组与账号行都只带一份 groupInFlight。 */
function sharedPlan(activeFirst:boolean):EndpointPlan {
  const idle={id:'g1-1',label:'主密钥',route:'go' as const,group:'g1',limit:2,enabled:true,providerRef:'opencode-go'}
  const busy={...idle,id:'g1-2',label:'工作密钥',providerRef:'opencode-go-2'}
  return {
    revision:7,
    groups:[
      {id:'g1',route:'go',label:'主号',limit:4},
      {id:'o1',route:'ollama',label:'Ollama 1',limit:3},
    ],
    endpoints:[
      ...(activeFirst?[busy,idle]:[idle,busy]),
      {id:'o1-1',label:'Ollama 1',route:'ollama',group:'o1',limit:3,enabled:true,providerRef:'ollama-cloud'},
    ],
  }
}

function sharedView(opts:{activeFirst:boolean;both?:boolean;fail?:boolean}){
  const plan=sharedPlan(opts.activeFirst)
  const both=opts.both===true
  const g1InFlight=both?2:1
  const endpoints=statusesOf(plan,opts.fail?{
    // 忙键在前、故障键在后：活动不能把故障盖掉。
    'g1-1':{inFlight:0,groupInFlight:1,groupLimit:4,state:'cooldown',checkState:'fail',reason:BAD_KEY},
    'g1-2':{inFlight:1,groupInFlight:1,groupLimit:4,checkState:'ok'},
  }:both?{
    'g1-1':{inFlight:1,groupInFlight:2,groupLimit:4,checkState:'ok'},
    'g1-2':{inFlight:1,groupInFlight:2,groupLimit:4,checkState:'ok'},
  }:{
    'g1-1':{inFlight:0,groupInFlight:1,groupLimit:4,checkState:'ok'},
    'g1-2':{inFlight:1,groupInFlight:1,groupLimit:4,checkState:'ok'},
  })
  return makeView({
    endpointPlan:plan,
    endpoints,
    groups:plan.groups.map(g=>({...g,limit:g.id==='g1'?4:g.limit,inFlight:g.id==='g1'?g1InFlight:0,limitSource:'default' as const,limitMode:'auto' as const})),
    accounts:[
      acct('go','g1','主号',goUsed(19,24,4),{limit:4,inFlight:g1InFlight}),
      acct('ollama','o1','Ollama 1',ollamaLeft(36.2,50),{limit:3,inFlight:0}),
    ],
  })
}

describe('管理页 · 共享账号的活动汇总与顺序',()=>{
  it.each([false,true])('仅一把 Key 在跑，交换闲忙顺序（忙键在前=%s）：账号行在跑 1/4，Key 行仍各自显示可用或在跑 1/2',async activeFirst=>{
    const panel=await openManage(await mountDock(container,sharedView({activeFirst})))
    expect(compact(statusOf(lineOf(panel,'g1')))).toBe('在跑1/4')
    const edit=await openKeys(panel,'g1')
    expect(keyStatus(keyRow(edit,'g1-1'))).toBe('可用')
    expect(keyStatus(keyRow(edit,'g1-2'))).toBe('在跑1/2')
  })

  it('两把 Key 均在跑：账号行显示在跑 2/4，不把成员上重复的组计数累加成 4/4',async()=>{
    const panel=await openManage(await mountDock(container,sharedView({activeFirst:true,both:true})))
    const account=lineOf(panel,'g1')
    expect(compact(statusOf(account))).toBe('在跑2/4')
    expect(compact(visibleText(account))).not.toMatch(/4\/4/)
    const edit=await openKeys(panel,'g1')
    expect(keyStatus(keyRow(edit,'g1-1'))).toBe('在跑1/2')
    expect(keyStatus(keyRow(edit,'g1-2'))).toBe('在跑1/2')
  })

  it('一把 Key 密钥失效、另一把在跑：账号行说在跑，同时说有 1 个密钥失效；健康 Key 仍在跑 1/2',async()=>{
    const panel=await openManage(await mountDock(container,sharedView({activeFirst:true,fail:true})))
    const account=lineOf(panel,'g1')
    expect(visibleText(account)).toContain('1 个密钥无效')
    expect(compact(statusOf(account))).toBe('在跑1/4')
    const edit=await openKeys(panel,'g1')
    const failed=keyRow(edit,'g1-1')
    expect(visibleText(failed)).toMatch(/已删除|密钥无效/)
    expect(keyStatus(failed)).not.toMatch(/在跑|可用/)
    expect(keyStatus(keyRow(edit,'g1-2'))).toBe('在跑1/2')
  })
})
