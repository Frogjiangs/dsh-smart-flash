// @vitest-environment jsdom
/** C08 0.2.17 · a provider that DSH does not have yet is "未接入", said quietly and once: no red chip, no empty
 * "剩余 —" row, no warning dot on the entry, and one way forward (管理线路和账号). A route that is set up but
 * cannot be used keeps its reason and the single word 不可用 (auto included). */
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {notSetUp,type LiveViewExt} from '../../../subscription/client-live.tsx'
import type {LiveRoute} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,iso,makeView,mountDock,setViewport,visibleText} from './fixture.tsx'
import {capacityOf,diagnoseRouteMeter,pickStatus,statusLine} from './served.ts'

const MISSING='DSH 中没有这个供应商'
const missing=()=>({eligible:false,checkedAt:undefined,lastAttemptAt:T0-4_000,reason:MISSING} as unknown as LiveMeter)
const both=(v:LiveViewExt)=>({go:diagnoseRouteMeter(v,'go',T0),ollama:diagnoseRouteMeter(v,'ollama',T0)}) as Record<LiveRoute,ReturnType<typeof diagnoseRouteMeter>>
const lineBase={error:'',viewAt:T0,refreshing:false,failure:null,switching:false}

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
  vi.restoreAllMocks()
})

describe('未接入 · pure words',()=>{
  it('names a provider DSH does not have as 未接入, for the route, for auto and in the status line',()=>{
    const v=makeView({meters:{go:missing(),ollama:missing()}})
    const d=both(v)
    expect(notSetUp(d.go)).toBe(true)
    expect(d.go.tag).toBe('未接入')
    expect(pickStatus('go',d)).toEqual({tag:'未接入',tone:'mute'})
    expect(pickStatus('auto',d)).toEqual({tag:'未接入',tone:'mute'})
    expect(statusLine({...lineBase,view:v,diags:d})).toEqual({text:'还没加订阅账号',tone:'mute'})
  })

  it('keeps one ready route usable and does not call the whole panel 未接入',()=>{
    const v=makeView({meters:{go:missing(),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:10,allowanceUsd:20}}})
    const d=both(v)
    expect(pickStatus('auto',d).tag).toBe('1 条线路可用')
    expect(pickStatus('go',d).tag).toBe('未接入')
    expect(statusLine({...lineBase,view:v,diags:d}).text).not.toContain('未接入')
  })

  it('says 不可用 for auto as for a route when both are set up but blocked',()=>{
    const v=makeView({meters:{
      go:{eligible:false,checkedAt:T0-5_000,reason:'订阅额度不足',windows:[{key:'rolling',percent:100,resetsAt:iso(T0+3_600_000),status:'ok'}]},
      ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
    }})
    expect(pickStatus('auto',both(v)).tag).toBe('额度用完')
  })
})

describe('唯一的账号只是关着',()=>{
  // Go 有一个账号，用户把它关了；Ollama 从来没加过。
  const off=()=>{
    const plan=makeView().endpointPlan
    return makeView({endpointPlan:{...plan,endpoints:plan.endpoints.map(e=>e.route==='go'?{...e,enabled:false}:e)},meters:{ollama:missing()}})
  }
  it('说关着，不说没加过；下一步是把它打开',async()=>{
    const v=off(),d=both(v)
    expect([d.go.state,notSetUp(d.ollama)]).toEqual(['disabled',true])
    expect(pickStatus('auto',d)).toEqual({tag:'全部已停用',tone:'mute'})
    expect(statusLine({...lineBase,view:v,diags:d})).toEqual({text:'没有开着的订阅账号',tone:'mute'})
    const dock=await mountDock(container,v)
    expect(dock.trigger().textContent).not.toContain('未接入')
    await click(dock.trigger())
    const p=dock.panel()!,issue=p.querySelector('[data-sfl="actionable-issue"]')!
    expect(visibleText(issue)).toContain('订阅账号都已停用')
    expect(issue.querySelector('[data-sfl="issue-endpoints"]')?.textContent).toBe('管理线路和账号')
    expect(p.querySelector('[data-sfl="setup-empty"]')).toBeNull()
    expect(visibleText(p)).not.toContain('还没加订阅账号')
  })
})

describe('未接入 · panel',()=>{
  it('shows one quiet empty state with one action instead of red cards and empty meters',async()=>{
    const d=await mountDock(container,makeView({meters:{go:missing(),ollama:missing()}}))
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
    await click(d.trigger())
    const p=d.panel()!
    const go=p.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
    expect(go.getAttribute('aria-label')).toBe('OpenCode Go：未接入')
    expect(go.querySelector('[data-sfl="meters"]')).toBeNull()
    expect(p.querySelector('.sfl-tag[data-tone="bad"]')).toBeNull()
    expect(p.querySelector('[data-sfl="actionable-issue"]')).toBeNull()
    expect(visibleText(p).match(/还没加订阅账号/g)).toHaveLength(1)
    expect(visibleText(p)).not.toMatch(/暂不可用|暂无可信读数|剩余—/)
    const add=p.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    expect(add.textContent).toBe('加账号')
    expect(p.querySelector('[data-sfl="endpoints"]')).not.toBeNull()
    expect(p.querySelectorAll('[data-sfl-line]')).toHaveLength(0)
    await click(add)
    expect(p.querySelector('[data-sfl="setup-fallback"]')?.textContent).toContain('设置 → 模型')
  })

  it('does not print "nothing is running"; an empty snapshot only describes available records',async()=>{
    const d=await mountDock(container,makeView({meters:{go:missing(),ollama:missing()}}))
    await click(d.trigger())
    const facts=d.panel()!.querySelector('.sfl-facts')!
    expect(visibleText(facts)).toBe('还没有请求记录')
    expect(facts.querySelector('[data-sfl="in-flight"]')?.textContent).toBe('现在没有进行中的消息')
  })
})
