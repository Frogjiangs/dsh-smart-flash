/** Subscription client state facade: actionable issues, status line, cross-slot signals,
 * native model hook and per-session Host snapshot loop. Re-exports 100% of client-live-helpers
 * and client-live-sections so every existing caller and test keeps its exact import surface. */
import {useCallback,useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore} from 'react'
import {isEn,t,tr,trOpt,useLocale} from './client-i18n.ts'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {LiveCommand,LivePick,LiveRoute} from './contracts.ts'
import {LIVE_MODEL,LIVE_PROVIDER,LOGIN_CANNOT_PAY,OFFICIAL_UNSET,SIGN_IN} from './contracts.ts'
import {QUOTA_UNKNOWN_TEXT,isOfficialBalanceRoute} from './channels.ts'
import type {SettingsPage} from './client-open-settings.ts'
import type {Tone} from './client-ui.tsx'
import {UNREAD_NOTE,WORDS,backTime,clock,statusHealth} from './client-health.ts'
import {
  OtherVersion,PAYS_NEXT,REFRESH_HINT,TROUBLE,accountShort,cutOffText,errorText,isPaygRoute,isRecord,pickShort,routeName,sameAnswer,
  type Channel,type LiveViewExt,
} from './client-live-helpers.ts'
import {accountsOf,hasRoom,sessionFacts,type CapacitySummary,type RouteMeterDiagnosis} from './client-live-sections.tsx'

export * from './client-live-helpers.ts'
export * from './client-live-sections.tsx'

// ── Actionable failure explanations ──────────────────────────────────────────────────────────────

export type IssueAction=
  |{kind:'refresh';label:string}
  |{kind:'endpoints';label:string}
  |{kind:'settings';label:string;page?:SettingsPage}
  |{kind:'pick-auto';label:string}
  |{kind:'official-off';label:string}
  |{kind:'retry';label:string}

export type IssueKind='connection'|'disabled'|'expired'|'exhausted'|'unavailable'
  |'all-disabled'|'all-expired'|'all-blocked'|'payg-fallback'

export interface ActionableIssue {
  tone:Tone;summary:string;next:string;action?:IssueAction;kind?:IssueKind;route?:LiveRoute
}

const absent=()=>({next:t('请在「设置 → 模型」给账号加上它，或者在模型菜单换一个。','Add this model to an account in Settings → Models, or select another model from the menu.'),action:{kind:'settings',label:t('去设置','Open settings')}} as const)
const noneHas=()=>t('开着的账号都没有这个模型','No enabled account offers this model')
const refreshNow=()=>t(`${REFRESH_HINT}可以马上查。`,'Click Refresh usage in the top right to check now.')
const refreshAction=()=>({kind:'refresh',label:t('刷新用量','Refresh usage')} as const)
const manageAction=()=>({kind:'endpoints',label:t('管理线路和账号','Manage routes and accounts')} as const)

/** Turn a loading/connection error into a concise cause + next step. */
export function connectionIssue(error:string):ActionableIssue {
  const summary=tr(error)
  const known=Object.values(TROUBLE).find(item=>item.text===summary)
  return {kind:'connection',tone:known?.tone??'warn',summary,next:trOpt(known?.next)??t('请稍后重试，还是不行就重启 DSH。','Try again later. If the problem persists, restart DSH.'),action:{kind:'retry',label:t('重试','Retry')}}
}

