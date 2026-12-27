// @vitest-environment jsdom
/** 0.3.11 · pending-notice: 仅稳定空闲、选 Flash 且 next-turn 保留用户消息时，延迟出现待发提醒；
 * 运行中、只读、缺宿主 hook、非用户通知不出现，清空或切会话立即消失。Fake timers，无真实 DSH。 */
import {act,useSyncExternalStore,type ComponentProps} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {PendingDock,PendingNotice} from '../../../subscription/client-pending.tsx'
import {T0,fakeDirectory} from './fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

interface SessionSnapshot {
  running: boolean
  pendingSubmissions: unknown[]
  promptAttempted: boolean
}

function fakeSession(initial: Partial<SessionSnapshot>={}) {
  let snapshot: SessionSnapshot={running:false,pendingSubmissions:[],promptAttempted:false,...initial}
  const listeners=new Set<()=>void>()
  const subscribe=(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}}
  const getSnapshot=()=>snapshot
  const useSession=<Selected,>(selector?:(state:SessionSnapshot)=>Selected):Selected|SessionSnapshot=>{
    const current=useSyncExternalStore(subscribe,getSnapshot,getSnapshot)
    return selector?selector(current):current
  }
  return {
    useSession:useSession as never,
    set(update:Partial<SessionSnapshot>) {
      snapshot={...snapshot,...update}
      for(const listener of listeners)listener()
    },
  }
}

type Inbox={'next-turn':unknown[];'next-step':unknown[]}
const inbox=(nextTurn:unknown[]=[],nextStep:unknown[]=[]):Inbox=>({'next-turn':nextTurn,'next-step':nextStep})

function fakeProjection(initial: Inbox=inbox()) {
  let snapshot=initial
  const listeners=new Set<()=>void>()
  const subscribe=(listener:()=>void)=>{listeners.add(listener);return ()=>{listeners.delete(listener)}}
  const getSnapshot=()=>snapshot
  const useProjection=(name:string,selector?:(value:Inbox)=>unknown)=>{
    if(name!=='inbox')throw new Error('unexpected projection: '+name)
    const current=useSyncExternalStore(subscribe,getSnapshot,getSnapshot)
    return selector?selector(current):current
  }
  return {
    useProjection:useProjection as never,
    set(next:Inbox) {
      snapshot=next
      for(const listener of listeners)listener()
    },
  }
}

/** 普通用户消息：正文 getter 抛错，任何正文读取都会让测试失败。 */
function userMessage(id='msg-1') {
  return {
    role:'user',
    id,
    source:{kind:'user',rpcId:'test-1'},
    get content(): never {throw new Error('待发提醒不应读取消息正文')},
  }
}

function toolMessage() {
  return {
    role:'user',
    id:'tool-1',
    source:{kind:'tool',rpcId:'test-tool'},
    get content(): never {throw new Error('待发提醒不应读取工具注入正文')},
  }
}

type NoticeProps=ComponentProps<typeof PendingNotice>

