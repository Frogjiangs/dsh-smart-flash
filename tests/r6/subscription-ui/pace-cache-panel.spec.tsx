// @vitest-environment jsdom
/** 卡 P · 面板显示：QuotaBlock 多一列「月底」，上次回答和最近请求的 token 写上缓存比例。只用内存里的 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,goUsed as go,makeView,mountDock,setViewport,view3} from './fixture.tsx'

let host:HTMLElement
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

const open=async(v:LiveViewExt,handler?:Parameters<typeof mountDock>[2])=>{
  const d=await mountDock(host,v,handler)
  await click(d.trigger())
  return {d,p:d.panel()!}
}
const quotaGo=(monthly:number)=>go(8,45,monthly)
const goReceipt=(over:Record<string,unknown>={})=>({
  route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-1_000,
  input:14200,output:860,cacheRead:13632,...over,
})

describe('P · 面板显示：月底列和缓存比例',()=>{
  it('1 · Go 线有月底表头，每个号显示估算或哪天用完，读屏句带上节奏',async()=>{
    const day=new Date(Date.UTC(2026,11,21,8,30)).getDate()
    const {p}=await open(view3({a:go(19,24,4),b:go(36,20,12),c:quotaGo(80)}))
    const line=p.querySelector('[data-sfl-line="go"]')!
    expect(line.getAttribute('data-sfl-pace')).toBe('true')
    expect(line.querySelector('[data-sfl="pace-head"]')!.textContent).toBe('预计')
    const a=line.querySelector('[data-sfl-account="go-a"] [data-sfl="pace"]')!
    expect(a.textContent).toBe('≈95%')
    expect(a.hasAttribute('data-warn')).toBe(false)
    const c=line.querySelector('[data-sfl-account="go-c"] [data-sfl="pace"]')!
    expect(c.textContent).toBe(day+'日用完')
    expect(c.getAttribute('data-warn')).toBe('true')
    expect(line.querySelector('[data-sfl-account="go-b"] .sfl-sr')!.textContent).toContain('照这速度，到重置时剩约 80%')
  })

  it('2 · 旧的额度格和读屏句不变，月底列没有悬停说明',async()=>{
    const {p}=await open(view3({a:go(19,24,4),b:go(36,20,12),c:quotaGo(80)}))
    const b=p.querySelector('[data-sfl-account="go-b"]')!
    expect([...b.querySelectorAll('.sfl-qcell b')].map(e=>e.textContent)).toEqual(['64%','80%','88%'])
    expect(p.querySelectorAll('[data-sfl-line] [title]')).toHaveLength(0)
  })

  it('3 · Ollama 默认没填重置日：整条线没有月底列',async()=>{
    const {p}=await open(view3({a:go(19,24,4),b:go(36,20,12),c:quotaGo(29)}))
    const line=p.querySelector('[data-sfl-line="ollama"]')!
    expect(line.hasAttribute('data-sfl-pace')).toBe(false)
    expect(line.querySelector('[data-sfl="pace"]')).toBeNull()
    expect(line.querySelector('[data-sfl="pace-head"]')).toBeNull()
  })

  it('4 · Ollama 填了重置日：有月底表头，估不了的号留空格子，金额格不变',async()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:quotaGo(29)})
    v.accounts=v.accounts!.map(a=>a.group==='ol-1'?{...a,monthlyResetDay:1}:a)
    const {p}=await open(v)
    const line=p.querySelector('[data-sfl-line="ollama"]')!
    expect(line.querySelector('[data-sfl="pace-head"]')!.textContent).toBe('预计')
    expect(line.querySelector('[data-sfl-account="ol-1"] [data-sfl="pace"]')!.textContent).toBe('≈$11')
    const empty=line.querySelector('[data-sfl-account="ol-2"] [data-sfl="pace"]')
    expect(empty).not.toBeNull()
    expect(empty!.textContent).toBe('')
    expect(line.querySelector('[data-sfl-account="ol-1"] .sfl-qmoney')!.textContent).toBe('$18.10 / $25')
  })

  it('5 · 上次回答和最近请求都写上缓存比例',async()=>{
    const {p}=await open(makeView({receipts:[goReceipt()]}))
    expect(p.querySelector('[data-sfl="last-used"]')!.textContent).toContain('输入 14,200（缓存 96%）· 输出 860')
    const rows=[...p.querySelectorAll('[data-sfl="receipts"] li')]
    expect(rows.some(li=>li.textContent?.includes('输入 14,200（缓存 96%）· 输出 860'))).toBe(true)
  })

  it('6 · 线路没报缓存：文字和原来一样，不写缓存',async()=>{
    const {p}=await open(makeView({receipts:[goReceipt({cacheRead:undefined,input:1240,output:380})]}))
    const last=p.querySelector('[data-sfl="last-used"]')!.textContent!
    expect(last).toContain('输入 1,240 · 输出 380')
    expect(last).not.toContain('缓存')
  })
})