/** Actionable guidance for a single route when it is disabled, expired, unknown, exhausted or failing. */
export function routeIssue(
  route:LiveRoute,diag:RouteMeterDiagnosis,otherReady:boolean,pinnedHere:boolean,now=Date.now(),view?:LiveViewExt,
):ActionableIssue|undefined {
  const name=routeName(route,view)
  const toAuto=pinnedHere&&otherReady
  const auto={kind:'pick-auto',label:t('切回自动','Switch to Auto')} as const,refresh=refreshAction()
  if(diag.code==='absent')return {kind:'disabled',tone:'mute',summary:t(name+' 的账号都没有这个模型',`No ${name} account offers this model`),
    ...toAuto?{next:t('切回「自动」换一条线路。','Switch to Auto to use another route.'),action:auto}:absent()}
  if(diag.state==='disabled'){
    if(isOfficialBalanceRoute(route)){
      return {
        kind:'disabled',tone:'mute',summary:t('官方余额没开','Official balance is off'),
        next:toAuto?t('打开左下角开关，或切回「自动」换一条线路。','Turn it on at the bottom left, or switch to Auto to use another route.'):t('要用就打开左下角开关，用到才扣费。','Turn it on at the bottom left. You’ll only be charged when you use it.'),
        ...toAuto?{action:auto}:{},
      }
    }
    return {
      kind:'disabled',tone:'mute',summary:t(name+' 的账号都已停用',`All ${name} accounts are disabled`),
      next:toAuto?t('到「管理线路和账号」打开，或切回「自动」换一条线路。','Enable an account in Manage routes and accounts, or switch to Auto.')
        :t('要用就到「管理线路和账号」打开。','Enable an account in Manage routes and accounts.'),
      action:toAuto?auto:manageAction(),
    }
  }
  if(diag.state==='expired'){
    return {kind:'expired',tone:'warn',summary:t(name+' 显示的是上次的用量',`Showing the last usage reading for ${name}`),next:refreshNow(),action:refresh}
  }
  if(diag.state==='unknown')return undefined
  const kind=diag.status?.kind
  if(diag.state==='exhausted'){
    if(isOfficialBalanceRoute(route)){
      return {
        kind:'exhausted',tone:'bad',summary:t('官方余额不足，已自动关闭','Official balance turned off automatically due to insufficient funds'),
        next:(toAuto?t('切回「自动」就能用订阅。','Switch to Auto to use a subscription. '):'')+t('想再用官方余额，充值后打开左下角开关。','To use your official balance again, top up and turn it on at the bottom left.'),
        ...toAuto?{action:auto}:{},
      }
    }
    if(kind==='balance'){
      return {kind:'unavailable',tone:'bad',summary:t(name+' 余额不足',`Insufficient balance on ${name}`),action:refresh,
        next:t(`请到服务商那里充值或付款，再${REFRESH_HINT}。`,'Top up or pay your provider, then click Refresh usage in the top right.')}
    }
    const h=statusHealth(diag.status,now),back=backTime(diag.status!,now)
    return {
      kind:'exhausted',tone:'warn',
      summary:[diag.realZero?t(name+' 套餐余量为 $0.00',`${name} plan has $0.00 left`):name+' '+h.text,h.note].filter(Boolean).join(' · '),
      next:diag.quotaUnknown
        ?(toAuto?t(`可以切回「自动」换一条线路，或充值后${REFRESH_HINT}。`,'Switch to Auto to try another route, or top up and click Refresh usage in the top right.')
          :t(`充值或额度恢复后，${REFRESH_HINT}。`,'After you top up or your quota resets, click Refresh usage in the top right.'))
        :(toAuto?t('可以切回「自动」换一条线路，或等额度恢复。','Switch to Auto to try another route, or wait for your quota to reset.')
          :(back?t('等额度恢复就能用。','You can use this route when your quota resets. '):t('等下个套餐周期恢复。','Your quota resets next billing cycle. '))+t('想再查一次，点「刷新用量」。','Click Refresh usage to check again.')),
      action:toAuto?auto:refresh,
    }
  }
  if(kind===undefined||diag.state!=='unavailable')return undefined
  if(kind==='rate'||kind==='fault'){
    const back=backTime(diag.status!,now)
    return {kind:'unavailable',tone:'warn',summary:name+' '+tr(diag.tag)+(back?t('（'+back+'）',' ('+back+')'):''),
      next:t('排队的消息恢复后自动发。','Queued messages will be sent automatically when the route recovers.')+(toAuto?t('不想等，可以切回「自动」换一条线路。',' To skip the wait, switch to Auto.'):''),...toAuto?{action:auto}:{}}
  }
  const settings={kind:'settings',label:t('去设置','Open settings')} as const,signIn={kind:'settings',label:t('去登录','Sign in'),page:'account'} as const,endpoints=manageAction()
  const [next,action]=kind==='key'
    ?[diag.fix?'':t('请到 DSH「设置 → 模型」核对密钥，改好后自动恢复。','Check your API key in DSH Settings → Models. The route will resume automatically once fixed.'),settings]
    :kind==='signin'?[diag.fix?'':t(SIGN_IN+'，之后自动恢复。','Sign in to DeepSeek via More → Sign in at the bottom left of DSH. The route will resume automatically.'),signIn]
    :kind==='unset'&&isOfficialBalanceRoute(route)?[t(OFFICIAL_UNSET+'。','Sign in to DeepSeek via More → Sign in at the bottom left of DSH, or add a DeepSeek API key in Settings → Models.'),signIn]
    :kind==='permission'?[t((diag.fix?'也可以':'请确认这个账号开通了订阅，或')+'到 DSH「设置 → 模型」换一个账号。',
      (diag.fix?'You can also switch':'Check that this account has a subscription, or switch')+' accounts in DSH Settings → Models.'),settings]
    :kind==='model'?[diag.fix?'':t('请到 DSH「设置 → 模型」核对模型名，改好后自动恢复。','Check the model name in DSH Settings → Models. The route will resume automatically once fixed.'),settings]
    :kind==='login'?[t(LOGIN_CANNOT_PAY+'。','This version of DSH can’t bill a signed-in account. Add a DeepSeek API key in Settings → Models.'),settings]
    :[t('请到「管理线路和账号」换一个账号，或到 DSH「设置 → 模型」添加。','Switch accounts in Manage routes and accounts, or add one in DSH Settings → Models.'),endpoints]
  return {kind:'unavailable',tone:diag.tone,action,next,summary:trOpt(diag.fix)??(kind==='gone'?t(name+' 的账号已在 DSH 里删除',`The ${name} account was removed from DSH`):name+' '+tr(diag.tag))}
}