interface Stores {
  session?: ReturnType<typeof fakeSession>
  projection?: ReturnType<typeof fakeProjection>
  directory?: ReturnType<typeof fakeDirectory>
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

async function mountNotice(props: Partial<NoticeProps>={},stores: Stores={}) {
  const session=stores.session??fakeSession()
  const projection=stores.projection??fakeProjection(inbox([userMessage()]))
  const directory=stores.directory??fakeDirectory(true)
  const host=document.createElement('div')
  container.append(host)
  const root:Root=createRoot(host)
  let current: Partial<NoticeProps>={
    id:'sess-pending',
    readOnly:false,
    directory,
    useSession:session.useSession,
    useProjection:projection.useProjection,
    ...props,
  }
  const rerender=async(next: Partial<NoticeProps>={})=>{
    current={...current,...next}
    await act(async()=>{
      root.render(<PendingNotice {...(current as NoticeProps)}/>)
      await vi.advanceTimersByTimeAsync(0)
    })
  }
  await rerender()
  let unmounted=false
  const unmount=()=>{
    if(unmounted)return
    unmounted=true
    act(()=>root.unmount())
    host.remove()
  }
  cleanups.push(unmount)
  return {
    session,projection,directory,unmount,rerender,
    notice:()=>host.querySelector<HTMLElement>('[data-sfl="pending-notice"]'),
  }
}

describe('0.3.11 · 待发消息提醒',()=>{
  it('稳定空闲且选 Flash 时，短于 250ms 不出现，1200ms 出现待发与另开会话',async()=>{
    const d=await mountNotice()
    expect(d.notice()).toBeNull()

    await flush(249)
    expect(d.notice()).toBeNull()

    await flush(951)
    const notice=d.notice()
    expect(notice).not.toBeNull()
    expect(notice!.textContent).toContain('还有消息没发出')
    expect(notice!.textContent).toContain('新开一个对话')
  })

  it('running=true 不提醒，转为空闲后仍需等待稳定再出现',async()=>{
    const d=await mountNotice({}, {session:fakeSession({running:true})})
    await flush(1500)
    expect(d.notice()).toBeNull()

    await act(()=>{d.session.set({running:false})})
    await flush(249)
    expect(d.notice()).toBeNull()
    await flush(951)
    expect(d.notice()).not.toBeNull()
  })

  it('非 Flash、只读、无宿主 hook、非用户通知或 next-step 消息都不出现',async()=>{
    const nonFlash=await mountNotice({}, {directory:fakeDirectory(false)})
    const readOnly=await mountNotice({readOnly:true})
    const noSession=await mountNotice({useSession:undefined})
    const noProjection=await mountNotice({useProjection:undefined})
    const injected=await mountNotice({}, {projection:fakeProjection(inbox([toolMessage()]))})
    const nextStep=await mountNotice({}, {projection:fakeProjection(inbox([], [userMessage('msg-step')]))})

    await flush(1500)
    for(const d of [nonFlash,readOnly,noSession,noProjection,injected,nextStep]){
      expect(d.notice()).toBeNull()
    }
  })

  it('清空 next-turn 或切到另一会话后立即消失',async()=>{
    const cleared=await mountNotice()
    await flush(1200)
    expect(cleared.notice()).not.toBeNull()
    act(()=>{cleared.projection.set(inbox())})
    expect(cleared.notice()).toBeNull()

    const switched=await mountNotice()
    await flush(1200)
    expect(switched.notice()).not.toBeNull()
    const otherSession=fakeSession()
    const otherProjection=fakeProjection(inbox([userMessage('msg-other')]))
    await switched.rerender({
      id:'sess-other',
      useSession:otherSession.useSession,
      useProjection:otherProjection.useProjection,
    })
    expect(switched.notice()).toBeNull()
  })

  it('排除后台桥接输入和带外部身份的消息',async()=>{
    const background=await mountNotice({}, {projection:fakeProjection(inbox([{role:'user',source:{kind:'user'}}]))})
    const delegated=await mountNotice({}, {projection:fakeProjection(inbox([{role:'user',source:{kind:'user',rpcId:'foreign',principal:{}}}]))})
    await flush(1200)
    expect(background.notice()).toBeNull()
    expect(delegated.notice()).toBeNull()
  })

  it('实际挂载位置仅在有权限且连接就绪时显示，不主动加载目录',async()=>{
    const session=fakeSession(),projection=fakeProjection(inbox([userMessage()])),directory=fakeDirectory(true)
    const root=createRoot(container)
    cleanups.push(()=>act(()=>root.unmount()))
    const render=async(online:boolean,allowed:boolean)=>{
      const connection={getSnapshot:()=>online?'connected':'disconnected',subscribe:()=>()=>{}}
      await act(async()=>root.render(<PendingDock id="one" readOnly={false} directory={directory}
        connection={connection as never} useAccess={()=>allowed}
        useSession={session.useSession} useProjection={projection.useProjection}/>))
    }
    await render(true,true)
    await flush(1200)
    expect(container.textContent).toContain('还有消息没发出')
    await render(false,true)
    expect(container.textContent).toBe('')
    await render(true,false)
    await flush(1200)
    expect(container.textContent).toBe('')
    expect(directory.load).not.toHaveBeenCalled()
  })

  it('transcript 的 pendingSubmissions 未清时仍按空闲提醒',async()=>{
    const d=await mountNotice({}, {
      session:fakeSession({running:false,pendingSubmissions:[{requestId:'transcript-leftover'}]}),
    })
    await flush(1200)
    expect(d.notice()).not.toBeNull()
    expect(d.notice()!.textContent).toContain('还有消息没发出')
  })
})
