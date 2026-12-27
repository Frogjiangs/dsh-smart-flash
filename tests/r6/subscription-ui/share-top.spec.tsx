// @vitest-environment jsdom
/** 0.3.2 卡 F · 「平时怎么分」：
 * - 「按顺序」每行多一个「置顶」按钮，一下把账号挪到第一；
 * - 第一个账号的「置顶」不可点（aria-disabled，不是原生 disabled），busy 时也点不动；
 * - 账号清单带 data-sfl-mode，给 CSS 在「按本月余额平分」时排成一行两个用。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import type {LiveAccountMeter,LiveCommand,LiveMeter,LiveSharePolicy,ShareMode} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,deferred,iso,makeView,mountDock,setViewport,statusesOf} from './fixture.tsx'

function threeSubPlan():EndpointPlan {
  return {
    revision:3,
    groups:[
      {id:'go-main',route:'go',label:'Go 主号',limit:2},
      {id:'go-sub',route:'go',label:'Go 备用号',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama Cloud',limit:3},
    ],
    endpoints:[
      {id:'go-1',label:'Go 主号',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'go-2',label:'Go 备用号',route:'go',group:'go-sub',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'ollama-1',label:'Ollama Cloud',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
    ],
  }
}

const goMeter=(rolling:number,monthly:number):LiveMeter=>({
  eligible:true,checkedAt:T0-5_000,
  windows:[
    {key:'rolling',percent:rolling,resetsAt:iso(T0+3*3_600_000),status:'ok'},
    {key:'weekly',percent:10,resetsAt:iso(T0+5*86_400_000),status:'ok'},
    {key:'monthly',percent:monthly,resetsAt:iso(T0+15*86_400_000),status:'ok'},
  ],
})

const ollamaMeter=(includedUsd:number,allowanceUsd=60):LiveMeter=>({
  eligible:true,checkedAt:T0-5_000,includedUsd,allowanceUsd,
})

const ORDER:readonly string[]=['go-main','go-sub','ollama-main']

function shareView(policy:Partial<LiveSharePolicy>={}):LiveViewExt {
  const endpointPlan=threeSubPlan()
  const accounts:LiveAccountMeter[]=[
    {route:'go',group:'go-main',label:'Go 主号',meter:goMeter(12,4),limit:2,limitSource:'default',inFlight:0,usable:true},
    {route:'go',group:'go-sub',label:'Go 备用号',meter:goMeter(8,4),limit:2,limitSource:'default',inFlight:0,usable:true},
    {route:'ollama',group:'ollama-main',label:'Ollama Cloud',meter:ollamaMeter(52.5,60),limit:3,limitSource:'official',inFlight:0,usable:true},
  ]
  return makeView({
    endpointPlan,
    endpoints:statusesOf(endpointPlan),
    channels:[
      {id:'go',name:'OpenCode Go',shortName:'Go',billing:'subscription',quota:'opencode-go',enabled:true,autoEnrolled:true,limit:4,limitSource:'default'},
      {id:'ollama',name:'Ollama Cloud',shortName:'Ollama',billing:'subscription',quota:'ollama',enabled:true,autoEnrolled:true,limit:3,limitSource:'official'},
    ],
    meters:{go:accounts[1]!.meter!,ollama:accounts[2]!.meter!},
    accounts,
    sharePolicy:{mode:'order',weights:{},order:[...ORDER],counts:{},...policy},
  })
}

async function openManage(d:Awaited<ReturnType<typeof mountDock>>) {
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

function applyPolicy(cur:LiveViewExt,cmd:LiveCommand):LiveViewExt {
  if(cmd.kind!=='setSharePolicy')return cur
  const next:LiveSharePolicy={
    mode:cmd.policy.mode,
    weights:cmd.policy.weights??cur.sharePolicy?.weights??{},
    order:cmd.policy.order??cur.sharePolicy?.order??[],
    counts:cur.sharePolicy?.counts??{},
  }
  return {...cur,sharePolicy:next}
}

function orderRows(p:HTMLElement):HTMLElement[] {
  const sec=p.querySelector<HTMLElement>('[data-sfl="share-policy"]')!
  return [...sec.querySelectorAll<HTMLElement>('[data-sfl-share-order-row]')]
}

function topBtn(row:HTMLElement):HTMLButtonElement {
  return row.querySelector<HTMLButtonElement>('[data-sfl="share-move-top"]')!
}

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

describe('0.3.2 · 卡 F 「平时怎么分」置顶与 data-sfl-mode',()=>{
  it('第 3 个号点「置顶」：onChange 收到把原第 3 个挪到最前的顺序，只调一次',async()=>{
    const cmds:LiveCommand[]=[]
    const d=await mountDock(container,shareView(),{
      handler:(cmd,cur)=>{cmds.push(cmd);return applyPolicy(cur,cmd)},
    })
    const p=await openManage(d)
    expect(orderRows(p).map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['go-main','go-sub','ollama-main'])

    const third=topBtn(orderRows(p)[2]!)
    expect(third.getAttribute('aria-label')).toBe('把 Ollama Cloud 置顶')
    expect(third.getAttribute('title')).toBeNull()
    expect(third.textContent).toBe('置顶')
    await click(third)

    const sentShare=cmds.filter(c=>c.kind==='setSharePolicy')
    expect(sentShare).toHaveLength(1)
    expect(sentShare[0]).toMatchObject({kind:'setSharePolicy',policy:{mode:'order',order:['ollama-main','go-main','go-sub']}})
    expect(orderRows(p).map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['ollama-main','go-main','go-sub'])
  })

  it('第 1 个号的「置顶」是 aria-disabled，点了不调 onChange',async()=>{
    const cmds:LiveCommand[]=[]
    const d=await mountDock(container,shareView(),{
      handler:(cmd,cur)=>{cmds.push(cmd);return applyPolicy(cur,cmd)},
    })
    const p=await openManage(d)
    const first=topBtn(orderRows(p)[0]!)
    const second=topBtn(orderRows(p)[1]!)
    expect(first.getAttribute('aria-disabled')).toBe('true')
    expect(first.disabled).toBe(false)
    expect(second.getAttribute('aria-disabled')).toBeNull()

    await click(first)
    expect(cmds.filter(c=>c.kind==='setSharePolicy')).toHaveLength(0)
    expect(orderRows(p).map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['go-main','go-sub','ollama-main'])
  })

  it('busy 时点「置顶」不调 onChange',async()=>{
    const gate=deferred<LiveViewExt>()
    const cmds:LiveCommand[]=[]
    const d=await mountDock(container,shareView(),{
      handler:(cmd,cur)=>{
        cmds.push(cmd)
        if(cmd.kind==='setSharePolicy')return gate.promise
        return cur
      },
    })
    const p=await openManage(d)

    // 第一次置顶发出请求，宿主没回来之前页面处于 busy。
    await click(topBtn(orderRows(p)[2]!))
    expect(cmds.filter(c=>c.kind==='setSharePolicy')).toHaveLength(1)
    expect(orderRows(p).map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['ollama-main','go-main','go-sub'])

    // busy 时最后一行（不是第一个）的「置顶」也点不动。
    const last=topBtn(orderRows(p)[2]!)
    expect(last.getAttribute('aria-disabled')).toBe('true')
    await click(last)
    expect(cmds.filter(c=>c.kind==='setSharePolicy')).toHaveLength(1)
    expect(orderRows(p).map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['ollama-main','go-main','go-sub'])
  })

  it('三种模式下 [data-sfl="share-accounts"] 的 data-sfl-mode 分别是 balance、ratio、order',async()=>{
    for(const mode of ['balance','ratio','order'] as ShareMode[]){
      const d=await mountDock(container,shareView({mode}),{handler:(cmd,cur)=>applyPolicy(cur,cmd)})
      const p=await openManage(d)
      const list=p.querySelector<HTMLElement>('[data-sfl="share-accounts"]')!
      expect(list).not.toBeNull()
      expect(list.getAttribute('data-sfl-mode')).toBe(mode)
      d.unmount()
    }
  })
})
