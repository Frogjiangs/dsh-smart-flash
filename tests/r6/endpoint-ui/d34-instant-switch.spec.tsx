// @vitest-environment jsdom
/** D34（用户 12-17 11:15 定）· 「管理线路和账号」里的开关点一下就存。官方余额那个开关走自己的命令，见 official-switch-editor.spec.tsx。
 * 服务回话以前照服务有的样子显示，不装作已经变了；没存上就留在原来那边，说清为什么。 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click as dockClick,makeView,mountDock,planWithOfficial,setViewport} from '../subscription-ui/fixture.tsx'
import {$,account,click,mountEditor,row,settle,type} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren();vi.restoreAllMocks()})

const OFFICIAL_ID='deepseek-api-1'
const DISK_REFUSED='设置没存上：磁盘写不进去。请稍后再点一次'
const sw=(id:string)=>$<HTMLButtonElement>('button[role="switch"]',row(id))
const tagOf=(id:string)=>$('[data-sfl="endpoint-status"]',row(id)).textContent
const ep=(plan:EndpointPlan,id:string)=>plan.endpoints.find(e=>e.id===id)!
/** 每条命令都等着，由题目来答。 */
function held() {
  const waiting:{yes:()=>void;no:(why:string)=>void}[]=[]
  return {
    answer:()=>new Promise<void>((yes,no)=>{waiting.push({yes,no:why=>no(Error(why))})}),
    async reply(why?:string){const next=waiting.shift()!;if(why===undefined)next.yes();else next.no(why);await settle()},
  }
}

describe('D34 · 点一下就存，只发这一个开关',()=>{
  it('回话前照旧显示，只在这一行写「保存中…」；收下以后才变；整份方案别处一个字没动',async()=>{
    const plan=planWithOfficial(true),h=held(),page=mountEditor(plan,{answer:h.answer})
    await click(sw('go-1'))
    expect(page.sent).toEqual([{kind:'changePlan',change:{key:'go-1',set:{enabled:false}}}])
    expect(sw('go-1').getAttribute('aria-checked')).toBe('true')
    expect(tagOf('go-1')).toBe('保存中…')
    expect(tagOf('ollama-1')).not.toBe('保存中…')
    await h.reply()
    expect(sw('go-1').getAttribute('aria-checked')).toBe('false')
    expect(tagOf('go-1')).toBe('已停用')
    expect({...page.plan(),revision:plan.revision}).toEqual({...plan,endpoints:plan.endpoints.map(e=>e.id==='go-1'?{...e,enabled:false}:e)})
  })

  it('没存上：开关留在原来那边，说清为什么；再试一次成功才变',async()=>{
    const plan=planWithOfficial(false),h=held(),page=mountEditor(plan,{answer:h.answer})
    await click(sw('go-1'))
    await h.reply(DISK_REFUSED)
    expect(sw('go-1').getAttribute('aria-checked')).toBe('true')
    const alert=$('[data-sfl="not-saved"]',row('go-1'))
    expect(alert.getAttribute('role')).toBe('alert')
    expect(alert.textContent).toBe('没存上，原来的没变。磁盘写不进去。请稍后再点一次 再试一次')
    expect(page.plan().revision).toBe(plan.revision)
    await click($('[data-sfl="save-again"]',row('go-1')))
    await h.reply()
    expect(sw('go-1').getAttribute('aria-checked')).toBe('false')
    expect(row('go-1').querySelector('[data-sfl="not-saved"]')).toBeNull()
  })
})

describe('D34 · 保存中防连点',()=>{
  it('连点两次只发一次，键盘焦点一直在这个开关上；别的开关不用等它',async()=>{
    const h=held(),page=mountEditor(planWithOfficial(true),{answer:h.answer})
    const s=sw('go-1')
    s.focus()
    await click(s)
    await click(s)
    expect(page.sent).toHaveLength(1)
    expect(s.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(s)
    await click(sw('ollama-1'))
    expect(page.sent.at(-1)).toEqual({kind:'changePlan',change:{key:'ollama-1',set:{enabled:false}}})
    await h.reply()
    await h.reply()
    expect(document.activeElement).toBe(s)
    expect(s.hasAttribute('aria-disabled')).toBe(false)
    expect([sw('go-1'),sw('ollama-1')].map(x=>x.getAttribute('aria-checked'))).toEqual(['false','false'])
    await click(s)
    await h.reply()
    expect(ep(page.plan(),'go-1').enabled).toBe(true)
  })
})

describe('D34 · 经真的 client.tsx（假服务照收到的改，版本加一）',()=>{
  it('字打到一半就关官方：官方只发一条 setOfficial（不带方案），名字自己存自己的；官方一直是关',async()=>{
    vi.spyOn(Date,'now').mockReturnValue(T0)
    setViewport(1024,720)
    const container=document.createElement('div')
    document.body.append(container)
    const view:LiveViewExt=makeView({endpointPlan:planWithOfficial(true),providers:[
      {id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
      {id:'deepseek',name:'DeepSeek 官方余额',route:'deepseek-api'},
    ]})
    const d=await mountDock(container,view)
    await dockClick(d.trigger())
    await dockClick(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    await dockClick($('[data-sfl="account-open"]',account('go-main')))
    const name=()=>$<HTMLInputElement>('input.sfl-cell-alias',account('go-main'))
    expect(sw(OFFICIAL_ID).getAttribute('aria-checked')).toBe('true')
    type(name(),'主力')
    // 真的点一下会先离开正在打字的格子。
    sw(OFFICIAL_ID).focus()
    await dockClick(sw(OFFICIAL_ID))
    await settle()
    expect(d.sent.filter(c=>c.kind==='setOfficial')).toEqual([{kind:'setOfficial',on:false}])
    expect(d.sent.filter(c=>c.kind==='changePlan')).toEqual([{kind:'changePlan',change:{group:'go-main',set:{label:'主力'}}}])
    expect(d.sent.some(c=>c.kind==='saveEndpoints')).toBe(false)
    expect(sw(OFFICIAL_ID).getAttribute('aria-checked')).toBe('false')
    expect(name().value).toBe('主力')
    expect(ep(d.current().endpointPlan,OFFICIAL_ID)).toMatchObject({enabled:false,paidApproved:false})
    expect(ep(d.current().endpointPlan,'go-1').label).toBe('主力')
  })
})
