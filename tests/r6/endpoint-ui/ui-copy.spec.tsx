// @vitest-environment jsdom
/** 管理线路和账号 · 已删除供应商的行不显示绿色「可用」，删除原因只说一次；按量付费候选行只提示一次扣费。 */
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,type EndpointPlan,type EndpointStatus} from '../../../src/endpoints.ts'
import type {EndpointEditorProps} from '../../../subscription/client-endpoints.tsx'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {mountEditor} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

function statusesOf(plan:EndpointPlan,override:Record<string,Partial<EndpointStatus>>={}):EndpointStatus[] {
  return plan.endpoints.map(e=>{
    const g=plan.groups.find(x=>x.id===e.group)!
    return {...e,inFlight:0,groupInFlight:0,groupLimit:g.limit,state:e.enabled?'ready':'disabled',...override[e.id]}
  })
}

const editor=(plan:EndpointPlan,statuses:EndpointStatus[],providers:EndpointEditorProps['providers'])=>mountEditor(plan,{statuses,providers}).host
const row=(scope:ParentNode,id:string):HTMLElement=>{
  const el=scope.querySelector<HTMLElement>(`[data-sfl-endpoint="${id}"]`)
  if(!el)throw new Error('missing row '+id)
  return el
}
const statusTag=(el:ParentNode):HTMLElement=>{
  const tag=el.querySelector<HTMLElement>('[data-sfl="endpoint-status"] .sfl-tag')
  if(!tag)throw new Error('missing status tag')
  return tag
}

describe('管理线路和账号 · 已删除供应商的状态',()=>{
  const plan=(enabled=true):EndpointPlan=>{
    const base={...defaultEndpoints(),revision:4}
    return {
      ...base,
      endpoints:[...base.endpoints,
        {id:'go-2',label:'备用 key',route:'go',group:'go-main',limit:2,enabled,providerRef:'go-old'}],
    }
  }
  const providers:EndpointEditorProps['providers']=[
    {id:'opencode-go',name:'OpenCode Go',route:'go'},
    {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
  ]

  it('shows one red 已失效 instead of green 可用, and says why once',()=>{
    const p=plan(true)
    // The Host may still report the deleted line as ready; the UI must not present that as 可用.
    const gone=row(editor(p,statusesOf(p),providers),'go-2')
    const tag=statusTag(gone)
    expect(tag.getAttribute('data-tone')).toBe('bad')
    expect(tag.textContent).toBe('已删除')
    expect(gone.querySelectorAll('[data-sfl="endpoint-status"] .sfl-tag')).toHaveLength(1)
    expect(gone.textContent?.split('这个提供商已在 DSH 里删除')).toHaveLength(2)
    expect(gone.querySelector('[data-sfl="gone-actions"]')).not.toBeNull()
    // The sentence that says why is the one the provider field points screen readers to.
    const select=gone.querySelector<HTMLSelectElement>('.sfl-cell-ref select')!
    const said=(select.getAttribute('aria-describedby')??'').split(' ').map(id=>document.getElementById(id)?.textContent??'')
    expect(said.some(t=>t.includes('这个提供商已在 DSH 里删除'))).toBe(true)
  })

  it('never shows green 可用 on a deleted row that is disabled while the host reports cooldown',()=>{
    const p=plan(false)
    const gone=row(editor(p,statusesOf(p,{'go-2':{state:'cooldown',reason:'PROVIDER_NOT_CONFIGURED'} as Partial<EndpointStatus>}),providers),'go-2')
    const tag=statusTag(gone)
    expect(tag.getAttribute('data-tone')).toBe('mute')
    expect(tag.textContent).not.toBe('可用')
    expect(gone.textContent?.split('这个提供商已在 DSH 里删除')).toHaveLength(2)
  })

  it('keeps green 可用 for a normal configured line',()=>{
    const p=plan()
    const tag=statusTag(row(editor(p,statusesOf(p),providers),'go-1'))
    expect(tag.getAttribute('data-tone')).toBe('ok')
    expect(tag.textContent).toBe('可用')
  })
})