/** Top-level actionable banner when the user's currently chosen strategy cannot run smoothly. */
export function activePickIssue(
  view:LiveViewExt,diags:Record<LiveRoute,RouteMeterDiagnosis>,cap:CapacitySummary,now=Date.now(),
):ActionableIssue|undefined {
  const routes=Object.keys(cap.routes).filter(r=>diags[r]!==undefined)
  const official=routes.find(r=>isOfficialBalanceRoute(r)&&cap.routes[r]!.enabledCount>0&&notSetUp(diags[r]!)&&(view.pick==='auto'||view.pick===r))
  if(official&&routes.every(r=>diags[r]!.state==='disabled'||notSetUp(diags[r]!)))
    return {...routeIssue(official,diags[official]!,false,false,now,view)!,route:official}
  if(routes.every(r=>diags[r]!.state==='disabled'||notSetUp(diags[r]!))&&!noneAdded(diags,view)){
    if(routes.some(r=>diags[r]!.code==='absent'))return {kind:'all-disabled',tone:'warn',summary:noneHas(),...absent()}
    return {
      kind:'all-disabled',tone:'warn',summary:t('订阅账号都已停用','All subscription accounts are disabled'),
      next:routes.length===2?t('请到「管理线路和账号」打开一个账号。','Enable an account in Manage routes and accounts.'):t('请到「管理线路和账号」打开一个订阅账号。','Enable a subscription account in Manage routes and accounts.'),
      action:manageAction(),
    }
  }
  if(view.pick!=='auto'&&diags[view.pick]&&cap.routes[view.pick]){
    const otherReady=routes.some(r=>r!==view.pick&&diags[r]!.state==='ready'&&cap.routes[r]!.enabledCount>0)
    const issue=routeIssue(view.pick,diags[view.pick]!,otherReady,true,now,view)
    return issue&&{...issue,route:view.pick}
  }
  const blocked=(r:LiveRoute)=>diags[r]!.state==='disabled'||diags[r]!.state==='expired'||diags[r]!.state==='exhausted'||diags[r]!.state==='unavailable'
  if(routes.length>0&&routes.every(r=>blocked(r))){
    if(routes.some(r=>diags[r]!.state==='expired')){
      return {kind:'all-expired',tone:'warn',summary:t('显示的是上次的用量','Showing the last usage reading'),next:refreshNow(),action:refreshAction()}
    }
    const configured=routes.filter(r=>diags[r]!.state!=='disabled'&&!notSetUp(diags[r]!))
    if(configured.length===1){
      const sole=configured[0]!
      if((diags[sole]!.state==='unavailable'||diags[sole]!.status?.kind==='balance')&&cap.routes[sole]){
        const issue=routeIssue(sole,diags[sole]!,false,false,now,view)
        if(issue)return {...issue,route:sole}
      }
    }
    return {kind:'all-blocked',tone:'warn',summary:routes.length===2?t('两条订阅线路都用不了','Both subscription routes are unavailable'):t('所有线路都用不了','All routes are unavailable'),
      next:t(`${REFRESH_HINT}，或到「管理线路和账号」看原因。`,'Click Refresh usage in the top right, or check Manage routes and accounts for details.'),action:refreshAction()}
  }
  const hardBlocked=(r:LiveRoute)=>diags[r]!.state==='disabled'||diags[r]!.state==='exhausted'||diags[r]!.state==='unavailable'
  const subRoutes=routes.filter(r=>!isPaygRoute(view,r)&&!notSetUp(diags[r]!))
  const paidRoutes=routes.filter(r=>isPaygRoute(view,r)&&!notSetUp(diags[r]!))
  if(subRoutes.length>0&&paidRoutes.length>0&&subRoutes.every(r=>hardBlocked(r))&&paidRoutes.some(r=>diags[r]!.state==='ready')){
    const on=subRoutes.map(r=>diags[r]!).filter(d=>d.state!=='disabled')
    const stopped=(d:RouteMeterDiagnosis)=>d.code==='key'||d.code==='permission'||(d.code==='model'&&d.fix!==undefined)
    const tries=on.some(stopped)&&on.every(d=>stopped(d)||d.code==='model'||d.code==='gone')
    return {
      kind:'payg-fallback',tone:'warn',summary:tries?t('下一条'+PAYS_NEXT.tag,'The next message may charge your official balance'):t('下一条会用官方余额，会扣费','The next message will charge your official balance'),
      next:(tries?t('订阅有空位会先试一次；没空位，或者还是不行，才扣费。','We’ll try a subscription first. You’ll only be charged if no slot is free or the attempt fails. ')
        :on.length===0?t('没有开着的订阅账号。','No subscription accounts are enabled. '):t('订阅恢复后自动切回。','We’ll switch back automatically when a subscription becomes available. '))
        +t('不想扣费，可直接关掉，或用左下角开关。','To avoid charges, turn it off here or use the switch at the bottom left.'),
      action:{kind:'official-off',label:t('关掉官方余额','Turn off official balance')},
    }
  }
  return undefined
}

