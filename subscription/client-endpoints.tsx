/** 「管理线路和账号」里的账号：一条线一块，一个账号一张卡。第一行是状态和余量，第二行是最多同时几条（client-channels.tsx
 * GroupLimitDetails，上限只此一处能改）；点开改名字、提供商和重置日，加密钥、删密钥。
 *
 * - 改完就存，一次只发改了的那一格（client-cells.tsx）。页面上没有草稿，画的就是服务给的方案。
 * - 一个账号就是一份额度。只有一把密钥的账号整个是一行，两把以上才把密钥分开列。
 * - 编号从不显示，也不能填；名字里像密钥、网址、端口的，当场说清，不存。提供商只能从 DSH 已有的里选。
 * - 官方余额的开关走它自己的命令（client.tsx onSetOfficial），不跟别的格子混在一起。 */
import {Fragment,useEffect,useId,useLayoutEffect,useRef,useState,type JSX,type KeyboardEvent as ReactKey} from 'react'
import {t,tr,trOpt,useLocale} from './client-i18n.ts'
import {isUnverifiablePlan,UNVERIFIABLE_PLAN} from './profiles/builtin.ts'
import type {EndpointConfig,EndpointPlan,EndpointStatus,PoolGroup} from '../src/endpoints.ts'
import {LOGIN_CANNOT_PAY,OFFICIAL_UNSET,type LiveEndpointStatus,type LiveGroupStatus} from './contracts.ts'
import {AskRemove,CellHead,NotSaved,TextCell,describedBy,endpointLabel,type Saves} from './client-cells.tsx'
import {AccountConsent,RouteBillingNotices} from './client-consent.tsx'
import {SavedQuotaProbe} from './client-accounts.tsx'
import {GroupLimitDetails,limitName} from './client-channels.tsx'
import {displayGroupLabel,endpointSettingsNotice,finite,isLiveRoute,isOfficialBalanceRoute,isUnnamed} from './client-live.tsx'
import {badKeys,healthCounts,healthOf,needsUsageCheck,paymentGuide,statusHealth,switching,withFlight,type Health} from './client-health.ts'
import {CORE,choicesOf,defaultRefOf,freeProviders,inDsh,labelProblem,needsFill,parentLabel,refOf,removalNotice,wholeOf,type Providers,type RouteMeta} from './client-providers.ts'
import {ChevronIcon,CloseIcon,Switch,Tag,type Tone} from './client-ui.tsx'

/** 订阅账号多于这个数才出找账号的框。 */
const FILTER_FROM=13
const officialGuide=(login=false)=>login
  ?t(LOGIN_CANNOT_PAY+'。','This version of DSH cannot bill the signed-in account. Add a DeepSeek API key in Settings → Models.')
  :t(OFFICIAL_UNSET+'。','Sign in to DeepSeek from More → Sign in at the bottom left of DSH, or add a DeepSeek API key in Settings → Models.')

/** 一个账号的剩余（client-manage.tsx remainByGroup 按这个号的读数算好），和它现在的状态：主面板同一份。 */
export type RemainCell={text:string;tone:Tone;health?:Health}

export interface EndpointEditorProps {
  plan:EndpointPlan
  statuses:readonly EndpointStatus[]
  /** 服务报的账号上限（view.groups）：现在真正生效的那个数、它的来源和实测速度。 */
  liveGroups?:readonly (Pick<LiveGroupStatus,'id'|'limit'>&Partial<LiveGroupStatus>)[]|undefined
  saves:Saves
  providers:Providers
  /** 每条线的显示名、默认提供商、是不是订阅。 */
  routeMeta?:RouteMeta|undefined
  /** 按账号给的剩余，写在账号行右边。 */
  remain?:ReadonlyMap<string,RemainCell>
  onSetOfficial?:((on:boolean,id:string)=>void)|undefined
  /** 官方开关点了、还没回话时先显示的状态。 */
  officialPending?:boolean|undefined
  /** 「加账号」：DSH 自己的加账号表单。 */
  onAddAccount?:(route:string)=>void
  /** 「补齐」一个账号缺的模型资料。 */
  onFill?:((providerId:string)=>void)|undefined
  toolsNote?:((own:readonly EndpointConfig[])=>JSX.Element|false)|undefined // 外部工具还没用上这个账号时说一句（client-gateway-entry.tsx）。
  /** 存着的线路设置读不了，先保留原样。 */
  locked?:boolean;newerFormat?:boolean|undefined
  /** 管理页已把重建提示置顶时，不再在这里重复画一遍。 */
  hideLockedCallout?:boolean
  busy?:boolean
  onRebuild?:(()=>void)|undefined
}

type Ctx=Pick<EndpointEditorProps,'plan'|'statuses'|'liveGroups'|'saves'|'providers'|'remain'|'onSetOfficial'|'officialPending'|'onAddAccount'|'onFill'|'toolsNote'>&{
  meta:RouteMeta|undefined
  isOpen:(group:string)=>boolean
  toggle:(group:string)=>void
  add:(group:PoolGroup,providerRef:string)=>void
  remove:(row:EndpointConfig)=>void
}

const field=(cell:string)=>'[data-sfl-field="'+cell+'"]'
const enabledCell=(id:string)=>'e:'+id+':enabled',removeCell=(id:string)=>'e:'+id+':remove'
const removeEndpoint=(saves:Saves,row:EndpointConfig)=>
  saves.save(removeCell(row.id),{kind:'changePlan',change:{remove:[row.id],seen:[row.providerRef??'']}},'')
