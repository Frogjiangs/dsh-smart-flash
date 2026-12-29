/** Bilingual live client telemetry & actionable error pill panel for DSH GatewayCard.
 * Pure React/JSX with zero node:* imports. Never renders raw tokens, prompts, or raw error codes. */
import {useState,type JSX} from 'react'
import {cleanErrorCode,type GatewayTelemetryErrorCode,type GatewayTelemetryRefusal,type GatewayTelemetrySnapshot,type GatewayTelemetryWire} from './gateway-telemetry.mjs'

export type TelemetryLocale='zh'|'en'
export interface TelemetryClientMeta {readonly removalOnly?:boolean;readonly tokenEnv?:string;readonly label?:string;readonly harnessId?:string;readonly model?:string;readonly maskedPrefix?:string}
export interface TelemetryHintContext {readonly lang?:TelemetryLocale;readonly cap?:number;readonly client?:string;readonly model?:string;readonly port?:number;readonly tokenEnv?:string}
export interface TelemetryErrorHint {readonly code:string;readonly hint:string;readonly command?:string}
export type FormatGatewayErrorHint=(code:unknown,context?:TelemetryHintContext)=>TelemetryErrorHint
/** The sentence the tool itself printed. Undefined for a reason this copy does not know. */
export type FormatGatewayRefusal=(refusal:GatewayTelemetryRefusal,context:{lang:TelemetryLocale;model?:string;now:number})=>string|undefined
export type TelemetryConfirmState={readonly clientId:string;readonly action:'rotate'|'revoke'}|null
export type TelemetryConfirmIntent={readonly type:'ask';readonly clientId:string;readonly action:'rotate'|'revoke'}|{readonly type:'cancel'|'done'}
export interface GatewayTelemetryPanelProps {
  readonly cli?:string
  /** The month's numbers stand below, so an empty list only says that nothing came in since the start. */
  readonly used?:boolean
  readonly snapshot?:GatewayTelemetrySnapshot|null
  readonly lang?:TelemetryLocale
  readonly now?:number
  readonly port?:number
  readonly tokenEnv?:string
  readonly clientMeta?:Readonly<Record<string,TelemetryClientMeta>>
  readonly formatErrorHint?:FormatGatewayErrorHint
  readonly formatRefusal?:FormatGatewayRefusal
  readonly disabled?:boolean
  readonly busyClientId?:string
  readonly onRotate?:(clientId:string)=>void
  readonly onRevoke?:(clientId:string)=>void
}

const WIRE_LABELS:Readonly<Record<GatewayTelemetryWire,string>>={
  'openai-chat':'OpenAI Chat','openai-responses':'OpenAI Responses','anthropic-messages':'Anthropic Messages','gemini-generate':'Google Gemini',unknown:'—',
}
const COPY={
  title:['谁在用','Who’s using it'],
  empty:['还没有外部客户端通过本机网关发送请求。客户端连入后会在这里显示实时状态与计数，不记录任何提示词、回复或令牌。',
    'No external client has called the local gateway yet. Live status and counters appear here once a client connects; prompts, replies, and tokens are never recorded.'],
  quiet:['网关这次打开以后，还没有工具发来请求。','No tool has sent a request since the gateway was last turned on.'],
  active:['活跃中','Active'],idle:['空闲','Idle'],ok:['成功','OK'],err:['错误','Err'],
  rotate:['轮换令牌','Rotate token'],revoke:['撤销','Revoke'],cancel:['取消','Cancel'],
  confirmRotate:['确认轮换？旧令牌立即失效。','Confirm rotate? The old token stops at once.'],
  confirmRevoke:['确认撤销？进行中的请求会中断。','Confirm revoke? Active requests will stop.'],
  doRotate:['确认轮换','Rotate now'],doRevoke:['确认撤销','Revoke now'],
  recentErr:['最近错误提示','Recent error guidance'],
} as const satisfies Record<string,readonly [zh:string,en:string]>

