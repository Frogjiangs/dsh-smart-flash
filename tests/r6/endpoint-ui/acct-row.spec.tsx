// @vitest-environment jsdom
/** 卡 B · 管理页账号行：一账号一行，点开编辑；开关仍在账号行上，即点即存。 */
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {$,cell,click,mountEditor,press,type,type EditorExtra} from './editor-rig.tsx'

const PROVIDERS=[
  {id:'opencode-go',name:'OpenCode Go',route:'go'},
  {id:'opencode-go-2',name:'Go 备用',route:'go'},
  {id:'opencode-go-3',name:'Go 公司',route:'go'},
  {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
  {id:'ollama-cloud-2',name:'Ollama 备用',route:'ollama'},
]
afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

function plan():EndpointPlan {
  const base=defaultEndpoints()
  return {
    ...base,
    revision:4,
    groups:[
      {id:'go-main',route:'go',label:'Go 主号',limit:2},
      {id:'go-other',route:'go',label:'Go 备用',limit:2},
      {id:'go-third',route:'go',label:'Go 公司',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama 双 Key',limit:3},
      base.groups.find(g=>g.route==='official')!,
    ],
    endpoints:[
      {id:'go-1',route:'go',group:'go-main',label:'Go 主号',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'go-2',route:'go',group:'go-other',label:'Go 备用',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'go-3',route:'go',group:'go-third',label:'Go 公司',limit:2,enabled:true,providerRef:'opencode-go-3'},
      {id:'ollama-1',route:'ollama',group:'ollama-main',label:'Ollama Key 1',limit:3,enabled:true,providerRef:'ollama-cloud'},
      {id:'ollama-2',route:'ollama',group:'ollama-main',label:'Ollama Key 2',limit:3,enabled:true,providerRef:'ollama-cloud-2'},
      base.endpoints.find(e=>e.route==='official')!,
    ],
  }
}
const render=(p:EndpointPlan,extra:EditorExtra={})=>mountEditor(p,{providers:PROVIDERS,...extra})
const group=(id:string)=>$(`[data-sfl-group-edit="${id}"]`)
const line=(id:string)=>$('.sfl-acct-line',group(id))
const edit=(id:string)=>$('.sfl-acct-edit',group(id))

describe('卡 B · 一个账号一行，点开编辑',()=>{
  it('单 key 账号只有一行：开关、名称、状态标签、剩余格；编辑区默认收起',()=>{
    render(plan())
    for(const [id,name] of [['go-main','Go 主号'],['go-other','Go 备用'],['go-third','Go 公司']] as const){
      const g=group(id)
      expect(g.querySelectorAll('.sfl-acct-line')).toHaveLength(1)
      const row=line(id)
      expect(row.querySelectorAll('button[role="switch"]')).toHaveLength(1)
      expect(row.querySelector('.sfl-acct-name')?.textContent).toBe(name)
      expect(row.querySelector('[data-sfl="endpoint-status"] .sfl-tag')?.textContent).toBe('可用')
      expect(row.querySelector('[data-sfl="account-remain"]')).not.toBeNull()
      expect(g.querySelector('.sfl-acct-open')?.getAttribute('aria-expanded')).toBe('false')
      expect(edit(id).hidden).toBe(true)
    }
  })

  it('点账号行展开编辑区，再点一次收起',async()=>{
    render(plan())
    const open=group('go-main').querySelector<HTMLElement>('[data-sfl="account-open"]')!
    expect(edit('go-main').hidden).toBe(true)
    await click(open)
    expect(edit('go-main').hidden).toBe(false)
    expect(open.getAttribute('aria-expanded')).toBe('true')
    await click(open)
    expect(edit('go-main').hidden).toBe(true)
    expect(open.getAttribute('aria-expanded')).toBe('false')
  })

  it('剩余格显示按账号传进来的文字和 tone；不给 remain 时是空字符串',()=>{
    const page=render(plan(),{remain:new Map([['go-main',{text:'剩余 41%',tone:'warn'}]])})
    const num=line('go-main').querySelector<HTMLElement>('[data-sfl="account-remain"]')!
    expect(num.textContent).toBe('剩余 41%')
    expect(num.getAttribute('data-tone')).toBe('warn')
    page.show(plan(),{providers:PROVIDERS})
    expect(line('go-main').querySelector('[data-sfl="account-remain"]')?.textContent).toBe('')
  })

  it('名称清空了：点账号行收不起来，不然看不到哪里错；Esc 变回原来的就能收',async()=>{
    render(plan())
    const open=$('[data-sfl="account-open"]',group('go-main'))
    await click(open)
    type(cell('g:go-main:label'),'')
    await click(open)
    expect(edit('go-main').hidden).toBe(false)
    expect(open.getAttribute('aria-expanded')).toBe('true')
    press(cell('g:go-main:label'),'Escape')
    expect(cell('g:go-main:label').value).toBe('Go 主号')
    await click(open)
    expect(edit('go-main').hidden).toBe(true)
    expect(open.getAttribute('aria-expanded')).toBe('false')
  })

  it('两个 key 的账号行里没有开关，写 2 把；展开后有两个 key 行，各有一个开关',async()=>{
    render(plan())
    const row=line('ollama-main')
    expect(row.querySelectorAll('button[role="switch"]')).toHaveLength(0)
    expect(row.querySelector('.sfl-acct-keys')?.textContent).toBe('2 把')
    expect(edit('ollama-main').hidden).toBe(true)
    await click($('[data-sfl="account-open"]',group('ollama-main')))
    expect(edit('ollama-main').hidden).toBe(false)
    const keyRows=[...edit('ollama-main').querySelectorAll<HTMLElement>('.sfl-rows > .sfl-row')]
    expect(keyRows).toHaveLength(2)
    for(const keyRow of keyRows)expect(keyRow.querySelectorAll('button[role="switch"]')).toHaveLength(1)
  })

  it('供应商已删的账号一打开就展开，删除原因整页只说一次，状态是已失效',()=>{
    const base=plan()
    const p={...base,endpoints:base.endpoints.map(e=>e.id==='go-1'?{...e,providerRef:'opencode-go-deleted'}:e)}
    render(p)
    expect(group('go-main').querySelector('.sfl-acct-open')?.getAttribute('aria-expanded')).toBe('true')
    expect(edit('go-main').hidden).toBe(false)
    expect(line('go-main').querySelector('[data-sfl="endpoint-status"] .sfl-tag')?.textContent).toBe('已删除')
    expect(line('go-main').querySelector('[data-sfl="endpoint-status"] .sfl-tag')?.getAttribute('data-tone')).toBe('bad')
    expect(document.body.textContent?.split('这个提供商已在 DSH 里删除')).toHaveLength(2)
  })

  it('点单 key 账号行里的开关：只发这一格，别的原样',async()=>{
    const p=plan(),page=render(p)
    const sw=$('button[role="switch"]',line('go-main'))
    expect(sw.getAttribute('aria-checked')).toBe('true')
    await click(sw)
    expect(page.sent).toEqual([{kind:'changePlan',change:{key:'go-1',set:{enabled:false}}}])
    expect(page.plan()).toEqual({...p,revision:p.revision+1,endpoints:p.endpoints.map(e=>e.id==='go-1'?{...e,enabled:false}:e)})
    expect(sw.getAttribute('aria-checked')).toBe('false')
  })

  it('.sfl-acct-list 里没有任何带 title 属性的元素',()=>{
    render(plan())
    const list=$('.sfl-acct-list')
    expect(list.querySelectorAll('[title]')).toHaveLength(0)
  })
})
