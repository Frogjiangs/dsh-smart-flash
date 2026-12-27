// @vitest-environment jsdom
/**
 * 排队说明放在看得到的地方（真实 Dock/面板，纯内存视图，不触网）：
 * - 等待说明紧跟在「线路」按钮下面，全面板只有一处；是不是在等原账号都一样（0.4.30）。
 * - 已在途、用户已停止时不显示。
 * - 等额度时，小条读的就是面板那一句，不再多接半句。
 * 等待说明的文字以 formatWaitingText 为准，这里不另写一份。
 */
import {act,useSyncExternalStore} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,clock,formatWaitingText,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {Dock} from '../../../subscription/client.tsx'
import {T0,cleanups,click,fakeDirectory,makeView,mountDock,poll,setViewport,tick} from './fixture.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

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
  vi.restoreAllMocks()
})

const RESET=T0+2*3_600_000
const CAPACITY={reason:'capacity',route:'ollama',since:T0-15_000}
const QUOTA={reason:'quota_reset',route:'go',since:T0-15_000,until:RESET}
const HOME={position:1,ahead:0,paysFrom:T0+100_000}
const PLAIN={position:1,ahead:0}
const ACTIVE={route:'go',endpointId:'go-1',provider:'opencode-go',model:'deepseek-v4.1-flash',admittedAt:T0-3_000}
const LAST={route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',model:'deepseek-v4.1-flash:1214',admittedAt:T0-60_000,state:'ok',input:1_200,output:80}
/** 过一遍 asLiveView，和真实读数走同一道关。 */
const viewOf=(projection:object):LiveViewExt=>asLiveView(served(makeView({projection:projection as never})))
const say=(v:LiveViewExt,now=T0)=>formatWaitingText(v.projection!.waiting!,v.projection!.waitDetail,v,now)

const lines=()=>[...document.body.querySelectorAll<HTMLElement>('[data-sfl="waiting"]')]
const part=(name:string)=>document.body.querySelector<HTMLElement>(`[data-sfl="panel"] [data-sfl="${name}"]`)
/** 唯一一处，紧跟在线路按钮那一行后面，看得见，在额度和「本会话」之前。 */
function expectBesideRoutes(text:string):void {
  expect(lines().map(e=>e.textContent)).toEqual([text])
  const line=lines()[0]!
  expect(line.previousElementSibling?.querySelector('[data-sfl="pick-seg"]')).toBeTruthy()
  expect(line.closest('.sfl-sr')).toBeNull()
  expect(line.querySelector('.sfl-sr,button,a,input')).toBeNull()
  expect(part('session-facts')!.contains(line)).toBe(false)
}

describe('等原账号，说明放在线路按钮下面',()=>{
  it.each([['等空位',CAPACITY],['等额度',QUOTA],['线路在歇',{...CAPACITY,reason:'rate_limited'}],['查额度',{...CAPACITY,reason:'quota_check'}]])(
    '%s：只有一处，「本会话」不再重复，也不说成空闲',async(_name,waiting)=>{
      const v=viewOf({waiting,waitDetail:HOME,lastReceipt:LAST})
      const d=await mountDock(container,v)
      await click(d.trigger())
      expect(d.panel()!.getAttribute('data-sfl-narrow')).toBe('true')
      expectBesideRoutes(say(v))
      expect(part('session-facts')!.textContent).toContain('上次回答')
      expect(d.panel()!.textContent).not.toContain('现在没有进行中的消息')
    })

  it('还没有任何请求记录时，「本会话」照实说没有记录，不留空',async()=>{
    const v=viewOf({waiting:CAPACITY,waitDetail:HOME})
    const d=await mountDock(container,v)
    await click(d.trigger())
    expectBesideRoutes(say(v))
    expect(part('last-used')!.textContent).toBe('还没有请求记录')
  })

  it('排到以后说明消失，换成正在用哪个账号',async()=>{
    const d=await mountDock(container,viewOf({waiting:CAPACITY,waitDetail:HOME}))
    await click(d.trigger())
    expect(lines()).toHaveLength(1)
    d.setView(viewOf({active:ACTIVE}))
    await poll(T0+30_000)
    expect(lines()).toHaveLength(0)
    expect(part('in-flight')!.textContent).toContain('正在用')
  })
})

describe('其他情形照旧',()=>{
  it.each([['不是在等原账号',PLAIN],['旧宿主没给等位信息',undefined]])(
    '%s：说明也在线路按钮下面，不写到点会怎样',async(_name,waitDetail)=>{
      const v=viewOf({waiting:CAPACITY,...waitDetail?{waitDetail}:{}})
      const d=await mountDock(container,v)
      await click(d.trigger())
      expectBesideRoutes(say(v))
      expect(d.panel()!.textContent).not.toContain('还没空位')
      expect(part('last-used')!.textContent).toBe('还没有请求记录')
    })

  it('已在途：残留的等待信息不显示，小条只说在途',async()=>{
    const d=await mountDock(container,viewOf({active:ACTIVE,waiting:CAPACITY,waitDetail:HOME}))
    await click(d.trigger())
    expect(lines()).toHaveLength(0)
    expect(part('in-flight')!.textContent).toContain('正在用')
    expect(d.trigger().getAttribute('aria-label')).toContain('正在用 OpenCode Go')
    expect(d.trigger().getAttribute('aria-label')).not.toContain('还没空位')
  })

  it('用户停止后立刻消失，宿主还报着旧的等待也不再显示',async()=>{
    let turn={running:true,pendingSubmissions:[] as unknown[],promptAttempted:true}
    const listeners=new Set<()=>void>()
    const useSession=(<S,>(sel:(s:typeof turn)=>S)=>
      sel(useSyncExternalStore(l=>{listeners.add(l);return ()=>{listeners.delete(l)}},()=>turn))) as never
    const v=viewOf({waiting:QUOTA,waitDetail:HOME})
    const sent:string[]=[]
    const root=createRoot(container)
    cleanups.push(()=>act(()=>root.unmount()))
    await act(async()=>{
      root.render(<Dock id="s-stop" channel={async cmd=>{sent.push(cmd.kind);return v}} directory={fakeDirectory(true)}
        readOnly={false} useSession={useSession}/>)
      await tick()
    })
    const trigger=container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
    await click(trigger)
    expectBesideRoutes(say(v))
    await act(async()=>{
      turn={running:false,pendingSubmissions:[],promptAttempted:false}
      for(const l of listeners)l()
      await tick()
    })
    expect(lines()).toHaveLength(0)
    expect(trigger.getAttribute('aria-label')).toContain('当前空闲')
    expect(trigger.getAttribute('aria-label')).not.toMatch(/正在排队|还没发出/)
    // 界面只读状态，没有替用户改线路或开官方余额。
    expect(new Set(sent)).toEqual(new Set(['read']))
  })
})

describe('等额度时小条的读屏句',()=>{
  const label=async(waitDetail?:object)=>{
    const v=viewOf({waiting:QUOTA,...waitDetail?{waitDetail}:{}})
    const d=await mountDock(container,v)
    return {v,text:d.trigger().getAttribute('aria-label')!}
  }
  it.each([['有等位信息',PLAIN],['旧宿主',undefined]] as const)('%s：就是面板那一句，后面不再接别的',async(_name,detail)=>{
    const {v,text}=await label(detail)
    expect(say(v)).toContain('正在排队，不用重发。OpenCode Go 额度用完，约 '+clock(RESET)+' 恢复')
    expect(text+'；').toContain('；'+say(v)+'；')
    expect(text.split('停止')).toHaveLength(2)
  })
})