const FALLBACK_HINTS:Readonly<Record<GatewayTelemetryErrorCode,readonly [zh:string,en:string]>>={
  INVALID_MAX_TOKENS:['最大输出 token 数缺失或超出模型上限，请调低客户端配置。','Max output tokens is missing or above this model limit; lower it in the client.'],
  INVALID_THINKING_BUDGET:['思考预算需至少为 1024 且小于最大输出 token 数。','Thinking budget must be at least 1024 and lower than max output tokens.'],
  UNSUPPORTED_BETA:['客户端启用了此模型线路不支持的测试功能，请关闭后重试。','The client enabled a beta feature unsupported on this route; disable it and retry.'],
  UNAUTHORIZED:['网关令牌缺失或已失效，请轮换令牌并更新客户端环境变量。','Gateway token is missing or invalid; rotate it and update the client environment variable.'],
  INVALID_HOST:['请将网关地址设置为 http://127.0.0.1 本机回环地址。','Use the loopback address http://127.0.0.1 for the gateway host.'],
  MODEL_NOT_ALLOWED:['此令牌未授权在当前协议上访问目标模型。','This token is not authorized for that model on this protocol.'],
  NO_SUBSCRIPTION_ROUTE:['当前没有可用订阅账号可承接该模型，请检查网关状态。','No subscription account can serve this model right now; check gateway status.'],
  UPSTREAM_UNAVAILABLE:['服务商暂时没有响应，请稍后再试。','The provider is unavailable. Try again shortly.'],
  OWNER_LOCKED:['另一个 DSH 实例正在使用网关，请先关闭它再重开网关。','Another DSH instance holds the gateway; close it before restarting.'],
  RATE_LIMITED:['订阅账号当前被限流，请稍候并减少并发请求。','Subscription accounts are rate limited; wait briefly and lower concurrency.'],
  REQUEST_TOO_LARGE:['对话或附件太大，请压缩对话、新开对话或去掉大附件。','The conversation or an attachment is too large; compact it, start a new one or remove large attachments.'],
  UNKNOWN:['网关拒绝了该请求，请运行诊断命令检查本机配置。','The gateway refused this request; run the diagnostics command to inspect local settings.'],
}

const SAFE_HARNESS=/^[a-z][a-z0-9-]{0,31}$/
const WRAP={minWidth:0,overflowWrap:'anywhere' as const,whiteSpace:'pre-wrap' as const}
/** The hints say "the command below", so even a short command takes its own line. */
const COMMAND={...WRAP,flexBasis:'100%'}

export function nextTelemetryConfirm(state:TelemetryConfirmState,intent:TelemetryConfirmIntent):TelemetryConfirmState {
  if(intent.type==='ask')return state?.clientId===intent.clientId&&state.action===intent.action?null:{clientId:intent.clientId,action:intent.action}
  return null
}

export function formatRelativeActivity(at:number,now:number,lang:TelemetryLocale):string {
  const zh=lang==='zh',sec=Math.max(0,Math.floor((now-at)/1000))
  if(sec<5)return zh?'刚刚':'Just now'
  if(sec<60)return zh?`${sec} 秒前`:`${sec}s ago`
  const min=Math.floor(sec/60)
  if(min<60)return zh?`${min} 分钟前`:`${min}m ago`
  const hr=Math.floor(min/60)
  if(hr<24)return zh?`${hr} 小时前`:`${hr}h ago`
  return zh?`${Math.floor(hr/24)} 天前`:`${Math.floor(hr/24)}d ago`
}