export const isExpiryIssue=(issue:ActionableIssue|undefined):boolean=>issue?.kind==='expired'||issue?.kind==='all-expired'
export function calloutIssue(issue:ActionableIssue|undefined):ActionableIssue|undefined {
  if(!issue||isExpiryIssue(issue)||issue.kind==='all-blocked')return undefined
  if(!isEn())return issue
  return {...issue,summary:tr(issue.summary),next:tr(issue.next),...issue.action?{action:{...issue.action,label:tr(issue.action.label)}}:{}}
}
export const toldRoute=(issue:ActionableIssue|undefined):LiveRoute|undefined=>issue?.action?.kind==='settings'?issue.route:undefined
export const notSetUp=(d:Pick<RouteMeterDiagnosis,'status'>):boolean=>d.status?.kind==='unset'||d.status?.kind==='login'
export function noneAdded(diags:Readonly<Record<LiveRoute,RouteMeterDiagnosis>>,view?:LiveViewExt):boolean {
  const all=Object.entries(diags),open=all.filter(([,d])=>d.state!=='disabled')
  return open.length>0&&open.every(([,d])=>notSetUp(d))&&all.every(([r,d])=>d.state!=='disabled'||isPaygRoute(view,r))
}

const unreadWord=(all:readonly RouteMeterDiagnosis[]):string=>WORDS[all.some(d=>d.status?.reading)?'reading':'unread'].word

export function pickStatus(pick:LivePick,diags:Record<LiveRoute,RouteMeterDiagnosis>,view?:LiveViewExt):{tag:string;tone:Tone} {
  if(pick!=='auto'){const d=diags[pick];return d?{tag:tr(d.tag),tone:d.tone}:{tag:t('未知','Unknown'),tone:'mute'}}
  const routes=Object.keys(diags)
  const enabled=routes.filter(r=>diags[r]!.state!=='disabled'&&!notSetUp(diags[r]!))
  if(enabled.length===0)return {tag:noneAdded(diags,view)?WORDS.unset.word:routes.some(r=>diags[r]!.code==='absent')?WORDS.absent.word:t('全部已停用','All disabled'),tone:'mute'}
  const subRoutes=view?routes.filter(r=>!isPaygRoute(view,r)):routes
  const subEnabled=view?enabled.filter(r=>!isPaygRoute(view,r)):enabled
  const ready=enabled.filter(r=>hasRoom(diags[r]!))
  const subReady=subEnabled.filter(r=>hasRoom(diags[r]!))
  if(ready.length>0&&view){
    if(subEnabled.length>0&&subReady.length===0&&ready.every(r=>isPaygRoute(view,r))){
      if(subEnabled.some(r=>diags[r]!.state==='expired'||diags[r]!.state==='unknown'))return {tag:unreadWord(subEnabled.map(r=>diags[r]!)),tone:'mute'}
      return PAYS_NEXT
    }
    if(subEnabled.length===0&&ready.every(r=>isPaygRoute(view,r)))return {tag:t('官方余额可用','Official balance available'),tone:'warn'}
  }
  const countRoutes=subEnabled.length>0?subRoutes:routes
  const countEnabled=subEnabled.length>0?subEnabled:enabled
  const countReady=subEnabled.length>0?subReady:ready
  if(countReady.length>0&&countReady.length===countEnabled.length&&countRoutes.length===2&&countEnabled.length===2)return {tag:t('2 条线路都可用','Both routes available'),tone:'ok'}
  if(countReady.length>0){
    const n=countReady.length,all=n===countEnabled.length
    const zh=all?(n===1&&countRoutes.length===2?'1 条线路可用':n+' 条线路都可用'):n+' 条线路可用'
    return {tag:t(zh,n===1?'1 route available':`${all?'All ':''}${n} routes available`),tone:'ok'}
  }
  const rest=countEnabled.map(r=>diags[r]!)
  if(rest.some(d=>d.state==='expired'||d.state==='unknown'))return {tag:unreadWord(rest),tone:'mute'}
  const tags=new Set(rest.map(d=>d.tag))
  if(tags.size===1)return {tag:tr(rest[0]!.tag),tone:rest[0]!.tone}
  const codes=new Set(rest.map(d=>d.code))
  if(codes.has('full'))return {tag:WORDS.full.word,tone:'busy'}
  if(rest.every(d=>d.tone==='bad'))return {tag:t('不可用','Unavailable'),tone:'bad'}
  const waits=(['quota','fault','rate'] as const).filter(c=>codes.has(c))
  if(waits.length)return {tag:(waits[0]==='quota'?waits.slice(0,1):waits).map(c=>WORDS[c].word).join(t('、',', ')),tone:'warn'}
  const bad=rest.find(d=>d.tone==='bad')
  return {tag:trOpt(bad?.tag)??t('未知','Unknown'),tone:bad?.tone??'mute'}
}

export type Failure={kind:'pick'|'refresh';text:string}|null
export interface StatusLine {text:string;tone:Tone}