/** 换提供商的那一格；开官方余额前要看它存好没有（client.tsx）。 */
export const refCell=(id:string)=>'e:'+id+':ref'
/** 原始账号名：仅把历史默认「默认额度组」归为「默认账号」，绝不对用户起名做翻译。 */
const groupName=(g:PoolGroup)=>isUnnamed(g.label,g)?'默认账号':g.label
/** 说到这一行时叫它什么：名字能写出来就用名字，不能就用编号。 */
const nameOf=(label:string,id:string)=>labelProblem(label)===null?label.trim():id
const shownGroup=(g:PoolGroup)=>displayGroupLabel(nameOf(g.label,g.id),g)
const fold=(s:string)=>s.trim().toLowerCase()
/** 服务算它开着：官方余额还要同意过付费。 */
const isOn=(e:EndpointConfig)=>e.enabled&&(!isOfficialBalanceRoute(e.route)||e.paidApproved===true)
const liveOf=(id:string,ctx:Pick<Ctx,'statuses'>)=>ctx.statuses.find(s=>s.id===id) as LiveEndpointStatus|undefined
const liveGroupOf=(group:string,ctx:Pick<Ctx,'liveGroups'>)=>ctx.liveGroups?.find(g=>g.id===group)

/** 开着、但 DSH 里已经没有它那个提供商的密钥。 */
export const goneEndpointsOf=(plan:EndpointPlan,statuses:readonly EndpointStatus[]):EndpointConfig[]=>
  plan.endpoints.filter(e=>liveOf(e.id,{statuses})?.status?.kind==='gone')

export function EndpointsLockedCallout({busy,newerFormat,onRebuild}:{busy?:boolean;newerFormat?:boolean|undefined;onRebuild?:(()=>void)|undefined}):JSX.Element {
  useLocale()
  const notice=endpointSettingsNotice(newerFormat,'editor')
  return <div className="sfl-callout" data-tone="warn" role="alert" data-sfl="endpoints-kept">
    <span className="sfl-callout-text"><b>{notice.summary}</b><span>{notice.next}</span></span>
    {!newerFormat&&onRebuild&&<button type="button" className="sfl-btn sfl-btn-primary" data-sfl="rebuild" disabled={busy}
      onClick={onRebuild}>{t('用默认重建','Restore defaults')}</button>}
  </div>
}

export function EndpointEditor(props:EndpointEditorProps):JSX.Element {
  useLocale()
  return props.locked?<div className="sfl-editor" data-sfl="endpoint-editor">
    {!props.hideLockedCallout&&<EndpointsLockedCallout busy={props.busy} newerFormat={props.newerFormat} onRebuild={props.onRebuild}/>}
  </div>:<Accounts {...props}/>
}

function Accounts({plan,saves,routeMeta:meta,...rest}:EndpointEditorProps):JSX.Element {
  const root=useRef<HTMLDivElement>(null),filterRef=useRef<HTMLInputElement>(null)
  // 哪些账号是用户点开的：离开页面就没了。
  const [opened,setOpened]=useState<ReadonlySet<string>>(()=>new Set())
  const [query,setQuery]=useState('')
  const landing=useRef<string|null>(null),[,redraw]=useState(0)
  /** 加上、删掉以后键盘该落的地方；人已经去忙别的就不抢。 */
  const land=(selector:string)=>{landing.current=selector;redraw(n=>n+1)}
  useLayoutEffect(()=>{
    const to=landing.current,at=document.activeElement
    landing.current=null
    if(to&&(!at||at===document.body||at.matches('.sfl-panel,[data-sfl="add-endpoint"]')))root.current?.querySelector<HTMLElement>(to)?.focus()
  })
  useEffect(()=>()=>saves.leave(),[])
  // 从主页最底下点进来，从头看起。
  useLayoutEffect(()=>{
    const body=root.current?.closest('.sfl-body')
    if(body)body.scrollTop=0
  },[])
  usePageKeys(root)

  const ctx:Ctx={...rest,plan,saves,meta,
    isOpen:g=>opened.has(g),
    toggle:g=>setOpened(s=>{const n=new Set(s);if(!n.delete(g))n.add(g);return n}),
    add:(group,providerRef)=>{
      const had=new Set(plan.endpoints.map(e=>e.id))
      void saves.save('g:'+group.id+':add',{kind:'changePlan',change:{addKey:group.id,providerRef}},providerRef).then(r=>{
        const made=r.ok?r.view.endpointPlan.endpoints.find(e=>e.group===group.id&&!had.has(e.id)):undefined
        if(made)land(field(refCell(made.id)))
      })
    },
    remove:row=>{
      const own=plan.endpoints.filter(e=>e.group===row.group),at=own.findIndex(e=>e.id===row.id),near=own[at+1]??own[at-1]
      const next=!near?`[data-sfl-parent="${row.route}"] [data-sfl="add-account"]`
        :field(own.length===2?'g:'+row.group+':label':'e:'+near.id+':label')
      void removeEndpoint(saves,row).then(r=>{if(r.ok)land(next)})
    },
  }
  // 两条订阅线和官方余额总在；别的线有账号才列，按量付费的从不列。
  const groups=plan.groups.filter(g=>isLiveRoute(g.route))
  const routes=[...new Set([...CORE,...groups.map(g=>g.route)])].filter(r=>CORE.includes(r)||isOfficialBalanceRoute(r)||meta?.[r]?.subscription!==false)
  const searchable=groups.filter(g=>routes.includes(g.route)&&!isOfficialBalanceRoute(g.route)).length>=FILTER_FROM
  const q=fold(query)
  const match=(g:PoolGroup,own=keysOf(g,ctx))=>{
    const raw=groupName(g)
    return !q||mustOpen(g,own,ctx)||opened.has(g.id)
      ||fold(raw).includes(q)||fold(g.label).includes(q)||fold(shownGroup(g)).includes(q)
      ||own.some(e=>fold(e.label).includes(q)||fold(endpointLabel(e.label,e)).includes(q)||fold(refOf(e,meta)).includes(q))
  }
  useEffect(()=>{
    const el=filterRef.current
    if(!el)return
    const onKey=(e:KeyboardEvent)=>{
      if(e.key!=='Escape'||e.isComposing||e.keyCode===229||!el.value)return
      e.preventDefault();e.stopPropagation();setQuery('')
    }
    el.addEventListener('keydown',onKey)
    return ()=>el.removeEventListener('keydown',onKey)
  },[searchable])
  return <div ref={root} className="sfl-editor" data-sfl="endpoint-editor">
    {/* 读屏听这一处：格子旁边那声「已保存」一两秒就没了。 */}
    <span className="sfl-sr" role="status">{saves.any('saved')?t('已保存','Saved'):''}</span>
    {searchable&&<div className="sfl-acct-tools" data-sfl="account-tools">
      <input ref={filterRef} type="search" className="sfl-input" data-sfl="account-filter" value={query}
        placeholder={t('按名称找账号','Find an account by name')} aria-label={t('按名称找账号','Find an account by name')} spellCheck={false} autoComplete="off"
        onChange={e=>setQuery(e.target.value)}/>
    </div>}
    {routes.map(route=><Line key={route} route={route} groups={groups.filter(g=>g.route===route)} match={match} ctx={ctx}/>)}
    {q!==''&&!groups.some(g=>routes.includes(g.route)&&match(g))&&
      <p className="sfl-note" data-sfl="filter-empty">{t(`没有名称里带「${query.trim()}」的账号`,`No account names contain “${query.trim()}”`)}</p>}
  </div>
}

