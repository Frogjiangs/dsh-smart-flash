// @vitest-environment jsdom
/** 卡 C · 管理页组标题、出问题的排前、找账号（DESIGN 第 2、3、7、8 节）。 */
import {act} from 'react'
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,validateEndpoints,type EndpointPlan,type EndpointStatus} from '../../../src/endpoints.ts'
import {cleanups,statusesOf} from '../subscription-ui/fixture.tsx'
import {PROVIDERS as SOME,mountEditor,type EditorExtra} from './editor-rig.tsx'

const host=document
const PROVIDERS=[...SOME,{id:'opencode-go-3',name:'Go 公司',route:'go'}]
let page:ReturnType<typeof mountEditor>|undefined
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  page=undefined
  document.body.replaceChildren()
})
/** 第一次是打开页面，以后是同一页上状态变了。 */
const render=(p:EndpointPlan,statuses:EndpointStatus[],providers?:EditorExtra['providers'])=>{
  if(page)page.show(p,{statuses,providers})
  else page=mountEditor(p,{statuses,providers})
}

function setVal(el:HTMLInputElement,value:string):void {
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!
  act(()=>{setter.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))})
}

function three(statusB:'cooldown'|'ready',allOn=false):{plan:EndpointPlan;statuses:EndpointStatus[]} {
  const base=defaultEndpoints()
  const plan:EndpointPlan={
    ...base,
    revision:2,
    groups:[
      {id:'go-a',route:'go',label:'Go A',limit:2},
      {id:'go-b',route:'go',label:'Go B',limit:2},
      {id:'go-c',route:'go',label:'Go C',limit:2},
      ...base.groups.filter(g=>g.route!=='go'),
    ],
    endpoints:[
      {id:'go-1',route:'go',group:'go-a',label:'Go A',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'go-2',route:'go',group:'go-b',label:'Go B',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'go-3',route:'go',group:'go-c',label:'Go C',limit:2,enabled:allOn,providerRef:'opencode-go-3'},
      ...base.endpoints.filter(e=>e.route!=='go'),
    ],
  }
  const statuses:EndpointStatus[]=plan.endpoints.map(e=>{
    if(e.id==='go-2')return {...e,inFlight:0,groupInFlight:0,groupLimit:2,state:statusB,...statusB==='cooldown'?{checkState:'cooldown',reason:'被限流'}:{}}
    return {...e,inFlight:0,groupInFlight:0,groupLimit:2,state:e.enabled?'ready':'disabled'}
  })
  return {plan,statuses}
}

function many(n:number):EndpointPlan {
  const groups=Array.from({length:n},(_,i)=>({id:'go-account-'+(i+1),route:'go' as const,label:'Go '+(i+1),limit:2}))
  const endpoints=groups.map((g,i)=>({id:'go-'+(i+1),route:'go' as const,group:g.id,label:g.label,limit:2,enabled:true,
    providerRef:i===0?'opencode-go':'opencode-go-'+(i+1)}))
  const base=defaultEndpoints()
  return {revision:3,groups:[...groups,...base.groups.filter(g=>g.route!=='go')],endpoints:[...endpoints,...base.endpoints.filter(e=>e.route!=='go')]}
}

const names=(route:string):string[]=>
  [...host.querySelectorAll<HTMLElement>(`[data-sfl-parent="${route}"] .sfl-acct-line .sfl-acct-name`)].map(x=>x.textContent??'')