export function statusLine({view,diags,error,viewAt,refreshing,failure,switching,told,now=Date.now()}:{
  view:LiveViewExt|undefined;diags:Record<LiveRoute,RouteMeterDiagnosis>|undefined;error:string;viewAt:number
  refreshing:boolean;failure:Failure;switching:boolean;now?:number;told?:LiveRoute|undefined
}):StatusLine {
  if(switching)return {text:t('模型切换中…','Switching models…'),tone:'busy'}
  if(!view||!diags)return error?{text:t('未连接','Disconnected'),tone:'bad'}:{text:t('正在读取线路状态…','Reading route status…'),tone:'busy'}
  if(error)return {text:cutOffText(viewAt),tone:'bad'}
  if(refreshing)return {text:t('正在刷新用量…','Refreshing usage…'),tone:'busy'}
  if(failure?.kind==='refresh')return {text:t('刷新失败：','Refresh failed. ')+tr(failure.text),tone:'warn'}
  const shownEntries=Object.entries(diags).filter(([,d])=>d.state!=='disabled')
  const shown=shownEntries.map(([,d])=>d)
  const read=shown.filter(d=>d.checkedAt!==undefined)
  if(shown.every(notSetUp))return {text:noneAdded(diags,view)?t('还没加订阅账号','No subscription accounts added yet'):Object.values(diags).some(d=>d.code==='absent')?noneHas():t('没有开着的订阅账号','No subscription accounts enabled'),tone:'mute'}
  if(shown.some(d=>d.status?.reading))return {text:t('正在读取用量…','Reading usage…'),tone:'busy'}
  const old=(d:RouteMeterDiagnosis)=>d.expired||d.status?.kind==='unread'
  const staleRoutes=new Set(shownEntries.filter(([,d])=>old(d)).map(([r])=>r))
  const faultRoutes=new Set(shownEntries.filter(([r,d])=>r!==told&&!old(d)&&d.tone==='bad').map(([r])=>r))
  const staleNames=[...staleRoutes].map(r=>pickShort(r,view))
  const faultParts=[...faultRoutes].map(r=>pickShort(r,view)+' '+tr(diags[r]!.tag))
  for(const [r] of shownEntries){
    if(r===told)continue
    const accts=accountsOf(view,r,now)
    if(accts.length<2)continue
    for(const a of accts){
      const name=accountShort(view,{route:r,label:a.label})
      if(old(a.diag)){if(!staleRoutes.has(r))staleNames.push(name)}
      else if(a.diag.tone==='bad'&&!faultRoutes.has(r))faultParts.push(name+' '+tr(a.diag.tag))
    }
  }
  const issueText=[...faultParts,staleNames.length?staleNames.join(t('、',', '))+' '+WORDS.unread.word:''].filter(Boolean).join(' · ')
  const issueTone:Tone=faultParts.length>0?'warn':'mute'
  if(!read.length){
    if(shown.length>0&&shown.every(d=>d.quotaUnknown&&d.tone!=='bad'))return {text:t(QUOTA_UNKNOWN_TEXT,'Quota unknown. Send a request to check availability.'),tone:'mute'}
    if(faultParts.length){
      const readyCount=shown.filter(d=>d.state==='ready').length
      return {text:faultParts.join(' · ')+(readyCount>0?t(' · 另有 '+readyCount+' 条线路可用',` · ${readyCount} other ${readyCount===1?'route':'routes'} available`):''),tone:'bad'}
    }
    if(told!==undefined)return {text:t('还没读到用量','No usage data yet'),tone:'mute'}
    if(shown.some(d=>d.status?.kind==='unread'))return {text:issueText+' · '+t(UNREAD_NOTE,'Could not read usage. Retrying automatically.'),tone:'mute'}
    return {text:t(`还没读到用量 · ${REFRESH_HINT}`,'No usage data yet · Click Refresh usage in the top right'),tone:'mute'}
  }
  const times=[...new Set(read.map(d=>d.checkedAt!).sort((a,b)=>a-b).map(t=>clock(t)!))]
  const when=times.length>1?times[0]+'–'+times[times.length-1]:times[0]
  const asOf=t(when+' 的用量','Usage as of '+when)
  if(told!==undefined&&!issueText)return {text:asOf,tone:'mute'}
  return issueText
    ?{text:issueText+' · '+asOf+t(' · 稍后自动更新',' · Will update automatically'),tone:issueTone}
    :{text:t('自动更新 · ','Auto-updated · ')+times[times.length-1],tone:'mute'}
}

// ── Cross-slot signals (same bundle, no DOM events) ──────────────────────────────────────────────

const bus=new EventTarget()
export function requestOpen(sessionId:string):void {bus.dispatchEvent(new CustomEvent<string>('open',{detail:sessionId}))}
export function onRequestOpen(sessionId:string,open:()=>void):()=>void {
  const handler=(event:Event)=>{if((event as CustomEvent<string>).detail===sessionId)open()}
  bus.addEventListener('open',handler)
  return ()=>bus.removeEventListener('open',handler)
}

/** 线路和它显示的名字：自定义订阅的名字只有带着视图才查得到，菜单里没有视图。 */
type PublishedPick={pick:LivePick;label:string}
const picks=new Map<string,PublishedPick>()
const pickListeners=new Set<()=>void>()
export function publishPick(sessionId:string,pick:LivePick|undefined,label=pick&&pickShort(pick)):void {
  const was=picks.get(sessionId)
  if(was?.pick===pick&&was?.label===label)return
  if(pick===undefined||label===undefined)picks.delete(sessionId)
  else picks.set(sessionId,{pick,label})
  for(const listener of pickListeners)listener()
}
const subscribePicks=(listener:()=>void)=>{pickListeners.add(listener);return ()=>{pickListeners.delete(listener)}}
export function usePublishedPick(sessionId:string):PublishedPick|undefined {
  const get=useCallback(()=>picks.get(sessionId),[sessionId])
  useLocale()
  const published=useSyncExternalStore(subscribePicks,get,get)
  if(!published||!isEn())return published
  const label=published.pick==='auto'&&published.label==='自动'?pickShort('auto')
    :isOfficialBalanceRoute(published.pick)&&published.label==='官方'?pickShort(published.pick):tr(published.label)
  return label===published.label?published:{...published,label}
}

