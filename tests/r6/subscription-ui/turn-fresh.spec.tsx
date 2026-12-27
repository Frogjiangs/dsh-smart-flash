// @vitest-environment jsdom
/** 0.3.13 · turn-fresh: a quick 401 turn that ends before any inFlight/waiting snapshot is seen
 * must still read the final local snapshot before 1 s, without issuing a provider refresh. A slow
 * read held across the turn end is single-flight and only the fresh post-end read may win. */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import {useLive,type LiveState,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,deferred,makeView} from './fixture.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

function LiveProbe({channel,running,onRender}:{channel:(cmd:LiveCommand)=>Promise<LiveViewExt>;running:boolean;onRender:(live:LiveState)=>void}) {
  // Mirrors a selected/visible Flash dock with the popover closed, like the real Dock.
  const live=useLive(channel,{open:false,selected:true,running})
  onRender(live)
  return <span data-sfl="live-probe" data-next={live.view?.nextAuto?.reason??''}>{live.view?.nextAuto?.reason??''}</span>
}

const nextView=(route:'go'|'ollama',reason:string)=>served(makeView({
  nextAuto:{route,group:route==='go'?'go-main':'ollama-main',label:route==='go'?'Go 主号':'Ollama Cloud',reason},
}))
const staleView=()=>nextView('go','旧推荐')
const freshView=()=>nextView('ollama','401 后改走 Ollama')

let container:HTMLDivElement
const cleanups:(()=>void)[]=[]

beforeEach(()=>{
  vi.useFakeTimers()
  vi.setSystemTime(T0)
  container=document.createElement('div')
  document.body.append(container)
})

afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const flush=async(ms=0)=>{
  await act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
}

async function mountLive(channel:(cmd:LiveCommand)=>Promise<LiveViewExt>){
  const root:Root=createRoot(container)
  let latest:LiveState|undefined
  const render=async(running:boolean)=>{
    await act(async()=>{
      root.render(<LiveProbe channel={channel} running={running} onRender={live=>{latest=live}}/>)
      await vi.advanceTimersByTimeAsync(0)
    })
  }
  await render(false)
  await flush(0)
  let unmounted=false
  const unmount=()=>{
    if(unmounted)return
    unmounted=true
    act(()=>root.unmount())
  }
  cleanups.push(unmount)
  return {
    current:()=>latest!,
    setRunning:(running:boolean)=>render(running),
    unmount,
  }
}

describe('0.3.13 · 回合快速结束后的本地快照',()=>{
  it('旧视图仍停在成功快照、结束前没见过 inFlight/waiting 时，1 秒内拿到结尾快照且不 refresh',async()=>{
    const stale=staleView(),fresh=freshView()
    let backend:LiveViewExt=stale
    const sent:LiveCommand[]=[]
    const channel=vi.fn(async(cmd:LiveCommand)=>{
      sent.push(cmd)
      return backend
    })
    const live=await mountLive(channel)

    expect(live.current().view?.nextAuto?.reason).toBe('旧推荐')
    expect(sent).toEqual([{kind:'read'}])

    // 回合开始：read 仍拿到上次成功的旧快照。
    await live.setRunning(true)
    await flush(50)
    expect(live.current().view?.nextAuto?.reason).toBe('旧推荐')

    // 回合快速返回 401：后端快照变了，但视图从未出现过 inFlight 或 waiting。
    backend=fresh
    await live.setRunning(false)

    // 结束后不到 1 秒就必须应用结尾快照，而不是停在旧推荐。
    await flush(500)
    expect(live.current().view?.nextAuto?.route).toBe('ollama')
    expect(live.current().view?.nextAuto?.reason).toBe('401 后改走 Ollama')
    expect(live.current().view?.projection?.waiting).toBeUndefined()

    // 只做本地 read，不新增要询问上游额度的 provider refresh。
    expect(sent.every(cmd=>cmd.kind==='read')).toBe(true)
    expect(sent.filter(cmd=>cmd.kind==='refresh')).toHaveLength(0)
  })

  it('回合开始时 read 未决、结束后才返回：丢弃旧答案，单飞补读最终状态',async()=>{
    const stale=staleView(),fresh=freshView()
    const held=deferred<LiveViewExt>()
    let reads=0,active=0,maxActive=0
    const sent:LiveCommand[]=[]
    const channel=vi.fn((cmd:LiveCommand):Promise<LiveViewExt>=>{
      sent.push(cmd)
      if(cmd.kind!=='read')return Promise.resolve(stale)
      reads++
      active++
      maxActive=Math.max(maxActive,active)
      const finish=(view:LiveViewExt)=>{active--;return view}
      if(reads===1)return Promise.resolve(stale).then(finish)
      if(reads===2)return held.promise.then(finish)
      return Promise.resolve(fresh).then(finish)
    })
    const live=await mountLive(channel)

    expect(reads).toBe(1)
    expect(live.current().view?.nextAuto?.reason).toBe('旧推荐')

    // 回合开始触发立即 read；这条 read 一直未决。
    await live.setRunning(true)
    expect(reads).toBe(2)
    expect(active).toBe(1)

    // 回合在旧 read 未决时结束：不能并发再发一条重复 read。
    await live.setRunning(false)
    await flush(50)
    expect(reads).toBe(2)
    expect(active).toBe(1)
    expect(maxActive).toBe(1)

    // 旧 read 此时才返回旧快照：不能把它当成结尾状态，必须单飞补读最终状态。
    await act(async()=>{
      held.resolve(nextView('go','迟到的旧答案'))
      await vi.advanceTimersByTimeAsync(0)
    })
    await flush(0)

    expect(reads).toBe(3)
    expect(maxActive).toBe(1)
    expect(active).toBe(0)
    expect(live.current().view?.nextAuto?.route).toBe('ollama')
    expect(live.current().view?.nextAuto?.reason).toBe('401 后改走 Ollama')
    expect(sent.filter(cmd=>cmd.kind==='refresh')).toHaveLength(0)
  })

  it('保存设置时先等保存完成，再补读本地终态',async()=>{
    const save=deferred<LiveViewExt>()
    const commands:LiveCommand[]=[]
    const live=await mountLive(async cmd=>{
      commands.push(cmd)
      if(cmd.kind==='pick')return save.promise
      return commands.length<=2?staleView():freshView()
    })
    await live.setRunning(true)
    await act(async()=>{void live.current().run({kind:'pick',value:'auto'})})
    await live.setRunning(false)
    expect(commands.map(c=>c.kind)).toEqual(['read','read','pick'])
    await act(async()=>{save.resolve(staleView())})
    expect(commands.map(c=>c.kind)).toEqual(['read','read','pick','read'])
    expect(live.current().view?.nextAuto?.route).toBe('ollama')
  })

  it('卸载后旧 read 才返回，不再发出晚到补读请求',async()=>{
    const stale=staleView()
    const held=deferred<LiveViewExt>()
    let reads=0
    const channel=vi.fn((cmd:LiveCommand):Promise<LiveViewExt>=>{
      if(cmd.kind!=='read')return Promise.resolve(stale)
      reads++
      return reads===1?Promise.resolve(stale):held.promise
    })
    const live=await mountLive(channel)
    expect(reads).toBe(1)

    await live.setRunning(true)
    expect(reads).toBe(2)
    await live.setRunning(false)
    live.unmount()

    await act(async()=>{await vi.advanceTimersByTimeAsync(1_000)})
    expect(reads).toBe(2)

    await act(async()=>{
      held.resolve(stale)
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(reads).toBe(2)
  })
})
