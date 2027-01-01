/** Pure route issues and status text. Reads only the supplied snapshot and the active UI locale. */
import {ADDRESS_ISSUES,isAddressIssue} from './address-issues.ts'
import {t,tr,trOpt} from './client-i18n.ts'
import type {LivePick,LiveRoute,LiveStatus} from './contracts.ts'
import {BINDING_HELP,BINDING_MISMATCH,LOGIN_CANNOT_PAY,OFFICIAL_UNSET,SIGN_IN} from './contracts.ts'
import {QUOTA_UNKNOWN_TEXT,isOfficialBalanceRoute} from './channels.ts'
import type {SettingsPage} from './client-open-settings.ts'
import type {Tone} from './client-ui.tsx'
import {UNREAD_NOTE,WARNING_ORDER,WORDS,backTime,clock,needsUsageCheck,paymentGuide,statusHealth} from './client-health.ts'
import {
  PAYS_NEXT,REFRESH_HINT,accountShort,cutOffText,isPaygRoute,pickShort,routeName,troubleFor,type LiveViewExt,
} from './client-live-helpers.ts'
import {accountsOf,hasRoom,type CapacitySummary,type RouteMeterDiagnosis} from './client-live-sections.tsx'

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
  const known=troubleFor(error)
  const summary=known?.text??tr(error)
  return {kind:'connection',tone:known?.tone??'warn',summary,next:trOpt(known?.next)??t('请稍后重试，还是不行就重启 DSH。','Try again later. If the problem persists, restart DSH.'),action:{kind:'retry',label:t('重试','Retry')}}
}

