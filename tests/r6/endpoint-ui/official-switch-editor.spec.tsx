// @vitest-environment jsdom
/** 0.3.5 · A3 管理页官方余额开关（subscription/client-endpoints.tsx EndpointEditor）：
 * 走专用命令 onSetOfficial，别的格子正在存也不锁；点了还没回话时照实说正在关、正在开。 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {cleanups,planWithOfficial} from '../subscription-ui/fixture.tsx'
import {$,click,mountEditor,row} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

const OFFICIAL='deepseek-api-1'
const sw=(id:string)=>$<HTMLButtonElement>('button[role="switch"]',row(id))

describe('0.3.5 · 管理页官方余额开关走 setOfficial',()=>{
  it('别的格子还没回话：官方开关不锁，点它只调 onSetOfficial(false, 官方行 id)，不发改一格的命令',async()=>{
    const onSetOfficial=vi.fn()
    const page=mountEditor(planWithOfficial(true),{onSetOfficial,answer:()=>new Promise(()=>{})})
    await click(sw('go-1'))
    expect(page.sent).toHaveLength(1)
    expect(sw('go-1').getAttribute('aria-disabled')).toBe('true')
    expect([sw(OFFICIAL).disabled,sw(OFFICIAL).hasAttribute('aria-disabled')]).toEqual([false,false])
    await click(sw(OFFICIAL))
    expect(onSetOfficial.mock.calls).toEqual([[false,OFFICIAL]])
    expect(page.sent).toHaveLength(1)
  })

  it('点了还没回话：开关先显示点下去的样子，旁边说正在关、正在开；回话以后显示服务说的',()=>{
    const plan=planWithOfficial(true),onSetOfficial=vi.fn(),says=()=>$('[data-sfl="endpoint-status"]',row(OFFICIAL)).textContent
    const page=mountEditor(plan,{onSetOfficial,officialPending:false})
    expect([sw(OFFICIAL).getAttribute('aria-checked'),says()]).toEqual(['false','正在关…'])
    page.show(plan,{onSetOfficial,officialPending:true})
    expect([sw(OFFICIAL).getAttribute('aria-checked'),says()]).toEqual(['true','正在开…'])
    page.show(plan,{onSetOfficial})
    expect([sw(OFFICIAL).getAttribute('aria-checked'),says()]).toEqual(['true','可用'])
  })

  it('没接入（DSH 里没有 deepseek）也能一键关掉，开着就照实显示开着；只有一行时不能删，只能关',async()=>{
    const onSetOfficial=vi.fn()
    mountEditor(planWithOfficial(true),{onSetOfficial,providers:[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}]})
    expect($('[data-sfl="endpoint-status"]',row(OFFICIAL)).textContent).toBe('未接入')
    expect(sw(OFFICIAL).getAttribute('aria-checked')).toBe('true')
    expect($<HTMLButtonElement>('[data-sfl="remove-endpoint"]',row(OFFICIAL)).disabled).toBe(true)
    await click(sw(OFFICIAL))
    expect(onSetOfficial.mock.calls).toEqual([[false,OFFICIAL]])
  })
})
