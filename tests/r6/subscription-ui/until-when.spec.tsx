// @vitest-environment jsdom
/** 面板写清额度撑到几点：每周、每月的上限哪个先到算哪个。
 * 第一道题是 2026-12-22 13:15 的真实读数：Go 每周一 0 点（UTC）恢复，在纽约是周日 19 点。 */
import {afterAll,afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {acct,cleanups,click,iso,makeView,mountDock,plan3,setViewport,statusesOf} from './fixture.tsx'
import {quotaLines} from './served.ts'

const zone=process.env.TZ
process.env.TZ='America/New_York'
afterAll(()=>{if(zone===undefined)delete process.env.TZ;else process.env.TZ=zone})

const HOUR=3_600_000
const NOW=Date.UTC(2026,11,22,18,15),WEEK=Date.UTC(2026,11,28),MONTH=Date.UTC(2027,0,15,15)
let now=NOW
let host:HTMLElement
beforeEach(()=>{now=NOW;vi.spyOn(Date,'now').mockImplementation(()=>now);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

type Used={hours?:number;week?:number;month?:number;weekAt?:number;monthAt?:number}
const go=({hours=20,week,month,weekAt=WEEK,monthAt=MONTH}:Used):LiveMeter=>({eligible:![hours,week,month].some(p=>(p??0)>=100),checkedAt:now-5_000,windows:[
  {key:'rolling',percent:hours,resetsAt:iso(now+2*HOUR),status:'ok'},
  ...week===undefined?[]:[{key:'weekly',percent:week,resetsAt:iso(weekAt),status:'ok'}],
  ...month===undefined?[]:[{key:'monthly',percent:month,resetsAt:iso(monthAt),status:'ok'}],
]})
/** 只有给了读数的号开着。方案里两条线总要各留一个组，没给 Ollama 就是它关着。 */
function view(gos:readonly Used[],ollama?:{left:number;of:number;day?:number}):LiveViewExt {
  const ids=['go-a','go-b','go-c'].slice(0,gos.length),p=plan3(),on=[...ids,'ol-1']
  const plan={...p,groups:p.groups.filter(g=>on.includes(g.id)),endpoints:p.endpoints.filter(e=>on.includes(e.group)).map(e=>e.group==='ol-1'&&!ollama?{...e,enabled:false}:e)}
  return makeView({endpointPlan:plan,endpoints:statusesOf(plan),meters:{},accounts:[
    ...gos.map((u,i)=>acct('go',ids[i]!,'Go '+(i+1),go(u))),
    ...ollama?[acct('ollama','ol-1','Ollama 1',{eligible:ollama.left>=1,checkedAt:now-5_000,includedUsd:ollama.left,allowanceUsd:ollama.of},ollama.day?{monthlyResetDay:ollama.day}:{})]:[],
  ]})
}
const paces=(v:LiveViewExt)=>quotaLines(v,now).flatMap(l=>l.accounts.map(a=>a.pace))
const pace=(u:Used)=>paces(view([u]))[0]
const REAL=[{week:67,month:69},{week:62,month:66}]

describe('一个号写最先到的那个上限',()=>{
  it('真实读数：Go 1 明天 10 点就到每周上限，不是 25 日；Go 2 是 15 点；Ollama 没有重置日，照旧不估',()=>{
    const [one,two,ollama]=paces(view(REAL,{left:7.8,of:60}))
    expect(one).toEqual({text:'明天10点 用完',warn:true,speech:'照这周到现在的平均用法推，约明天 10 点用完，晚上用得多会更早。先到每周上限，周日 19:00 恢复'})
    expect(two?.text).toBe('明天15点 用完')
    expect(ollama).toBeUndefined()
  })

  it('点开那一格，看得见先到哪个上限、几点恢复；再点收起',async()=>{
    const d=await mountDock(host,view(REAL))
    await click(d.trigger())
    const p=d.panel()!
    const row=p.querySelector('[data-sfl-account="go-a"]')!,cell=row.querySelector<HTMLButtonElement>('button[data-sfl="pace"]')!
    expect(cell.textContent).toBe('明天10点 用完')
    expect(cell.getAttribute('aria-expanded')).toBe('false')
    expect(row.querySelector('.sfl-sr')!.textContent).toContain('先到每周上限，周日 19:00 恢复')
    expect(row.querySelector('[data-sfl="pace-why"]')).toBeNull()
    await click(cell)
    expect(cell.getAttribute('aria-expanded')).toBe('true')
    expect(row.querySelector('[data-sfl="pace-why"]')!.textContent).toBe('照这周到现在的平均用法推，约明天 10 点用完，晚上用得多会更早。先到每周上限，周日 19:00 恢复')
    expect(p.querySelectorAll('[data-sfl="pace-why"]')).toHaveLength(1)
    await click(cell)
    expect(row.querySelector('[data-sfl="pace-why"]')).toBeNull()
  })

  it('每月的先到就写每月的；三天以外只写哪天，恢复在七天以外写日期',()=>{
    expect(pace({week:20,month:69})).toEqual({text:'25日用完',warn:true,speech:'照这个月到现在的平均用法推，约 25 日用完，晚上用得多会更早。先到每月上限，1月15日 10:00 恢复'})
    expect(pace({week:62,month:97})?.speech).toBe('照这个月到现在的平均用法推，约今天 19 点用完，晚上用得多会更早。先到每月上限，1月15日 10:00 恢复')
  })

  it('这周的额度已经用完：状态词会说，这一格不再估',()=>{
    expect(pace({week:100,month:69})).toBeUndefined()
  })

  it('两个都撑得过去：照旧写本月会剩多少',()=>{
    expect(pace({week:20,month:18})).toEqual({text:'≈20%',warn:false,speech:'照这速度，到重置时剩约 20%'})
  })

  it('每周的周期过去不到半天不推，过了半天就推',()=>{
    now=Date.UTC(2026,11,21,11,59)
    expect(pace({week:20,month:10})?.warn).toBe(false)
    now=Date.UTC(2026,11,21,12,1)
    expect(pace({week:20,month:10})?.text).toBe('后天7点 用完')
  })

  it('跨年：今天 12 月 31 日，明天是 1 月 1 日',()=>{
    now=Date.UTC(2026,11,31,17)
    expect(pace({week:80,month:30,weekAt:Date.UTC(2027,0,4)})).toEqual({text:'明天10点 用完',warn:true,speech:'照这周到现在的平均用法推，约明天 10 点用完，晚上用得多会更早。先到每周上限，周日 19:00 恢复'})
    expect(pace({week:20,month:66,weekAt:Date.UTC(2027,0,4)})?.text).toBe('8日用完')
  })

  it('夏令时换钟那天：钟点和“明天”都按当地的钟',()=>{
    // 11 月 1 日多一小时：从前一天 20 点到这天 15 点是 20 小时。
    now=Date.UTC(2026,10,1)
    expect(pace({week:14400/164,weekAt:Date.UTC(2026,10,2)})?.text).toBe('明天15点 用完')
    // 3 月 14 日少一小时：从前一天 12 点到这天 12 点是 23 小时。
    now=Date.UTC(2027,2,13,17)
    expect(pace({week:13700/160,weekAt:Date.UTC(2027,2,15)})?.text).toBe('明天12点 用完')
  })
})