// ── Native model selection (read only) ───────────────────────────────────────────────────────────

export type ModelInfo={known:boolean;selected:boolean;switching:boolean;other?:string|undefined;label?:string;nameOf?:(provider:string,model:string)=>string|undefined}
type DirectoryState=ReturnType<ModelDirectory['store']['getSnapshot']>
const noop=()=>()=>{}

const modelText=(name:string)=>isEn()?tr(name).replace(/(^| · )智能订阅$/,'$1Smart Subscription'):name

export function useModel(directory:ModelDirectory|undefined,load=true):ModelInfo {
  useLocale()
  const subscribe=useCallback((listener:()=>void)=>directory?directory.store.subscribe(listener):noop(),[directory])
  const get=useCallback(():DirectoryState|undefined=>directory?.store.getSnapshot(),[directory])
  const state=useSyncExternalStore(subscribe,get,get)
  useEffect(()=>{if(directory&&load)void directory.load().catch(()=>undefined)},[directory,load])
  if(!state)return {known:false,selected:false,switching:false}
  const current=state.current,switching=state.pending!==null
  if(!current)return {known:state.status==='ready',selected:false,switching}
  const group=state.groups.find(g=>g.id===current.provider)
  const model=group?.models.find(m=>m.id===current.model)
  const label=modelText(group?.name??current.provider)+' · '+modelText(model?.name??current.model)
  const nameOf=(provider:string,modelId:string):string|undefined=>{
    const found=state.groups.find(g=>g.id===provider)?.models.find(m=>m.id===modelId)
    const name=typeof found?.name==='string'?found.name.trim():''
    return name?modelText(name):undefined
  }
  const selected=!switching&&current.provider===LIVE_PROVIDER
  return {known:true,switching,label,nameOf,selected,...selected&&current.model!==LIVE_MODEL?{other:tr((model?.name??current.model).replace(/ · 智能订阅$/,''))}:{}}
}

// ── Host reads and commands ──────────────────────────────────────────────────────────────────────

export type Busy='pick'|'refresh'|'save'|null
export const RUN_BUSY='上一项还没完成，请等它结束再试。'
export type RunResult={ok:true;view:LiveViewExt}|{ok:false;error:string}
const SETTING_KINDS=['pick','rebuildEndpoints','setLimitMode','setTotalLimit','setKeepAwake','setKeepWarm','setCompactionPreset','setSharePolicy','setModel'] as const satisfies readonly LiveCommand['kind'][]
export type Mutation={kind:'refresh'}|{kind:'rebuildEndpoints'}|Extract<LiveCommand,{kind:typeof SETTING_KINDS[number]|'changePlan'|'setMonthlyResetDay'|'setOfficial'|'fillAccount'|'markDifferencesSeen'}>
const isCell=(kind:Mutation['kind']):boolean=>kind==='changePlan'||kind==='setMonthlyResetDay'
export const AWAKE_FAILED='没能拦住电脑睡眠，请到 Windows 设置里改睡眠时间'
const FAILED:Record<Mutation['kind'],()=>string>={
  pick:()=>t('线路没换成，请稍后再试。','Could not switch routes. Try again later.'),
  refresh:()=>t('请稍后重试。','Try again later.'),changePlan:()=>t('请稍后再试。','Try again later.'),setMonthlyResetDay:()=>t('请稍后再试。','Try again later.'),
  setOfficial:()=>t('官方余额开关没有改动，请再点一次。','The official balance setting didn’t change. Click again.'),
  rebuildEndpoints:()=>t('没能恢复默认线路，原来的设置没变，请稍后再试。','Could not restore default routes. Your settings are unchanged. Try again later.'),
  setLimitMode:()=>t('上限没改成，请稍后再试。','Could not update the limit. Try again later.'),
  setTotalLimit:()=>t('合计上限没改成，请稍后再试。','Could not update the total limit. Try again later.'),
  setKeepAwake:()=>t('防睡眠没改成，请稍后再试。','Could not update Keep awake. Try again later.'),
  fillAccount:()=>t('没能补齐，账号没变，请稍后再试。','Could not fill in missing details. Your account is unchanged. Try again later.'),
  setKeepWarm:()=>t('没改成，开关保持原样，请稍后再试。','The switch setting didn’t change. Try again later.'),
  setCompactionPreset:()=>t('压缩档位没改成，保持原样，请稍后再试。','The compaction preset didn’t change. Try again later.'),
  setSharePolicy:()=>t('分配方式没改成，保持原样，请稍后再试。','The allocation method didn’t change. Try again later.'),
  setModel:()=>t('模型菜单没改成，保持原样，请稍后再试。','The model menu didn’t change. Try again later.'),
  markDifferencesSeen:()=>t('没标成看过，请稍后再试。','Could not mark as seen. Try again later.'),
}
const OPEN_EVERY=5000,SELECTED_EVERY=15000,WAIT_EVERY=2000,READING_EVERY=1000,READ_STALE_MS=15000,DEFAULT_SAVED_MS=3500