const confirmNext=()=>({next:t('到「管理线路和账号」勾上确认，才会用它。','It is used only after you confirm it in Manage routes and accounts.'),action:manageAction()})
/** An account of a plan that can also bill is there, and the user has not confirmed it. */
const unconfirmed=(view:LiveViewExt|undefined):boolean=>view?.accounts?.some(a=>a.status?.confirm)===true
/** The plan has no Flash 1214: what is left before one of its own models can be used. Its row in DSH is not at fault. */
const MANUAL_NEXT:Readonly<Record<NonNullable<LiveStatus['manual']>,()=>Pick<ActionableIssue,'next'|'action'>>>={
  add:()=>({next:t('请到 DSH「设置 → 模型」给这个账号加上套餐支持的模型，再到「管理线路和账号」勾选。','Add a model from the plan to this account in DSH Settings → Models, then tick it in Manage routes and accounts.'),action:{kind:'settings',label:t('去设置','Open settings')}}),
  tick:()=>({next:t('到「管理线路和账号」的「模型菜单里放哪些」勾选一个，再到输入栏模型菜单的「智能订阅」下面选它。','Tick a model under “Models in menu” in Manage routes and accounts, then select it under Smart Subscription in the model menu.'),action:manageAction()}),
  choose:()=>({next:t('在输入栏的模型菜单里，选「智能订阅」下面你勾选过的模型。','Open the model menu in the input bar and select a model you ticked under Smart Subscription.')}),
}
/** Actionable guidance for a single route when it is disabled, expired, unknown, exhausted or failing. */
export function routeIssue(
  route:LiveRoute,diag:RouteMeterDiagnosis,otherReady:boolean,pinnedHere:boolean,now=Date.now(),view?:LiveViewExt,suppressWaiting=false,
):ActionableIssue|undefined {
  const name=routeName(route,view)
  const toAuto=pinnedHere&&otherReady
  const auto={kind:'pick-auto',label:t('切回自动','Switch to Auto')} as const,refresh=refreshAction()
  if(diag.status?.windowTooSmall)return {kind:'unavailable',tone:'warn',summary:name+' · '+t('上下文窗口太小','Context window too small'),
    next:t('智能订阅至少需要 12.8 万 token。请到 DSH「设置 → 模型」核对窗口大小，或换一个账号。','Smart Subscription needs at least 128,000 tokens. Check the context window in DSH Settings → Models or select another account.'),
    action:{kind:'settings',label:t('去设置','Open settings')}}
  if(diag.status?.bindingMismatch){
    const issue=diag.status.addressIssue
    const [what,next]=isAddressIssue(issue)?ADDRESS_ISSUES[issue]:[BINDING_MISMATCH,BINDING_HELP]
    return {kind:'unavailable',tone:'warn',summary:name+' · '+tr(what),next:tr(next)+t('。','.'),action:manageAction()}
  }
  if(diag.code==='absent')return {kind:'disabled',tone:'mute',summary:t(name+' 的账号都没有这个模型',`No ${name} account offers this model`),
    ...toAuto?{next:t('切回「自动」换一条线路。','Switch to Auto to use another route.'),action:auto}:absent()}
  if(diag.code!=='billing'&&needsUsageCheck(diag.code))return {
    kind:'unavailable',tone:'warn',summary:name+' · '+diag.tag,
    next:diag.code==='usage-key'?t('请在「管理线路和账号」更换查用量的管理密钥。','Replace the management key used for usage checks in Manage routes and accounts.')
      :diag.code==='refused'?t('请在服务商控制台核对账号状态和密钥权限，再刷新用量。','Check the account status and key permissions in the provider console, then refresh usage.')
      :t('请到「管理线路和账号」查看这份套餐对账号和余额的要求。','Check the plan and balance requirements in Manage routes and accounts.'),
    action:toAuto?auto:manageAction(),
  }
  if(diag.code==='confirm')return {kind:'disabled',tone:'warn',summary:t(name+' 的账号待确认',`${name} is not confirmed yet`),...confirmNext()}
  if(diag.notPrepaid)return {
    kind:'unavailable',tone:'warn',summary:t(name+' 未核实为预付费，暂不使用',`${name} is not used: prepaid billing not verified`),
    next:t('只用预付费账号。请检查账号类型，再点「刷新用量」。','Only prepaid accounts are used. Check the account type, then click Refresh usage.')
      +(toAuto?t('也可以切回「自动」换一条线路。',' You can also switch to Auto to use another route.'):''),
    action:toAuto?auto:refresh,
  }
  if(diag.code==='billing')return {
    kind:'unavailable',tone:'warn',summary:t(name+' 计费待核对',`Check billing for ${name}`),
    next:t('请到服务商控制台核对套餐和超额计费设置。','Check the plan and overage settings in the provider console.'),
    action:toAuto?auto:manageAction(),
  }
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
  if(diag.status?.paymentSourceUnavailable&&isOfficialBalanceRoute(route)){
    return {kind:'unavailable',tone:'warn',summary:tr('付款来源待确认'),next:paymentGuide(),action:toAuto?auto:manageAction()}
  }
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
  if(diag.status?.manual){
    const {next,action}=MANUAL_NEXT[diag.status.manual](),act=toAuto?auto:action
    return {kind:'unavailable',tone:'warn',summary:t(name+' 不能用 Flash 1214，要手动选模型',`${name} can’t use Flash 1214. Select one of its own models`),
      next:next+(toAuto?t('也可以切回「自动」换一条线路。',' You can also switch to Auto to use another route.'):''),...act?{action:act}:{}}
  }
  if(kind==='rate'||(kind==='fault'&&!diag.fix)){
    const back=backTime(diag.status!,now)
    const queued=!suppressWaiting&&view?.projection?.waiting&&!view.projection.active
    return {kind:'unavailable',tone:'warn',summary:name+' '+tr(diag.tag)+(back?t('（'+back+'）',' ('+back+')'):''),
      next:(queued?t('排队的消息恢复后自动发。','Queued messages will be sent automatically when the route recovers.')
        :t('线路恢复后可以再发。','You can send again when the route recovers.'))+(toAuto?t('不想等，可以切回「自动」换一条线路。',' To skip the wait, switch to Auto.'):''),...toAuto?{action:auto}:{}}
  }
  const settings={kind:'settings',label:t('去设置','Open settings')} as const,signIn={kind:'settings',label:t('去登录','Sign in'),page:'account'} as const,endpoints=manageAction()
  const [next,action]=kind==='key'
    ?[diag.fix?'':t('请到 DSH「设置 → 模型」核对密钥，改好后自动恢复。','Check your API key in DSH Settings → Models. The route will resume automatically once fixed.'),settings]
    :kind==='signin'?[diag.fix?'':t(SIGN_IN+'，之后自动恢复。','Sign in to DeepSeek via More → Sign in at the bottom left of DSH. The route will resume automatically.'),signIn]
    :kind==='unset'&&isOfficialBalanceRoute(route)?[t(OFFICIAL_UNSET+'。','Sign in to DeepSeek via More → Sign in at the bottom left of DSH, or add a DeepSeek API key in Settings → Models.'),signIn]
    :kind==='permission'?(diag.fix?['',refresh]:[t('请确认这个账号开通了订阅，或到 DSH「设置 → 模型」换一个账号。',
      'Check that this account has a subscription, or switch accounts in DSH Settings → Models.'),settings])
    :kind==='model'?[diag.fix?'':t('请到 DSH「设置 → 模型」核对模型名，改好后自动恢复。','Check the model name in DSH Settings → Models. The route will resume automatically once fixed.'),settings]
    :kind==='login'?[t(LOGIN_CANNOT_PAY+'。','This version of DSH can’t bill a signed-in account. Add a DeepSeek API key in Settings → Models.'),settings]
    :kind==='fault'&&diag.fix?['',settings]
    :[t('请到「管理线路和账号」换一个账号，或到 DSH「设置 → 模型」添加。','Switch accounts in Manage routes and accounts, or add one in DSH Settings → Models.'),endpoints]
  return {kind:'unavailable',tone:diag.tone,action,next,summary:trOpt(diag.fix)??(kind==='gone'?t(name+' 的账号已在 DSH 里删除',`The ${name} account was removed from DSH`):name+' '+tr(diag.tag))}
}

