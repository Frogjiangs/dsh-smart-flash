// @vitest-environment jsdom
/** R6 · wait-poll: while a conversation turn is running but the live view still shows neither an
 * in-flight request nor a queue, the dock polls every 2 s; a send triggers an immediate read and a
 * follow-up ~1 s later; idle cadence stays 5 s (panel open) / 15 s (button only). Fake clock only. */
import {act,useSyncExternalStore} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {Dock} from '../../../subscription/client.tsx'
import {T0,fakeDirectory,makeView} from './fixture.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

interface SessionSnapshot {
  running: boolean
  pendingSubmissions: unknown[]
  promptAttempted: boolean
}

/** A minimal fake of DSH's session snapshot store and its `useSession` selector hook. */
function fakeSession() {
  let snapshot: SessionSnapshot={running:false,pendingSubmissions:[],promptAttempted:false}
  const listeners=new Set<()=>void>()
  const subscribe=(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}}
  const getSnapshot=()=>snapshot
  const useSession=<Selected,>(selector:(s:SessionSnapshot)=>Selected):Selected=>{
    const current=useSyncExternalStore(subscribe,getSnapshot,getSnapshot)
    return selector(current)
  }
  return {
    useSession:useSession as never,
    set(update:Partial<SessionSnapshot>) {
      snapshot={...snapshot,...update}
      for(const listener of listeners)listener()
    },
  }
}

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

async function mountDock(channel:(cmd:LiveCommand)=>Promise<LiveViewExt>,session=fakeSession()) {
  const root:Root=createRoot(container)
  await act(async()=>{
    root.render(<Dock id="sess-wait-poll" channel={channel} directory={fakeDirectory(true)}
      readOnly={false} useSession={session.useSession}/>)
    await vi.advanceTimersByTimeAsync(0)
  })
  cleanups.push(()=>{act(()=>root.unmount())})
  return {
    session,
    trigger:()=>container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
  }
}

function idleView():LiveViewExt { return served(makeView()) }

function waitingView():LiveViewExt {
  return served(makeView({
    projection:{waiting:{reason:'capacity',since:T0,until:T0+60_000}} as never,
  }))
}

describe('R6 · 排队感知轮询',()=>{
  it('发出后 2 秒内显示排队（对话在跑、视图既无在途也无排队）',async()=>{
    const session=fakeSession()
    let sent=false
    let postReads=0
    const channel=vi.fn(async(cmd:LiveCommand)=>{
      if(cmd.kind!=='read')return idleView()
      if(sent){
        postReads++
        // The Host only learns of the queue a couple of reads after the send: the 2 s poll catches it.
        return postReads>=3?waitingView():idleView()
      }
      return idleView()
    })
    const d=await mountDock(channel,session)
    expect(d.trigger().textContent).not.toContain('排队')
    const initialReads=channel.mock.calls.filter(([cmd])=>cmd.kind==='read').length

    sent=true
    await act(async()=>{
      session.set({running:true,pendingSubmissions:[{requestId:'r1'}],promptAttempted:true})
      await vi.advanceTimersByTimeAsync(0)
    })
    // Immediate read at the send moment.
    expect(channel.mock.calls.filter(([cmd])=>cmd.kind==='read').length).toBe(initialReads+1)
    expect(postReads).toBe(1)

    // ~1 s later: one follow-up read.
    await flush(1000)
    expect(postReads).toBe(2)
    expect(d.trigger().textContent).not.toContain('排队')

    // At 2 s the fast poll reads again and the queue shows up within 2 seconds of sending.
    await flush(1000)
    expect(postReads).toBe(3)
    expect(d.trigger().textContent).toContain('排队')
    expect(d.trigger().getAttribute('aria-label')).toContain('排队')
    expect(d.trigger().getAttribute('data-sfl-waiting')).toBe('capacity')
  })

  it('空闲时 15 秒内只读一次（不因对话状态而加速）',async()=>{
    const session=fakeSession()
    const channel=vi.fn(async(_cmd:LiveCommand)=>idleView())
    await mountDock(channel,session)
    const reads=()=>channel.mock.calls.filter(([cmd])=>cmd.kind==='read').length
    const base=reads()
    expect(base).toBe(1)

    await flush(14_999)
    expect(reads()).toBe(base)
    await flush(1)
    expect(reads()).toBe(base+1)

    await flush(14_999)
    expect(reads()).toBe(base+1)
    await flush(1)
    expect(reads()).toBe(base+2)
  })

  it('对话跑完后恢复原来的 15 秒频率',async()=>{
    const session=fakeSession()
    const channel=vi.fn(async(_cmd:LiveCommand)=>idleView())
    const d=await mountDock(channel,session)
    const reads=()=>channel.mock.calls.filter(([cmd])=>cmd.kind==='read').length
    const base=reads()

    // Running a turn with no in-flight/queued view: fast 2 s cadence.
    await act(async()=>{
      session.set({running:true,pendingSubmissions:[],promptAttempted:true})
      await vi.advanceTimersByTimeAsync(0)
    })
    await flush(2000)
    const afterRunning=reads()
    expect(afterRunning).toBeGreaterThanOrEqual(base+2)
    expect(afterRunning).toBe(base+3)

    // Turn ends: the dock drops back to the idle 15 s cadence (no 2 s reads any more).
    await act(async()=>{
      session.set({running:false,pendingSubmissions:[]})
      await vi.advanceTimersByTimeAsync(0)
    })
    const afterTurn=reads()
    // Even a fast turn can change the account's availability. Re-read locally once.
    expect(afterTurn).toBe(afterRunning+1)

    await flush(14_999)
    expect(reads()).toBe(afterTurn)
    await flush(1)
    expect(reads()).toBe(afterTurn+1)
    expect(d.trigger().textContent).not.toContain('排队')
  })
})
