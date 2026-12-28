/** The way from the panel to the card that connects other coding tools. That card lives in DSH's settings, where few
 * people look. While the gateway runs, the same line tells how many tools are connected and whether one is at work. */
import {useEffect,useRef,useState,type JSX,type MouseEvent} from 'react'
import type {EndpointConfig,EndpointPlan} from '../src/endpoints.ts'
import {asGatewayStatus,missingWord} from './client-gateway.tsx'
import {t,useLocale} from './client-i18n.ts'
import {openDshModelSettings} from './client-open-settings.ts'
import {ChevronIcon,type Tone} from './client-ui.tsx'
import type {GatewayCall,GatewayStatus} from './gateway-contract.ts'

const POLL_MS=5000,ARRIVE_MS=10_000
let leftAt=0
/** Asked once by the settings page as it opens: did the user come through the line below? */
export function cameForTools():boolean {
  const recent=leftAt>0&&performance.now()-leftAt<ARRIVE_MS
  leftAt=0
  return recent
}

function words(s:GatewayStatus|undefined):{text:string;tone?:Tone} {
  if(!s||(s.phase==='off'&&!s.errorCode))return {text:t('接 Claude Code、Codex 等工具','Connect Claude Code, Codex and more')}
  const say=(zh:string,en:string,tone?:Tone)=>({text:t('编程工具：'+zh,'Coding tools: '+en),...tone?{tone}:{}}),n=s.clients.length
  if(s.errorCode&&s.errorCode!=='NO_ELIGIBLE_MODEL'||s.phase==='error')return say('网关出错','gateway error','bad')
  if(s.phase!=='running')return s.phase==='starting'?say('网关启动中…','gateway starting…'):say('网关停止中…','gateway stopping…')
  if(!s.models.length)return missingWord(s)?say('还差一步','one step left','warn'):say('没有可用模型','no eligible models','warn')
  if(!n)return say('网关开着，还没接工具','gateway on, none connected')
  return s.activeClients?say(`接了 ${n} 个，${s.activeClients} 个在用`,`${n} connected, ${s.activeClients} in use`):say(`接了 ${n} 个，现在没在用`,`${n} connected, none in use`)
}

/** Read once, again when `about` changes, and again and again while the gateway runs. */
function useStatus(call:GatewayCall|undefined,about=''):GatewayStatus|undefined {
  const [status,setStatus]=useState<GatewayStatus>(),known=useRef(about)
  const running=status!==undefined&&(status.phase!=='off'&&status.phase!=='error'||status.reopens===true)
  useEffect(()=>{
    let here=true
    const read=async()=>{
      const next=asGatewayStatus(await call?.({kind:'gatewayStatus'}).catch(()=>undefined))
      if(here&&next)setStatus(old=>old&&old.revision>next.revision?old:next)
    }
    if(!running||known.current!==about)void read()
    known.current=about
    const timer=running?setInterval(()=>{if(!document.hidden)void read()},POLL_MS):undefined
    return ()=>{here=false;clearInterval(timer)}
  },[call,running,about])
  return status
}

/** One click to the card on DSH's settings page, and where it is when that does not work. */
function useWayThere(onOpened:()=>void) {
  const [opening,setOpening]=useState(false),[failed,setFailed]=useState(false),going=useRef<AbortController|null>(null)
  useEffect(()=>()=>going.current?.abort(),[])
  const open=async(e:MouseEvent<HTMLButtonElement>)=>{
    if(going.current)return
    const trip=going.current=new AbortController()
    setOpening(true);setFailed(false)
    leftAt=performance.now()
    const ok=await openDshModelSettings(e.currentTarget.ownerDocument,{page:'smart-flash-live',signal:trip.signal}).catch(()=>false)
    if(!ok)leftAt=0
    if(trip.signal.aborted)return
    going.current=null
    setOpening(false)
    if(ok)onOpened();else setFailed(true)
  }
  return {opening,open,manual:failed&&<p className="sfl-note" role="status" data-sfl="tools-entry-manual">{t('没能自动打开。请点左下角「更多 → 设置 → Flash 1214 · 订阅线路」。',
    'Could not open it automatically. At the bottom left, go to More → Settings → Flash 1214 · Subscription Routes.')}</p>}
}

export function ToolsEntry({call,onOpened}:{call:GatewayCall;onOpened:()=>void}):JSX.Element {
  useLocale()
  const {text,tone}=words(useStatus(call)),{opening,open,manual}=useWayThere(onOpened)
  return <>
    <button type="button" className="sfl-foot-link sfl-tools-entry" data-sfl="tools-entry" aria-disabled={opening||undefined} aria-busy={opening||undefined} onClick={e=>void open(e)}>
      <span className={tone==='warn'?'sfl-warn-text':tone==='bad'?'sfl-bad-text':undefined} data-tone={tone}>{text}</span><ChevronIcon/></button>
    {manual}
  </>
}

/** For the accounts page: DSH uses this account, but other tools wait for the user's word on the card. Turning an account
 * off and on again withdraws that word, and nothing on this page would tell. */
export function useToolsNote(call:GatewayCall|undefined,plan:EndpointPlan,onOpened:()=>void):(own:readonly EndpointConfig[])=>JSX.Element|false {
  const status=useStatus(call,JSON.stringify(plan.endpoints.map(e=>[e.id,e.enabled,e.providerRef]))),{opening,open,manual}=useWayThere(onOpened)
  const waits=new Set(status?.phase==='running'?status.meteredPending?.map(a=>a.id):[])
  return own=>own.some(e=>e.enabled&&waits.has(e.id))&&<div className="sfl-note sfl-acct-consent" data-sfl="tools-pending">
    {t('外部工具（Claude Code 等）还不会用这个账号，要在工具卡片上再点一次同意。','Claude Code and other tools do not use this account until you allow it on their card. ')}
    <button type="button" className="sfl-foot-link" aria-disabled={opening||undefined} onClick={e=>void open(e)}>{t('去确认','Go there')}<ChevronIcon/></button>
    {manual}</div>
}