/** Optional meters can fail while the account keeps working. An expired required reading can send
 * the next message to a paid route, as reported by the host's own preview. */
const waitingOnUsage=(d:RouteMeterDiagnosis,view?:LiveViewExt)=>d.status?.usagePending===true||
  ((d.code==='unread'||d.code==='reading')&&!!view?.nextAuto&&isPaygRoute(view,view.nextAuto.route))

const newerEndpointSettingsTitle=()=>t('线路设置需要新版 Smart Flash','Route settings require a newer version of Smart Flash')
export function endpointSettingsNotice(newer:boolean|undefined,page:'home'|'editor'){
  if(newer)return {
    summary:newerEndpointSettingsTitle(),
    next:t('原线路设置已保留。请切回写入这些设置的 Smart Flash 版本，再重启 DSH。',
      'Your route settings are preserved. Switch back to the version of Smart Flash that saved these settings, then restart DSH.'),
  }
  return {
    summary:t('线路设置读不了','Cannot read route settings'),
    next:page==='home'?t('现在发不出消息。请到「管理线路和账号」点「用默认重建」，原来的设置会另存一份。',
      'You cannot send messages right now. Go to Manage routes and accounts and click Restore defaults to back up your settings and reset the routes.')
      :t('现在发不出消息。点「用默认重建」恢复默认线路，原来的设置会另存一份。','You cannot send messages right now. Restore defaults to reset routes and back up the existing settings.'),
  }
}

