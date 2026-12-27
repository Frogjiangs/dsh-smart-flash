// @vitest-environment jsdom
/** atk032 · Claude 席 · 面板底部「官方余额」开关在保存进行中、读取失败、面板被关掉时，能不能把官方关掉。
 * 已有测试覆盖：正常开关、保存失败显示原因、保存中再点不重复发。这里打的是那一下「再点」的后果和读取失败。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import {switchPlan} from '../../endpoint-ui/switch-plan.ts'
import type {LiveViewExt} from '../../../../subscription/client-live.tsx'
import type {EndpointPlan} from '../../../../src/endpoints.ts'
import {cleanups,click,makeView,mountDock,planWithOfficial,setOfficialIn,setViewport,statusesOf,tick,type Handler} from '../../subscription-ui/fixture.tsx'

let box:HTMLElement
beforeEach(()=>{setViewport(1280);box=document.createElement('div');document.body.append(box)})
afterEach(()=>{for(const c of cleanups.splice(0).reverse())c();box.remove();document.body.replaceChildren();vi.restoreAllMocks()})

const viewOf=(plan:EndpointPlan):LiveViewExt=>makeView({endpointPlan:plan,endpoints:statusesOf(plan)})
const isOn=(plan:EndpointPlan)=>plan.endpoints.some(e=>e.route==='deepseek-api'&&e.enabled&&e.paidApproved===true)
const sw=()=>document.querySelector<HTMLButtonElement>('[data-sfl="official-row"] [role="switch"]')!
const errorText=()=>document.querySelector('[data-sfl="official-error"]')?.textContent
const flush=()=>act(async()=>{for(let i=0;i<5;i++)await tick()})

/** A Host that keeps its own plan, as index.ts does: the switch is in force the moment the command arrives. */
function hostOf(on:boolean) {
  const host={plan:planWithOfficial(on),readFails:false,holdSave:undefined as Promise<void>|undefined}
  const handler:Handler=async cmd=>{
    if(cmd.kind==='read'&&host.readFails)throw new Error('TEST_ONLY read failed')
    if(cmd.kind==='setOfficial'){host.plan=setOfficialIn(host.plan,cmd.on,cmd.id);if(host.holdSave)await host.holdSave}
    return viewOf(host.plan)
  }
  return {host,handler}
}
async function open(on:boolean) {
  const {host,handler}=hostOf(on)
  const d=await mountDock(box,viewOf(host.plan),{handler})
  await click(d.trigger());await flush()
  return {host,d,saves:()=>d.sent.filter(c=>c.kind==='setOfficial').length}
}

describe('面板的官方余额开关',()=>{
  it('读取一直失败（画面是旧的、提示连接中断）：点一次关，命令照发、官方关掉、画面跟上',async()=>{
    const {host}=await open(true)
    host.readFails=true
    await act(async()=>{window.dispatchEvent(new Event('online'));await tick()})
    expect(sw().getAttribute('aria-checked')).toBe('true')
    await click(sw());await flush()
    expect(isOn(host.plan)).toBe(false)
    expect(sw().getAttribute('aria-checked')).toBe('false')
  })

  it('打开还在保存时马上反悔点关：这一下不能无声丢掉（要么保存完接着关，要么说没生效）',async()=>{
    const {host,saves}=await open(false)
    let done!:()=>void
    host.holdSave=new Promise(r=>{done=r})
    await click(sw())
    expect(isOn(host.plan),'宿主收到打开就已经生效').toBe(true)
    await click(sw())
    const during={saves:saves(),shown:sw().getAttribute('aria-checked'),error:errorText()??null}
    host.holdSave=undefined
    await act(async()=>{done();await tick()});await flush()
    console.log('[claude][regret]',JSON.stringify({during,after:{saves:saves(),on:isOn(host.plan),shown:sw().getAttribute('aria-checked'),error:errorText()??null}}))
    expect(!isOn(host.plan)||errorText()!==undefined).toBe(true)
  })

  it('保存完再点一次一定能关；关的命令发出后立刻收起面板也照样落地',async()=>{
    const {host,d}=await open(true)
    let done!:()=>void
    host.holdSave=new Promise(r=>{done=r})
    await click(sw())
    d.unmount()
    done();await flush()
    expect(isOn(host.plan)).toBe(false)
  })

  it('面板开关发的是宿主方案只翻官方这一处：别的行一个字不动',async()=>{
    const plan=planWithOfficial(true)
    const off=switchPlan(plan,'deepseek-api-1',false)!
    expect(off.endpoints.filter(e=>e.route!=='deepseek-api')).toEqual(plan.endpoints.filter(e=>e.route!=='deepseek-api'))
    expect(off.groups).toEqual(plan.groups)
  })
})
