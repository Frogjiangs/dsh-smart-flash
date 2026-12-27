// @vitest-environment jsdom
/**
 * 0.3.2 · 管理页官方余额行：
 * 1. 402 把开关关掉后，状态词是「余额不足」（红 bad），行里只出现一次「余额不足」且不写成「已失效」，官方开关保持关。
 * 2. 开关关掉但没有余额不足原因时，仍是「已停用」（防误伤），开关保持关。
 * 3. 官方组「未接入」时，行下面显示一行接入指引（data-sfl="official-guide"），含「设置 → 模型」和 deepseek。
 * 4. 官方组已接入时不显示这行指引。
 */
import {afterEach,describe,expect,it} from 'vitest'
import type {EndpointPlan,EndpointStatus} from '../../../src/endpoints.ts'
import type {EndpointEditorProps} from '../../../subscription/client-endpoints.tsx'
import {mountEditor} from '../endpoint-ui/editor-rig.tsx'
import {cleanups,defaultPlan} from './fixture.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

function officialPlan(enabled=false):EndpointPlan {
  const base=defaultPlan()
  return {
    ...base,
    revision:6,
    groups:[...base.groups,{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}],
    endpoints:[
      ...base.endpoints,
      {
        id:'deepseek-api-1',label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,
        enabled,...(enabled?{paidApproved:true}:{}),providerRef:'deepseek',
      },
    ],
  }
}

const PROVIDERS:EndpointEditorProps['providers']=[
  {id:'opencode-go',name:'OpenCode Go',route:'go'},
  {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
  {id:'deepseek',name:'DeepSeek',route:'deepseek-api'},
]
const PROVIDERS_NO_DEEPSEEK:EndpointEditorProps['providers']=[
  {id:'opencode-go',name:'OpenCode Go',route:'go'},
  {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
]

type StatusOver=Partial<EndpointStatus>&{reason?:string;checkState?:string}
function statusesFor(p:EndpointPlan,officialOver:StatusOver={}):EndpointStatus[] {
  return p.endpoints.map(e=>{
    const g=p.groups.find(x=>x.id===e.group)!
    return {
      ...e,inFlight:0,groupInFlight:0,groupLimit:g.limit,
      state:e.enabled?'ready':'disabled',
      ...(e.id==='deepseek-api-1'?officialOver:{}),
    } as EndpointStatus
  })
}

function render(p:EndpointPlan,opts:{providers?:EndpointEditorProps['providers'];officialStatus?:StatusOver}={}):void {
  mountEditor(p,{statuses:statusesFor(p,opts.officialStatus),providers:opts.providers??PROVIDERS})
}
const officialSection=():HTMLElement=>{
  const el=document.querySelector<HTMLElement>('[data-sfl-parent="deepseek-api"]')
  if(!el)throw new Error('missing [data-sfl-parent="deepseek-api"]')
  return el
}
const officialLine=():HTMLElement=>{
  const el=officialSection().querySelector<HTMLElement>('[data-sfl="account-line"]')
  if(!el)throw new Error('missing official account-line')
  return el
}
const officialTagEl=():HTMLElement|null=>officialLine().querySelector<HTMLElement>('[data-sfl="endpoint-status"] .sfl-tag')
const officialTag=():string=>officialTagEl()?.textContent ?? ''
const officialSwitch=():HTMLButtonElement=>{
  const el=officialLine().querySelector<HTMLButtonElement>('[role="switch"]')
  if(!el)throw new Error('missing official switch')
  return el
}

describe('管理页 · 官方余额行',()=>{
  it('402 关掉开关：状态词是余额不足（红），行里只出现一次且不重复已失效，开关保持关',()=>{
    render(officialPlan(false),{officialStatus:{state:'disabled',checkState:'fail',reason:'官方余额不足（402）'}})
    expect(officialTag()).toBe('余额不足')
    expect(officialTagEl()?.getAttribute('data-tone')).toBe('bad')
    const lineText=officialLine().textContent ?? ''
    expect(lineText.match(/余额不足/g) ?? []).toHaveLength(1)
    expect(lineText).not.toContain('已删除')
    expect(officialSwitch().getAttribute('aria-checked')).toBe('false')
    expect(officialSection().querySelector('[data-sfl="official-guide"]')).toBeNull()
  })

  it('开关关掉但没有余额不足原因：仍是已停用，不显示原因',()=>{
    render(officialPlan(false),{officialStatus:{state:'disabled',checkState:'off',reason:'接入点已停用'}})
    expect(officialTag()).toBe('已停用')
    expect(officialLine().textContent).not.toContain('官方余额不足')
    expect(officialLine().textContent).not.toContain('余额不足')
    expect(officialSwitch().getAttribute('aria-checked')).toBe('false')
    expect(officialSection().querySelector('[data-sfl="official-guide"]')).toBeNull()
  })

  it('未接入：行下面显示接入指引一行，含「设置 → 模型」和 deepseek',()=>{
    render(officialPlan(false),{
      providers:PROVIDERS_NO_DEEPSEEK,
      officialStatus:{state:'disabled',checkState:'off',reason:'PROVIDER_NOT_CONFIGURED'},
    })
    expect(officialLine().textContent).toContain('未接入')
    const guide=officialSection().querySelector<HTMLElement>('[data-sfl="official-guide"]')
    expect(guide).not.toBeNull()
    expect(guide!.classList.contains('sfl-note')).toBe(true)
    expect(guide!.closest('[hidden]')).toBeNull()
    expect(guide!.textContent).toContain('设置 → 模型')
    // 没登录时 DSH 的设置里没有「账号与余额」，登录在左下角的菜单里（rc.2 程序文件）。
    expect(guide!.textContent).toContain('左下角「更多 → 登录」')
    expect(guide!.textContent).not.toContain('账号与余额')
    expect(guide!.textContent).toContain('添加 DeepSeek API 密钥')
  })

  it('已接入：不显示接入指引',()=>{
    render(officialPlan(false),{providers:PROVIDERS,officialStatus:{state:'disabled',checkState:'off',reason:'接入点已停用'}})
    expect(officialTag()).toBe('已停用')
    expect(officialSection().querySelector('[data-sfl="official-guide"]')).toBeNull()
  })
})