/** Top-level actionable banner when the user's currently chosen strategy cannot run smoothly. */
export function activePickIssue(
  view:LiveViewExt,diags:Record<LiveRoute,RouteMeterDiagnosis>,cap:CapacitySummary,now=Date.now(),suppressWaiting=false,
):ActionableIssue|undefined {
  if(view.endpointsLocked)return {
    kind:'all-disabled',tone:'warn',...endpointSettingsNotice(view.endpointsNewerFormat,'home'),
    ...view.endpointsNewerFormat?{}:{action:manageAction()},
  }
  const routes=Object.keys(cap.routes).filter(r=>diags[r]!==undefined)
  const manual=view.manualPaymentFor,address=view.manualPaymentIssue
  if(manual&&(view.pick==='auto'||view.pick===manual)&&
    (address==='SUBSCRIPTION_TRAILING_SLASH'||address==='SUBSCRIPTION_MODEL_URL')){
    const [what,repair]=ADDRESS_ISSUES[address]
    return {kind:'unavailable',tone:'warn',route:manual,
      summary:routeName(manual,view)+' · '+tr(what),
      next:t('修好地址或到「管理线路和账号」停用这个订阅前，自动使用官方余额已暂停。',
        'Auto use of Official Balance is paused until you fix the address or disable this subscription in Manage routes and accounts. ')+tr(repair)+t('。','.'),
      action:address==='SUBSCRIPTION_TRAILING_SLASH'?{kind:'settings',label:t('去设置','Open settings')}:manageAction()}
  }
  if(manual&&!address&&(view.pick==='auto'||view.pick===manual)&&!routes.some(r=>!isPaygRoute(view,r)&&diags[r]!.state==='ready')){
    return {kind:'unavailable',tone:'warn',route:manual,
      summary:t('千帆个人版尚未核实 Flash 1214，不会自动使用官方余额','Flash 1214 is unverified for Qianfan Personal. We won’t automatically charge your official balance.'),
      next:tr('若套餐包含 Flash 1017，请在 DSH「设置 → 模型」添加 deepseek-v4.1-flash-1017 并手动选择')+t('。','.'),
      action:{kind:'settings',label:t('去设置','Open settings')}}
  }
  const official=routes.find(r=>isOfficialBalanceRoute(r)&&cap.routes[r]!.enabledCount>0&&notSetUp(diags[r]!)&&(view.pick==='auto'||view.pick===r))
  if(official&&routes.every(r=>diags[r]!.state==='disabled'||notSetUp(diags[r]!)))
    return {...routeIssue(official,diags[official]!,false,false,now,view)!,route:official}
  if(routes.every(r=>diags[r]!.state==='disabled'||notSetUp(diags[r]!))&&!noneAdded(diags,view)){
    if(unconfirmed(view))return {kind:'all-disabled',tone:'warn',summary:t('订阅账号待确认','A subscription account is not confirmed yet'),...confirmNext()}
    if(routes.some(r=>diags[r]!.code==='absent'))return {kind:'all-disabled',tone:'warn',summary:noneHas(),...absent()}
    return {
      kind:'all-disabled',tone:'warn',summary:t('订阅账号都已停用','All subscription accounts are disabled'),
      next:routes.length===2?t('请到「管理线路和账号」打开一个账号。','Enable an account in Manage routes and accounts.'):t('请到「管理线路和账号」打开一个订阅账号。','Enable a subscription account in Manage routes and accounts.'),
      action:manageAction(),
    }
  }
  if(view.pick!=='auto'&&diags[view.pick]&&cap.routes[view.pick]){
    const otherReady=routes.some(r=>r!==view.pick&&diags[r]!.state==='ready'&&cap.routes[r]!.enabledCount>0)
    const issue=routeIssue(view.pick,diags[view.pick]!,otherReady,true,now,view,suppressWaiting)
    return issue&&{...issue,route:view.pick}
  }
  const blocked=(r:LiveRoute)=>diags[r]!.state==='disabled'||diags[r]!.state==='expired'||diags[r]!.state==='exhausted'||diags[r]!.state==='unavailable'
  if(routes.length>0&&routes.every(r=>blocked(r))){
    if(routes.some(r=>diags[r]!.state==='expired')){
      return {kind:'all-expired',tone:'warn',summary:t('显示的是上次的用量','Showing the last usage reading'),next:refreshNow(),action:refreshAction()}
    }
    const configured=routes.filter(r=>diags[r]!.state!=='disabled'&&!notSetUp(diags[r]!))
    const steps=configured.map(r=>diags[r]!.status?.manual)
    if(configured.length===1||(steps.length>0&&!steps.includes(undefined))){
      const ticked=steps.indexOf('choose'),sole=configured[Math.max(0,ticked<0?steps.indexOf('tick'):ticked)]!
      if((diags[sole]!.state==='unavailable'||diags[sole]!.status?.kind==='balance')&&cap.routes[sole]){
        const issue=routeIssue(sole,diags[sole]!,false,false,now,view,suppressWaiting)
        if(issue)return {...issue,route:sole}
      }
    }
    return {kind:'all-blocked',tone:'warn',summary:routes.length===2?t('两条订阅线路都用不了','Both subscription routes are unavailable'):t('所有线路都用不了','All routes are unavailable'),
      next:t(`${REFRESH_HINT}，或到「管理线路和账号」看原因。`,'Click Refresh usage in the top right, or check Manage routes and accounts for details.'),action:refreshAction()}
  }
  const hardBlocked=(r:LiveRoute)=>diags[r]!.state==='disabled'||diags[r]!.state==='exhausted'||diags[r]!.state==='unavailable'
  // Core placeholders remain in the picker even if the user removed every endpoint on that route.
  const subRoutes=routes.filter(r=>!isPaygRoute(view,r)&&diags[r]!.code!=='none'&&!notSetUp(diags[r]!))
  const paidRoutes=routes.filter(r=>isPaygRoute(view,r)&&!notSetUp(diags[r]!))
  const on=subRoutes.map(r=>diags[r]!).filter(d=>d.state!=='disabled')
  const mismatch=subRoutes.find(r=>diags[r]!.status?.bindingMismatch)
  const tooSmall=subRoutes.find(r=>diags[r]!.status?.windowTooSmall)
  const pending=on.some(d=>waitingOnUsage(d,view))
  const retry=pending||on.some(d=>d.code==='chat-denied')
  const noReady=subRoutes.every(r=>hardBlocked(r)||(retry&&['unknown','expired'].includes(diags[r]!.state)))
  if(subRoutes.length>0&&noReady&&paidRoutes.some(r=>diags[r]!.state==='ready')){
    // A short rate wait has no immediate destination. Keep the warning and the opt-out without predicting a charge.
    if(view.autoMayBill&&!view.nextAuto&&view.endpoints.some(e=>e.enabled&&e.status?.kind==='rate'&&!isPaygRoute(view,e.route)))return {
      kind:'unavailable',tone:'warn',summary:t('订阅暂时限流','Subscription temporarily rate limited'),
      next:t('如果订阅仍不可用，可能从官方余额扣费。','If no subscription is available, your official balance may be charged.'),
      action:{kind:'official-off',label:t('关掉官方余额','Turn off official balance')},
    }
    const stopped=(d:RouteMeterDiagnosis)=>d.code==='key'||d.code==='permission'||(d.code==='model'&&d.fix!==undefined)
    const tries=retry||on.some(stopped)&&on.every(d=>stopped(d)||d.code==='model'||d.code==='manual'||d.code==='gone')
    const address=mismatch&&diags[mismatch]?.status?.addressIssue
    const repair=isAddressIssue(address)
      ? t('为避免扣费，请先关掉官方余额。','To avoid charges, turn off official balance first. ')
        +tr(ADDRESS_ISSUES[address][0])+t('。','. ')+tr(ADDRESS_ISSUES[address][1])+t('。','.')
      : undefined
    return {
      kind:'payg-fallback',tone:'warn',summary:tries?t('下一条'+PAYS_NEXT.tag,'The next message may charge your official balance'):t('下一条会用官方余额，会扣费','The next message will charge your official balance'),
      next:repair??(mismatch?tr(BINDING_HELP)+t('。','. ')
        :tooSmall?t('有账号的上下文窗口小于 12.8 万 token，不能用来回答。','An account’s context window is below the 128,000-token minimum. ')
        :pending?t('订阅还在等新的用量读数。请先点「刷新用量」再发。','A subscription is on hold until the next usage reading. Click Refresh usage before sending. ')
        :retry?t('上次对话被拒。查到用量也不能确认对话已恢复，订阅仍不可用时可能扣费。','Your last subscription chat was refused. A usage reading does not confirm chat access. ')
        :tries?t('订阅有空位会先试一次；没空位，或者还是不行，才扣费。','We’ll try a subscription first. You’ll only be charged if no slot is free or the attempt fails. ')
        :on.length===0?t('没有开着的订阅账号。','No subscription accounts are enabled. ')
        :on.every(d=>d.notPrepaid)?t('订阅账号未核实为预付费，暂不使用。','Your subscription is not used: prepaid billing not verified. ')
        :on.every(d=>d.status?.manual)?t('想用套餐，要手动选它的模型。','To use your plan, select one of its own models. ')
        :on.some(needsAttention)?t('到「管理线路和账号」查看订阅停用原因。','Check Manage routes and accounts to see why your subscription is unavailable. '):t('订阅恢复后自动切回。','We’ll switch back automatically when a subscription becomes available. '))
        +t('不想扣费，可直接关掉，或用左下角开关。','To avoid charges, turn it off here or use the switch at the bottom left.'),
      action:{kind:'official-off',label:t('关掉官方余额','Turn off official balance')},
    }
  }
  if(noReady&&tooSmall)return {...routeIssue(tooSmall,diags[tooSmall]!,false,false,now,view)!,route:tooSmall}
  if(mismatch)return {...routeIssue(mismatch,diags[mismatch]!,false,false,now,view)!,route:mismatch}
  return undefined
}

