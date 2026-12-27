// @vitest-environment jsdom
/** 0.4.36 attack (accounts):「选用」、没有设置写入接口时的退路，以及换/删账号后对正在用的对话的影响入口。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {LIVE_MODEL,LIVE_PROVIDER} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,deferred,makeView,mountDock,poll,setViewport,tick,visibleText} from '../subscription-ui/fixture.tsx'

const MISSING={eligible:false,lastAttemptAt:T0-4000,reason:'DSH 中没有这个供应商'}

function directory(answer:()=>unknown,row:Record<string,unknown>={}) {
  const listeners=new Set<()=>void>()
  let snapshot={status:'ready',pending:null,current:{provider:'deepseek',model:'deepseek-chat'},
    groups:[{id:LIVE_PROVIDER,name:'智能订阅',models:[{id:LIVE_MODEL,name:'Flash 1214',...row}]},
      {id:'deepseek',name:'DeepSeek',models:[{id:'deepseek-chat',name:'Chat'}]}]}
  const select=vi.fn(async(to:{provider:string;model:string;reasoningEffort?:string})=>{
    const result=answer() as {ok:boolean}
    if(result.ok){snapshot={...snapshot,current:{provider:to.provider,model:to.model,...to.reasoningEffort?{reasoningEffort:to.reasoningEffort}:{}}};for(const l of listeners)l()}
    return result
  })
  return {select,dir:{load:async()=>undefined,select,
    store:{getSnapshot:()=>snapshot as never,subscribe:(l:()=>void)=>{listeners.add(l);return ()=>{listeners.delete(l)}}},
  } as unknown as ModelDirectory}
}
const useButton=(p:HTMLElement)=>p.querySelector<HTMLButtonElement>('[data-sfl="use-model"]')
const defaultHints=(p:HTMLElement)=>[...p.querySelectorAll('[data-sfl="default-model-hint"],[data-sfl="default-subscription"]')].map(n=>n.getAttribute('data-sfl'))

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div');document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0).reverse())fn()
  document.body.replaceChildren();vi.restoreAllMocks()
})

describe('选用',()=>{
  it.each([true,false])('首装选用后断线，恢复时先收到旧默认值，等下一次读取确认才提示（默认已保存 %s）',async saved=>{
    const menu=directory(()=>({ok:true}))
    const old=makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    const current=makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    const stalled=deferred<typeof old>(),recovery=deferred<typeof old>(),confirmation=deferred<typeof old>()
    const answers=[old,stalled.promise,recovery.promise,confirmation.promise]
    const d=await mountDock(container,old,{directory:menu.dir,handler:()=>answers.shift()??old})
    await click(d.trigger())
    const p=d.panel()!
    const hints=()=>defaultHints(p)
    await click(useButton(p)!)
    expect(d.trigger().dataset.sflSelected).toBe('true')
    expect(hints()).toEqual([])
    await poll(T0+1000)
    vi.mocked(Date.now).mockReturnValue(T0+4489)
    await act(async()=>{stalled.reject(new Error('offline'));await tick()})
    expect(visibleText(p.querySelector('[data-sfl="status"]')!)).toContain('连接中断')
    vi.mocked(Date.now).mockReturnValue(T0+4634)
    await act(async()=>{recovery.resolve(old);await tick()})
    expect(hints()).toEqual([])
    vi.mocked(Date.now).mockReturnValue(T0+4850)
    await act(async()=>{confirmation.resolve(saved?current:old);await tick()})
    expect(hints()).toEqual([saved?'default-subscription':'default-model-hint'])
    expect(d.sent.map(c=>c.kind)).toEqual(['read','read','read','read'])
    expect(menu.select).toHaveBeenCalledTimes(1)
  })

  it('用量刷新先返回时，旧读取不能让本次选择空等一个轮询周期',async()=>{
    const menu=directory(()=>({ok:true}))
    const old=makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    const current=makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    const read=deferred<typeof old>(),confirmation=deferred<typeof old>()
    const answers=[old,read.promise,old,confirmation.promise]
    const d=await mountDock(container,old,{directory:menu.dir,handler:()=>answers.shift()??old})
    await click(d.trigger())
    const p=d.panel()!
    await click(useButton(p)!)
    await poll(T0+4000)
    vi.mocked(Date.now).mockReturnValue(T0+4020)
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!)
    expect(defaultHints(p)).toEqual([])
    vi.mocked(Date.now).mockReturnValue(T0+4200)
    await act(async()=>{read.resolve(old);await tick()})
    expect(d.sent.map(c=>c.kind)).toEqual(['read','read','refresh','read'])
    expect(defaultHints(p)).toEqual([])
    vi.mocked(Date.now).mockReturnValue(T0+4300)
    await act(async()=>{confirmation.resolve(current);await tick()})
    expect(defaultHints(p)).toEqual(['default-subscription'])
  })

  it.each([
    {provider:'deepseek',model:'deepseek-chat',saved:true},
    {provider:LIVE_PROVIDER,model:'old-model',saved:false},
  ])('选用后刷新用量，刷新回执不能替代补读（旧默认 $model，已保存 $saved）',async({provider,model,saved})=>{
    const menu=directory(()=>({ok:true}))
    const old=makeView({defaultModel:{provider,model}})
    const current=makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    const first=deferred<typeof old>(),refresh=deferred<typeof old>(),confirmation=deferred<typeof old>()
    const answers=[old,first.promise,refresh.promise,confirmation.promise]
    const d=await mountDock(container,old,{directory:menu.dir,handler:()=>answers.shift()??old})
    await click(d.trigger())
    const p=d.panel()!
    await click(useButton(p)!)
    expect(defaultHints(p)).toEqual([])
    await poll(T0+4000)
    vi.mocked(Date.now).mockReturnValue(T0+4020)
    const button=p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!
    await click(button)
    vi.mocked(Date.now).mockReturnValue(T0+4050)
    await act(async()=>{first.resolve(old);await tick()})
    expect(defaultHints(p)).toEqual([])
    expect(d.sent.map(c=>c.kind)).toEqual(['read','read','refresh','read'])
    vi.mocked(Date.now).mockReturnValue(T0+4070)
    await act(async()=>{refresh.resolve(old);await tick()})
    expect(button.getAttribute('aria-busy')).toBeNull()
    expect(defaultHints(p)).toEqual([])
    vi.mocked(Date.now).mockReturnValue(T0+4200)
    await act(async()=>{confirmation.resolve(saved?current:old);await tick()})
    expect(defaultHints(p)).toEqual([saved?'default-subscription':'default-model-hint'])
    expect(d.sent.map(c=>c.kind)).toEqual(['read','read','refresh','read'])
    expect(menu.select).toHaveBeenCalledTimes(1)
  })

  it('等待补读时切走又重新选用，上次补读的成功回执不能确认这次选择',async()=>{
    const menu=directory(()=>({ok:true}))
    const old=makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}})
    const current=makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}})
    const previous=deferred<typeof old>()
    const answers=[old,old,previous.promise,old,old]
    const d=await mountDock(container,old,{directory:menu.dir,handler:()=>answers.shift()??old})
    await click(d.trigger())
    const p=d.panel()!
    await click(useButton(p)!)
    await poll(T0+4000)
    expect(d.sent).toHaveLength(3)
    vi.mocked(Date.now).mockReturnValue(T0+4050)
    await act(async()=>{await menu.select(old.defaultModel!)})
    vi.mocked(Date.now).mockReturnValue(T0+4100)
    await click(useButton(p)!)
    vi.mocked(Date.now).mockReturnValue(T0+4200)
    await act(async()=>{previous.resolve(current);await tick()})
    expect(defaultHints(p)).toEqual([])
    await poll(T0+5300)
    expect(defaultHints(p)).toEqual([])
    await poll(T0+8200)
    expect(defaultHints(p)).toEqual(['default-model-hint'])
    expect(d.sent.every(c=>c.kind==='read')).toBe(true)
    expect(menu.select).toHaveBeenCalledTimes(3)
  })

  it('默认思考强度一起带上；点的是哪个对话就只改哪个对话，别的已经选了模型的对话不动，也不另发线路切换',async()=>{
    const a=directory(()=>({ok:true}),{reasoning:{efforts:['low','high'],defaultEffort:'high'}})
    const b=directory(()=>({ok:true}))
    const da=await mountDock(container,makeView({meters:{go:MISSING,ollama:MISSING}}),{id:'conv-a',directory:a.dir})
    const db=await mountDock(container,makeView(),{id:'conv-b',directory:b.dir})
    await click(da.trigger());await click(db.trigger())
    const panels=[...document.body.querySelectorAll<HTMLDivElement>('[data-sfl="panel"]')]
    expect(panels).toHaveLength(2)
    const p1=panels[0]!,p2=panels[1]!
    expect(visibleText(p1)).toContain('还没加订阅账号')
    expect(visibleText(p2)).not.toContain('还没加订阅账号')
    expect(useButton(p1)).not.toBeNull()
    expect(useButton(p2)).not.toBeNull()
    await click(useButton(p1)!)
    await act(async()=>{await tick()})
    expect(a.select.mock.calls).toEqual([[{provider:LIVE_PROVIDER,model:LIVE_MODEL,reasoningEffort:'high'}]])
    expect(b.select).not.toHaveBeenCalled()
    expect(useButton(p1)).toBeNull()
    expect(useButton(p2)).not.toBeNull()
    expect(b.dir.store.getSnapshot().current).toEqual({provider:'deepseek',model:'deepseek-chat'})
    expect([...da.sent,...db.sent].filter(c=>c.kind!=='read'&&c.kind!=='refresh')).toEqual([])
  })

  it('模型没有默认思考强度：只传模型和供应商，不传空的思考强度；失败时留按钮并告诉用户去哪选',async()=>{
    const noEffort=directory(()=>({ok:true}))
    const d=await mountDock(container,makeView(),{directory:noEffort.dir})
    await click(d.trigger());await click(useButton(d.panel()!)!)
    await act(async()=>{await tick()})
    expect(noEffort.select.mock.calls).toEqual([[{provider:LIVE_PROVIDER,model:LIVE_MODEL}]])
    d.unmount()
    const again=directory(()=>({ok:false,error:{code:'session/model-unavailable',message:'not available'}}),{reasoning:{defaultEffort:'max'}})
    const d2=await mountDock(container,makeView(),{id:'conv-2',directory:again.dir})
    await click(d2.trigger());await click(useButton(d2.panel()!)!)
    await act(async()=>{await tick()})
    expect(again.select.mock.calls).toEqual([[{provider:LIVE_PROVIDER,model:LIVE_MODEL,reasoningEffort:'max'}]])
    expect(visibleText(d2.panel()!.querySelector('[data-sfl="use-model-failed"]')!)).toBe('没选上，请到输入栏右下角的模型菜单选。')
    expect(useButton(d2.panel()!)).not.toBeNull()
  })
})

describe('设置写不进去的退路（没有账号面板的宿主）',()=>{
  it('账号面板没挂上时，点空状态里的「加账号」给出去设置里的模型页手动加的说明，不抛错、不假装加上了',async()=>{
    const d=await mountDock(container,makeView({meters:{go:MISSING,ollama:MISSING}}))
    await click(d.trigger())
    const add=d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    await click(add)
    expect(d.panel()!.querySelector('[data-sfl="setup-fallback"]')?.textContent).toContain('设置 → 模型')
    expect(document.querySelector('[data-sfl="add-account-dialog"]')).toBeNull()
  })
})
