// @vitest-environment jsdom
/** 0.3.1b · WP-B2 (ux-polish-031 SPEC §4.2), red on cand-030, green with 031b-wpb2.patch:
 * D07 the header 管理 button and focus coming back to it; D61/D64/D65 compaction presets smallest window first,
 * each naming its real window, no duplicate badge, no internal words and no hover text; D66 busy keeps focus on
 * the pressed preset / switch (aria-disabled) and repeated presses send one command; D72 「知道了」 puts focus on the
 * picked route; D19 a quiet live region; ParentTopo says 「自动」. In-memory LiveView objects only: no Host, network,
 * account or DSH session is touched, and the official-balance switch is never turned on.
 * Lands at dsh-smart-flash/tests/r6/subscription-ui/wpb2-panel.spec.tsx. */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {DifferenceItem,LiveCompaction} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {Switch} from '../../../subscription/client-ui.tsx'
import {
  T0,cleanups,click,deferred,key,makeView,mountDock,setViewport,tick,visibleText,type Deferred,type Handler,
} from './fixture.tsx'

let container:HTMLDivElement

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280,800)
  container=document.createElement('div')
  document.body.append(container)
})

afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

const COMP=(over:Partial<LiveCompaction>={}):LiveCompaction=>({
  preset:'balanced',declaredWindow:512_000,lineWindow:1_000_000,triggerTokens:409_600,...over,
})
const DIFF:DifferenceItem={
  fingerprint:'schema_changed:go:data',kind:'schema_changed',line:'go',
  expected:'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}',observed:'{data:{pct:number},window_reset:string}',
  count:3,firstSeenAt:'2026-12-17T08:12:00.000Z',lastSeenAt:'2026-12-17T08:27:00.000Z',
  pluginVersion:'0.3.0',dshVersion:'0.3.0-rc.2',status:'unread',
}

/** Opens the popover and goes to 管理线路和账号 through the 管理 button in the header. */
async function openManage(view:LiveViewExt,handler?:Handler){
  const d=await mountDock(container,view,handler?{handler}:{})
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
  expect(d.panel()!.getAttribute('data-sfl-page')).toBe('endpoints')
  return d
}
const presetSection=(p:Element)=>p.querySelector<HTMLElement>('[data-sfl="compaction-preset"]')!
const presetButtons=(p:Element)=>[...presetSection(p).querySelectorAll<HTMLButtonElement>('button[data-sfl-preset]')]
const presetNote=(p:Element)=>presetSection(p).querySelector<HTMLElement>('[data-sfl="compaction-preset-note"]')!

