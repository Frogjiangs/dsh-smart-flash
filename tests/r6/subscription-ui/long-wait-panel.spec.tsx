// @vitest-environment jsdom
/** 一条消息排几个小时：窗口最小化、切到别的对话再回来，等待那句话还在，时间照实。真实 Dock/面板，纯内存视图，不触网。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,makeView,mountDock,poll,setViewport} from './fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

const HOUR=3_600_000
let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,780)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  Object.defineProperty(document,'hidden',{configurable:true,value:false})
  vi.restoreAllMocks()
})
const queued=():LiveViewExt=>asLiveView(makeView({projection:{
  waiting:{reason:'capacity',route:'go',since:T0-15_000},waitDetail:{position:1,ahead:0},
} as never}))
const said=()=>[...document.body.querySelectorAll('[data-sfl="waiting"]')].map(e=>e.textContent)

describe('排了几个小时',()=>{
  it('窗口最小化 3 小时再打开：马上重读，写已等 3 小时',async()=>{
    const d=await mountDock(container,queued())
    await click(d.trigger())
    expect(said()).toEqual([expect.stringContaining('已等 15 秒')])
    const reads=d.sent.length
    Object.defineProperty(document,'hidden',{configurable:true,value:true})
    await poll(T0+HOUR)
    expect(d.sent.length,'看不见时不读').toBe(reads)
    Object.defineProperty(document,'hidden',{configurable:true,value:false})
    await poll(T0+3*HOUR)
    expect(d.sent.length).toBe(reads+1)
    expect(said()).toEqual([expect.stringContaining('已等 3 小时')])
  })
  it('切到别的对话再切回来：等待还在，从发出那一刻算，不从零重来',async()=>{
    const first=await mountDock(container,queued())
    first.unmount()
    vi.spyOn(Date,'now').mockReturnValue(T0+2*HOUR)
    const other=await mountDock(container,asLiveView(makeView()),{id:'other'})
    await click(other.trigger())
    expect(said()).toEqual([])
    other.unmount()
    const back=await mountDock(container,queued())
    await click(back.trigger())
    expect(said()).toEqual([expect.stringContaining('已等 2 小时')])
    expect(back.trigger().getAttribute('aria-label')).toContain('已等 2 小时')
  })
  it('别的对话在排队、这里没有请求：防睡眠不说“刚忙完，几分钟后放开”',async()=>{
    const d=await mountDock(container,asLiveView({...makeView(),keepAwake:{enabled:true,state:'active'}}))
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const note=d.panel()!.querySelector('[data-sfl="keep-awake-note"]')!.textContent
    expect(note).toBe('正在拦着电脑自动睡眠。请求都结束后，过几分钟就放开。')
  })
})