/** H11：不在打字时，Home / End 跳到这一页的开头和末尾。 */
function usePageKeys(root:{current:HTMLElement|null}):void {
  useEffect(()=>{
    const el=root.current,panel=el?.closest<HTMLElement>('.sfl-panel')
    if(!el||!panel)return
    const onKey=(e:KeyboardEvent)=>{
      if((e.key!=='Home'&&e.key!=='End')||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)return
      if(e.isComposing||e.keyCode===229)return
      const target=e.target
      if(target instanceof HTMLElement){
        if(target.isContentEditable)return
        if(target instanceof HTMLTextAreaElement||target instanceof HTMLSelectElement)return
        if(target instanceof HTMLInputElement&&!/^(?:checkbox|radio|button|submit|reset)$/i.test(target.type))return
        if(target.closest('[role="listbox"],[role="menu"],[role="tree"],[role="grid"]'))return
      }
      const body=el.closest<HTMLElement>('.sfl-body')
      if(!body)return
      e.preventDefault()
      body.scrollTop=e.key==='Home'?0:Math.max(0,body.scrollHeight-body.clientHeight)
    }
    panel.addEventListener('keydown',onKey)
    return ()=>panel.removeEventListener('keydown',onKey)
  },[])
}

// ── 现在怎么样 ───────────────────────────────────────────────────────────────────────────────────

const keysOf=(g:PoolGroup,ctx:Pick<Ctx,'plan'>)=>ctx.plan.endpoints.filter(e=>e.group===g.id)

function rowFacts(row:EndpointConfig,ctx:Ctx) {
  const status=liveOf(row.id,ctx)?.status,kind=status?.kind,login=kind==='login'
  // 关着的行服务只说已停用；它指着的提供商不在了，编辑框里仍然提示。
  const gone=kind==='gone'||kind==='off'&&refOf(row,ctx.meta)!==defaultRefOf(row.route,ctx.meta)&&!inDsh(ctx.providers,row,ctx.meta)
  return {login,unset:kind==='unset'||login,gone,payment:status?.paymentSourceUnavailable}
}
/** 一把密钥的状态：正在存的在这里说，其余都是服务报的。 */
function rowHealth(row:EndpointConfig,ctx:Ctx):Health {
  if(ctx.saves.of(enabledCell(row.id))?.state==='saving')return healthOf('saving')
  if(isOfficialBalanceRoute(row.route)&&ctx.officialPending!==undefined)return switching(ctx.officialPending)
  const live=liveOf(row.id,ctx),h=statusHealth(live?.status),account=ctx.remain?.get(row.group)?.health
  return withFlight(account&&needsUsageCheck(account.code)&&['unread','confirm','ok'].includes(h.code)?account:h,live?.inFlight,live?.limit)
}
/** 服务在这个账号的每把密钥上重复报同一份汇总，只取一次、不再相加。上限不是正数就不给，页面不写分母。 */
function flightOf(group:string,ctx:Ctx):{inFlight:number;limit?:number}|undefined {
  const s=ctx.statuses.find(x=>x.group===group&&finite(x.groupInFlight)&&x.groupInFlight>=0)
  if(!s)return undefined
  const gLimit=liveGroupOf(group,ctx)?.limit
  const limit=finite(gLimit)&&gLimit>0?gLimit:finite(s.groupLimit)&&s.groupLimit>0?s.groupLimit:undefined
  return {inFlight:s.groupInFlight,...limit!==undefined?{limit}:{}}
}
/** 一个账号的状态：和主面板同一份，在跑的条数用账号的汇总。 */
function accountHealth(group:PoolGroup,own:readonly EndpointConfig[],ctx:Ctx):Health {
  const keys=own.map(m=>rowHealth(m,ctx))
  const h=keys.find(k=>k.code==='saving')??ctx.remain?.get(group.id)?.health??keys[0]??healthOf('none')
  const flight=flightOf(group.id,ctx)
  return {...withFlight(h,flight?.inFlight,flight?.limit),...h.note?{note:h.note}:{}}
}
/** 收不起来的：提供商已删的，有哪一格没存上的。 */
const mustOpen=(g:PoolGroup,own:readonly EndpointConfig[],ctx:Ctx):boolean=>
  ctx.saves.failed('g:'+g.id+':')||own.some(e=>ctx.saves.failed('e:'+e.id+':')||rowFacts(e,ctx).gone)

