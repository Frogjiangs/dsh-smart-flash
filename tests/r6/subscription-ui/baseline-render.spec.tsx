// @vitest-environment jsdom
/** F06 0.2.3 · controlled render with the data of docs/superpowers/plans/R6/evidence/subscriptions.png (Go used
 * 37 / 15 / 5 %, Ollama $42.00 of $60.00, one finished Go reply, Go cap 2, Ollama cap 3): same first-screen order,
 * now as quota left, one bar per account in the strip, one row per account under the line total, recent requests
 * always visible and nothing else expanded that the user did not open. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {clock,resetTime} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,iso,makeView,mountDock,setViewport,visibleText} from './fixture.tsx'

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

const baselineView=()=>makeView({
  meters:{
    go:{eligible:true,checkedAt:T0-10_000,windows:[
      {key:'rolling',percent:37,resetsAt:iso(T0+2*3_600_000),status:'ok'},
      {key:'weekly',percent:15,resetsAt:iso(T0+3*86_400_000),status:'ok'},
      {key:'monthly',percent:5,resetsAt:iso(T0+20*86_400_000),status:'ok'},
    ]},
    ollama:{eligible:true,checkedAt:T0-10_000,includedUsd:42,allowanceUsd:60},
  },
  receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-2_000,input:802,output:16}],
})

describe('0.2.3 · 与基线截图同数据的受控渲染',()=>{
  it('keeps the baseline order on the first screen and shows every quota as what is left',async()=>{
    const d=await mountDock(container,baselineView())
    // 0.3.2: the entry draws one bar per account; which route ran is spoken.
    expect(d.trigger().querySelector('.sfl-trigger-text')).toBeNull()
    expect(d.trigger().textContent).toBe('GoOllama')
    const goCell=d.trigger().querySelector<HTMLElement>('.sfl-cell[data-sfl-cell="go-main"]')!
    const olCell=d.trigger().querySelector<HTMLElement>('.sfl-cell[data-sfl-cell="ollama-main"]')!
    expect(goCell.style.getPropertyValue('--sfl-fill')).toBe('63.0%')
    expect(goCell.dataset.kind).toBe('ok')
    expect(olCell.style.getPropertyValue('--sfl-fill')).toBe('70.0%')
    expect(olCell.dataset.kind).toBe('ok')
    expect(d.trigger().getAttribute('aria-label')).toContain('OpenCode Go 余 63%')
    expect(d.trigger().getAttribute('aria-label')).toContain('5 小时剩余 63%')
    expect(d.trigger().getAttribute('aria-label')).toContain('套餐剩余 $42.00 / $60.00，70%')
    expect(d.trigger().getAttribute('aria-label')).toContain('上次用的是 OpenCode Go')
    // A healthy ok reading draws no dot.
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
    await click(d.trigger())
    const p=d.panel()!
    // 0.6.0: one .sfl-flow wraps the page; global controls first, line details above the accounts, this session last.
    const sections=[...p.querySelectorAll('[data-sfl="body"] > .sfl-flow > section')].map(s=>s.getAttribute('data-sfl'))
    expect(sections).toEqual(['global-controls','pick-section','capacity-section','session-facts'])
    expect([...p.querySelectorAll('button[data-sfl-route]')].map(b=>b.getAttribute('data-sfl-route'))).toEqual(['auto','go','ollama'])

    const goLine=p.querySelector('[data-sfl-line="go"]')!
    expect([...goLine.querySelectorAll('.sfl-qrow:not(.sfl-qcols) .sfl-qcell b')].map(b=>b.textContent)).toEqual(['63%','85%','95%'])
    const goSr=goLine.querySelector('.sfl-sr')!.textContent!
    for(const v of ['5 小时剩余 63%','本周剩余 85%','本月剩余 95%'])expect(goSr).toContain(v)
    // 0.2.16: a fresh line no longer repeats the header's read time; 0.3.2: a healthy row writes no reset time.
    expect(visibleText(goLine)).not.toContain('读于')
    expect(visibleText(goLine)).not.toContain(resetTime(T0+2*3_600_000,T0)!)
    const olLine=p.querySelector('[data-sfl-line="ollama"]')!
    expect(olLine.querySelector('[data-sfl="pool"]')!.textContent).toBe('余 70%')
    expect(olLine.querySelector('.sfl-qmoney')!.textContent).toBe('$42.00 / $60')
    expect(olLine.querySelector('.sfl-sr')!.textContent).toContain('套餐剩余 $42.00 / $60.00')
    expect(p.querySelector('[data-sfl="status"]')?.textContent).toBe('自动更新 · '+clock(T0-10_000))
    // 0.6.6: structured header (label + account + status tag) and usage detail row.
    expect(p.querySelector('[data-sfl="last-used"]')?.textContent).toBe('上次回答 OpenCode Go · Go 主接入 已完成 输入 802 · 输出 16')
  })

  it('says each thing once, lists recent requests right away, and leaves only line details closed',async()=>{
    const d=await mountDock(container,baselineView())
    await click(d.trigger())
    const p=d.panel()!
    const text=visibleText(p)
    expect(p.querySelector('[data-sfl="pick-seg"]')!.getAttribute('aria-label')).toContain('换线路时，这个会话和它派出的任务一起换')
    expect(text).not.toContain('仅影响本会话后续请求')
    expect(text).not.toContain('后续请求生效')
    expect(text).not.toContain('在途 · 上次 · 下次')
    expect(text).not.toContain('本月已用')
    const goLine=p.querySelector('[data-sfl-line="go"]')!
    expect([...goLine.querySelectorAll('.sfl-qrow:not(.sfl-qcols) .sfl-qcell b')].map(b=>b.textContent)).toEqual(['63%','85%','95%'])
    expect(p.querySelector('[data-sfl-line="ollama"] [data-sfl="pool"]')!.textContent).toBe('余 70%')
    expect(p.querySelectorAll('[data-sfl="actionable-issue"],[role="alert"]')).toHaveLength(0)
    // Recent requests are a plain block, always visible; line details are still closed.
    expect(p.querySelector('details[data-sfl="receipts"]')).toBeNull()
    expect(visibleText(p.querySelector('[data-sfl="receipts"]')!)).toContain('最近的请求')
    expect(p.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!.open).toBe(false)
    expect(p.querySelector('[data-sfl="endpoints"]')?.textContent).toBe('管理线路和账号')
    expect(p.querySelector('[data-sfl="endpoints"]')?.getAttribute('aria-label')).toBe('管理线路和账号')
    expect(p.querySelector('[data-sfl="topology-details"] > summary')?.textContent).toContain('最多 5')
    // Concurrency is not on the route cards while nothing is in flight
    expect(p.querySelectorAll('.sfl-flight')).toHaveLength(0)
  })
})
