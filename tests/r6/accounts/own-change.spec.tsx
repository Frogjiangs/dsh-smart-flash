// @vitest-environment jsdom
/** 管理页：官方余额连着拨两下，停在最后一下；没起过名的账号离开自己那一家时，写清是哪一家。
 * 从前还考“其他窗口改过设置”说得对不对：改完就存以后没有这句话了（两个窗口的题在 two-windows.spec.tsx 和 endpoint-ui/save-at-once.spec.tsx）。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {T0,acct,cleanups,click,deferred,goUsed,makeView,mountDock,ollamaLeft,planWithOfficial,setOfficialIn,setViewport,statusesOf,tick,visibleText} from '../subscription-ui/fixture.tsx'

const el=<T extends HTMLElement=HTMLElement>(sel:string)=>document.querySelector<T>(sel)!
const official=()=>el('[data-sfl-parent="deepseek-api"] button[role="switch"]')

let container:HTMLDivElement,sessions=0
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1282,822)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const withPlan=(view:LiveViewExt,plan:EndpointPlan):LiveViewExt=>({...view,endpointPlan:plan,endpoints:statusesOf(plan),
  groups:plan.groups.filter(g=>g.route!=='official').map(g=>({id:g.id,route:g.route,label:g.label,limit:g.limit,limitSource:'default' as const,limitMode:'auto' as const,inFlight:0}))})
/** What the Host stores for each command; every plan it stores is one revision further (endpoint-store.ts save). */
function store(cmd:LiveCommand,view:LiveViewExt):LiveViewExt {
  const plan=view.endpointPlan,revision=plan.revision+1
  if(cmd.kind==='setOfficial')return withPlan(view,setOfficialIn(plan,cmd.on,cmd.id))
  if(cmd.kind==='setLimitMode'&&cmd.limit!==undefined)return withPlan(view,{...plan,revision,
    groups:plan.groups.map(g=>g.id===cmd.groupId?{...g,limit:cmd.limit!}:g),
    endpoints:plan.endpoints.map(e=>e.group===cmd.groupId?{...e,limit:cmd.limit!}:e)})
  return view
}
/** `before`: runs in the Host just before it takes a command. */
async function manage(before?:(cmd:LiveCommand)=>unknown) {
  const d=await mountDock(container,withPlan(makeView(),planWithOfficial(false)),{id:'own-'+ ++sessions,
    handler:async(cmd,cur)=>{if(cmd.kind==='read')return cur;await before?.(cmd);return store(cmd,d.current())}})
  await click(d.trigger())
  await click(el('[data-sfl="endpoints"]'))
  return d
}
async function fixLimit(group:string,n:string) {
  const box=el(`[data-sfl-group-edit="${group}"] [data-sfl-group-limit="${group}"]`),input=box.querySelector<HTMLInputElement>('input')!
  act(()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,n)
    input.dispatchEvent(new Event('input',{bubbles:true}))
  })
  await click(box.querySelector<HTMLElement>('[data-sfl="mode-fixed"]')!)
}

describe('自己改的，当场就是新的样子',()=>{
  it('「官方余额」上一下还没回来又拨一下：两下都发，停在最后一下',async()=>{
    const first=deferred<void>()
    let n=0
    const d=await manage(()=>n++?undefined:first.promise)
    await click(official());await click(official())
    first.resolve()
    await act(async()=>{await tick();await tick()})
    expect(d.sent.filter(c=>c.kind==='setOfficial').map(c=>c.on)).toEqual([true,false])
    expect(d.current().endpointPlan.revision).toBe(4)
    expect(official().getAttribute('aria-checked')).toBe('false')
  })

  it('改一个账号同时几条：存住，说已固定',async()=>{
    const d=await manage()
    await fixLimit('go-main','3')
    expect(d.current().endpointPlan.groups[0]!.limit).toBe(3)
    // 0.6.0：上限在账号卡里，统一走 setLimitMode；存住后就在这一格旁边说「已保存」。
    expect(d.sent.filter(c=>c.kind==='setLimitMode')).toEqual([{kind:'setLimitMode',groupId:'go-main',mode:'fixed',limit:3}])
    const box=el('[data-sfl-group-edit="go-main"] [data-sfl-group-limit="go-main"]')
    expect(box.querySelector('[data-sfl="saved"]')?.textContent).toBe('已保存')
    expect(box.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!.value).toBe('3')
  })
})

describe('没起过名的账号，写清是哪一家',()=>{
  const accounts=(...names:[string,string,string])=>[acct('go','go-main',names[0],goUsed(10,10,20)),acct('go','go-2',names[1],goUsed(0,0,0)),
    acct('ollama','ollama-main',names[2],ollamaLeft(18,20))]
  const shareNames=()=>[...document.querySelectorAll('.sfl-share-name')].map(e=>e.textContent)
  async function open(view:LiveViewExt) {
    const d=await mountDock(container,view,{id:'own-'+ ++sessions})
    await click(d.trigger())
    return d
  }

  it.each(['默认账号','默认额度组'])('「平时怎么分」三种分法都是：%s 写成那一家，起过名的不加东西',async unnamed=>{
    for(const mode of ['balance','ratio','order'] as const){
      await open(makeView({accounts:accounts(unnamed,'OpenCode Go 2',unnamed),sharePolicy:{mode,weights:{},order:[],counts:{}}}))
      await click(el('[data-sfl="endpoints"]'))
      expect(shareNames(),mode).toEqual(['OpenCode Go','OpenCode Go 2','Ollama Cloud'])
      for(const b of document.querySelectorAll('[data-sfl="share-policy"] [aria-label]'))expect(b.getAttribute('aria-label')).not.toContain('默认')
      cleanups.pop()!()
    }
  })

  it('两家的账号起了同一个名，前面带上是哪一家；不重名的照原样',async()=>{
    await open(makeView({accounts:accounts('主号','备用','主号'),sharePolicy:{mode:'balance',weights:{},order:[],counts:{}}}))
    await click(el('[data-sfl="endpoints"]'))
    expect(shareNames()).toEqual(['OpenCode Go 主号','备用','Ollama Cloud 主号'])
  })

  it('小条和面板最上面那行，密钥坏了的是哪一家也看得出',async()=>{
    const view=makeView({accounts:accounts('默认账号','OpenCode Go 2','默认账号')})
    const p=view.endpointPlan,plan={...p,groups:[...p.groups,{id:'go-2',route:'go',label:'OpenCode Go 2',limit:2}],
      endpoints:[...p.endpoints,{id:'go-2-1',label:'OpenCode Go 2',route:'go',group:'go-2',limit:2,enabled:true,providerRef:'opencode-go-2'}]}
    const d=await open({...view,endpointPlan:plan,endpoints:statusesOf(plan,{'go-1':{state:'unavailable',reason:'401 INVALID_CREDENTIAL'}})})
    expect(visibleText(d.trigger())).toContain('Go 密钥无效')
    expect(visibleText(el('[data-sfl="status"]'))).toContain('OpenCode Go 密钥无效')
    expect(visibleText(d.trigger())+visibleText(el('[data-sfl="status"]'))).not.toContain('默认账号')
  })
})