// ── 画出来 ───────────────────────────────────────────────────────────────────────────────────────

function Line({route,groups,match,ctx}:{route:string;groups:readonly PoolGroup[];match:(g:PoolGroup,own:EndpointConfig[])=>boolean;ctx:Ctx}):JSX.Element {
  const headingId=useId(),label=parentLabel(route,ctx.meta),official=isOfficialBalanceRoute(route)
  const meta=ctx.meta?.[route],unsupported=isUnverifiablePlan(route)
  const keys=ctx.plan.endpoints.filter(e=>e.route===route),live=ctx.statuses.filter(s=>s.route===route)
  const inFlight=live.reduce((n,s)=>n+(finite(s.inFlight)?s.inFlight:0),0)
  const cards=groups.map(group=>{
    const own=keysOf(group,ctx)
    return {group,own,h:accountHealth(group,own,ctx)}
  })
  const cap=cards.reduce((n,{group:g,own})=>{
    const active=own.filter(e=>e.enabled&&!rowFacts(e,ctx).gone)
    if(!active.length)return n
    const gLimit=liveGroupOf(g.id,ctx)?.limit
    const fLimit=flightOf(g.id,ctx)?.limit
    const limit=finite(gLimit)&&gLimit>0?gLimit:finite(fLimit)&&fLimit>0?fLimit
      :active.reduce((m,e)=>{const l=liveOf(e.id,ctx)?.limit;return Math.max(m,finite(l)&&l>0?l:e.limit)},0)
    return n+limit
  },0)
  const flight=cap>0&&(official||inFlight>0)?[{text:t('在跑 ','Running ')+`${inFlight}/${cap}`,tone:'busy' as Tone}]:[]
  // 账号还能用、其中一把密钥坏了，也要数出来。
  const counts=healthCounts(cards.flatMap(({group,h})=>[h,...badKeys(h.code,live.filter(s=>s.group===group.id).map(s=>(s as LiveEndpointStatus).status))]))
  const parts:{text:string;tone?:Tone}[]=official?[...flight,{text:t('订阅都满了或用不了时才用，会扣费','Charges apply. Used only when all subscriptions are full or unavailable.')}]
    :[{text:t(groups.length+' 个账号',`${groups.length} ${groups.length===1?'account':'accounts'}`)},
      ...counts.map(c=>({text:t(c.count+' 个'+c.word,`${c.count} ${tr(c.word)}`),...c.tone==='mute'?{}:{tone:c.tone}})),
      ...counts.length||cards.some(({h})=>h.code==='full')?[]:[{text:t('全部可用','All available'),tone:'ok' as Tone}],...flight]
  // 页面打开时排一次，开着时状态变了也不挪位置；新加的排在后面。
  const order=useRef<Map<string,number>|null>(null)
  order.current??=new Map([...cards].sort((a,b)=>a.h.rank-b.h.rank).map(({group},i)=>[group.id,i]))
  const at=(g:PoolGroup)=>order.current!.get(g.id)??1e6+groups.indexOf(g)
  // DSH 里没有空着的提供商了，加账号是唯一的办法，才让它显眼。
  const free=official||unsupported?undefined:freeProviders(ctx.plan,route,ctx.providers,ctx.meta)[0]?.id
  return <section className="sfl-parent" aria-labelledby={headingId} data-sfl-parent={route}>
    <header data-sfl-base="">
      <b id={headingId} role="heading" aria-level={3}>{label}</b>
      <span className="sfl-mute" data-sfl="parent-summary">
        {parts.map((p,i)=><Fragment key={i}>{i>0?' · ':''}<span className="sfl-sum-part" data-tone={p.tone}>{p.text}</span></Fragment>)}
      </span>
      {!official&&!unsupported&&ctx.onAddAccount&&(CORE.includes(route)||meta?.subscription===true)&&
        <button type="button" data-sfl="add-account" aria-label={t('＋ 加账号（'+label+'）',`Add account (${label})`)}
          className={free?'sfl-btn sfl-add':'sfl-btn sfl-add sfl-btn-primary'} onClick={()=>ctx.onAddAccount?.(route)}>{t('＋ 加账号','+ Add account')}</button>}
    </header>
    {unsupported&&<p data-sfl="plan-unsupported" className="sfl-warn-text">{tr(UNVERIFIABLE_PLAN)}{t('。','.')}</p>}
    <RouteBillingNotices route={meta?.guideId??(CORE.includes(route)?route:'')} model={meta?.model} notice={meta?.overageWarning} consent={meta?.overageConsent}/>
    <div className="sfl-acct-list" role="list" aria-label={t(label+' 的账号',`${label} accounts`)}>
      {cards.sort((a,b)=>at(a.group)-at(b.group)).filter(c=>match(c.group,c.own)).map(card=>
        <Account key={card.group.id} {...card} free={free} last={(CORE.includes(route)||official)&&keys.length<=1} ctx={ctx}/>)}
    </div>
  </section>
}

