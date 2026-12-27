// @vitest-environment jsdom
/** 0.6.2 · 首页账号行的三处说法：速度写明是「单路」、没派活的原因说人话、窄窗里「预计」两个字不能丢。只用内存里的 LiveView。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {LiveGroupSpeed,LiveGroupStatus,LiveIdleReason} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,goUsed as go,mountDock,setViewport,view3,visibleText} from './fixture.tsx'

let host:HTMLElement
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

const speed=(tokPerSec:number|undefined,quality:'ok'|'degraded'='ok'):LiveGroupSpeed=>
  ({ttftMs:800,estMs:8_000,samples:9,updatedAt:T0-5_000,ready:true,quality,...tokPerSec===undefined?{}:{tokPerSec}})
const group=(id:string,over:Partial<LiveGroupStatus>):LiveGroupStatus=>
  ({id,route:'go',label:id,limit:2,limitSource:'default',limitMode:'auto',inFlight:0,...over})

/** go-a 同时跑 2 条；go-b、go-c 空着，各带一个没派活的原因。 */
function view({a=speed(68),idle={}}:{a?:LiveGroupSpeed;idle?:Partial<Record<string,LiveIdleReason>>}={}):LiveViewExt {
  const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,80)},{revision:7,groups:[
    group('go-a',{inFlight:2,speed:a,cache:{hitPct:98.4,samples:20}}),
    group('go-b',{speed:speed(54),cache:{hitPct:92.1,samples:20,bleed:true}}),
    group('go-c',{}),
  ]},{'go-a1':{inFlight:2,groupInFlight:2,state:'full'}})
  return {...v,accounts:v.accounts!.map(x=>({...x,inFlight:x.group==='go-a'?2:0,...idle[x.group]?{idleReason:idle[x.group]!}:{}}))}
}
const open=async(v:LiveViewExt)=>{
  const d=await mountDock(host,v)
  await click(d.trigger())
  const p=d.panel()!
  return {p,row:(g:string)=>p.querySelector<HTMLElement>(`[data-sfl-account="${g}"]`)!}
}
const sr=(row:HTMLElement)=>row.querySelector('.sfl-sr')!.textContent!

describe('速度是单路的，不是总吞吐',()=>{
  it('同时跑 2 条也照抄实测的单路读数，前面写明「单路」，不乘条数、不给总速',async()=>{
    const {p,row}=await open(view())
    const a=row('go-a'),shown=a.querySelector('[data-sfl="account-speed"]')!
    expect([...shown.children].map(e=>e.textContent)).toEqual(['首字 0.8s','单路 68 tok/s'])
    expect(visibleText(a)).toContain('2/2')
    expect(p.textContent).not.toMatch(/136/)
  })

  it('读屏把口径说全，画面上那份不再重复念',async()=>{
    const {row}=await open(view())
    expect(sr(row('go-a'))).toContain('单路速度约每秒 68 tok，首字约 0.8 秒')
    expect(row('go-a').querySelector('[data-sfl="account-speed"]')!.getAttribute('aria-hidden')).toBe('true')
    expect(row('go-a').closest('ul')!.getAttribute('aria-label')).toMatch(/单路速度.*一条请求/)
  })

  it('没测到生成速度就不写「单路」，也不编数',async()=>{
    const {row}=await open(view({a:speed(undefined)}))
    expect([...row('go-a').querySelector('[data-sfl="account-speed"]')!.children].map(e=>e.textContent)).toEqual(['首字 0.8s',''])
    expect(sr(row('go-a'))).toContain('首字约 0.8 秒')
    expect(sr(row('go-a'))).not.toContain('单路')
    expect(row('go-c').querySelector('[data-sfl="account-speed"]')).toBeNull()
    expect(sr(row('go-c'))).not.toMatch(/单路|首字/)
  })

  it('线路详情里用同一个说法，并解释一次；一个速度都没有时不解释',async()=>{
    const {p}=await open(view())
    const topo=p.querySelector('[data-sfl="topology"]')!
    expect(topo.querySelector('[data-sfl-group="go-a"] [data-sfl="group-metrics"]')!.textContent).toContain('首字 0.8s · 单路 68 tok/s')
    const said=topo.querySelector('[data-sfl="speed-scope"]')!.textContent!
    expect(said).toContain('一条请求')
    expect(said).toContain('总吞吐')
    expect(said).toContain('不能直接乘条数')
    act(()=>{for(const c of cleanups.splice(0))c()})
    const bare=await open({...view(),groups:[]})
    expect(bare.p.querySelector('[data-sfl="speed-scope"]')).toBeNull()
  })
})

