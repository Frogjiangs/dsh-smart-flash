// @vitest-environment jsdom
/** R6 · turn-poll: while a conversation turn is running, the dock keeps polling every 2 s even
 * when an in-flight request is already visible, so a mid-turn switch to the official balance
 * shows up in the trigger within 2 s; idle cadence stays 15 s (button only). Fake clock only. */
import {act,useSyncExternalStore} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {served} from './served.ts'
import {Dock} from '../../../subscription/client.tsx'
import {T0,fakeDirectory,makeView,planWithOfficial,statusesOf} from './fixture.tsx'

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
    root.render(<Dock id="sess-turn-poll" channel={channel} directory={fakeDirectory(true)}
      readOnly={false} useSession={session.useSession}/>)
    await vi.advanceTimersByTimeAsync(0)
  })
  cleanups.push(()=>{act(()=>root.unmount())})
  return {
    session,
    trigger:()=>container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
  }
}

const p=planWithOfficial(true)
const goRun=()=>served(makeView({endpointPlan:p,endpoints:statusesOf(p),receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'running',at:T0-1_000}]} as never))
const offRun=()=>served(makeView({endpointPlan:p,endpoints:statusesOf(p),receipts:[{route:'deepseek-api',endpointId:'deepseek-api-1',label:'DeepSeek 官方余额',provider:'deepseek',state:'running',at:T0-1_000}]} as never))

describe('R6 · 一轮里换线轮询',()=>{
  it('一轮里中途换到官方，2 秒内小条出现「官方」',async()=>{
    const session=fakeSession()
    let current='go'
    const channel=vi.fn(async(_cmd:LiveCommand)=>current==='go'?goRun():offRun())
    const d=await mountDock(channel,session)

    await act(async()=>{
      session.set({running:true,pendingSubmissions:[],promptAttempted:true})
      await vi.advanceTimersByTimeAsync(0)
    })
    await flush(1000)
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')).toBeNull()

    current='off'
    await flush(2000)
    expect(d.trigger().querySelector('[data-sfl="entry-payg"]')?.textContent).toBe('官方')
    expect(d.trigger().getAttribute('data-sfl-inflight')).toBe('deepseek-api')
  })

  it('没有对话在跑时还是 15 秒一读',async()=>{
    const session=fakeSession()
    const channel=vi.fn(async(_cmd:LiveCommand)=>goRun())
    await mountDock(channel,session)
    const reads=()=>channel.mock.calls.filter(([cmd])=>cmd.kind==='read').length
    const base=reads()
    expect(base).toBe(1)

    await flush(14_999)
    expect(reads()).toBe(base)
    await flush(1)
    expect(reads()).toBe(base+1)
  })
})