function KeySwitch({row,name,ctx}:{row:EndpointConfig;name:string;ctx:Ctx}):JSX.Element {
  const cell=enabledCell(row.id),official=isOfficialBalanceRoute(row.route),who=limitName(parentLabel(row.route,ctx.meta),name)
  return <Switch disabled={!isOn(row)&&isUnverifiablePlan(row.route)} checked={official?ctx.officialPending??isOn(row):isOn(row)} label={t('启用 '+who,`Enable ${who}`)} busy={ctx.saves.of(cell)?.state==='saving'}
    onChange={on=>official?ctx.onSetOfficial?.(on,row.id)
      :void ctx.saves.save(cell,{kind:'changePlan',change:{key:row.id,set:{enabled:on}}},String(on))}/>
}

/** 一个账号。只有一把密钥：开关、状态、格子都是这一把的；两把以上：账号的格子在上，密钥一把一行在下。 */
function Account({group,own,h,free,last,ctx}:{
  group:PoolGroup;own:readonly EndpointConfig[];h:Health;free:string|undefined;last:boolean;ctx:Ctx
}):JSX.Element {
  const id=useId()
  const {route}=group,single=own.length===1?own[0]:undefined,facts=single&&rowFacts(single,ctx)
  const name=shownGroup(group),official=isOfficialBalanceRoute(route),subscription=!official&&ctx.meta?.[route]?.subscription!==false
  const forced=mustOpen(group,own,ctx),open=forced||ctx.isOpen(group.id)
  const on=own.filter(e=>e.enabled).length
  // 整个账号都用不了，才不写剩余；还有别的密钥能用就照写。
  const remain=subscription&&h.tone==='bad'&&ctx.remain?.has(group.id)?{text:'—',tone:'mute' as Tone}:ctx.remain?.get(group.id)
  const [ask,question,removal]=useRemoval(single,last,ctx)
  const label=<TextCell cell={'g:'+group.id+':label'} label={t('账号名称','Account name')} value={groupName(group)} maxLength={64} saves={ctx.saves}
    {...single?{name:t(name+' 的名称',`Name of ${name}`),className:'sfl-cell-name',inputClass:'sfl-cell-alias'}:{describe:id+'-note'}}
    check={text=>labelProblem(text)
      ??(ctx.plan.groups.some(g=>g.route===route&&g.id!==group.id&&fold(groupName(g))===fold(text))
        ?t('这个订阅下已有同名账号，请换个名称。','An account on this subscription already has that name. Choose another.'):null)
      ??(single?taken(text,single,ctx):null)}
    send={t=>({kind:'changePlan',change:{group:group.id,set:{label:t}}})}/>
  const reset=subscription&&<TextCell cell={'g:'+group.id+':monthlyResetDay'} label={t('每月重置日','Monthly reset day')} name={t(name+' 的每月重置日',`Monthly reset day for ${name}`)} data-sfl="monthly-reset-day"
    value={String(group.monthlyResetDay??'')} placeholder={t('自动（填 1–31）','Auto (1–31)')} inputMode="numeric" maxLength={8} describe={id+'-reset-note'} saves={ctx.saves}
    check={text=>!text||wholeOf(text)<=31?null:t('请填 1 到 31 的整数，或留空自动','Enter a whole number from 1 to 31 or leave blank for Auto.')}
    send={t=>({kind:'setMonthlyResetDay',groupId:group.id,monthlyResetDay:t?wholeOf(t):null})}/>
  const resetNote=subscription&&<p id={id+'-reset-note'} className="sfl-note" data-sfl="monthly-reset-note">{t('服务商报了重置时间就用它；没报时用这里填的日子，留空按 30 天估算。','The provider’s reset time takes priority. If unavailable, we use this day or estimate 30 days if left blank.')}</p>
  const adding=ctx.saves.of('g:'+group.id+':add')
  const add=free&&<button type="button" className="sfl-btn sfl-add" data-sfl="add-endpoint" aria-disabled={adding?.state==='saving'||undefined}
    onClick={()=>{if(adding?.state!=='saving')ctx.add(group,free.toLowerCase()===defaultRefOf(route,ctx.meta).toLowerCase()?'':free)}}>
    {adding?.state==='saving'?t('正在加…','Adding…'):t('＋ 给这个账号再加一把密钥','+ Add another key to this account')}</button>
  const line=<div className="sfl-acct-line" data-sfl="account-line" data-sfl-base="">
    {single?<KeySwitch row={single} name={name} ctx={ctx}/>:<span className="sfl-acct-keys">{own.length}{t(' 把',' keys')}</span>}
    <button type="button" className="sfl-acct-open" data-sfl="account-open" aria-expanded={open} aria-controls={id+'-edit'}
      // 里面有填错还没改好的格子，不收起来。
      onClick={e=>{if(!forced&&!(open&&e.currentTarget.closest('[data-sfl-group-edit]')?.querySelector('input[aria-invalid]')))ctx.toggle(group.id)}}>
      <span className="sfl-acct-title">
        <span className="sfl-acct-name">{name}</span>
        {h.note&&<span className="sfl-acct-note">{tr(h.note)}</span>}
      </span>
      <span className="sfl-acct-state" data-sfl="endpoint-status">{h.text&&<Tag tone={h.tone}>{tr(h.text)}</Tag>}</span>
      <span className="sfl-acct-num" data-sfl="account-remain" data-tone={remain?.tone}>{ctx.remain?trOpt(remain?.text)??'—':''}</span>
      <ChevronIcon/>
    </button>
  </div>
  const guide=official&&h.code==='unset'&&<p id={id+'-guide'} className="sfl-note sfl-acct-guide" data-sfl="official-guide">
    {own.some(row=>liveOf(row.id,ctx)?.status?.paymentSourceUnavailable)?paymentGuide():officialGuide(facts?.login)}</p>
  const edit=<div className="sfl-acct-edit" id={id+'-edit'} hidden={!open}>
    {single?<>
      <div className="sfl-acct-form">
        {label}
        <ProviderCell open={open} row={single} name={name} last={last} describe={guide?id+'-guide':undefined} onRemove={ask} ctx={ctx}/>
        {reset}
      </div>
      {resetNote}
      <div className="sfl-acct-actions">
        {question??add}
        {removal}
        {last&&<span className="sfl-note">{t('最后一个不能删，不用就关掉开关','You can disable the last account, but you cannot delete it.')}</span>}
      </div>
    </>:<>
      <div className="sfl-group-head">{label}
        <span id={id+'-note'} className="sfl-mute sfl-group-note">{flightText(flightOf(group.id,ctx))}</span></div>
      {on!==1&&<p className="sfl-note" data-sfl="group-capacity">{on
        ?t(on+' 把密钥共用这个账号的额度。同时处理的条数也按账号算，不会按密钥翻倍。',`${on} keys share this account’s quota and concurrency limit. Adding keys does not increase the limit.`)
        :t('这个账号的密钥都已停用，不会用它发消息。','All keys are disabled. This account will not send messages.')}</p>}
      {reset}{resetNote}
      <div className="sfl-rows" role="list" aria-label={t(name+' 的密钥',`Keys for ${name}`)}>{own.map(e=><Key open={open} key={e.id} row={e} last={last} ctx={ctx}/>)}</div>
      {add}
    </>}
    <NotSaved save={adding}/>
  </div>
  const limit=own.length>0&&<AccountLimit group={group} own={own} open={open} ctx={ctx}/>
  return <div className="sfl-group" role="listitem" aria-label={t('账号 '+name,`Account ${name}`)} data-sfl-group-edit={group.id}>
    {single?<div className="sfl-acct" data-sfl-endpoint={single.id} data-sfl-key={'e:'+single.id}>{line}
      <NotSaved save={ctx.saves.of(enabledCell(single.id))} now={String(isOn(single))}/>{guide}<AccountConsent row={single} name={name} consent={ctx.meta?.[route]?.overageConsent} saves={ctx.saves}/>{ctx.toolsNote?.(own)}{limit}{edit}</div>
      :<div className="sfl-acct">{line}{guide}{ctx.toolsNote?.(own)}{limit}{edit}</div>}
  </div>
}