describe('卡 C · 组标题、出问题的排前、找账号',()=>{
  it('组标题写「N 个账号 · 问题计数」，问题词带对应颜色；出问题的排前',()=>{
    const {plan,statuses}=three('cooldown')
    render(plan,statuses,PROVIDERS)
    const go=host.querySelector<HTMLElement>('[data-sfl-parent="go"]')!
    const summary=go.querySelector<HTMLElement>('[data-sfl="parent-summary"]')!
    expect(summary.textContent).toBe('3 个账号 · 1 个限流中 · 1 个已停用')
    const parts=[...summary.querySelectorAll<HTMLElement>('.sfl-sum-part')]
    expect(parts.map(p=>p.textContent)).toEqual(['3 个账号','1 个限流中','1 个已停用'])
    expect(parts.find(p=>p.textContent==='1 个限流中')?.getAttribute('data-tone')).toBe('warn')
    expect(parts.find(p=>p.textContent==='1 个已停用')?.getAttribute('data-tone')).toBeNull()
    expect(names('go')).toEqual(['Go B','Go A','Go C'])
  })

  it('三个账号都可用时组标题写「3 个账号 · 全部可用」',()=>{
    const {plan,statuses}=three('ready',true)
    render(plan,statuses,PROVIDERS)
    const summary=host.querySelector<HTMLElement>('[data-sfl-parent="go"] [data-sfl="parent-summary"]')!
    expect(summary.textContent).toBe('3 个账号 · 全部可用')
  })

  it('开着页面时状态变了只改词，行顺序不变',()=>{
    const first=three('cooldown')
    render(first.plan,first.statuses,PROVIDERS)
    expect(names('go')).toEqual(['Go B','Go A','Go C'])
    const second=three('ready',true)
    render(second.plan,second.statuses,PROVIDERS)
    expect(names('go')).toEqual(['Go B','Go A','Go C'])
    expect(host.querySelector('[data-sfl-parent="go"] [data-sfl="parent-summary"]')!.textContent).toBe('3 个账号 · 全部可用')
  })

  it('12 个订阅账号没有找账号框，13 个时有；按名称筛，筛空写 filter-empty',()=>{
    const p12=many(11)  // 11 个 Go + 1 个 Ollama = 12 个订阅账号
    expect(validateEndpoints(p12)).toEqual(p12)
    render(p12,statusesOf(p12))
    expect(host.querySelector('[data-sfl="account-filter"]')).toBeNull()

    const p13=many(12)  // 12 个 Go + 1 个 Ollama = 13 个订阅账号
    expect(validateEndpoints(p13)).toEqual(p13)
    expect(validateEndpoints(many(13))).toEqual(many(13))
    render(p13,statusesOf(p13))
    const box=host.querySelector<HTMLInputElement>('[data-sfl="account-filter"]')!
    expect(box).not.toBeNull()
    setVal(box,'go 1')
    const shown=[...host.querySelectorAll<HTMLElement>('.sfl-acct-name')].map(x=>x.textContent??'')
    expect(shown.length).toBeGreaterThan(0)
    expect(shown.every(n=>n.toLowerCase().includes('go 1'))).toBe(true)
    expect(shown).toContain('Go 1')
    expect(shown).toContain('Go 10')
    setVal(box,'zzz')
    expect(host.querySelector('[data-sfl="filter-empty"]')?.textContent).toBe('没有名称里带「zzz」的账号')
    expect(host.querySelectorAll('.sfl-acct-line')).toHaveLength(0)
  })

  it('输入框有字时 Esc 清空且父元素监听收不到；空着时 Esc 照常冒泡',()=>{
    const p=many(12)
    render(p,statusesOf(p))
    const input=host.querySelector<HTMLInputElement>('[data-sfl="account-filter"]')!
    setVal(input,'go')
    expect(input.value).toBe('go')
    const parent=host.querySelector<HTMLElement>('.sfl-editor')!
    const seen:KeyboardEvent[]=[]
    const onKey=(e:KeyboardEvent)=>{seen.push(e)}
    parent.addEventListener('keydown',onKey)
    act(()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))})
    expect(input.value).toBe('')
    expect(seen).toHaveLength(0)
    act(()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))})
    expect(seen).toHaveLength(1)
    parent.removeEventListener('keydown',onKey)
  })

  it('官方余额那组标题只有补位说明，没有「已停用」',()=>{
    const base=defaultEndpoints()
    const plan:EndpointPlan={
      ...base,
      revision:4,
      groups:[...base.groups,{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}],
      endpoints:[
        ...base.endpoints,
        {id:'deepseek-api-1',label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,enabled:false,providerRef:'deepseek'},
      ],
    }
    render(plan,statusesOf(plan),PROVIDERS)
    const summary=host.querySelector<HTMLElement>('[data-sfl-parent="deepseek-api"] [data-sfl="parent-summary"]')!
    expect(summary.textContent).toBe('订阅都满了或用不了时才用，会扣费')
    expect(summary.textContent).not.toContain('已停用')
  })
})