export interface LiveState {
  view:LiveViewExt|undefined;viewAt:number;error:string;busy:Busy;refreshing:boolean
  pendingPick:LivePick|undefined;failure:Failure;settling:boolean
  read:()=>Promise<void>;reread:()=>void;run:(command:Mutation)=>Promise<RunResult>
}

export function useLive(channel:Channel,{open,selected,chosen,running:turnRunning=false,submitting:turnSubmitting=false,attempted:turnAttempted=false}:{
  open:boolean;selected:boolean;running?:boolean;submitting?:boolean;attempted?:boolean;chosen?:boolean|undefined
}):LiveState {
  useLocale()
  const [shown,setShown]=useState<{view?:LiveViewExt;at:number}>({at:0})
  // What is on screen and when the Host last said it: `at` moves on with every equal answer, without drawing again.
  const latest=useRef(shown)
  const was=useRef(chosen),choice=useRef<{at:number;confirming:boolean}|null>(null)
  const [settling,setSettling]=useState(false)
  const [readError,setReadError]=useState<{cause:unknown}>()
  const error=readError?errorText(readError.cause,t('暂时查不到线路状态','Route status is temporarily unavailable')):''
  const [pending,setPending]=useState<{kind:'save'}|Extract<Mutation,{kind:'pick'}>>()
  const [refreshing,setRefreshing]=useState(false)
  const [lastFailure,setFailure]=useState<{kind:'pick'|'refresh';cause:unknown}|null>(null),refreshFailedAt=useRef(Infinity)
  const failure=lastFailure&&{kind:lastFailure.kind,text:errorText(lastFailure.cause,FAILED[lastFailure.kind]())}
  const channelRef=useRef(channel)
  const issued=useRef(0),applied=useRef(0),inFlightRead=useRef<{ticket:number;at:number}|null>(null),alive=useRef(true),lastRead=useRef(0)
  const running=useRef(new Set<Mutation['kind']>())
  const endReadPending=useRef(false),watching=useRef(false)
  useEffect(()=>{channelRef.current=channel},[channel])
  useEffect(()=>{alive.current=true;return ()=>{alive.current=false}},[])

  // Hide the previous default before paint. Each selection owns its own reads, even on a quick reselect.
  useLayoutEffect(()=>{
    if(chosen&&was.current===false){
      choice.current={at:Date.now(),confirming:false}
      setSettling(true)
    }else if(!chosen){
      choice.current=null
      setSettling(false)
    }
    was.current=chosen
  },[chosen])

  /** Reads, refreshes and settings all end here. A failed one never does: the last good view stays on screen. */
  const accept=useCallback((ticket:number,next:LiveViewExt):boolean=>{
    if(!alive.current||ticket<=applied.current)return false
    applied.current=ticket
    // 刷新没成以后又读到了用量，那句话就过时了。没读成的那次也带着时刻，不算。
    if([...Object.values(next.meters),...(next.accounts??[]).map(a=>a.meter)].some(m=>m&&!m.readFailed&&m.checkedAt>refreshFailedAt.current)){
      refreshFailedAt.current=Infinity
      setFailure(f=>f?.kind==='refresh'?null:f)
    }
    const now=Date.now(),{view,at}=latest.current
    if(view&&sameAnswer(view,next,at,now))latest.current={view,at:now}
    else setShown(latest.current={view:next,at:now})
    setReadError(undefined)
    return true
  },[])

  const read=useCallback(async function read():Promise<void>{
    if(!alive.current||(endReadPending.current&&(!watching.current||document.hidden)))return
    const now=running.current,ts=Date.now(),cur=inFlightRead.current
    const readBusy=cur!==null&&ts-cur.at>=0&&ts-cur.at<READ_STALE_MS
    if(readBusy||now.has('setOfficial')||SETTING_KINDS.some(k=>now.has(k)))return
    const mine=++issued.current,pending=choice.current
    inFlightRead.current={ticket:mine,at:ts}
    lastRead.current=ts
    try{
      const snapshot=async()=>{endReadPending.current=false;return channelRef.current({kind:'read'})}
      const view=await snapshot().catch(async(e:unknown)=>{
        if(mine!==1||!isRecord(e)||e.code!=='smart-flash/session-unavailable')throw e
        await new Promise(resolve=>setTimeout(resolve,450))
        if(!alive.current||issued.current!==mine||document.hidden||(endReadPending.current&&!watching.current))return
        return snapshot()
      })
      if(!view||endReadPending.current||inFlightRead.current?.ticket!==mine)return
      if(!accept(mine,view)){
        if(pending&&pending===choice.current)endReadPending.current=true
        return
      }
      if(!pending||pending!==choice.current)return
      const model=view.defaultModel
      const isDefault=model?.provider===LIVE_PROVIDER&&(model.model===LIVE_MODEL||view.models?.some(m=>m.on&&m.id===model.model))
      if(isDefault||pending.confirming){
        choice.current=null
        setSettling(false)
      }else if(Date.now()-pending.at>=DEFAULT_SAVED_MS){
        // A slow first read can predate DSH's save. Only the next read can confirm a mismatch.
        pending.confirming=true
        endReadPending.current=true
      }
    }catch(e){
      if(!endReadPending.current&&alive.current&&mine>applied.current&&mine===issued.current){
        if(e instanceof OtherVersion)latest.current={at:0}
        setShown(latest.current)
        setReadError({cause:e})
      }
    }finally{
      if(inFlightRead.current?.ticket===mine){inFlightRead.current=null;if(endReadPending.current)void read()}
    }
  },[accept])

  const reread=useCallback(()=>{endReadPending.current=true;void read()},[read])
  const waitingNow=shown.view?.projection.waiting!==undefined
  const inFlightNow=shown.view?sessionFacts(shown.view).inFlight!==undefined:false
  const turnLive=turnRunning||turnSubmitting
  const readingNow=shown.view?.endpoints.some(e=>e.status?.reading)===true
  const every=!(open||selected)?0:readingNow||(settling&&!error)?READING_EVERY:waitingNow||turnLive?WAIT_EVERY:open?OPEN_EVERY:SELECTED_EVERY

  const prevRunning=useRef(false),prevSubmitting=useRef(false),prevAttempted=useRef(false)
  const wakeTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined)
  useEffect(()=>{
    watching.current=open||selected
    const started=(turnRunning&&!prevRunning.current)||(turnSubmitting&&!prevSubmitting.current)||(turnAttempted&&!prevAttempted.current)
    const stopped=!turnRunning&&(prevRunning.current||(!turnSubmitting&&prevSubmitting.current))
    prevRunning.current=turnRunning;prevSubmitting.current=turnSubmitting;prevAttempted.current=turnAttempted
    if(!(started||stopped))return
    if(wakeTimer.current!==undefined)clearTimeout(wakeTimer.current)
    if(stopped)endReadPending.current=true
    if(!watching.current)return
    if(!document.hidden)void read()
    if(stopped&&!waitingNow&&!inFlightNow&&!started)return
    wakeTimer.current=setTimeout(()=>{wakeTimer.current=undefined;if(alive.current&&watching.current&&!document.hidden)void read()},stopped?400:1000)
  },[turnRunning,turnSubmitting,turnAttempted,waitingNow,inFlightNow,open,selected,read])
  useEffect(()=>()=>{if(wakeTimer.current!==undefined)clearTimeout(wakeTimer.current)},[])

  useEffect(()=>{
    if(!every)return
    const since=Date.now()-lastRead.current
    if(endReadPending.current||since<0||since>1500)void read()
    const timer=setInterval(()=>{if(!document.hidden)void read()},every)
    const wake=()=>{if(document.hidden)return;const elapsed=Date.now()-lastRead.current;if(endReadPending.current||elapsed<0||elapsed>every/2)void read()}
    const onOnline=()=>{if(!document.hidden)void read()}
    document.addEventListener('visibilitychange',wake);window.addEventListener('focus',wake);window.addEventListener('online',onOnline)
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',wake);window.removeEventListener('focus',wake);window.removeEventListener('online',onOnline)}
  },[every,read])

  const run=useCallback(async(command:Mutation):Promise<RunResult>=>{
    const kind=command.kind,cell=isCell(kind),now=running.current
    if(!cell&&(now.has(kind)||(kind!=='refresh'&&kind!=='setOfficial'&&SETTING_KINDS.some(k=>now.has(k)))))return {ok:false,error:RUN_BUSY}
    if(!cell)now.add(kind)
    if(kind==='refresh')setRefreshing(true)
    else if(!cell&&kind!=='setOfficial')setPending(command.kind==='pick'?command:{kind:'save'})
    if(kind==='pick'||kind==='refresh')setFailure(f=>f?.kind===kind?null:f)
    const mine=++issued.current
    let again=false
    try{
      const next=await channelRef.current(command)
      if(!accept(mine,next))again=true
      return {ok:true,view:next}
    }catch(e){
      const text=errorText(e,FAILED[kind]())
      if(kind==='refresh')refreshFailedAt.current=Date.now()
      if(alive.current&&(kind==='pick'||kind==='refresh'))setFailure({kind,cause:e})
      again=true
      return {ok:false,error:text}
    }finally{
      now.delete(kind)
      if(alive.current){
        if(kind==='refresh')setRefreshing(false)
        else if(!cell&&kind!=='setOfficial')setPending(undefined)
        if(again||endReadPending.current)void read()
      }
    }
  },[accept,read])

  const view=settling&&shown.view?.defaultModel?{...shown.view,defaultModel:undefined}:shown.view
  return {view,viewAt:shown.at,error,busy:pending?.kind??null,refreshing,pendingPick:pending?.kind==='pick'?pending.value:undefined,failure,settling,read,reread,run}
}
