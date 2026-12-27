// @vitest-environment jsdom
/** Several accounts of one subscription: an exhausted or rate-limited row also says when it recovers, only when
 * that account's own group/endpoints give a deadline; at 360 px the name is never squeezed out by the value. */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {recoverTime,type LiveAccountMeter,type LiveViewExt} from '../../../subscription/client-live.tsx'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import {T0,cleanups,click,iso,makeView,mountDock,setViewport,statusesOf} from './fixture.tsx'
import {accountsOf} from './served.ts'

const plan:EndpointPlan={
  revision:3,
  groups:[
    {id:'go-a',route:'go',label:'Go 主号',limit:2},
    {id:'go-b',route:'go',label:'Go 备用号',limit:2},
    {id:'ollama-main',route:'ollama',label:'Ollama',limit:3},
  ],
  endpoints:[
    {id:'go-a-1',label:'Go 主号',route:'go',group:'go-a',limit:2,enabled:true,providerRef:'go-a'},
    {id:'go-b-1',label:'Go 备用号',route:'go',group:'go-b',limit:2,enabled:true,providerRef:'go-b'},
    {id:'ollama-1',label:'Ollama',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
  ],
}
const go=(used:number)=>({eligible:true,checkedAt:T0-5_000,windows:[
  {key:'rolling',percent:used,resetsAt:iso(T0+3_600_000),status:'ok'},
  {key:'weekly',percent:20,resetsAt:iso(T0+86_400_000),status:'ok'},
]})
const ollama={eligible:true,checkedAt:T0-5_000,includedUsd:19.8,allowanceUsd:20}
const rateLimited={eligible:false,checkedAt:T0-5_000,quotaUnknown:true,reason:'RATE_LIMITED'}
const exhausted={eligible:false,checkedAt:T0-5_000,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}
/** 5 小时窗口满了，15 分钟后重置：恢复时刻就是它。 */
const fullUntil=(at:number)=>({...exhausted,windows:[{key:'rolling',percent:100,resetsAt:iso(at),status:'ok'}]})
const acct=(group:string,label:string,meter:unknown,usable=true,route='go'):LiveAccountMeter=>
  ({route,group,label,meter:meter as LiveAccountMeter['meter'],limit:2,limitSource:'default',inFlight:0,usable})
const view=(accounts:LiveAccountMeter[],retry:Record<string,number|undefined>={}):LiveViewExt=>makeView({
  endpointPlan:plan,
  endpoints:statusesOf(plan,Object.fromEntries(Object.entries(retry).map(([id,at])=>[id,{state:'cooldown',reason:'被限流',...at?{retryAtMs:at}:{}}]))),
  meters:{go:go(37),ollama},
  accounts,
})
const three=(a:LiveAccountMeter[])=>[...a,acct('ollama-main','Ollama Cloud',ollama,true,'ollama')]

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

describe('accounts · recovery time',()=>{
  it('a rate-limited account with its own endpoint deadline says 约 X 后恢复',async()=>{
    const v=view(three([acct('go-a','Go 主号',rateLimited),acct('go-b','Go 备用号',go(37))]),{'go-a-1':T0+120_000})
    expect(accountsOf(v,'go',T0).find(a=>a.group==='go-a')?.diag.status).toEqual({kind:'rate',until:T0+120_000})
    const d=await mountDock(container,v)
    await click(d.trigger())
    const row=d.panel()!.querySelector('[data-sfl-account="go-a"]')!
    expect(row.textContent).toContain('限流中')
    expect(row.textContent).toContain(recoverTime(T0+120_000,T0)!)
    // The other account's row must not borrow go-a's deadline (it may show its own window reset).
    expect(d.panel()!.querySelector('[data-sfl-account="go-b"] [data-sfl="account-recover"]')?.textContent ?? '')
      .not.toContain(recoverTime(T0+120_000,T0)!)
  })

  it('an exhausted account with its own deadline says 约 X 后恢复',async()=>{
    const v=view(three([acct('go-a','Go 主号',fullUntil(T0+15*60_000)),acct('go-b','Go 备用号',go(37))]))
    const d=await mountDock(container,v)
    await click(d.trigger())
    const row=d.panel()!.querySelector('[data-sfl-account="go-a"]')!
    expect(row.textContent).toContain('额度用完')
    expect(row.textContent).toContain(recoverTime(T0+15*60_000,T0)!)
  })

  it('writes no recovery time when the account has no known deadline',async()=>{
    const v=view(three([acct('go-a','Go 主号',exhausted),acct('go-b','Go 备用号',rateLimited)]),{'go-b-1':undefined})
    expect(accountsOf(v,'go',T0).every(a=>a.diag.status?.until===undefined)).toBe(true)
    const d=await mountDock(container,v)
    await click(d.trigger())
    for(const group of ['go-a','go-b']){
      const row=d.panel()!.querySelector(`[data-sfl-account="${group}"]`)!
      expect(row.textContent).toMatch(/额度用完|限流中/)
      expect(row.querySelector('[data-sfl="account-recover"]')).toBeNull()
      expect(row.textContent).not.toMatch(/约 .*后恢复|后恢复|冷却结束/)
    }
  })

  it('keeps recovery time in the account word and allows the name to wrap at 360 px without squeezing out the value',async()=>{
    setViewport(360,640)
    const v=view(three([acct('go-a','Go 主号',rateLimited),acct('go-b','Go 备用号',go(37))]),{'go-a-1':T0+120_000})
    const d=await mountDock(container,v)
    await click(d.trigger())
    const row=d.panel()!.querySelector('[data-sfl-account="go-a"]')!
    expect(row.querySelector('.sfl-qname > span:first-child')?.textContent).toBe('Go 主号')
    const word=row.querySelector('[data-sfl="account-word"]')
    expect(word?.textContent).toContain('限流中')
    expect(word?.textContent).toContain(recoverTime(T0+120_000,T0)!)
    const css=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8')
    expect(css).toMatch(/\.sfl-qname\{[^}]*flex-wrap:wrap/)
  })
})
