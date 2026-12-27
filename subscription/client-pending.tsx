import {useEffect,useState,useSyncExternalStore,type JSX} from 'react'
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {ConnectionStateSource} from '@deepseek-ai/dsh-client-connection/client'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {SessionStandardProps} from '@deepseek-ai/dsh-client-ui-slots/client'
import {useModel} from './client-live.tsx'
import {t,useLocale} from './client-i18n.ts'

type NoticeProps={
  id:string
  readOnly:boolean
  directory?:ModelDirectory
  useSession?:SessionStandardProps['useSession']
  useProjection?:SessionStandardProps['useProjection']
}

/** The host can retain the last projection while reconnecting. Follow its local state and Send permission. */
export function PendingDock({id,readOnly,directory,useSession,useProjection,useAccess,connection}:NoticeProps&{
  useAccess:SessionStandardProps['useAccess']
  connection?:ConnectionStateSource
}):JSX.Element|null {
  useLocale()
  const canSend=useAccess('session/prompt')
  const state=useSyncExternalStore(
    listener=>connection?.subscribe(listener)??(()=>{}),
    ()=>connection?.getSnapshot(),
  )
  if(!canSend||state!=='connected')return null
  return <PendingNotice id={id} readOnly={readOnly} directory={directory} useSession={useSession} useProjection={useProjection}/>
}

export function PendingNotice({id,readOnly,directory,useSession,useProjection}:NoticeProps):JSX.Element|null {
  if(!id||readOnly||!directory||!useSession||!useProjection)return null
  return <SessionNotice key={id} id={id} directory={directory} useSession={useSession} useProjection={useProjection}/>
}

function SessionNotice({id,directory,useSession,useProjection}:Required<Omit<NoticeProps,'readOnly'>>):JSX.Element|null {
  const model=useModel(directory,false)
  // The hooks are scoped to this slot. Reject stale or unopened sessions when lifecycle fields are supplied.
  const idle=useSession(s=>s?.running===false&&(s.sessionId===undefined||s.sessionId===id)&&
    (s.openState===undefined||s.openState==='open')&&!s.openError&&!s.removed&&!s.subagent&&!s.blank&&!s.awaitingFirstTurn)
  if(!idle||!model.selected)return null
  const choice=directory.store.getSnapshot()
  if(choice.status!=='ready'||choice.routable===false)return null
  return <QueuedInput useProjection={useProjection}/>
}

function userInput(item:unknown):boolean {
  if(!item||typeof item!=='object'||!('role' in item)||item.role!=='user'||!('source' in item))return false
  const source=item.source
  // Local prompt admission carries a request ID. Background jobs can also have kind=user.
  return !!source&&typeof source==='object'&&'kind' in source&&source.kind==='user'&&
    'rpcId' in source&&typeof source.rpcId==='string'&&source.rpcId.length>0&&
    !('principal' in source&&source.principal!=null)
}

function QueuedInput({useProjection}:Pick<SessionStandardProps,'useProjection'>):JSX.Element|null {
  // A transcript echo may still own the queued message. Only the host inbox decides whether it remains.
  const pending=useProjection('inbox',inbox=>{
    const queue=inbox?.['next-turn']
    return Array.isArray(queue)&&queue.some(userInput)
  })
  return pending?<DelayedNotice/>:null
}

function DelayedNotice():JSX.Element|null {
  useLocale()
  const [visible,setVisible]=useState(false)
  useEffect(()=>{
    const timer=setTimeout(()=>setVisible(true),800)
    return ()=>clearTimeout(timer)
  },[])
  if(!visible)return null
  return <div className="sfl sfl-pending-notice" data-sfl="pending-notice" role="status">{t('还有消息没发出，再发时可能先发它。想跳过就新开一个对话。','A message is still queued and may be sent first on your next send. Start a new chat to skip it.')}</div>
}