/** 账号卡的第二行：这个账号最多同时几条，几把密钥都只有这一个数。
 * 服务报了「自动/固定」的订阅账号走 setLimitMode；官方余额没有自动，照旧改方案里的数。 */
function AccountLimit({group,own,open,ctx}:{group:PoolGroup;own:readonly EndpointConfig[];open:boolean;ctx:Ctx}):JSX.Element {
  const live=liveGroupOf(group.id,ctx),keys=own.flatMap(e=>liveOf(e.id,ctx)??[]),official=isOfficialBalanceRoute(group.route)
  // 刚加上、服务还没报齐的账号，先按方案里的数当固定的。
  const told=official?undefined:live?.limitMode??keys.find(s=>s.limitMode!==undefined)?.limitMode,cell='g:'+group.id+':limit'
  const limit=[live?.limit,...keys.map(s=>s.groupLimit),...own.length===1?keys.map(s=>s.limit):[]].find(n=>finite(n)&&n>0)??group.limit
  return <GroupLimitDetails id={group.id} card open={open} name={limitName(parentLabel(group.route,ctx.meta),group.label,group)}
    limit={limit} mode={told??'fixed'} canAuto={told!==undefined} official={official} stopped={own.every(e=>!e.enabled)}
    source={live?.limitSource} speed={live?.speed} busy={false} save={ctx.saves.of(cell)}
    basis={ctx.saves.source} onSet={(mode,n,basis)=>void ctx.saves.save(cell,told!==undefined
      ?{kind:'setLimitMode',groupId:group.id,mode,...n===undefined?{}:{limit:n}}
      :{kind:'changePlan',change:{group:group.id,set:{limit:n??limit}}},mode==='auto'?'':String(n??limit),basis??ctx.saves.source)}/>
}
const flightText=(f:ReturnType<typeof flightOf>)=>f&&(f.limit!==undefined||f.inFlight>0)?t('在跑 ','Running ')+f.inFlight+(f.limit!==undefined?'/'+f.limit:''):''

