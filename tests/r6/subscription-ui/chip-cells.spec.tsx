// @vitest-environment jsdom
/** 卡 Q2 · 输入栏小条 A「每号一格」：一号一根竖条，没有「自动 x%」，不靠悬停，读屏听到每个号。只用内存里的 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import {T0,cleanups,goUsed as go,mountDock,planWithOfficial,setViewport,statusesOf,makeView,view3} from './fixture.tsx'

let host:HTMLElement
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

const ok=()=>view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{nextAuto:{route:'go',group:'go-a',label:'主号',reason:'最多'}})
const cells=(t:HTMLElement)=>[...t.querySelectorAll<HTMLElement>('.sfl-cell')]

describe('Q2 · 小条 A',()=>{
  it('3 个 Go＋2 个 Ollama 画 5 格，高度＝最紧窗口剩余，下一个是蓝格；没有百分数，没有悬停提示',async()=>{
    const d=await mountDock(host,ok())
    const t=d.trigger()
    expect(cells(t).map(c=>c.dataset.sflCell)).toEqual(['go-a','go-b','go-c','ol-1','ol-2'])
    expect(cells(t).map(c=>c.style.getPropertyValue('--sfl-fill'))).toEqual(['76.0%','64.0%','55.0%','72.4%','88.0%'])
    expect(cells(t).map(c=>c.dataset.kind)).toEqual(['cur','ok','ok','ok','ok'])
    expect(t.textContent).toBe('GoOllama')
    expect(t.textContent).not.toMatch(/%|自动/)
    expect(t.hasAttribute('title')).toBe(false)
    expect(t.querySelector('[title]')).toBeNull()
    expect(t.querySelector('.sfl-dot')).toBeNull()
  })

  it('读屏：每条线的合计和每个号的完整读数都在按钮名字里，格子本身不念',async()=>{
    const d=await mountDock(host,ok())
    const label=d.trigger().getAttribute('aria-label')!
    expect(label).toContain('OpenCode Go 3 个账号合计 余 65%')
    expect(label).toContain('备用：5 小时剩余 64%，本周剩余 80%，本月剩余 88%')
    expect(label).toContain('Ollama 1：套餐剩余 $18.10 / $25.00')
    expect(d.trigger().querySelector('[data-sfl="cells"]')!.getAttribute('aria-hidden')).toBe('true')
  })

  it('出事时补几个字，颜色跟词表走；选了 Go 只画 Go',async()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,100,29,{eligible:false})},{pick:'go'})
    const d=await mountDock(host,v)
    const w=d.trigger().querySelector<HTMLElement>('[data-sfl="chip-word"]')!
    expect(w.textContent).toBe('三号 额度用完')
    expect(w.dataset.tone).toBe('warn')
    expect(cells(d.trigger())).toHaveLength(3)
  })

  it('等额度写「等 HH:MM」；窄窗的样式只留竖条',async()=>{
    const v=view3({a:go(100,24,4,{eligible:false}),b:go(100,20,12,{eligible:false}),c:go(100,45,29,{eligible:false})},
      {projection:{waiting:{reason:'quota_reset',route:'go',since:T0-5_000,until:T0+20*60_000}} as never})
    const d=await mountDock(host,v)
    expect(d.trigger().querySelector('.sfl-trigger-text')!.textContent).toMatch(/^等 \d{2}:\d{2}$/)
    expect(cells(d.trigger()).slice(0,3).map(c=>c.dataset.kind)).toEqual(['out','out','out'])
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
  })

  it('要等到明天以后的，写哪一天：只写钟点会当成今天',async()=>{
    const v=view3({a:go(100,24,4,{eligible:false}),b:go(100,20,12,{eligible:false}),c:go(100,45,29,{eligible:false})},
      {projection:{waiting:{reason:'quota_reset',route:'go',since:T0-5_000,until:T0+20*86_400_000}} as never})
    const d=await mountDock(host,v)
    expect(d.trigger().querySelector('.sfl-trigger-text')!.textContent).toMatch(/^等 \d+月\d+日 \d{2}:\d{2}$/)
  })

  it('走官方余额时「官方」两个字还在（花钱的事不省）',async()=>{
    const p=planWithOfficial(true)
    const d=await mountDock(host,makeView({endpointPlan:p,endpoints:statusesOf(p),
      receipts:[{route:'deepseek-api',endpointId:'deepseek-api-1',label:'DeepSeek 官方余额',provider:'deepseek',state:'running',at:T0-1_000}]}))
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')!.textContent).toBe('官方')
    expect(cells(d.trigger())).toHaveLength(2)
  })
})
