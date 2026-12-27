// @vitest-environment jsdom
/** 0.4.4 · 首次选模型前说明默认可能变化；选完只按有效 defaultModel 两字段提示默认已是智能订阅。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand,type LiveMeter} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,fakeDirectory,makeView,mountDock,poll,setViewport,visibleText} from './fixture.tsx'

const MISSING={eligible:false,checkedAt:0,reason:'DSH 中没有这个供应商'} as LiveMeter
const freshView=()=>makeView({pick:'auto',meters:{go:MISSING,ollama:MISSING}})
const writes=(sent:readonly LiveCommand[])=>sent.filter(c=>c.kind!=='read'&&c.kind!=='refresh')

function expectNoRaw(text:string,extra:readonly string[]=[]):void {
  for(const raw of [LIVE_PROVIDER,LIVE_MODEL,...extra])expect(text).not.toContain(raw)
}
function factsOf(panel:HTMLElement):HTMLElement {
  return panel.querySelector<HTMLElement>('[data-sfl="session-facts"]')!
}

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

describe('0.4.4 · 首次选模型与默认模型提示',()=>{
  it('已经配置线路但尚未选模型，在模型菜单指引里也能看到影响',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}}),{directory:fakeDirectory(false)})
    await click(d.trigger())
    const where=d.panel()!.querySelector('[data-sfl="not-selected"] [data-sfl="default-selection-note"]')
    expect(where?.textContent).toMatch(/新会话.*默认/)
    expect(writes(d.sent)).toEqual([])
  })
  it('首装未选模型：两步，第二步提示新会话默认可能改变，保留加账号主按钮',async()=>{
    const d=await mountDock(container,freshView(),{directory:fakeDirectory(false)})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('false')
    await click(d.trigger())
    const panel=d.panel()!
    const empty=panel.querySelector<HTMLElement>('[data-sfl="setup-empty"]')!
    const steps=[...empty.querySelectorAll('ol li')]
    expect(steps).toHaveLength(2)
    const notes=empty.querySelectorAll<HTMLElement>('[data-sfl="default-selection-note"]')
    expect(notes).toHaveLength(1)
    const note=notes[0]!
    expect(steps[1]!.contains(note)).toBe(true)
    const noteText=visibleText(note)
    expect(noteText).toMatch(/默认/)
    expect(noteText).toBe('以后的新会话也会默认用它。') // DSH 每次换模型都会存成新会话的默认（rc.2、rc.3 源码）
    const add=empty.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    expect(add).not.toBeNull()
    expect(visibleText(add)).toContain('加账号')
    expect(add.classList.contains('sfl-btn-primary')).toBe(true)
    expect([...panel.querySelectorAll('.sfl-btn-primary')]).toEqual([add])
    expect(factsOf(panel).querySelector('[data-sfl="default-subscription"]')).toBeNull()
    expectNoRaw(visibleText(panel))
    expect(writes(d.sent)).toEqual([])
  })

  it('已选且有效 defaultModel 两字段精确匹配：本会话显示默认已是智能订阅，旧提示不出现',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}}),{directory:fakeDirectory(true)})
    await click(d.trigger())
    const panel=d.panel()!
    const facts=factsOf(panel)
    const sub=facts.querySelector<HTMLElement>('[data-sfl="default-subscription"]')
    expect(sub).not.toBeNull()
    const text=visibleText(sub!)
    expect(text).toMatch(/默认/)
    expect(text).toMatch(/智能订阅/)
    expect(text).not.toMatch(/不是[^。]{0,6}订阅/)
    expect(facts.querySelector('[data-sfl="default-model-hint"]')).toBeNull()
    expect(facts.querySelector('[data-sfl="default-selection-note"]')).toBeNull()
    expectNoRaw(visibleText(panel))
    expect(writes(d.sent)).toEqual([])
  })

  it('已选但默认未知：不冒充默认已是智能订阅，也不显示旧提示',async()=>{
    const d=await mountDock(container,makeView(),{directory:fakeDirectory(true)})
    await click(d.trigger())
    const panel=d.panel()!
    const facts=factsOf(panel)
    expect(facts.querySelector('[data-sfl="default-subscription"]')).toBeNull()
    expect(facts.querySelector('[data-sfl="default-model-hint"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="default-subscription"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="default-selection-note"]')).toBeNull()
    expectNoRaw(visibleText(panel))
    expect(writes(d.sent)).toEqual([])
  })

  it('已选但仅一个字段相等：不冒充默认已是订阅，保留旧默认不一致提示且不泄露原始值',async()=>{
    const cases=[
      {provider:LIVE_PROVIDER,model:'raw-model-x'},
      {provider:'raw-provider-x',model:LIVE_MODEL},
    ]
    for(const defaultModel of cases){
      const d=await mountDock(container,makeView({defaultModel}),{directory:fakeDirectory(true)})
      await click(d.trigger())
      const panel=d.panel()!
      const facts=factsOf(panel)
      expect(facts.querySelector('[data-sfl="default-subscription"]')).toBeNull()
      const hint=facts.querySelector<HTMLElement>('[data-sfl="default-model-hint"]')
      expect(hint).not.toBeNull()
      expect(visibleText(hint!)).toMatch(/默认/)
      expect(visibleText(hint!)).toMatch(/不用[^。]{0,6}订阅/)
      expectNoRaw(visibleText(panel),[defaultModel.provider,defaultModel.model])
      expect(writes(d.sent)).toEqual([])
      d.unmount()
    }
  })

  it('当前未选模型：即使默认两字段等于订阅，也不能显示默认已是订阅',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}}),{directory:fakeDirectory(false)})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('false')
    await click(d.trigger())
    const panel=d.panel()!
    const facts=factsOf(panel)
    expect(facts.querySelector('[data-sfl="default-subscription"]')).toBeNull()
    expect(facts.querySelector('[data-sfl="default-model-hint"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="default-subscription"]')).toBeNull()
    expect(panel.querySelector('[data-sfl="default-selection-note"]')).toBeNull()
    expectNoRaw(visibleText(panel))
    expect(writes(d.sent)).toEqual([])
  })

  it('保留旧 default-model-hint 并跟随默认变化：非订阅默认显示模型名，切到有效订阅默认后换新提示',async()=>{
    const d=await mountDock(container,makeView({defaultModel:{provider:'deepseek',model:'deepseek-chat'}}),{directory:fakeDirectory(true)})
    await click(d.trigger())
    const facts=()=>factsOf(d.panel()!)
    const hint=()=>facts().querySelector<HTMLElement>('[data-sfl="default-model-hint"]')
    expect(hint()).not.toBeNull()
    expect(visibleText(hint()!)).toContain('Chat')
    expect(visibleText(hint()!)).toMatch(/不是[^。]{0,6}订阅/)
    expect(facts().querySelector('[data-sfl="default-subscription"]')).toBeNull()
    expectNoRaw(visibleText(d.panel()!),['deepseek-chat'])

    d.setView(makeView({defaultModel:{provider:LIVE_PROVIDER,model:LIVE_MODEL}}))
    await poll(T0+6_000)
    expect(hint()).toBeNull()
    const sub=facts().querySelector<HTMLElement>('[data-sfl="default-subscription"]')
    expect(sub).not.toBeNull()
    expect(visibleText(sub!)).toMatch(/默认/)
    expect(visibleText(sub!)).toMatch(/智能订阅/)
    expectNoRaw(visibleText(d.panel()!))
    expect(writes(d.sent)).toEqual([])
  })
})