describe('WP-B2 · D61/D64/D65 压缩档位：按窗口排序、写实际窗口、无重复徽标',()=>{
  it('lineWindow=1M: 超省额 256k / 省额 512k（推荐） / 长文 1M, neutral buttons, one plain note',async()=>{
    const d=await openManage(makeView({compaction:COMP()}))
    const p=d.panel()!
    const btns=presetButtons(p)
    expect(btns.map(b=>b.getAttribute('data-sfl-preset'))).toEqual(['compact','balanced','full'])
    expect(btns.map(b=>b.textContent)).toEqual(['超省额 256k','省额 512k（推荐）','长文 1M'])
    expect(btns.map(b=>b.getAttribute('aria-pressed'))).toEqual(['false','true','false'])
    // The picked look comes from .sfl-btn[aria-pressed=true] (0.3.1a A5), not from the primary action style.
    expect(btns.map(b=>b.className)).toEqual(['sfl-btn','sfl-btn','sfl-btn'])
    expect(presetNote(p).textContent).toBe('聊到约 41 万 token 时自动压缩前文。没用上缓存时少重读一半前文，长对话更省额度。')
    expect(presetNote(p).textContent).not.toContain('现在的线路最多到')
  })

  it('says nothing about 上报窗口 / 消息预算 / 最小线路上限, not even on hover (D65)',async()=>{
    const d=await openManage(makeView({compaction:COMP({preset:'compact',declaredWindow:256_000,triggerTokens:190_464})}))
    const note=presetNote(d.panel()!)
    expect(note.textContent).toBe('聊到约 19 万 token 时自动压缩前文。更早压缩，适合额度紧张或频繁换线。')
    for(const word of ['上报','消息预算','最小线路上限'])expect(note.textContent).not.toContain(word)
    expect(note.hasAttribute('title')).toBe(false)
  })

  it('lineWindow=128k: all three show 128k and the note says 长文 is no bigger (D64)',async()=>{
    const d=await openManage(makeView({compaction:COMP({preset:'full',declaredWindow:128_000,lineWindow:128_000,triggerTokens:62_464})}))
    const p=d.panel()!
    expect(presetButtons(p).map(b=>b.textContent)).toEqual(['超省额 128k','省额 128k（推荐）','长文 128k'])
    expect(presetNote(p).textContent).toContain('最多到 128k')
    expect(presetNote(p).textContent).toBe('聊到约 6.2 万 token 时自动压缩前文。适合一次读很多文件；没用上缓存时，重读更慢。'
      +'现在的线路最多到 128k，选「长文」和「省额」一样。')
  })

  it('lineWindow=512k: 长文 equals 省额, so the D64 sentence shows as well',async()=>{
    const d=await openManage(makeView({compaction:COMP({preset:'compact',declaredWindow:256_000,lineWindow:512_000,triggerTokens:190_464})}))
    const p=d.panel()!
    expect(presetButtons(p).map(b=>b.textContent)).toEqual(['超省额 256k','省额 512k（推荐）','长文 512k'])
    expect(presetNote(p).textContent).toContain('现在的线路最多到 512k，选「长文」和「省额」一样。')
  })

  it('has no badge in the top-right corner of the compaction row (D61)',async()=>{
    const d=await openManage(makeView({compaction:COMP()}))
    const sec=presetSection(d.panel()!)
    expect(sec.querySelector('.sfl-tag')).toBeNull()
    expect(sec.querySelector('.sfl-awake-row')!.children).toHaveLength(1)
  })
})

