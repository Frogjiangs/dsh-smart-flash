import {useEffect,useState,useSyncExternalStore,type JSX} from 'react'
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {ConnectionStateSource} from '@deepseek-ai/dsh-client-connection/client'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {SessionStandardProps} from '@deepseek-ai/dsh-client-ui-slots/client'
import {useModel,useQuotaWait} from './client-live.tsx'
import {t,useLocale} from './client-i18n.ts'

type NoticeProps={
  id:string
  readOnly:boolean
  canResume?:boolean
  directory?:ModelDirectory
  useSession?:SessionStandardProps['useSession']
  useProjection?:SessionStandardProps['useProjection']
}

/** The host can retain the last projection while reconnecting. Follow its local state and Send permission. */
export function PendingDock({id,readOnly,directory,useSession,useProjection,useAccess,connection,resumeQueue}:NoticeProps&{
  resumeQueue?:boolean|Promise<boolean>
  useAccess:SessionStandardProps['useAccess']
  connection?:ConnectionStateSource
}):JSX.Element|null {
  useLocale()
  const canSend=useAccess('session/prompt')
  const [supported,setSupported]=useState(resumeQueue===true)
  useEffect(()=>{
    let live=true
    void Promise.resolve(resumeQueue).then(value=>{if(live)setSupported(value===true)})
    return ()=>{live=false}
  },[resumeQueue])
  const state=useSyncExternalStore(
    listener=>connection?.subscribe(listener)??(()=>{}),
    ()=>connection?.getSnapshot(),
  )
  if(!canSend||state!=='connected')return null
  const props={id,readOnly,directory,useSession,useProjection}
  return supported?<ResumeNotice {...props} useAccess={useAccess}/>:<PendingNotice {...props}/>
}

/** Above the composer: this message waits for a quota. Below it there is only room for DSH's own counters. */
export function QuotaWaitLine({id,readOnly}:Pick<NoticeProps,'id'|'readOnly'>):JSX.Element|null {
  useLocale()
  const text=useQuotaWait(id)
  return text&&!readOnly?<div className="sfl sfl-pending-notice" data-sfl="quota-wait" role="status">{text}</div>:null
}

// DSH 0.3 grants the local owner unknown actions too. Check the method before its permission.
function ResumeNotice({useAccess,...props}:NoticeProps&{useAccess:SessionStandardProps['useAccess']}):JSX.Element|null {
  const canResume=useAccess('session/resumeQueue' as Parameters<typeof useAccess>[0])
  return <PendingNotice {...props} canResume={canResume}/>
}

export function PendingNotice({id,readOnly,directory,useSession,useProjection,canResume=false}:NoticeProps):JSX.Element|null {
  if(!id||readOnly||!directory||!useSession||!useProjection)return null
  return <SessionNotice key={id} canResume={canResume} id={id} directory={directory} useSession={useSession} useProjection={useProjection}/>
}

function SessionNotice({id,directory,useSession,useProjection,canResume}:Required<Omit<NoticeProps,'readOnly'>>):JSX.Element|null {
  const model=useModel(directory,false)
  // The hooks are scoped to this slot. Reject stale or unopened sessions when lifecycle fields are supplied.
  const idle=useSession(s=>s?.running===false&&(s.sessionId===undefined||s.sessionId===id)&&
    (s.openState===undefined||s.openState==='open')&&!s.openError&&!s.removed&&!s.subagent&&!s.blank&&!s.awaitingFirstTurn)
  if(!idle||!model.selected)return null
  const choice=directory.store.getSnapshot()
  if(choice.status!=='ready'||choice.routable===false)return null
  return <QueuedInput useProjection={useProjection} canResume={canResume}/>
}

function userInput(item:unknown):boolean {
  if(!item||typeof item!=='object'||!('role' in item)||item.role!=='user'||!('source' in item))return false
  const source=item.source
  // Local prompt admission carries a request ID. Background jobs can also have kind=user.
  return !!source&&typeof source==='object'&&'kind' in source&&source.kind==='user'&&
    'rpcId' in source&&typeof source.rpcId==='string'&&source.rpcId.length>0&&
    !('principal' in source&&source.principal!=null)
}

function QueuedInput({useProjection,canResume}:Pick<SessionStandardProps,'useProjection'>&{canResume:boolean}):JSX.Element|null {
  // A transcript echo may still own the queued message. Only the host inbox decides whether it remains.
  const pending=useProjection('inbox',inbox=>{
    const queue=inbox?.['next-turn']
    return Array.isArray(queue)&&queue.some(userInput)
  })
  return pending?<DelayedNotice canResume={canResume}/>:null
}

function DelayedNotice({canResume}:{canResume:boolean}):JSX.Element|null {
  useLocale()
  const [visible,setVisible]=useState(false)
  useEffect(()=>{
    const timer=setTimeout(()=>setVisible(true),800)
    return ()=>clearTimeout(timer)
  },[])
  if(!visible)return null
  return <div className="sfl sfl-pending-notice" data-sfl="pending-notice" role="status">
    {canResume?t('还有消息没发出。可以在队列中编辑或删除消息，按发送按钮继续发送。','A message is queued. Edit or remove it in the queue, or press Send to resume.')
      :t('还有消息没发出，再发时可能先发它。想跳过就新开一个对话。','A message is still queued and may be sent first on your next send. Start a new chat to skip it.')}
  </div>
}
