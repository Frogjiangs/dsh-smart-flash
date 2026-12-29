// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {resetLocaleForTests,setLocale} from '../../../../subscription/client-i18n.ts'
import {DiscoveredChannels} from '../../../../subscription/client-channels.tsx'
import {discoverChannels,createChannelRegistry} from '../../../../subscription/channels.ts'
import {getCatalogProfile} from '../../../../subscription/profiles/catalog-0615.mjs'
import {QuotaProbeButton,QuotaProbeCard} from '../../../../subscription/client-quota-probe.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
const name='公司备用号（上海）'
const result={
  ok:true,billingGuard:'subscription-only' as const,httpStatus:200,latencyMs:382,
  redactedEndpoint:'https://example.invalid/usage?token=sk-hidden',rawSummary:'sk-hidden',
  windows:[{key:'daily',status:'ok',percent:25,resetsAt:''}],
}
let el:HTMLDivElement,root:Root
beforeEach(()=>{
  el=document.createElement('div')
  document.body.append(el)
  root=createRoot(el)
})
afterEach(()=>{
  act(()=>root.unmount())
  el.remove()
  resetLocaleForTests()
})
const button=()=>el.querySelector<HTMLButtonElement>('[data-sfl="test-quota-read"]')!
const click=()=>act(async()=>{button().click()})
function fixture(){
  const pending=Promise.withResolvers<unknown>()
  const host=vi.fn(async(command:unknown)=>(command as {kind:string}).kind==='testQuotaRead'?pending.promise:true)
  const api={host,remotes:{
    settings:{describe:async()=>({ok:true as const,value:{namespaces:[{ns:'llm-pi-ai',revision:17,
      value:{providers:{go:{baseURL:'https://private.invalid',apiKeyEnv:'NEVER_SEND_THIS'}}}}]}})},
    llm:{listConfigurableProviders:async()=>({ok:true as const,value:[]})},
  }}
  const render=(providerRef='go')=>act(()=>root.render(<QuotaProbeButton api={api} providerRef={providerRef} accountName={name}/>))
  return {api,host,pending,render}
}

it('renders clean diagnostics in either language without translating user labels',()=>{
  act(()=>root.render(<QuotaProbeCard accountName={name} result={result} lang="en"/>))
  expect(el.textContent).toContain(name)
  expect(el.textContent!.replace(name,'')).not.toMatch(/[\u3400-\u9fff]/)
  expect(el.textContent).toMatch(/75% remaining.*https:\/\/example.invalid\/usage.*HTTP 200 · 382 ms/)
  expect(el.textContent).not.toMatch(/sk-hidden|Resets/)
  expect(el.querySelector('[data-sfl="billing-guard"]')!.textContent).toMatch(/Subscription only/)
  act(()=>root.render(<QuotaProbeCard accountName={name} result={result} lang="zh"/>))
  expect(el.textContent).toContain('账号：'+name)
  expect(el.textContent).toContain('今日额度剩余 75%')
  expect(el.textContent).not.toContain('重置时间')
  expect(el.textContent).toContain('只查额度，不发送对话')
})

it.each(['qwen-token-plan','qwen-bailian-token-global','qwen-token-plan-individual-cn'])('warns about paid add-on packs for %s even without a meter',adapterId=>{
  act(()=>root.render(<QuotaProbeCard result={{adapterId,ok:false,billingGuard:'warn-hybrid'}} lang="en"/>))
  expect(el.textContent).toMatch(/Cannot verify whether extra balance.*paid add-on packs/)
  expect(el.textContent).not.toContain('excluded from auto-routing')
  act(()=>root.render(<QuotaProbeCard result={{adapterId,ok:false,billingGuard:'warn-hybrid'}} lang="zh"/>))
  expect(el.textContent).toContain('付费附加包')
})

it('renders English discovery reasons and paid pack warnings without the accounts plugin',()=>{
  setLocale('en')
  const rows=Object.fromEntries(['mimo-cn-personal','nanogpt-subscription','qwen-token-plan-cn','qwen-token-plan-individual'].map(id=>{
    const p=getCatalogProfile(id)!
    return [id,{api:p.api,baseURL:p.exactBases[0],apiKeyEnv:'LAB',models:[{id:p.quota==='nanogpt'?'unmatched':p.supportedModelIds[0]}]}]
  }))
  const items=discoverChannels(rows,createChannelRegistry(()=>rows))
  act(()=>root.render(<DiscoveredChannels items={items} unbound={undefined} locked={false} removals={new Map()} saves={{of:()=>undefined} as never}/>))
  expect(el.textContent).not.toMatch(/[一-龥]/)
  expect(el.textContent).toContain('check plan credits')
  expect(el.textContent).toContain('Check the API, URL and model')
  expect(el.querySelectorAll('[data-sfl="paid-pack-warning"]')).toHaveLength(1)
  expect(el.querySelectorAll('[data-sfl="plan-warning"]')).toHaveLength(1)
  expect(button()).toBeNull()
})

it('sends exactly the saved reference, revision and request ID, then cancels without losing focus',async()=>{
  const {host,pending,render}=fixture()
  render()
  expect(button().textContent).toBe('测试额度读取')
  button().focus()
  await click()
  const cmd=host.mock.calls[0]![0] as {requestId:string}
  expect(cmd).toEqual({kind:'testQuotaRead',providerRef:'go',revision:17,requestId:expect.any(String)})
  expect(el.querySelector('[aria-live="polite"]')).toBeTruthy()
  expect(button().textContent).toBe('取消')
  await click()
  expect(host.mock.calls[1]![0]).toEqual({kind:'cancelQuotaRead',requestId:cmd.requestId})
  expect(document.activeElement).toBe(button())
  await act(async()=>{pending.resolve(result)})
  expect(el.textContent).toContain('已取消')
  expect(el.textContent).not.toContain('75%')
})

it('cancels an outstanding read when its row unmounts',async()=>{
  const {host,render}=fixture()
  render()
  await click()
  act(()=>root.render(null))
  const {requestId}=host.mock.calls[0]![0] as {requestId:string}
  expect(host.mock.calls[1]).toEqual([{kind:'cancelQuotaRead',requestId}])
})

it('sends nothing for a draft, and does not dispatch a late settings read',async()=>{
  const {host,render}=fixture()
  render('unsaved')
  await click()
  expect(el.textContent).toContain('保存')
  render()
  act(()=>{button().click();root.render(null)})
  await act(async()=>{})
  expect(host).not.toHaveBeenCalled()
})

it('uses the effective standalone settings revision and relocalizes an open reply',async()=>{
  const {api,pending,host}=fixture()
  const remotes={
    llm:{listConfigurableProviders:async()=>({ok:true as const,value:[{provider:'go',settingsNs:'custom',settingsPath:['entry']}]})},
    settings:{describe:async()=>({ok:true as const,value:{namespaces:[{ns:'custom',revision:63,value:{entry:{api:'chat'}}}]}})},
  }
  act(()=>root.render(<QuotaProbeButton api={{...api,remotes}} providerRef="go" accountName={name}/>))
  await click()
  expect(host.mock.calls[0]![0]).toMatchObject({revision:63})
  await act(async()=>{pending.resolve(result)})
  act(()=>setLocale('en'))
  expect(button().textContent).toBe('Test Quota Read')
  expect(el.textContent).toContain('75% remaining')
  expect(el.textContent).toContain(name)
  expect(host).toHaveBeenCalledTimes(1)
})