/** 同一条线上别的密钥已经叫这个名字。 */
function taken(text:string,row:EndpointConfig,ctx:Ctx):string|null {
  const other=ctx.plan.endpoints.find(e=>e.route===row.route&&e.id!==row.id&&fold(e.label)===fold(text))
  return other?t('与「'+nameOf(other.label,other.id)+'」重名，请换个名称。',`“${endpointLabel(nameOf(other.label,other.id),other)}” is already in use. Choose another name.`):null
}

/** 两把以上时的一把密钥，一行。 */
function Key({row,last,ctx,open}:{row:EndpointConfig;last:boolean;ctx:Ctx;open:boolean}):JSX.Element {
  const id=useId(),name=endpointLabel(nameOf(row.label,row.id),row),h=rowHealth(row,ctx),{unset,login,payment}=rowFacts(row,ctx)
  const guide=isOfficialBalanceRoute(row.route)&&unset&&!login
  const [ask,question,removal]=useRemoval(row,last,ctx)
  return <div className="sfl-row" role="listitem" data-sfl-endpoint={row.id} data-sfl-key={'e:'+row.id}>
    {question??<>
      <span className="sfl-cell-switch"><KeySwitch row={row} name={name} ctx={ctx}/></span>
      <TextCell cell={'e:'+row.id+':label'} label={t('密钥名称','Key name')} name={t(name+' 的名称',`Name of ${name}`)} className="sfl-cell-name" inputClass="sfl-cell-alias"
        value={row.label} maxLength={64} saves={ctx.saves} check={t=>labelProblem(t)??taken(t,row,ctx)}
        send={t=>({kind:'changePlan',change:{key:row.id,set:{label:t}}})}/>
      <ProviderCell open={open} row={row} name={name} last={last} describe={guide?id+'-guide':undefined} onRemove={ask} ctx={ctx}/>
      <span className="sfl-cell-status" data-sfl="endpoint-status">{h.text&&<Tag tone={h.tone}>{tr(h.text)}</Tag>}</span>
    </>}
    {removal}
    {guide&&!question&&<p id={id+'-guide'} className="sfl-note sfl-row-note">{payment?paymentGuide():officialGuide()}</p>}
    <NotSaved save={ctx.saves.of(enabledCell(row.id))} now={String(isOn(row))}/><AccountConsent row={row} name={name} consent={ctx.meta?.[row.route]?.overageConsent} saves={ctx.saves}/>
  </div>
}

/** 停用的第三方只移除这一条绑定，不给开关、换源或加密钥入口。`onRemoved`：移除成了、或拒删重读后这一块消失，键盘由外面接住。 */
export function RemoveBinding({row,saves,onRemoved}:{row:EndpointConfig;saves:Saves;onRemoved:(providerId:string)=>void}):JSX.Element {
  useLocale()
  const root=useRef<HTMLDivElement>(null),provider=row.providerRef??'',handOff=useRef(onRemoved)
  handOff.current=onRemoved
  const [,question,button]=useRemoval(row,false,{binding:true,saves,
    remove:seen=>void removeEndpoint(saves,seen).then(r=>{if(r.ok)handOff.current(seen.providerRef??'')})})
  // 问句比原来的按钮高，按钮又常在正文最底下：问的时候把整句滚出来。
  const asking=question!==null
  useLayoutEffect(()=>{if(asking)root.current?.scrollIntoView?.({block:'nearest'})},[asking])
  useLayoutEffect(()=>()=>{if(document.activeElement&&root.current?.contains(document.activeElement))handOff.current(provider)},[provider])
  return <div ref={root} className="sfl-acct-actions">{question}{button}</div>
}

type RemovalContext=Pick<Ctx,'saves'|'remove'>&({plan:EndpointPlan}|{binding:true})

/** 删一把密钥：点一下，那一行变成问句，再点「删掉」才删。返回：怎么开口问、正在问就是那一句、那个按钮。
 * 按钮从头到尾是同一个：问的时候它自己变成「留着」，还在原来那一格，盖住原来的大小，原地连点两下也删不掉。 */
function useRemoval(row:EndpointConfig|undefined,last:boolean,ctx:RemovalContext):[ask:()=>void,question:JSX.Element|null,button:JSX.Element] {
  const id=useId(),button=useRef<HTMLButtonElement>(null),was=useRef(false)
  // 记住点删除那一刻看到的是哪一把：问着的时候别处换了它，服务认得出来，不会删错。
  const [asked,setAsked]=useState<EndpointConfig>()
  const save=row&&ctx.saves.of(removeCell(row.id)),busy=save?.state==='saving',seen=last?undefined:asked??(busy?row:undefined),asking=seen!==undefined
  // 开始问，键盘在「留着」上；问完了这一行还在（留着，或者没删成），键盘没有别处可去就还在这个按钮上。
  useLayoutEffect(()=>{
    if(asking||was.current&&document.activeElement===document.body)button.current?.focus()
    was.current=asking
  },[asking])
  const ask=()=>setAsked(row),keep=()=>setAsked(undefined)
  const onKey=(e:ReactKey)=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();keep()}}
  const binding='binding' in ctx
  const alone=binding||row!==undefined&&ctx.plan.endpoints.filter(e=>e.group===row.group).length===1
  const named=(e:EndpointConfig)=>binding?e.providerRef:alone?shownGroup(ctx.plan.groups.find(g=>g.id===e.group)!):endpointLabel(nameOf(e.label,e.id),e)
  const target=seen&&named(seen)
  const question=binding?t('移除「'+target+'」的绑定？',`Unlink “${target}”?`):t('删掉「'+target+'」？',`Delete “${target}”?`)
  const action=binding?t('移除绑定','Unlink'):alone?t('删除这个账号','Delete account'):<CloseIcon/>
  const cancel=binding?t('保留绑定','Keep linked'):alone?t('留着这个账号','Keep account'):t('留着','Keep')
  return [ask,
    seen?<AskRemove id={id} text={question+(binding
      ?t('会保留你在 DSH 里的账号与密钥。',' Your account and keys will stay in DSH.')
      :alone?removalNotice(seen,ctx.plan):'')} removing={busy}
      {...binding?{yes:t('移除','Unlink'),busy:t('正在移除…','Unlinking…')}:{}}
      onYes={()=>{keep();ctx.remove(seen)}} onKey={onKey}/>:null,
    <Fragment key="remove">
      <button ref={button} type="button" className={alone?'sfl-btn sfl-acct-remove':(asking?'sfl-btn':'sfl-icon-btn')+' sfl-cell-remove'}
        data-sfl={asking?'remove-no':'remove-endpoint'} disabled={last} aria-label={asking?undefined:(binding?t('移除绑定 ','Unlink '):t('删除 ','Delete '))+(row?named(row):'')}
        aria-describedby={asking?id:undefined} aria-disabled={busy||undefined} onClick={asking?keep:ask} onKeyDownCapture={asking?onKey:undefined}>
        {/* 两边字数一样，按钮一样宽。 */}
        {asking?cancel:action}</button>
      {!asking&&<NotSaved save={save} again={ask}/>}
    </Fragment>]
}

