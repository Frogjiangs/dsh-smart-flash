// @vitest-environment jsdom
/** DSH default-model hint in the Flash panel's 「本会话」 block. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {LIVE_MODEL,LIVE_PROVIDER} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,makeView,mountDock,poll,setViewport} from './fixture.tsx'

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

function directory():ModelDirectory {
  const snapshot={
    status:'ready' as const,pending:null,
    current:{provider:LIVE_PROVIDER,model:LIVE_MODEL},
    groups:[
      {id:LIVE_PROVIDER,name:'智能订阅',models:[{id:LIVE_MODEL,name:'Flash 1214'}]},
      {id:'deepseek',name:'DeepSeek',models:[{id:'deepseek-chat',name:'Chat'},{id:'deepseek-reasoner',name:'Reasoner'}]},
      {id:'ollama-cloud',name:'Ollama Cloud',models:[{id:'glm-5.4',name:'GLM-5.4'}]},
    ],
  }
  return {
    load:vi.fn(async()=>undefined),
    store:{getSnapshot:()=>snapshot as never,subscribe:()=>()=>{}},
  } as unknown as ModelDirectory
}

describe('DSH default model hint',()=>{
  it('shows the default model name in 本会话 when it is not the smart subscription',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}}),{directory:directory()})
    await click(d.trigger())
    const section=d.panel()!.querySelector('[data-sfl="session-facts"]')!
    const hint=section.querySelector('[data-sfl="default-model-hint"]')
    expect(hint?.textContent).toContain('新会话和自动化任务会用 Chat，不是智能订阅')
    expect(hint?.textContent).toContain('模型菜单')
    expect(hint?.className).toContain('sfl-note')
  })

  it('shows nothing when the default is the smart subscription',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}}),{directory:directory()})
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="default-model-hint"]')).toBeNull()
  })

  it('follows the default when it changes',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}}),{directory:directory()})
    await click(d.trigger())
    const hint=()=>d.panel()!.querySelector('[data-sfl="default-model-hint"]')
    expect(hint()?.textContent).toContain('新会话和自动化任务会用 Chat，不是智能订阅')
    d.setView(makeView({defaultModel:{provider:'ollama-cloud',model:'glm-5.4'}}))
    await poll(T0+6_000)
    expect(hint()?.textContent).toContain('新会话和自动化任务会用 GLM-5.4，不是智能订阅')
    d.setView(makeView({defaultModel:{provider:'deepseek',model:'deepseek-reasoner'}}))
    await poll(T0+12_000)
    expect(hint()?.textContent).toContain('新会话和自动化任务会用 Reasoner，不是智能订阅')
    d.setView(makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}}))
    await poll(T0+18_000)
    expect(hint()).toBeNull()
  })

  it('shows nothing and keeps the panel working when the default cannot be read',async()=>{
    const d=await mountDock(container,makeView(),{directory:directory()})
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="default-model-hint"]')).toBeNull()
    expect(d.panel()!.querySelector('[data-sfl="session-facts"]')).not.toBeNull()
    expect(d.panel()!.querySelectorAll('[data-sfl-route]')).toHaveLength(3)
  })
})
