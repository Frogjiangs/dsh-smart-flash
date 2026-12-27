// @vitest-environment jsdom
/** H07 · 「管理线路和账号」页：输入不丢、填错当场说、新手看得懂。
 * 全角数字照认；提供商只从 DSH 已有的里选，DSH 里删掉的当场标出；不出现「额度组」「标识」「供应商 ID」这类内部词。 */
import {afterEach,describe,expect,it,vi} from 'vitest'
import {defaultEndpoints,validateEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {$,account,cell,click,errorOf,leave,mountEditor,put,row,type} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

const plan4=():EndpointPlan=>({...defaultEndpoints(),revision:4})
const limitIn=(id:string)=>$<HTMLInputElement>('[data-sfl-field$=":limit"]',row(id))
const pickIn=(id:string)=>$<HTMLSelectElement>('.sfl-cell-ref select',row(id))
/** 服务收下的方案一定验得过。 */
const stored=(page:ReturnType<typeof mountEditor>)=>{
  expect(validateEndpoints(page.plan())).toEqual(page.plan())
  return page.plan()
}

describe('H07 · 上限的输入不被吞掉',()=>{
  it('中文输入法打的全角数字照认，存成数字',async()=>{
    const page=mountEditor(plan4())
    type(limitIn('go-1'),'３')
    expect(limitIn('go-1').value).toBe('３')
    expect(limitIn('go-1').getAttribute('aria-invalid')).toBeNull()
    await leave(limitIn('go-1'))
    expect(stored(page).endpoints.find(e=>e.id==='go-1')!.limit).toBe(3)
  })

  it('打的字留在框里（不是会清空、会跟着滚轮变的数字框），说清怎么填',async()=>{
    const page=mountEditor(plan4())
    for(const input of page.host.querySelectorAll<HTMLInputElement>('[data-sfl-field$=":limit"]')){
      expect(input.type).toBe('text')
      expect(input.inputMode).toBe('numeric')
    }
    // 0.3.0: no cap of its own; only past the technical bound (10000) is a number refused.
    for(const bad of ['0','-1','1.5','10001','99999','1e3',' ']){
      type(limitIn('go-1'),bad)
      await leave(limitIn('go-1'))
      expect(limitIn('go-1').value).toBe(bad)
      expect(errorOf(limitIn('go-1')),bad).toBe('请填 1 到 10000 的整数。')
    }
    expect(page.sent).toHaveLength(0)
  })
})

describe('H07 · 加密钥和加账号',()=>{
  const providers=[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
    {id:'go-team-b',name:'Go 团队号',route:'go'}]

  it('DSH 里还有空着的提供商才有「再加一把密钥」；一点就加上，不用打字',async()=>{
    const page=mountEditor(plan4(),{providers})
    expect(account('ollama-main').querySelector('[data-sfl="add-endpoint"]')).toBeNull()
    await click($('[data-sfl="add-endpoint"]',account('go-main')))
    expect(stored(page).endpoints.find(e=>e.id==='go-2')).toMatchObject({group:'go-main',providerRef:'go-team-b',enabled:true})
    const pick=pickIn('go-2')
    expect(document.activeElement).toBe(pick)
    expect(pick.value).toBe('go-team-b')
    expect([...pick.options].map(o=>o.textContent)).toEqual(['Go 团队号'])
    expect(account('go-main').querySelector('.sfl-cell-ref input')).toBeNull()
    expect(account('go-main').querySelector('[data-sfl="add-endpoint"]')).toBeNull()
  })

  it('「加账号」打开那条线的加账号表单；没有空着的提供商时它显眼',async()=>{
    const asked:string[]=[]
    const page=mountEditor(plan4(),{providers,onAddAccount:r=>{asked.push(r)}})
    const goAdd=$('[data-sfl-parent="go"] [data-sfl="add-account"]'),olAdd=$('[data-sfl-parent="ollama"] [data-sfl="add-account"]')
    expect(goAdd.textContent).toBe('＋ 加账号')
    expect(goAdd.classList.contains('sfl-btn-primary')).toBe(false)
    expect(olAdd.classList.contains('sfl-btn-primary')).toBe(true)
    await click(olAdd)
    expect(asked).toEqual(['ollama'])
    expect(page.sent).toHaveLength(0)
  })

  it('DSH 里删掉的提供商，那一行说清；能重新选，也能移除（先问一句）',async()=>{
    const plan=plan4()
    plan.endpoints=[...plan.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'go-old'}:e),
      {id:'go-2',label:'接入点 2',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'go-team-b'}]
    const page=mountEditor(plan,{providers})
    expect(pickIn('go-1').selectedOptions[0]!.textContent).toBe('go-old（已删除）')
    expect(errorOf(pickIn('go-1'))).toBe('这个提供商已在 DSH 里删除')
    await click($('[data-sfl="reselect"]',row('go-1')))
    expect(document.activeElement).toBe(pickIn('go-1'))
    await click($('[data-sfl="remove-gone"]',row('go-1')))
    expect(page.sent).toHaveLength(0)
    await click($('[data-sfl="remove-yes"]',row('go-1')))
    expect(page.host.querySelector('[data-sfl-endpoint="go-1"]')).toBeNull()
    expect(stored(page).endpoints.map(e=>e.id).sort()).toEqual(['go-2','official-1','ollama-1'])
  })

  it('删掉的提供商是这条订阅线最后一把密钥的：给「停用」，不给「移除」',async()=>{
    const plan=plan4()
    plan.endpoints=plan.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'go-old'}:e)
    const page=mountEditor(plan,{providers:[{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}]})
    expect(errorOf(pickIn('go-1'))).toBe('这个提供商已在 DSH 里删除')
    expect(row('go-1').querySelector('[data-sfl="remove-gone"]')).toBeNull()
    expect(row('go-1').querySelector('[data-sfl="reselect"]')).toBeNull()
    await click($('[data-sfl="disable-gone"]',row('go-1')))
    expect(page.sent).toEqual([{kind:'changePlan',change:{key:'go-1',set:{enabled:false}}}])
    expect(stored(page).endpoints.find(e=>e.id==='go-1')!.enabled).toBe(false)
  })

  it('P0-5a: 别的订阅行的提供商在 DSH 里删掉了，官方余额照样一点就关，不带别的改动',async()=>{
    const plan=plan4(),set=vi.fn()
    plan.groups=[...plan.groups,{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}]
    plan.endpoints=[
      ...plan.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'go-deleted'}:e),
      {id:'deepseek-api-1',label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,enabled:true,paidApproved:true,providerRef:'deepseek'},
    ]
    const page=mountEditor(plan,{onSetOfficial:set,providers:[{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},{id:'deepseek',name:'DeepSeek',route:'deepseek-api'}]})
    expect(errorOf(pickIn('go-1'))).toBe('这个提供商已在 DSH 里删除')
    const off=$('button[role="switch"]',row('deepseek-api-1'))
    expect(off.getAttribute('aria-checked')).toBe('true')
    await click(off)
    expect(set.mock.calls).toEqual([[false,'deepseek-api-1']])
    expect(page.sent).toEqual([])
  })

  it('DSH 里一个提供商都没有：下拉里只有现在这个，写明未接入；没有要打字的框',()=>{
    mountEditor(plan4(),{providers:[]})
    expect([...pickIn('go-1').options].map(o=>o.textContent)).toEqual(['opencode-go（默认，未接入）'])
    expect(row('go-1').querySelector('.sfl-cell-ref input')).toBeNull()
    expect(row('go-1').querySelector('.sfl-cell-ref')!.textContent).toContain('请先到 DSH「设置 → 模型」添加这个账号。')
  })
})