describe('没派活的原因说人话',()=>{
  const cases:[LiveIdleReason,string,string][]=[
    ['sticky','原号优先','这个会话先用原来的账号'],
    ['order','排在后面','按你排的顺序，先用前面的账号'],
    ['slow','近期较慢','最近比平时慢，先用别的账号'],
    ['peak-2x','避开峰时','现在用量按 2 倍算，先用别的线路'],
    ['weight-0','比例 0','你把它的比例设成了 0'],
    ['reserved','留给主对话','只剩最后一个空位，留给主对话'],
  ]
  it.each(cases)('%s：画面写「%s」，读屏说全原因',async(code,word,why)=>{
    const {row}=await open(view({idle:{'go-b':code}}))
    const b=row('go-b'),el=b.querySelector<HTMLElement>('[data-sfl="idle-reason"]')!
    expect(el.textContent).toBe(word)
    expect(el.dataset.sflIdleReason).toBe(code)
    expect(el.getAttribute('aria-hidden')).toBe('true')
    expect(sr(b)).toContain('没派活，'+why)
    expect(visibleText(b)).not.toMatch(/粘性|降权|权重|顺位|避让|席/)
  })

  it('在跑但变慢的账号写「较慢」',async()=>{
    const {row}=await open(view({a:speed(18,'degraded')}))
    const text=visibleText(row('go-a'))
    expect(text).toContain('较慢')
    expect(text).not.toContain('降速')
    expect(sr(row('go-a'))).toContain('最近比平时慢')
  })

  it('缓存偏低写成一个词，数字照旧',async()=>{
    const {row}=await open(view())
    expect(row('go-b').querySelector('[data-sfl="account-cache"]')!.textContent).toBe('缓存偏低 92.1%')
    expect(row('go-a').querySelector('[data-sfl="account-cache"]')!.textContent).toBe('缓存 98.4%')
  })

  it('线路详情只解释一次各账号的缓存统计范围，没读数时省略',async()=>{
    const {p}=await open(view())
    const notes=p.querySelectorAll('[data-sfl="topology"] [data-sfl="cache-scope"]')
    expect(notes).toHaveLength(1)
    expect(notes[0]!.textContent).toContain('只算输入至少 1,000 token 的成功主请求，每个账号取最近 20 笔')
    act(()=>{for(const c of cleanups.splice(0))c()})
    const v=view()
    for(const g of v.groups)delete g.cache
    expect((await open(v)).p.querySelector('[data-sfl="cache-scope"]')).toBeNull()
  })

  it.each([
    {hitPct:76,text:'缓存至少 76%'},
    {hitPct:0,text:'缓存读数不全'},
  ])('部分缺报时，首页和详情显示「$text」，不标偏低或染色',async({hitPct,text})=>{
    const v=view()
    v.groups.find(g=>g.id==='go-a')!.cache={hitPct,samples:20,unreported:4}
    const {p,row}=await open(v)
    const card=row('go-a').querySelector('[data-sfl="account-cache"]')!
    expect.soft(card.textContent).toBe(text)
    expect(card.hasAttribute('data-tone')).toBe(false)
    expect(card.hasAttribute('data-bleed')).toBe(false)
    const detail=p.querySelector('[data-sfl-group="go-a"] [data-sfl="group-metrics"]')!
    expect(detail.textContent).toContain(`${text}（最近 20 笔主请求中，4 笔未报告缓存读取）`)
    expect(detail.querySelector('.sfl-warn-text')).toBeNull()
  })

  it('报齐的零命中仍提示偏低并用提醒色',async()=>{
    const v=view()
    v.groups.find(g=>g.id==='go-a')!.cache={hitPct:0,samples:7,bleed:true}
    const {p,row}=await open(v)
    const card=row('go-a').querySelector('[data-sfl="account-cache"]')!
    expect(card.textContent).toBe('缓存偏低 0%')
    expect(card.getAttribute('data-tone')).toBe('warn')
    expect(p.querySelector('[data-sfl-group="go-a"] [data-sfl="group-metrics"] .sfl-warn-text')!.textContent).toContain('缓存偏低 0%')
  })
})

describe('窄窗里「预计」不丢',()=>{
  it('表头收起时，每个估算自己带上说明；格子里的字和表头不变',async()=>{
    const {p,row}=await open(view())
    const left=row('go-a').querySelector<HTMLElement>('[data-sfl="pace"]')!,out=row('go-c').querySelector<HTMLElement>('[data-sfl="pace"]')!
    expect(left.textContent).toBe('≈95%')
    expect(left.dataset.sflHead).toBe('预计本月重置时剩 ')
    expect(out.textContent).toMatch(/用完$/)
    expect(out.dataset.sflHead).toBe('预计 ')
    expect(out.getAttribute('aria-label')).toBe('三号 预计 '+out.textContent)
    expect(p.querySelector('[data-sfl-line="go"] [data-sfl="pace-head"]')!.textContent).toBe('预计')
  })

  it('样式：收起表头的那一段同时画出说明，宽窗不画，不会写两遍',()=>{
    const css=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8')
    const draws='.sfl-qpace[data-sfl-head]::before{content:attr(data-sfl-head)}'
    expect(css.split(draws)).toHaveLength(2)
    const narrow=css.slice(css.indexOf('@container sfl-panel (max-width:430px){'),css.indexOf('@container sfl-panel (max-width:400px){'))
    expect(narrow).toContain('[data-sfl="pace-head"]')
    expect(narrow).toContain(draws)
  })
})