export const isExpiryIssue=(issue:ActionableIssue|undefined):boolean=>issue?.kind==='expired'||issue?.kind==='all-expired'
export function calloutIssue(issue:ActionableIssue|undefined):ActionableIssue|undefined {
  if(!issue||isExpiryIssue(issue)||issue.kind==='all-blocked')return undefined
  return issue
}
export const toldRoute=(issue:ActionableIssue|undefined):LiveRoute|undefined=>
  issue?.action?.kind==='settings'||(issue?.kind==='unavailable'&&issue?.tone==='bad'&&issue?.action?.kind==='refresh')?issue.route:undefined
export const notSetUp=(d:Pick<RouteMeterDiagnosis,'status'>):boolean=>d.status?.kind==='unset'||d.status?.kind==='login'
export function noneAdded(diags:Readonly<Record<LiveRoute,RouteMeterDiagnosis>>,view?:LiveViewExt):boolean {
  if(unconfirmed(view))return false
  const all=Object.entries(diags),open=all.filter(([,d])=>d.state!=='disabled')
  return open.length>0&&open.every(([,d])=>notSetUp(d))&&all.every(([r,d])=>d.state!=='disabled'||isPaygRoute(view,r))
}

const unreadWord=(all:readonly RouteMeterDiagnosis[]):string=>WORDS[all.some(d=>d.status?.reading)?'reading':'unread'].word