describe('H07 · 新手一分钟内看懂',()=>{
  it('页面上的字和读屏念的都没有内部词',()=>{
    // Group names are the user's own data; only the page's own words are checked here.
    const plan=plan4()
    plan.groups=plan.groups.map(g=>({...g,label:'主账号'}))
    const page=mountEditor(plan)
    for(const word of ['额度组','标识','供应商 ID'])expect(page.host.textContent,word).not.toContain(word)
    const labels=[...page.host.querySelectorAll('[aria-label]')].map(el=>el.getAttribute('aria-label')).join(' ')
    for(const word of ['额度组','供应商 ID'])expect(labels,word).not.toContain(word)
    expect($('[data-sfl="add-endpoint"]').textContent).toBe('＋ 给这个账号再加一把密钥')
  })

  // 这几个只有开头像密钥，后面没跟着字母数字：服务存的时候不收，格子里就得先说。
  it.each(['pk-备用','sk-主号','AKIA'])('名字「%s」开头像密钥：当场说换一个，不发出去',async name=>{
    const page=mountEditor(plan4())
    await put('g:go-main:label',name)
    expect(errorOf(cell('g:go-main:label'))).toBe('名称里像是有密钥，请换个名称。')
    expect(page.sent).toHaveLength(0)
    expect(()=>validateEndpoints({...plan4(),groups:plan4().groups.map(g=>g.route==='go'?{...g,label:name}:g)})).toThrow(/开头不要像密钥/)
  })
})

describe('H07-R1 · 配置读不出来时的页面',()=>{
  it('说清存着的原样留着，什么都不能改，只有点按钮才重建',async()=>{
    let asked=0
    const page=mountEditor(plan4(),{locked:true,onRebuild:()=>{asked++}})
    const kept=$('[data-sfl="endpoints-kept"]')
    expect(kept.textContent).toContain('线路设置读不了：来自更新的版本，或已损坏')
    expect(kept.textContent).toContain('现在发不出消息')
    expect(page.host.querySelector('input, select, [data-sfl="add-endpoint"]')).toBeNull()
    await click($('[data-sfl="rebuild"]'))
    expect(asked).toBe(1)
    expect(page.sent).toHaveLength(0)
  })
})
