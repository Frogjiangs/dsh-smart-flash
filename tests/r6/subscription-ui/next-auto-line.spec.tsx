// @vitest-environment jsdom
/** 0.3.2 小卡「理由」· 面板 B 顶部：选「自动」且宿主给出 nextAuto 时，分段控件下面一行写清下一个新对话走谁、为什么；
 * 选 Go / Ollama 或没有 nextAuto 时没有这一行。线路详情里状态「读取失败」的账号行后面带上视图已有的读数失败原因
 * （取不到就只写「读取失败」）。只用内存里的 LiveView，不碰 Host / 网络 / DSH。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {T0,cleanups,click,defaultPlan,makeView,mountDock,setViewport,statusesOf,visibleText} from './fixture.tsx'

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

const NEXT={route:'go' as const,group:'go-main',label:'Go 主号',reason:'本月还剩 80%，剩得最多'}
const NEXT_TEXT='新对话先用 Go 主号：本月还剩 80%，可用账号中最高'
const autoLine=(p:Element)=>p.querySelector<HTMLElement>('[data-sfl="auto-next"]')

describe('面板 B · 自动选路理由行',()=>{
  it('选「自动」且宿主给了 nextAuto 时出现：分段控件下面、额度块上面，用现成的次要说明样式',async()=>{
    const d=await mountDock(container,makeView({nextAuto:NEXT}))
    await click(d.trigger())
    const p=d.panel()!
    const section=p.querySelector('[data-sfl="pick-section"]')!
    const line=autoLine(p)!
    expect(line).not.toBeNull()
    expect(visibleText(line)).toBe(NEXT_TEXT)
    expect(line.classList.contains('sfl-note')).toBe(true)
    // Sits below the 线路 segmented control and above the quota blocks.
    const seg=section.querySelector('[data-sfl="pick-seg"]')!
    expect(seg.compareDocumentPosition(line)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 0.6.0: the quota blocks follow the 线路 section instead of sitting inside it.
    const firstLine=p.querySelector('[data-sfl-line]')!
    expect(firstLine).not.toBeNull()
    expect(line.compareDocumentPosition(firstLine)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(section.textContent).toContain(NEXT_TEXT)
  })

  it('选 Go 或 Ollama 时不出现（即使宿主仍带着 nextAuto）',async()=>{
    for(const pick of ['go','ollama'] as const){
      const d=await mountDock(container,makeView({pick,nextAuto:NEXT}))
      await click(d.trigger())
      const p=d.panel()!
      expect(autoLine(p)).toBeNull()
      expect(visibleText(p)).not.toContain('新对话先用 ')
      d.unmount()
    }
  })

  it('选「自动」但没有 nextAuto 时不出现',async()=>{
    const d=await mountDock(container,makeView({pick:'auto'}))
    await click(d.trigger())
    const p=d.panel()!
    expect(autoLine(p)).toBeNull()
    expect(visibleText(p)).not.toContain('新对话先用 ')
  })

  it('窄窗 360 允许折行、不截断：理由行是普通次要说明文字，CSS 没有 nowrap / 省略号 / 隐藏',()=>{
    const css=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8').replace(/\/\*[\s\S]*?\*\//g,'')
    expect(css).toMatch(/\.sfl-note\{[^}]*font-size:var\(--sfl-fs-12\)[^}]*color:var\(--sfl-mute\)/)
    expect(css).toMatch(/\.sfl-auto-next\{[^}]*overflow-wrap:anywhere/)
    const rule=/\.sfl-auto-next\{([^}]*)\}/.exec(css)![1]!
    expect(rule).not.toMatch(/white-space\s*:\s*nowrap|text-overflow|overflow\s*:\s*hidden|max-height/)
  })
})

describe('线路详情 · 读不到用量的账号行',()=>{
  const unread=(reason:string)=>({eligible:false,readFailed:true as const,checkedAt:T0-5_000,reason})
  const ollama={eligible:true,checkedAt:T0-5_000,includedUsd:18.5,allowanceUsd:20}
  it.each(['TIMEOUT','fetch failed','SERVICE_HTTP_503'])('和主面板说同一句，不把服务商的原文搬出来（%s）',async reason=>{
    const d=await mountDock(container,makeView({meters:{go:unread(reason),ollama}}))
    await click(d.trigger())
    const row=d.panel()!.querySelector<HTMLElement>('[data-sfl-endpoint="go-1"]')!
    const tag=row.querySelector('.sfl-tag')!
    expect(tag.textContent).toBe('待更新 · 没读到用量，会自动再查')
    expect(tag.getAttribute('data-tone')).toBe('mute')
    expect(row.querySelectorAll('.sfl-topo-ep-reason')).toHaveLength(0)
    expect(d.panel()!.querySelector('[data-sfl-account="go-main"] [data-sfl="account-word"]')?.textContent).toBe('待更新 · 没读到用量，会自动再查')
  })

  it('同一个账号多把密钥时，每一行都说',async()=>{
    const p=defaultPlan()
    const plan={...p,endpoints:[...p.endpoints,{id:'go-2',label:'Go 2',route:'go' as const,group:'go-main',limit:2,enabled:true,providerRef:'opencode-go-2'}]}
    const d=await mountDock(container,makeView({endpointPlan:plan,endpoints:statusesOf(plan),meters:{go:unread('TIMEOUT'),ollama}}))
    await click(d.trigger())
    for(const id of ['go-1','go-2'])expect(d.panel()!.querySelector(`[data-sfl-endpoint="${id}"] .sfl-tag`)?.textContent,id).toBe('待更新 · 没读到用量，会自动再查')
  })
})
