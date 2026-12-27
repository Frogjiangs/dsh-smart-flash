// @vitest-environment jsdom
/** 0.4.36 · 第一次用：选模型只点一下；同一种毛病，面板上只有一处讲怎么改。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {LIVE_MODEL,LIVE_PROVIDER} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,defaultPlan,goUsed,makeView,mountDock,setViewport,statusesOf,tick,visibleText} from './fixture.tsx'

const MISSING={eligible:false,lastAttemptAt:T0-4000,reason:'DSH 中没有这个供应商'}
const BAD_KEY='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'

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

function directory(answer:()=>unknown,row:object={id:LIVE_MODEL,name:'Flash 1214',reasoning:{efforts:['high','max'],defaultEffort:'max'}}) {
  const listeners=new Set<()=>void>()
  let snapshot={status:'ready',pending:null,current:{provider:'deepseek',model:'deepseek-chat'},
    groups:[{id:LIVE_PROVIDER,name:'智能订阅',models:[row]},{id:'deepseek',name:'DeepSeek',models:[{id:'deepseek-chat',name:'Chat'}]}]}
  const select=vi.fn(async(to:{provider:string;model:string})=>{
    const result=answer() as {ok:boolean}
    if(result.ok){snapshot={...snapshot,current:{provider:to.provider,model:to.model}};for(const l of listeners)l()}
    return result
  })
  return {select,dir:{load:async()=>undefined,select,
    store:{getSnapshot:()=>snapshot as never,subscribe:(l:()=>void)=>{listeners.add(l);return ()=>{listeners.delete(l)}}},
  } as unknown as ModelDirectory}
}
const useButton=(p:HTMLElement)=>p.querySelector<HTMLButtonElement>('[data-sfl="use-model"]')

describe('选模型',()=>{
  it.each([
    ['还没接入',()=>makeView({meters:{go:MISSING,ollama:MISSING}})],
    ['已接入',()=>makeView()],
  ] as const)('%s：点「选用」等于在模型菜单里点这个模型，默认思考强度一起带上，选好后提示消失',async(_name,view)=>{
    const {dir,select}=directory(()=>({ok:true,value:undefined}))
    const d=await mountDock(container,view(),{directory:dir})
    await click(d.trigger())
    expect(select).not.toHaveBeenCalled()
    await click(useButton(d.panel()!)!)
    await act(async()=>{await tick()})
    expect(select.mock.calls).toEqual([[{provider:LIVE_PROVIDER,model:LIVE_MODEL,reasoningEffort:'max'}]])
    expect(useButton(d.panel()!)).toBeNull()
    expect(d.sent.filter(c=>c.kind!=='read'&&c.kind!=='refresh')).toEqual([])
  })

  it.each([
    ['DSH 拒绝',()=>({ok:false,error:{code:'x',message:'y'}})],
    ['DSH 出错',()=>{throw Error('gone')}],
  ] as const)('%s：说没选上，告诉他自己去哪选',async(_name,answer)=>{
    const {dir}=directory(answer)
    const d=await mountDock(container,makeView(),{directory:dir})
    await click(d.trigger())
    await click(useButton(d.panel()!)!)
    await act(async()=>{await tick()})
    expect(visibleText(d.panel()!.querySelector('[data-sfl="use-model-failed"]')!)).toBe('没选上，请到输入栏右下角的模型菜单选。')
    expect(useButton(d.panel()!)).not.toBeNull()
  })

  it('已经选着这个模型：不出现「选用」',async()=>{
    const d=await mountDock(container,makeView())
    await click(d.trigger())
    expect(useButton(d.panel()!)).toBeNull()
  })
})

describe('Key 失效只讲一次',()=>{
  const plan=defaultPlan()
  const refused={route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'refused',refusal:'auth',at:T0-3000} as const
  const broken=(over:Partial<LiveViewExt>={}):LiveViewExt=>makeView({
    endpointPlan:plan,endpoints:statusesOf(plan,{'go-1':{state:'cooldown',checkState:'fail',reason:BAD_KEY}}),
    meters:{go:goUsed(18,12,8),ollama:MISSING},receipts:[refused],...over,
  })
  const open=async(view:LiveViewExt)=>{const d=await mountDock(container,view);await click(d.trigger());return d.panel()!}
  // What is on screen: a folded <details> shows its title only.
  const guides=(p:HTMLElement)=>{
    const shown=p.cloneNode(true) as HTMLElement
    for(const el of shown.querySelectorAll('details:not([open])>:not(summary)'))el.remove()
    return visibleText(shown).match(/设置\s*→\s*模型/g)??[]
  }

  it('红框讲清楚，顶上那行和「上次回答」不再重复，线路上只留短标记',async()=>{
    const p=await open(broken())
    expect(visibleText(p.querySelector('[data-sfl="actionable-issue"]')!)).toContain(BAD_KEY)
    expect(guides(p),visibleText(p)).toHaveLength(1)
    expect(visibleText(p.querySelector('[data-sfl="status"]')!)).not.toMatch(/密钥|Key/)
    expect(p.querySelector('.sfl-fact-hint')).toBeNull()
    expect(p.querySelector('[data-sfl="last-used"]')!.textContent).toContain('被拒绝')
    expect(p.querySelector('[data-sfl-route="go"]')!.getAttribute('aria-label')).toContain('密钥无效')
    expect(p.querySelector('[data-sfl-line="go"] [data-sfl="account-word"]')!.textContent).toBe('密钥无效')
  })

  it('另一家还能用时没有红框：顶上那行照旧报出来，「上次回答」照旧讲怎么改',async()=>{
    const p=await open(broken({meters:{go:goUsed(18,12,8),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:18.5,allowanceUsd:20}}}))
    const box=p.querySelector('[data-sfl="actionable-issue"]')
    expect(box).toBeNull()
    expect(visibleText(p.querySelector('[data-sfl="status"]')!)).toContain('Go 密钥无效')
    expect(guides(p).length).toBeGreaterThanOrEqual(1)
  })

  it('Key 已改好、线路恢复：红框没了，那次被拒绝的原因仍查得到',async()=>{
    const p=await open(broken({endpoints:statusesOf(plan)}))
    expect(p.querySelector('[data-sfl="actionable-issue"]')).toBeNull()
    expect(guides(p)).toHaveLength(1)
    expect(p.querySelector('[data-sfl="last-used"]')!.textContent).toContain('被拒绝')
  })
})
