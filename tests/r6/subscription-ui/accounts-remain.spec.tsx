// @vitest-environment jsdom
/** C08 0.2.20 · several accounts on one subscription: each one's remaining, by the owner's own names. Every account
 * is one row as soon as the panel opens, in plan order; one account is one row under the line total.
 * Auto speaks in accounts (「3 个账号都可用」「4 个里 3 个可用」) and the entry's spoken name names each account. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {type LiveAccountMeter,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,iso,makeView,mountDock,setViewport} from './fixture.tsx'
import {accountsOf,accountsStatus} from './served.ts'

const go=(used:number)=>({eligible:true,checkedAt:T0-5_000,windows:[
  {key:'rolling',percent:used,resetsAt:iso(T0+3_600_000),status:'ok'},
  {key:'weekly',percent:Math.min(used,20),resetsAt:iso(T0+86_400_000),status:'ok'},
]})
const ollama={eligible:true,checkedAt:T0-5_000,includedUsd:19.8,allowanceUsd:20}
const acct=(group:string,label:string,meter:unknown,usable=true,route='go'):LiveAccountMeter=>({route,group,label,meter:meter as LiveAccountMeter['meter'],limit:2,limitSource:'default',inFlight:0,usable})
const view=(accounts:LiveAccountMeter[]):LiveViewExt=>makeView({meters:{go:go(37),ollama},accounts})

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

describe('accounts · words',()=>{
  it('reads each account like the route, least left first',()=>{
    const v=view([acct('a','Go 主号',go(37)),acct('b','Go 备用号',go(2)),acct('o','Ollama Cloud',ollama,true,'ollama')])
    expect(accountsOf(v,'go',T0).map(a=>[a.label,a.low?.left])).toEqual([['Go 主号',63],['Go 备用号',98]])
    expect(accountsStatus(v)).toEqual({tag:'3 个账号都可用',tone:'ok'})
  })
  it('counts the usable ones, and says nothing new for a single account',()=>{
    expect(accountsStatus(view([acct('a','A',go(37)),acct('b','B',go(100),false),acct('o','O',ollama,true,'ollama')])))
      .toEqual({tag:'3 个里 2 个可用',tone:'ok'})
    expect(accountsStatus(view([acct('a','A',go(37))]))).toBeUndefined()
  })
})

describe('accounts · panel',()=>{
  it('shows two accounts as two rows with the owner\'s names',async()=>{
    const d=await mountDock(container,view([acct('a','Go 主号',go(37)),acct('b','Go 备用号',go(2)),acct('o','Ollama Cloud',ollama,true,'ollama')]))
    expect(d.trigger().getAttribute('aria-label')).toContain('Go 主号：5 小时剩余 63%')
    expect(d.trigger().getAttribute('aria-label')).toContain('Go 备用号：5 小时剩余 98%')
    await click(d.trigger())
    const card=d.panel()!.querySelector('[data-sfl-line="go"]')!
    const rows=[...card.querySelectorAll('[data-sfl-account]')]
    expect(rows.map(r=>r.querySelector('.sfl-qname > span:first-child')!.textContent)).toEqual(['Go 主号','Go 备用号'])
    expect(rows[0]!.textContent).toContain('5 小时剩余 63%')
    expect([...rows[0]!.querySelectorAll('.sfl-qcell b')].map(b=>b.textContent)).toEqual(['63%','80%'])
    expect(card.querySelector('[data-sfl="pool"]')!.textContent).toBe('余 80%')
    expect(d.panel()!.querySelector('[data-sfl-route="auto"]')!.getAttribute('aria-label')).toBe('自动：3 个账号都可用')
  })
  it('shows all three as soon as the panel opens, in plan order, with no fold button',async()=>{
    const d=await mountDock(container,view([acct('a','Go 主号',go(37)),acct('b','Go 备用号',go(2)),acct('c','Go 公司号',go(91)),
      acct('o','Ollama Cloud',ollama,true,'ollama')]))
    await click(d.trigger())
    const card=d.panel()!.querySelector('[data-sfl-line="go"]')!
    const names=()=>[...card.querySelectorAll('.sfl-qname > span:first-child')].map(n=>n.textContent)
    expect(names()).toEqual(['Go 主号','Go 备用号','Go 公司号'])
    expect(d.panel()!.querySelector('[data-sfl="accounts-more"]')).toBeNull()
  })
  it('keeps one account as a single row under the line total',async()=>{
    const d=await mountDock(container,view([acct('a','Go 主号',go(37)),acct('o','Ollama Cloud',ollama,true,'ollama')]))
    await click(d.trigger())
    const card=d.panel()!.querySelector('[data-sfl-line="go"]')!
    expect(card.querySelectorAll('[data-sfl-account]')).toHaveLength(1)
    expect(card.querySelector('[data-sfl="pool"]')!.textContent).toBe('余 63%')
    expect(card.querySelector('.sfl-qhead')!.textContent).not.toContain('个账号合计')
  })
})

describe('accounts · old readings',()=>{
  it('marks an account whose reading is old as 待刷新, in its line and in the spoken name of the entry',async()=>{
    const old={...go(45),checkedAt:T0-3*60*60_000}
    const d=await mountDock(container,view([acct('a','Go 主号',go(37)),acct('b','Go 备用号',old),acct('o','Ollama Cloud',ollama,true,'ollama')]))
    expect(d.trigger().getAttribute('aria-label')).toContain('（待更新）')
    await click(d.trigger())
    const row=d.panel()!.querySelector('[data-sfl-account="b"]')!
    expect(row.getAttribute('data-kind')).toBe('stale')
    expect(row.querySelector('[data-sfl="account-word"]')?.textContent).toBe('待更新')
  })
})