export function pickStatus(pick:LivePick,diags:Record<LiveRoute,RouteMeterDiagnosis>,view?:LiveViewExt):{tag:string;tone:Tone} {
  if(pick!=='auto'){const d=diags[pick];return d?{tag:tr(d.tag),tone:d.tone}:{tag:t('未知','Unknown'),tone:'mute'}}
  const routes=Object.keys(diags)
  const enabled=routes.filter(r=>diags[r]!.code!=='none'&&diags[r]!.state!=='disabled'&&!notSetUp(diags[r]!)&&(!view?.manualPaymentFor||!isPaygRoute(view,r)))
  if(enabled.length===0)return {
    tag:view?.endpointsLocked?t('设置读不了','Settings unreadable'):noneAdded(diags,view)?WORDS.unset.word:routes.some(r=>diags[r]!.code==='absent')?WORDS.absent.word:unconfirmed(view)?WORDS.confirm.word:t('全部已停用','All disabled'),
    tone:view?.endpointsLocked?'warn':'mute',
  }
  const subRoutes=view?routes.filter(r=>!isPaygRoute(view,r)):routes
  const subEnabled=view?enabled.filter(r=>!isPaygRoute(view,r)):enabled
  const ready=enabled.filter(r=>hasRoom(diags[r]!))
  const subReady=subEnabled.filter(r=>hasRoom(diags[r]!))
  if(ready.length>0&&view){
    if(subEnabled.length>0&&subReady.length===0&&ready.every(r=>isPaygRoute(view,r))){
      if(subEnabled.some(r=>diags[r]!.code==='chat-denied'||waitingOnUsage(diags[r]!,view)))return PAYS_NEXT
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
  if(rest.some(d=>d.code==='chat-denied'))return {tag:WORDS['chat-denied'].word,tone:'warn'}
  if(rest.some(d=>d.state==='expired'||d.state==='unknown'))return {tag:unreadWord(rest),tone:'mute'}
  const tags=new Set(rest.map(d=>d.tag))
  if(tags.size===1)return {tag:tr(rest[0]!.tag),tone:rest[0]!.tone}
  const codes=new Set(rest.map(d=>d.code))
  if(codes.has('full'))return {tag:WORDS.full.word,tone:'busy'}
  if(rest.every(d=>d.tone==='bad'))return {tag:t('不可用','Unavailable'),tone:'bad'}
  const waits=WARNING_ORDER.filter(c=>codes.has(c))
  if(waits.length)return {tag:(waits[0]==='quota'?waits.slice(0,1):waits).map(c=>WORDS[c].word).join(t('、',', ')),tone:'warn'}
  const bad=rest.find(d=>d.tone==='bad')
  return {tag:trOpt(bad?.tag)??t('未知','Unknown'),tone:bad?.tone??'mute'}
}

export type Failure={kind:'pick'|'refresh';text:string}|null
export interface StatusLine {text:string;tone:Tone}

const needsAttention=(d:RouteMeterDiagnosis)=>needsUsageCheck(d.code)
export function statusLine({view,diags,error,viewAt,refreshing,failure,switching,told,now=Date.now()}:{
  view:LiveViewExt|undefined;diags:Record<LiveRoute,RouteMeterDiagnosis>|undefined;error:string;viewAt:number
  refreshing:boolean;failure:Failure;switching:boolean;now?:number;told?:LiveRoute|undefined
}):StatusLine {
  if(switching)return {text:t('模型切换中…','Switching models…'),tone:'busy'}
  if(!view||!diags)return error?{text:t('未连接','Disconnected'),tone:'bad'}:{text:t('正在读取线路状态…','Reading route status…'),tone:'busy'}
  if(error)return {text:cutOffText(viewAt),tone:'bad'}
  if(refreshing)return {text:t('正在刷新用量…','Refreshing usage…'),tone:'busy'}
  if(failure?.kind==='refresh')return {text:t('刷新失败：','Refresh failed. ')+tr(failure.text),tone:'warn'}
  if(view.endpointsLocked)return {text:view.endpointsNewerFormat?newerEndpointSettingsTitle():t('线路设置读不了','Cannot read route settings'),tone:'warn'}
  const shownEntries=Object.entries(diags).filter(([,d])=>d.state!=='disabled')
  const shown=shownEntries.map(([,d])=>d)
  const read=shown.filter(d=>d.checkedAt!==undefined)
  if(shown.every(notSetUp))return {text:noneAdded(diags,view)?t('还没加订阅账号','No subscription accounts added yet'):Object.values(diags).some(d=>d.code==='absent')?noneHas()
    :unconfirmed(view)?t('订阅账号待确认','Account not confirmed'):t('没有开着的订阅账号','No subscription accounts enabled'),tone:'mute'}
  if(shown.some(d=>d.status?.reading))return {text:t('正在读取用量…','Reading usage…'),tone:'busy'}
  // Name an explicit refusal. Only a missing or late reading suggests a retry.
  const old=(d:RouteMeterDiagnosis)=>!needsAttention(d)&&(d.expired||d.status?.kind==='unread')
  const fault=(d:RouteMeterDiagnosis)=>d.tone==='bad'||needsAttention(d)
  const staleRoutes=new Set(shownEntries.filter(([,d])=>old(d)).map(([r])=>r))
  const faultRoutes=new Set(shownEntries.filter(([r,d])=>r!==told&&!old(d)&&fault(d)).map(([r])=>r))
  const faults=[...faultRoutes].map(r=>diags[r]!)
  const faultText=(tag:string,who:string)=>tr(tag)+' · '+who
  const staleNames=[...staleRoutes].map(r=>pickShort(r,view))
  const faultParts=[...faultRoutes].map(r=>faultText(diags[r]!.tag,pickShort(r,view)))
  // Default routes can stay in the picker without an account. Refresh cannot add a key or a quota API.
  const configured=shownEntries.filter(([r,d])=>!notSetUp(d)&&(d.status||view.endpointPlan.endpoints.some(e=>e.route===r&&e.enabled))).map(([,d])=>d)
  for(const [r,d] of shownEntries){
    if(r===told)continue
    const accts=accountsOf(view,r,now)
    if(accts.length<2)continue
    for(const a of accts){
      if(d.quotaNote&&a.diag.state!=='disabled'&&!notSetUp(a.diag)){
        configured.push(a.diag)
        if(a.diag.checkedAt!==undefined)read.push(a.diag)
      }
      const name=a.unnamed?routeName(r,view):accountShort(view,{route:r,label:a.label})
      if(old(a.diag)){if(!staleRoutes.has(r))staleNames.push(name)}
      else if(fault(a.diag)&&!faultRoutes.has(r)){faultParts.push(faultText(a.diag.tag,name));faults.push(a.diag)}
    }
  }
  const issueText=[...faultParts,staleNames.length?staleNames.join(t('、',', '))+' '+WORDS.unread.word:''].filter(Boolean).join(' · ')
  const issueTone:Tone=faultParts.length>0?'warn':'mute'
  const onlyAttention=!staleNames.length&&faults.every(needsAttention)
  if(!read.length){
    // No lookup exists, so another refresh cannot help. A reading that is only missing still asks for one below.
    if(!issueText&&configured.length&&configured.every(d=>d.noQuotaLookup==='plan'))
      return {text:t('套餐不提供余量查询，请到服务商控制台看','This plan has no quota lookup. Check the provider console.'),tone:'mute'}
    if(!issueText&&configured.length&&configured.every(d=>d.quotaNote))return {text:t('暂无可用的余量读数','No quota readings available'),tone:'mute'}
    if(!issueText&&(shown.every(d=>d.quotaUnknown&&d.tone!=='bad')||configured.length>0&&configured.every(d=>d.noQuotaLookup&&d.tone!=='bad')))
      return {text:t(QUOTA_UNKNOWN_TEXT,'Quota unknown. Send a request to check availability.'),tone:'mute'}
    if(!issueText&&configured.length&&configured.every(d=>d.quotaNote||d.noQuotaLookup))return {text:t('暂无可用的余量读数','No quota readings available'),tone:'mute'}
    if(faultParts.length){
      const readyCount=shown.filter(d=>d.state==='ready').length
      return {text:faultParts.join(' · ')+(readyCount>0?t(' · 另有 '+readyCount+' 条线路可用',` · ${readyCount} other ${readyCount===1?'route':'routes'} available`):''),tone:onlyAttention?'warn':'bad'}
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
    ?{text:issueText+' · '+asOf+(onlyAttention?'':t(' · 稍后自动刷新用量',' · Usage will refresh automatically')),tone:issueTone}
    :{text:t('用量已刷新 · ','Usage refreshed · ')+times[times.length-1],tone:'mute'}
}