function resolveHint(rawCode:GatewayTelemetryErrorCode,ctx:TelemetryHintContext,formatter?:FormatGatewayErrorHint):TelemetryErrorHint {
  if(formatter){
    try{const out=formatter(rawCode,ctx);if(out&&typeof out.hint==='string'&&out.hint.length>0)return out}catch{}
  }
  const zh=ctx.lang==='zh',code=cleanErrorCode(rawCode),cap=Number.isSafeInteger(ctx.cap)&&ctx.cap!>0?ctx.cap:undefined
  const client=ctx.client&&SAFE_HARNESS.test(ctx.client)?ctx.client:undefined
  let hint=FALLBACK_HINTS[code][zh?0:1],command:string|undefined
  if(code==='INVALID_MAX_TOKENS'){
    if(cap){
      hint=zh?`最大输出 token 数超出此模型上限（${cap}），请在客户端调低。`:`Max output tokens exceeds this model limit (${cap}); lower it in the client.`
      command=`smart-flash init ${client??'<client>'} --max-output-tokens ${cap} --write`
    }else command='smart-flash status'
  }else if(code==='UNAUTHORIZED'||code==='INVALID_HOST'||code==='UNKNOWN')command='smart-flash doctor'
  else if(code!=='RATE_LIMITED'&&code!=='REQUEST_TOO_LARGE')command='smart-flash status'
  return command?{code,hint,command}:{code,hint}
}

