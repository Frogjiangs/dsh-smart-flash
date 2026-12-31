import {useEffect,useState,useSyncExternalStore,type JSX} from 'react'
import type {} from '@deepseek-ai/dsh-agent/types'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {ConnectionStateSource} from '@deepseek-ai/dsh-client-connection/client'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {SessionStandardProps} from '@deepseek-ai/dsh-client-ui-slots/client'
import {accountName,isAuxiliaryReceipt,isUnnamed,recentReceipts,routeName,safeRawText,useModel,useQuotaWait,type DispatchFact,type LiveViewExt} from './client-live.tsx'
import {isEn,t,trBuiltinName,useLocale} from './client-i18n.ts'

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

/** The line above the composer when DSH's compaction drops the user's own messages without a summary. */
export function leftOutText(view:LiveViewExt,idle:boolean):string|undefined {
  const o=view.leftOut
  if(!o||(o.when==='next'&&!idle))return undefined
  const size=isEn()?`${o.messages} earlier message${o.messages>1?'s':''} (about ${Math.max(1,Math.round(o.chars/1000))}k characters)`
    :`前面的 ${o.messages} 条消息（约 ${o.chars>=10_000?Math.round(o.chars/10_000)+' 万':o.chars+' '}字符）`
  const names=[...new Set((o.small??[]).flatMap(id=>{
    const e=view.endpoints.find(x=>x.id===id),line=e?routeName(e.route,view):'',{groups}=view.endpointPlan
    if(!e)return []
    // The first account of a provider has no name of its own. Beside a second one it is called what the manage page calls it.
    const first=e.label===line&&groups.some(g=>g.id===e.group&&isUnnamed(g.label,g))&&groups.some(g=>g.route===e.route&&g.id!==e.group)
    return [accountName(line,e.id,first?t('默认账号','Default account'):trBuiltinName(safeRawText(e.label,48)??''))]
  }))]
  const steps=[
    o.pays?t('关掉面板左下角的「官方余额」以免扣费','turn off Official Balance at the bottom left of the panel to avoid charges'):'',
    names.length>1?t(`到「管理线路和账号」把 ${names.join('、')} 这 ${names.length} 个小窗口账号都停用，聊完再打开`,
      `in Manage routes and accounts, disable ${names.length===2?'both':'all '+names.length} accounts with smaller windows (${names.join(', ')}) until you finish this chat`)
    :names.length?t(`到「管理线路和账号」停用窗口较小的 ${names.join('、')}，这个对话聊完再打开`,`disable ${names.join(', ')} (smaller context window) in Manage routes and accounts until you are done with this chat`):'',
    o.preset?t('把「自动压缩前文」改成「长文」','set Auto context compaction to Long'):'',
  ].filter(Boolean).join(t('，再',', then '))
  if(o.when==='next')return t(`再发一条，DSH 就会先压缩对话，${size}会整条丢掉，模型不再看得到。`,`Your next message makes DSH compact this chat. ${size} will be dropped and the model will no longer see them. `)
    +(steps?t(`想留住就先${steps}。`,`To keep them, first ${steps}.`):t('想接着问原文，请新开对话，把材料拆成几份发。','To keep asking about them, start a new chat and send the text in parts.'))
  return t(`DSH 压缩对话时丢掉了${size}，模型看不到原文，只剩后面的回答。`,`DSH dropped ${size} while compacting. The model no longer sees them, only the replies after them. `)
    +(steps?t(`想接着问就先${steps}，再把原文重发一遍。`,`To go on asking about them, first ${steps}, then send the text again.`):t('想接着问原文，请新开对话，把材料拆成几份发。','To go on asking about them, start a new chat and send the text in parts.'))
}

/** A one-token reply is only a problem if the provider explicitly stopped at the limit. */
export function limitedReplyText(view:LiveViewExt,last?:DispatchFact):string|undefined {
  if(last?.state!=='ok'||last.tokenLimit!=='output'||last.output!==1)return undefined
  const latest=recentReceipts(view,30).find(r=>!isAuxiliaryReceipt(r))
  if(latest?.state!=='ok'||latest.tokenLimit!=='output'||latest.output!==1)return undefined
  if(view.projection.lastDispatch?.admittedAt!==last.at)return undefined
  return t('上一条回答只生成了 1 个 token 就达到输出上限。请缩短材料，或新开对话分段发送。',
    'The last reply stopped after 1 token at the output limit. Shorten your message or start a new chat and send it in parts.')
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