describe('WP-B2 · D66 忙碌时 aria-disabled 保焦、只发一次命令',()=>{
  it('a preset pressed again and again while busy sends one setCompactionPreset and keeps focus',async()=>{
    let gate:Deferred<void>|undefined
    const d=await openManage(makeView({compaction:COMP()}),async(cmd,cur)=>{
      if(cmd.kind!=='setCompactionPreset')return cur
      gate=deferred<void>()
      await gate.promise
      return {...cur,compaction:{...cur.compaction!,preset:cmd.preset,declaredWindow:256_000,triggerTokens:190_464}}
    })
    const p=d.panel()!
    const compact=presetButtons(p).find(b=>b.getAttribute('data-sfl-preset')==='compact')!
    const full=presetButtons(p).find(b=>b.getAttribute('data-sfl-preset')==='full')!
    act(()=>compact.focus())
    expect(document.activeElement).toBe(compact)
    // A mouse click and Space / Enter on a focused button reach the same click handler.
    await click(compact)
    expect(compact.disabled).toBe(false)
    expect(compact.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(compact)
    await click(compact)
    await click(compact)
    await click(full)
    expect(d.sent.filter(c=>c.kind==='setCompactionPreset')).toEqual([{kind:'setCompactionPreset',preset:'compact'}])
    expect(document.activeElement).toBe(compact)
    expect(p.textContent).not.toContain('上一操作仍在进行')
    // The account rows store cell by cell: another setting on its way does not hold their switches.
    const rowSwitch=p.querySelector<HTMLButtonElement>('[data-sfl-key] button[role="switch"]')!
    expect(rowSwitch.disabled).toBe(false)
    expect(rowSwitch.hasAttribute('aria-disabled')).toBe(false)
    await act(async()=>{gate!.resolve();await tick()})
    expect(compact.getAttribute('aria-pressed')).toBe('true')
    expect(compact.hasAttribute('aria-disabled')).toBe(false)
    expect(compact.textContent).toBe('超省额 256k')
    expect(document.activeElement).toBe(compact)
  })

  it('the keep-awake switch pressed again while busy sends one setKeepAwake and keeps focus; compaction presets wait too',async()=>{
    let gate:Deferred<void>|undefined
    const d=await openManage(makeView({keepAwake:{enabled:true,state:'idle'},compaction:COMP()}),async(cmd,cur)=>{
      if(cmd.kind!=='setKeepAwake')return cur
      gate=deferred<void>()
      await gate.promise
      return {...cur,keepAwake:{...cur.keepAwake!,enabled:cmd.enabled}}
    })
    const p=d.panel()!
    const sw=p.querySelector<HTMLButtonElement>('[data-sfl="keep-awake-section"] [role="switch"]')!
    act(()=>sw.focus())
    await click(sw)
    expect(sw.disabled).toBe(false)
    expect(sw.getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(sw)
    await click(sw)
    await click(sw)
    expect(d.sent.filter(c=>c.kind==='setKeepAwake')).toEqual([{kind:'setKeepAwake',enabled:false}])
    const compactBtn=presetButtons(p).find(b=>b.getAttribute('data-sfl-preset')==='compact')!
    expect(compactBtn.disabled).toBe(false)
    expect(compactBtn.getAttribute('aria-disabled')).toBe('true')
    await click(compactBtn)
    expect(d.sent.filter(c=>c.kind==='setCompactionPreset')).toEqual([])
    expect(p.textContent).not.toContain('上一操作仍在进行')
    await act(async()=>{gate!.resolve();await tick()})
    expect(sw.getAttribute('aria-checked')).toBe('false')
    expect(sw.hasAttribute('aria-disabled')).toBe(false)
    expect(document.activeElement).toBe(sw)
  })

  it('Switch: busy is aria-disabled plus a guard; without busy it renders exactly as before (native disabled)',()=>{
    const host=document.createElement('div')
    container.append(host)
    const root=createRoot(host)
    const onChange=vi.fn()
    const sw=()=>host.querySelector<HTMLButtonElement>('[role="switch"]')!
    act(()=>root.render(<Switch checked={false} label="启用 官方" disabled onChange={onChange}/>))
    expect(sw().disabled).toBe(true)
    expect(sw().hasAttribute('aria-disabled')).toBe(false)
    act(()=>root.render(<Switch checked label="启用 官方" onChange={onChange}/>))
    expect(sw().hasAttribute('aria-disabled')).toBe(false)
    act(()=>sw().click())
    expect(onChange).toHaveBeenCalledWith(false)
    onChange.mockClear()
    act(()=>root.render(<Switch checked label="保温" busy onChange={onChange}/>))
    expect(sw().disabled).toBe(false)
    expect(sw().getAttribute('aria-disabled')).toBe('true')
    act(()=>sw().click())
    expect(onChange).not.toHaveBeenCalled()
    act(()=>root.unmount())
  })
})

describe('WP-B2 · D07 管理入口与回焦',()=>{
  it('header has only 刷新 and 关闭; 管理 sits once, in the fixed foot, opens the editor and gets the focus back after ‹ or Esc',async()=>{
    const d=await mountDock(container,makeView())
    await click(d.trigger())
    const p=d.panel()!
    expect([...p.querySelectorAll<HTMLButtonElement>('.sfl-head-actions button')].map(b=>b.getAttribute('data-sfl')))
      .toEqual(['refresh','close'])
    expect([...p.querySelectorAll('[data-sfl="endpoints"]')].map(b=>b.closest('footer')?.getAttribute('data-sfl'))).toEqual(['panel-foot'])
    const manage=()=>p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')
    expect(manage()).not.toBeNull()
    expect(manage()!.textContent).toBe('管理线路和账号')
    expect(manage()!.getAttribute('aria-label')).toBe('管理线路和账号')

    await click(manage()!)
    expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
    expect(manage()).toBeNull()
    expect(document.activeElement).toBe(p.querySelector('[data-sfl="back"]'))
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    expect(p.getAttribute('data-sfl-page')).toBe('main')
    expect(document.activeElement).toBe(manage())

    await click(manage()!)
    key(document.activeElement!,'Escape')
    await act(async()=>{await tick()})
    expect(p.getAttribute('data-sfl-page')).toBe('main')
    expect(document.activeElement).toBe(manage())
  })
})

describe('WP-B2 · 搭车 D72 / D19 / 命名',()=>{
  it('「知道了」 puts focus on the picked route card, not on <body> (D72)',async()=>{
    vi.spyOn(window,'requestAnimationFrame').mockImplementation(cb=>{queueMicrotask(()=>cb(0));return 1})
    const d=await mountDock(container,makeView({differences:[DIFF],pick:'go'}),{handler:(cmd,cur)=>
      cmd.kind==='markDifferencesSeen'?{...cur,differences:[]}:cur})
    await click(d.trigger())
    const p=d.panel()!
    const dismiss=p.querySelector<HTMLButtonElement>('[data-sfl="diff-dismiss"]')!
    act(()=>dismiss.focus())
    expect(document.activeElement).toBe(dismiss)
    await click(dismiss)
    await act(async()=>{await tick()})
    expect(d.sent).toContainEqual({kind:'markDifferencesSeen',fingerprints:[DIFF.fingerprint]})
    expect(p.querySelector('[data-sfl="diff-card"]')).toBeNull()
    const picked=p.querySelector<HTMLButtonElement>('button[data-sfl-route][aria-pressed="true"]')!
    expect(picked.getAttribute('data-sfl-route')).toBe('go')
    expect(document.activeElement).toBe(picked)
  })

  it('the status line has no role; one live region beside it in the header is empty when fine and equals a warning (D19)',async()=>{
    const d=await mountDock(container,makeView(),{handler:async(cmd,cur)=>{
      if(cmd.kind==='refresh')throw Object.assign(new Error('x'),{code:'gateway/cancelled'})
      return cur
    }})
    await click(d.trigger())
    const p=d.panel()!
    const line=p.querySelector<HTMLElement>('[data-sfl="status"]')!
    const live=p.querySelector<HTMLElement>('[data-sfl="status-live"]')!
    expect(line.hasAttribute('role')).toBe(false)
    expect(live).not.toBeNull()
    // 0.6.0: the status line and its live region share the header's second row.
    expect(live.parentElement!.classList.contains('sfl-head-sub')).toBe(true)
    expect(line.parentElement).toBe(live.parentElement)
    expect(live.getAttribute('role')).toBe('status')
    expect(live.classList.contains('sfl-sr')).toBe(true)
    expect(p.querySelectorAll('.sfl-head [role="status"]')).toHaveLength(1)
    expect(line.getAttribute('data-tone')).not.toMatch(/^(?:warn|bad)$/)
    expect(live.textContent).toBe('')

    await click(p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!)
    expect(line.getAttribute('data-tone')).toBe('warn')
    expect(line.textContent).toBe('刷新失败：操作已取消')
    expect(p.querySelector('[data-sfl="status-live"]')).toBe(live)
    expect(live.textContent).toBe(line.textContent)
    // Seen once: the live region is for screen readers only.
    expect(visibleText(p.querySelector('.sfl-head')!).split('刷新失败').length-1).toBe(1)
  })

  it('线路详情 names the per-account mode 「自动」, not 「自动调整」',async()=>{
    const d=await mountDock(container,makeView({groups:[
      {id:'go-main',route:'go',label:'Go 主组',limit:2,limitSource:'learned',limitMode:'auto',inFlight:0},
      {id:'ollama-main',route:'ollama',label:'Ollama 主组',limit:3,limitSource:'user',limitMode:'fixed',inFlight:0},
    ]}))
    await click(d.trigger())
    const topo=d.panel()!.querySelector<HTMLElement>('[data-sfl="topology"]')!
    expect(topo.querySelector('[data-sfl-group="go-main"]')!.textContent).toContain('在跑 0/2 · 自动')
    expect(topo.querySelector('[data-sfl-group="ollama-main"]')!.textContent).toContain('在跑 0/3 · 固定')
    expect(topo.textContent).not.toContain('自动调整')
  })
})
