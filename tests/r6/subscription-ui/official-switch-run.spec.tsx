// @vitest-environment jsdom
/** 0.3.5 A2 · 面板底部「官方余额」开关改发 setOfficial：别的设置保存中点关当场发出；连点时按最后一次的意思再发；关在路上时别的设置照样点得动。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {cleanups,click,makeView,mountDock,planWithOfficial,setOfficialIn,setViewport,statusesOf,tick,type Handler} from './fixture.tsx'

let box:HTMLElement
beforeEach(()=>{setViewport(1280);box=document.createElement('div');document.body.append(box)})
afterEach(()=>{for(const c of cleanups.splice(0).reverse())c();box.remove();document.body.replaceChildren();vi.restoreAllMocks()})

const viewOf=(plan:EndpointPlan):LiveViewExt=>makeView({endpointPlan:plan,endpoints:statusesOf(plan)})
const sw=()=>document.querySelector<HTMLButtonElement>('[data-sfl="official-row"] [role="switch"]')!
const pickGo=()=>document.querySelector<HTMLButtonElement>('.sfl-seg button[data-sfl-route="go"]')!
const flush=()=>act(async()=>{for(let i=0;i<5;i++)await tick()})

describe('0.3.5 A2 · 面板官方开关发 setOfficial',()=>{
  it('别的设置还在保存时点关，当场发出',async()=>{
    let releasePick!:()=>void
    const held=new Promise<void>(r=>{releasePick=r})
    const host={plan:planWithOfficial(true)}
    const handler:Handler=async cmd=>{
      if(cmd.kind==='pick'){await held;return viewOf(host.plan)}
      if(cmd.kind==='setOfficial')host.plan=setOfficialIn(host.plan,cmd.on,cmd.id)
      return viewOf(host.plan)
    }
    const d=await mountDock(box,viewOf(host.plan),{handler})
    await click(d.trigger());await flush()
    await click(pickGo())
    try{
      await click(sw())
      expect(d.sent.filter(c=>c.kind==='setOfficial')).toEqual([{kind:'setOfficial',on:false}])
      expect(sw().getAttribute('aria-checked')).toBe('false')
      expect(document.querySelector('[data-sfl="official-error"]')).toBeNull()
    }finally{
      await act(async()=>{releasePick();await tick()})
      await flush()
    }
  })

  it('关还在路上时又点开，回来后按最后一次的意思再发',async()=>{
    let releaseFirst!:()=>void
    const firstHeld=new Promise<void>(r=>{releaseFirst=r})
    let calls=0
    const host={plan:planWithOfficial(true)}
    const handler:Handler=async cmd=>{
      if(cmd.kind==='setOfficial'){
        calls++
        if(calls===1)await firstHeld
        host.plan=setOfficialIn(host.plan,cmd.on,cmd.id)
      }
      return viewOf(host.plan)
    }
    const d=await mountDock(box,viewOf(host.plan),{handler})
    await click(d.trigger());await flush()
    await click(sw())
    await click(sw())
    expect(d.sent.filter(c=>c.kind==='setOfficial')).toHaveLength(1)
    await act(async()=>{releaseFirst();await tick()});await flush()
    const sent=d.sent.filter(c=>c.kind==='setOfficial')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({kind:'setOfficial',on:true,provider:'deepseek'})
    expect(sw().getAttribute('aria-checked')).toBe('true')
  })

  it('关还在路上时，别的设置照样点得动',async()=>{
    let releaseSwitch!:()=>void
    const held=new Promise<void>(r=>{releaseSwitch=r})
    const host={plan:planWithOfficial(true)}
    const handler:Handler=async cmd=>{
      if(cmd.kind==='pick')return viewOf(host.plan)
      if(cmd.kind==='setOfficial'){host.plan=setOfficialIn(host.plan,cmd.on,cmd.id);await held}
      return viewOf(host.plan)
    }
    const d=await mountDock(box,viewOf(host.plan),{handler})
    await click(d.trigger());await flush()
    const says=()=>document.querySelector('[data-sfl="official-text"]')!.textContent
    try{
      await click(sw())
      expect(says()).toBe('正在关…')
      await click(pickGo())
      expect(d.sent).toContainEqual({kind:'pick',value:'go'})
      expect(document.body.textContent??'').not.toContain('上一操作仍在进行')
    }finally{
      await act(async()=>{releaseSwitch();await tick()})
      await flush()
    }
  })
})