export function GatewayTelemetryPanel({
  snapshot,cli,used,lang='en',now,port,tokenEnv,clientMeta,formatErrorHint,formatRefusal,disabled=false,busyClientId,onRotate,onRevoke,
}:GatewayTelemetryPanelProps):JSX.Element {
  const [confirm,setConfirm]=useState<TelemetryConfirmState>(null)
  const zh=lang==='zh',tx=(k:keyof typeof COPY)=>COPY[k][zh?0:1]
  const clients=snapshot?.clients??[],recentErrors=snapshot?.recentErrors??[],refNow=now??snapshot?.capturedAt??0
  const orphanErr=recentErrors.find(e=>!clients.some(c=>c.clientId===e.clientId))

  const hintBox=(code:GatewayTelemetryErrorCode,cap:number|null,clientId:string,marker:string,refusal?:GatewayTelemetryRefusal|null)=>{
    const meta=clientMeta?.[clientId],safeCode=cleanErrorCode(code)
    // The accounts are back, so the last refusal says nothing about now.
    if(refusal?.reason==='limits'&&refusal.at!==undefined&&refusal.at<=refNow)return null
    const said=refusal&&formatRefusal?.(refusal,{lang,model:meta?.model,now:refNow})
    if(said)return <div className="sfl-callout" data-tone={safeCode==='RATE_LIMITED'||refusal.reason==='limits'?'warn':'bad'} data-sfl={marker} role="status" style={WRAP}><span style={WRAP}>{said}</span></div>
    const h=resolveHint(safeCode,{lang,cap:cap??undefined,client:meta?.harnessId??clientId,model:meta?.model,port,tokenEnv:meta?.tokenEnv??tokenEnv},formatErrorHint)
    const command=cli&&h.command?.startsWith('smart-flash ')&&!h.command.includes('<client>')?cli+h.command.slice(11):undefined
    return <div className="sfl-callout" data-tone={safeCode==='RATE_LIMITED'?'warn':'bad'} data-sfl={marker} role="status" style={WRAP}>
      <span style={WRAP}>{safeCode==='UPSTREAM_UNAVAILABLE'?FALLBACK_HINTS.UPSTREAM_UNAVAILABLE[zh?0:1]:h.hint}</span>
      {command&&<code className="sfl-mono" data-sfl="gateway-telemetry-cmd" style={COMMAND}>{command}</code>}
    </div>
  }

  return <section className="sfl-gateway-part" data-sfl="gateway-telemetry" aria-label={tx('title')}>
    <div className="sfl-gateway-row"><b>{tx('title')}</b>
      {snapshot&&snapshot.totalActive>0&&<span className="sfl-tag" data-tone="busy" data-sfl="gateway-telemetry-active-total">{tx('active')} · {snapshot.totalActive}</span>}
    </div>
    {!clients.length?<p className="sfl-note" data-sfl="gateway-telemetry-empty">{tx(used?'quiet':'empty')}</p>
      :<ul data-sfl="gateway-telemetry-list">{clients.map(c=>{
        const meta=clientMeta?.[c.clientId],busy=disabled||busyClientId===c.clientId,asking=confirm?.clientId===c.clientId?confirm.action:null
        const title=meta?.label??meta?.harnessId??c.clientId,subId=meta?.maskedPrefix??(title!==c.clientId?c.clientId:undefined)
        return <li key={c.clientId} data-sfl="gateway-telemetry-client" data-sfl-client={c.clientId}>
          <div style={{minWidth:0,display:'grid',gap:4}}>
            <div className="sfl-gateway-row">
              <b>{title}</b>{subId&&<span className="sfl-mono sfl-note">{subId}</span>}
              <span className="sfl-tag" data-tone={c.activeCount>0?'busy':'mute'} data-sfl="gateway-telemetry-state">
                {c.activeCount>0?`${tx('active')} (${c.activeCount})`:tx('idle')}</span>
              <span className="sfl-tag" data-tone="mute" data-sfl="gateway-telemetry-wire">{WIRE_LABELS[c.wire]??'—'}</span>
            </div>
            <div className="sfl-gateway-row sfl-note">
              <span data-sfl="gateway-telemetry-counts">{tx('ok')} {c.okCount} · {tx('err')} {c.errCount}</span>
              <span data-sfl="gateway-telemetry-seen">{formatRelativeActivity(c.lastSeenAt,refNow,lang)}</span>
            </div>
            {c.lastErrorCode&&hintBox(c.lastErrorCode,c.lastModelCap,c.clientId,'gateway-telemetry-hint',c.lastRefusal)}
            {asking&&<div className="sfl-gateway-row" data-sfl="gateway-telemetry-confirm" role="group">
              <span className={asking==='revoke'?'sfl-field-error':'sfl-warn-text'}>{tx(asking==='revoke'?'confirmRevoke':'confirmRotate')}</span>
              {/* Both buttons move to the next line together when the row is narrow. */}
              <div className="sfl-gateway-row">
                <button type="button" className="sfl-btn sfl-btn-primary" data-sfl="gateway-telemetry-confirm-yes" disabled={busy} onClick={()=>{
                  setConfirm(s=>nextTelemetryConfirm(s,{type:'done'}))
                  if(asking==='rotate')onRotate?.(c.clientId);else onRevoke?.(c.clientId)
                }}>{tx(asking==='revoke'?'doRevoke':'doRotate')}</button>
                <button type="button" className="sfl-btn" data-sfl="gateway-telemetry-confirm-no" onClick={()=>setConfirm(s=>nextTelemetryConfirm(s,{type:'cancel'}))}>{tx('cancel')}</button>
              </div>
            </div>}
          </div>
          {(onRotate||onRevoke)&&<div className="sfl-gateway-row">
            {onRotate&&!meta?.removalOnly&&<button type="button" className="sfl-btn" data-sfl="gateway-telemetry-rotate" disabled={busy} aria-busy={busyClientId===c.clientId||undefined}
              aria-pressed={asking==='rotate'||undefined} onClick={()=>setConfirm(s=>nextTelemetryConfirm(s,{type:'ask',clientId:c.clientId,action:'rotate'}))}>{tx('rotate')}</button>}
            {onRevoke&&<button type="button" className="sfl-btn" data-sfl="gateway-telemetry-revoke" disabled={busy} aria-busy={busyClientId===c.clientId||undefined}
              aria-pressed={asking==='revoke'||undefined} onClick={()=>setConfirm(s=>nextTelemetryConfirm(s,{type:'ask',clientId:c.clientId,action:'revoke'}))}>{tx('revoke')}</button>}
          </div>}
        </li>
      })}</ul>}
    {orphanErr&&<div style={{minWidth:0,display:'grid',gap:4}} data-sfl="gateway-telemetry-recent">
      <span className="sfl-note">{tx('recentErr')} · <span className="sfl-mono">{clientMeta?.[orphanErr.clientId]?.label??orphanErr.clientId}</span></span>
      {hintBox(orphanErr.errorCode,orphanErr.modelCap,orphanErr.clientId,'gateway-telemetry-recent-hint')}
    </div>}
  </section>
}