/** DSH 提供商，选了就存。下面跟着这把密钥要说的：没接入、已在 DSH 里删除、缺模型资料。 */
function ProviderCell({row,name,last,describe,onRemove,ctx,open}:{
  open:boolean;row:EndpointConfig;name:string;last:boolean;describe:string|undefined;onRemove:()=>void;ctx:Ctx
}):JSX.Element {
  const id=useId(),select=useRef<HTMLSelectElement>(null),cell=refCell(row.id),save=ctx.saves.of(cell)
  const {login,unset,gone}=rowFacts(row,ctx),stored=row.providerRef??''
  const choices=choicesOf(ctx.plan,row,ctx.providers,ctx.meta,unset),value=save?.state==='saving'?save.want:stored
  const hint=unset&&!login&&!isOfficialBalanceRoute(row.route)
  return <div className="sfl-field sfl-cell-ref">
    <CellHead id={id} label={t('DSH 提供商','DSH provider')} save={save}/>
    <select ref={select} id={id} className="sfl-input" data-sfl-field={cell} value={value} aria-label={t(name+' 的 DSH 提供商',`DSH provider for ${name}`)}
      aria-invalid={gone&&row.enabled||undefined} aria-describedby={describedBy(gone&&id+'-gone',hint&&id+'-hint',describe)}
      // 收着时按上下键会一个一个地换过去，每个都真的存一遍；先把列表打开，选定了才算。
      onKeyDown={e=>{if((e.key==='ArrowDown'||e.key==='ArrowUp')&&!e.altKey&&e.currentTarget.showPicker){e.preventDefault();e.currentTarget.showPicker()}}}
      onChange={e=>void ctx.saves.save(cell,{kind:'changePlan',change:{key:row.id,set:{providerRef:e.target.value}}},e.target.value)}>
      {choices.map(c=><option key={c.value} value={c.value}>{c.text}</option>)}
    </select>
    <NotSaved save={save} now={stored} says={choices.find(c=>c.value===save?.want)?.text}/>
    {open&&!gone&&!unset&&!login&&save?.state!=='saving'&&inDsh(ctx.providers,row,ctx.meta)&&
      <SavedQuotaProbe providerRef={refOf(row,ctx.meta)} accountName={name} route={row.route} warningShown={!!ctx.meta?.[row.route]?.overageWarning}/>}
    {hint&&<span id={id+'-hint'} className="sfl-mute">{t('请先到 DSH「设置 → 模型」添加这个账号。','Add this account in DSH under Settings → Models first.')}</span>}
    {needsFill(ctx.providers,refOf(row,ctx.meta))&&<span className="sfl-note" data-sfl="fill-account">{t('这个账号缺少模型资料，选的思考强度还用不上。','Add the missing model details to use the selected reasoning effort on this account.')}
      {ctx.onFill&&<button type="button" className="sfl-btn" data-sfl="fill-account-btn" onClick={()=>ctx.onFill?.(refOf(row,ctx.meta))}>{t('补齐','Add details')}</button>}</span>}
    {gone&&<p id={id+'-gone'} className={row.enabled?'sfl-field-error':'sfl-note'}>{t('这个提供商已在 DSH 里删除','This provider was deleted in DSH')}</p>}
    {gone&&<span data-sfl="gone-actions">
      {choices.some(c=>c.value!==stored)&&<button type="button" className="sfl-btn" data-sfl="reselect" onClick={()=>select.current?.focus()}>{t('重新选择','Choose again')}</button>}
      {!last?<button type="button" className="sfl-btn" data-sfl="remove-gone" onClick={onRemove}>{t('移除','Remove')}</button>
        :isOn(row)&&<button type="button" className="sfl-btn" data-sfl="disable-gone" onClick={()=>isOfficialBalanceRoute(row.route)?ctx.onSetOfficial?.(false,row.id)
          :void ctx.saves.save(enabledCell(row.id),{kind:'changePlan',change:{key:row.id,set:{enabled:false}}},'false')}>{t('停用','Disable')}</button>}
    </span>}
  </div>
}
