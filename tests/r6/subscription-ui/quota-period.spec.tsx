// @vitest-environment jsdom
/** 0.3.14 · 管理页账号行写出最紧要读数的周期和剩余；不把「平时怎么分」的月度分配表当读数。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {
  T0,cleanups,click,goUsed as go,iso,makeView,mountDock,ollamaLeft as ol,planWithOfficial,setViewport,statusesOf,view3,
} from './fixture.tsx'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1024,800)
  container=document.createElement('div');document.body.append(container)
})
afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren();vi.restoreAllMocks()})

async function openManage(d:Awaited<ReturnType<typeof mountDock>>):Promise<HTMLElement>{
  if(!d.panel())await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

/** 只读管理页账号行里的剩余格，不读月度分配表。 */
const rowRemain=(p:HTMLElement,group:string):HTMLElement=>{
  const cell=p.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"] .sfl-acct-line [data-sfl="account-remain"]`)
  if(!cell)throw new Error('missing account row '+group)
  return cell
}
const compact=(s:string)=>s.replace(/\s+/g,'')
const expectRemain=(p:HTMLElement,group:string,period:string,percent:number)=>{
  const raw=rowRemain(p,group).textContent!.trim()
  expect(compact(raw),`${group}: ${raw}`).toMatch(new RegExp(`^${compact(period)}(?:余|剩余)${percent}%$`))
}

describe('管理页 · 账号行最紧读数的周期',()=>{
  it('多个 Go 号各写各的最紧窗口，Ollama 写套餐，互不混用',async()=>{
    const d=await mountDock(container,view3({
      a:go(24,10,10), // 余 76 / 90 / 90%
      b:go(10,20,10), // 余 90 / 80 / 90%
      c:go(1,3,4),    // 余 99 / 97 / 96%
      o1:ol(17.5,20), // 87.5%，向下取整 87%
      o2:ol(12.5,20), // 62%
    }))
    const p=await openManage(d)
    expectRemain(p,'go-a','5 小时',76)
    expectRemain(p,'go-b','本周',80)
    expectRemain(p,'go-c','本月',96)
    expectRemain(p,'ol-1','套餐',87)
    expectRemain(p,'ol-2','套餐',62)
  })

  it('单一账号且宿主没给 accounts 时，沿用整条线路里最紧的读数',async()=>{
    const v=makeView()
    expect(v.accounts).toBeUndefined()
    const p=await openManage(await mountDock(container,v))
    expectRemain(p,'go-main','本周',70) // 余 85 / 70 / 80%
    expectRemain(p,'ollama-main','套餐',92) // 18.5 / 20 = 92.5%，只向下取整
  })

  it('未知读数只写 —，未识别窗口名不编造周期',async()=>{
    const odd:LiveMeter={eligible:true,checkedAt:T0-5_000,windows:[
      {key:'daily',percent:24,resetsAt:iso(T0+3_600_000),status:'ok'},
    ]}
    const unknown:LiveMeter={eligible:false,checkedAt:T0-5_000,reason:'无法确认套餐内额度'}
    const v=view3({a:odd,b:go(10,20,10),c:go(10,10,4),o1:ol(17.5,20),o2:unknown})
    const p=await openManage(await mountDock(container,v))
    expect(rowRemain(p,'go-a').textContent!.trim()).toMatch(/^剩余\s*76\s*%$/)
    expect(rowRemain(p,'go-a').textContent).not.toMatch(/5\s*小时|本周|本月|套餐/)
    const cell=rowRemain(p,'ol-2')
    expect(cell.textContent!.trim()).toBe('—')
    expect(cell.textContent).not.toMatch(/[%0-9]|小时|本周|本月|套餐/)
    expect(cell.getAttribute('data-tone')).toBe('mute')
  })

  it('官方余额仍显示金额，不改写成周期百分比',async()=>{
    const p0=planWithOfficial(true)
    const v=makeView({
      endpointPlan:p0,
      endpoints:statusesOf(p0,{'deepseek-api-1':{state:'ready',checkState:'ok',inFlight:0,groupInFlight:0}}),
      meters:{
        go:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:24,resetsAt:iso(T0+3_600_000),status:'ok'}]},
        ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:17.5,allowanceUsd:20},
        'deepseek-api':{eligible:true,checkedAt:T0-5_000,balanceCny:86.2},
      },
    })
    const p=await openManage(await mountDock(container,v))
    const cell=rowRemain(p,'deepseek-api-main')
    expect(cell.textContent!.trim()).toBe('¥86.20')
    expect(cell.textContent).not.toMatch(/[%]|小时|本周|本月|套餐/)
  })
})
