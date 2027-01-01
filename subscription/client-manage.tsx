/** 「管理线路和账号」这一页。从上到下的顺序就是 Manage 里的顺序：总量、怎么分、每个账号，然后才是后台选项和少用的。
 * 后台选项的开关都在 backgroundSwitches，加一个就多写一项。 */
import {useEffect,useState,type JSX,type MouseEvent,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {COMPACTION_PRESETS,COMPACTION_PRESET_CAPS,type CompactionPreset,type LiveCompaction,type LiveKeepAwake,type LiveKeepWarm,type LiveModelRow} from './contracts.ts'
import {DEFAULT_REGISTRY,isLiveRouteId} from './channels.ts'
import {AWAKE_FAILED,accountsOf,formatOfficialBalance,isOfficialBalanceRoute,isPaygRoute,isRecord,finite,pickShort,shortWindow,remainMeters,remainText,routesOf,safeText,tokens,usd,
  type LiveViewExt,type RemainMeter,type RouteMeterDiagnosis} from './client-live.tsx'
import type {Diags,Note,PanelProps} from './client-panel-types.ts'
import {openAddAccount} from './client-accounts.tsx'
import {useToolsNote} from './client-gateway-entry.tsx'
import {DiscoveredChannels,TotalLimitControl} from './client-channels.tsx'
import {EndpointEditor,EndpointsLockedCallout,RemoveBinding,type RemainCell} from './client-endpoints.tsx'
import {UNREAD_CELL,accountStatus} from './client-quota.ts'
import {isBusy,statusHealth} from './client-health.ts'
import {isEn,t,tr,trOpt,useLocale} from './client-i18n.ts'
import {planNoticeKey} from './probe-format-i18n.mjs'
import {SharePolicySection} from './client-share.tsx'
import {ChevronIcon,CloseIcon,Switch,type Tone} from './client-ui.tsx'

export function Manage(props:PanelProps&{view:LiveViewExt;diags:Diags;now:number;footer:HTMLElement|null
  background:readonly BackgroundSwitch[];onBackground:(e:MouseEvent<HTMLButtonElement>)=>void}):JSX.Element {
  useLocale()
  const {view,background,footer}=props
  // 只在真的有设置正在存时锁；刷新用量不挡着人改。
  const locked=props.busy!==null
  const groups=view.groups?.length?view.groups:undefined
  const routeMeta=Object.fromEntries(view.channels.map(c=>[c.id,{name:c.name,defaultProvider:c.defaultProvider,guideId:c.guideId??(DEFAULT_REGISTRY.get(c.id)?c.id:''),...view.model?.id?{model:view.model.id}:{},
    subscription:c.billing==='subscription'||c.enrollment==='opt-in',...c.overageWarning?{overageWarning:planNoticeKey(c.overageWarning)}:{},
    ...c.overageConsent?{overageConsent:c.overageConsent}:{}}]))
  // 同址多个号共用一条线路。换址后发现结果可能没有线路，仍要按原提供商找到停用的绑定。
  const removals=new Map<string,JSX.Element>(),[unbound,setUnbound]=useState<{id:string}>()
  for(const row of view.endpointPlan.endpoints){
    if(row.enabled||!row.providerRef||!isLiveRouteId(row.route)||DEFAULT_REGISTRY.get(row.route)||routeMeta[row.route]?.subscription)continue
    const item=view.discovered?.find(d=>d.providerId===row.providerRef)
    if(!item?.bound||item.billing!=='payg'||item.status!=='excluded'||item.route!==undefined&&item.route!==row.route)continue
    routeMeta[row.route]??={name:item.name,defaultProvider:undefined,subscription:false,guideId:''}
    removals.set(row.providerRef,<RemoveBinding key={row.id} row={row} saves={props.saves} onRemoved={id=>setUnbound({id})}/>)
  }
  // 官方余额开关的失败是外壳给的：点 × 连外壳那句一起清掉，状态行和主页才跟着恢复。这里也记看过哪一句；换了一句或者重新拨过，照样再说。
  const {officialError}=props,[read,setRead]=useState<string>()
  useEffect(()=>{if(officialError===undefined)setRead(undefined)},[officialError])
  const said:Said[]=[
    ...props.note?[{...props.note,text:tr(props.note.text),id:'note',close:()=>props.setNote(null)}]:[],
    ...officialError!==undefined&&officialError!==read?[{tone:'error' as const,text:tr(officialError),id:'official',close:()=>{setRead(officialError);props.onClearOfficialError?.()}}]:[],
  ]
  const headFits=isEn()?32:HEAD_FITS
  const limitNote=props.limitNote?{...props.limitNote,text:tr(props.limitNote.text)}:props.limitNote
  const settingsNotice=safeText(view.settingsNotice,240)
  const toolsNote=useToolsNote(props.gateway,view.endpointPlan,props.onSettingsOpened??props.onClose)
  return <>
    {view.endpointsLocked===true&&<EndpointsLockedCallout busy={locked} newerFormat={view.endpointsNewerFormat} onRebuild={props.onRebuild}/>}
    <div style={{display:'flex',flexWrap:'wrap',alignItems:'flex-start',gap:8}} data-sfl="manage-top">
      <RuntimeInfo version={view.runtimeVersion}/>
      {/* Says what is switched on, not what runs now; scrolls to the group without touching any switch. */}
      {background.length>0&&<button type="button" className="sfl-bg-summary" data-sfl="background-summary" data-sfl-base={view.runtimeVersion===undefined?'':undefined}
        style={{flex:'1 1 150px',width:'auto'}} onClick={props.onBackground}>
        <BackgroundCount list={background}/><ChevronIcon/></button>}
    </div>
    {settingsNotice&&<p className="sfl-warn-text" role="status" data-sfl="settings-notice">{settingsNotice}</p>}
    {groups?.filter(g=>g.capacityGroup===g.id&&groups.some(other=>other.id!==g.id&&other.capacityGroup===g.id)).map(g=>
      <p key={g.id} className="sfl-warn-text" role="status" data-sfl="shared-key-limit">
        {pickShort(g.route,view)} · {t(
          '多个账号配置共用一把密钥。余量只算一次，共享并发上限为 '+(g.capacityLimit??g.limit)+' 条。各配置的上限仍有效。',
          'Multiple profiles share a key. Quota is counted once. The shared concurrency limit is '+(g.capacityLimit??g.limit)+'. Each profile also keeps its own limit.')}
      </p>)}
    {/* 面板头上只有一行，说不下的在这里说全；那边点了 ×，这里也收起。 */}
    {said.filter(s=>s.text.length>headFits/said.length).map(s=>
      <p key={s.id} className={s.tone==='error'?'sfl-field-error':'sfl-note'} data-sfl="save-note-full">{s.text}</p>)}
    {props.onSetTotalLimit&&<div data-sfl="manage-total-limit">
      <TotalLimitControl view={view} busy={locked} note={limitNote} onSetTotalLimit={props.onSetTotalLimit}/>
    </div>}
    <SharePolicySection view={view} busy={locked} error={trOpt(props.shareError)} onChange={props.onSetSharePolicy}/>
    <EndpointEditor plan={view.endpointPlan} statuses={view.endpoints} liveGroups={groups} saves={props.saves} providers={view.providers}
      routeMeta={routeMeta} toolsNote={toolsNote}
      remain={remainByGroup(view,props.diags,props.now)} locked={view.endpointsLocked===true} newerFormat={view.endpointsNewerFormat}
      hideLockedCallout busy={locked} onRebuild={props.onRebuild}
      onFill={props.onFill} onSetOfficial={props.onSetOfficial} officialPending={props.officialPending}
      onAddAccount={route=>{
        // The panel's AccountDialogHost receives it; false only where the accounts plugin could not mount one.
        if(!openAddAccount(accountProviderOf(view,route)))
          props.setNote({tone:'ok',get text(){return t('到「设置 → 模型」点「再加一个账号」，加完回到这里就能选。','Go to Settings → Models and click "Add another account", then return here to select it.')}})
      }}/>
    {/* A focus target, not a control. While focused it joins the Tab order so the dock's Tab wrap, which only
        knows tabbable elements, lets Shift+Tab go back one step instead of jumping to the last control. */}
    {background.length>0&&<h3 className="sfl-bg-head" data-sfl="background-settings" data-sfl-base="" tabIndex={-1}
      onFocus={e=>{e.currentTarget.tabIndex=0}} onBlur={e=>{e.currentTarget.tabIndex=-1}}>{t('后台选项','Background options')}</h3>}
    {background.map(s=><Setting key={s['data-sfl']} {...s} busy={locked}/>)}
    {view.compaction&&<CompactionSetting compaction={view.compaction} busy={locked} onChange={props.onSetCompactionPreset}/>}
    {(view.discovered||!!props.saves.failedJoins?.length)&&<DiscoveredChannels items={view.discovered??[]} removals={removals} unbound={unbound} saves={props.saves} locked={view.endpointsLocked===true}/>}
    {view.models&&<ModelsSection view={view} models={view.models} busy={locked} onChange={props.onSetModel}/>}
    {groups&&<LimitsExplained/>}
    {/* 钉在面板头上：滚到哪儿都看得见。两句各关各的。 */}
    {footer&&said.length>0&&createPortal(said.map(s=><div key={s.id} className="sfl-footer-note">
      <p className={s.tone==='error'?'sfl-field-error':'sfl-note'} role={s.tone==='error'?'alert':'status'} data-sfl="save-note">{s.text}</p>
      <button type="button" className="sfl-icon-btn" aria-label={t('关闭提示','Dismiss notice')} onClick={s.close}><CloseIcon/></button>
    </div>),footer)}
  </>
}

/** 面板头上那一行大约放得下这么多字。 */
const HEAD_FITS=24
/** 要说的一句，和怎么关掉它。 */
type Said=NonNullable<Note>&{id:string;close:()=>void}

/** 只讲规矩，没有能改的东西：总量在最上面改，每个账号在自己卡里改。 */
function LimitsExplained():JSX.Element {
  return <details className="sfl-topo-details sfl-advanced" data-sfl="advanced-concurrency">
    <summary data-sfl="advanced-summary">{t('并发与硬上限怎么算','How concurrency & hard limits work')}</summary>
    <ul className="sfl-note" style={{margin:'4px 0 0',paddingInlineStart:'1.4em'}}>
      <li>{t('并发就是同时在跑的请求条数。每个账号只有一个上限，几把密钥共用，不会按密钥翻倍。','Concurrency is the number of requests running at once. Each account has one limit shared across all its keys—adding keys does not multiply it.')}</li>
      <li>{t('「自动」按实际快慢调：被限流或明显变慢就收紧 1 条，顺利 5 分钟再放回 1 条，不会超过你设的上限。「固定」就停在你填的数，不会自己动。','"Auto" adapts to live speed: rate limits or slowdowns tighten the cap by 1, and 5 smooth minutes restore 1 up to your limit. "Fixed" stays at the number you set.')}</li>
      <li>{t('「所有账号合计」是总闸：各账号加起来也不会超过它。两处都设了，以更小的为准。','"All accounts combined" is the master cap across all accounts. When both are set, the lower limit applies.')}</li>
      <li>{t('改小以后，已经在跑的不打断，等它们结束才降到新的数。','Lowering a limit never interrupts in-flight requests; concurrency drops once they finish.')}</li>
      <li>{t('官方余额只有固定上限，不会自动增加。','Official Balance uses a fixed limit only and never scales up automatically.')}</li>
    </ul>
  </details>
}

const accountProviderOf=(view:LiveViewExt,route:string):string|undefined=>view.channels.find(c=>c.id===route)?.defaultProvider??DEFAULT_REGISTRY.get(route)?.defaultProvider
  ??view.endpointPlan.endpoints.find(e=>e.route===route&&e.providerRef)?.providerRef

/** 窗口名和剩余数来自同一条读数。不认识的窗口，name 就是上游的原始键，只显示剩余数。
 * busy：状态词说的是在跑，读数旧了、没读到就由这一格说。 */
export function accountRemain(low:RemainMeter|undefined,expired:boolean,busy=false):{text:string;tone:Tone} {
  if(busy&&(expired||low?.left===undefined))return {text:t(UNREAD_CELL,'Quota pending'),tone:'mute'}
  if(low?.left===undefined)return {text:'—',tone:'mute'}
  const name=shortWindow(low.name)
  const label=low.name===low.key?t('剩余','Left'):isEn()?`${name} left`:name+'余'
  return {text:label+' '+remainText(low.left),tone:expired?'mute':low.tone}
}

/** 管理页账号行：主面板同一份状态（health），右边是最紧的读数，官方余额写余额。 */
function remainByGroup(view:LiveViewExt,diags:Diags,now:number):Map<string,RemainCell> {
  const out=new Map<string,RemainCell>()
  for(const g of view.endpointPlan.groups)if(isRecord(g))out.set(String(g.id),{text:'—',tone:'mute',health:accountStatus(view,String(g.id),now)})
  const put=(g:string,cell:{text:string;tone:Tone})=>out.set(g,{...out.get(g),...cell})
  for(const route of routesOf(view)){
    const groupsOfRoute=[...new Set(view.endpointPlan.endpoints.filter(e=>isRecord(e)&&e.route===route).map(e=>String(e.group)))]
    if(isOfficialBalanceRoute(route)){
      const bal=formatOfficialBalance(view.meters[route])
      if(bal)for(const g of groupsOfRoute)put(g,{text:bal,tone:'mute'})
      continue
    }
    const accounts=accountsOf(view,route,now)
    const cell=(low:RemainMeter|undefined,d:RouteMeterDiagnosis)=>d.tone!=='bad'&&!d.windows.length&&d.includedUsd!==undefined&&d.allowanceUsd===undefined
      ?{text:t('剩余 ','Left ')+usd(d.includedUsd),tone:d.expired?'mute' as const:d.tone}
      :accountRemain(low,d.expired,!d.quotaUnknown&&isBusy(statusHealth(d.status)))
    for(const a of accounts)put(a.group,cell(a.low,a.diag))
    for(const g of view.groups??[])if(g.route===route&&g.capacityGroup&&g.capacityGroup!==g.id){
      put(g.id,{text:t('共用额度','Shared quota'),tone:'mute'})
    }
    // 只有一个账号的线，宿主可能不单列 accounts：用整条线的读数
    if(accounts.length===0&&groupsOfRoute.length===1&&diags[route]){
      const meters=remainMeters(route,diags[route]!,view)
      const low=meters.reduce<typeof meters[number]|undefined>((x,y)=>y.left!==undefined&&(x?.left===undefined||y.left<x.left)?y:x,undefined)
      put(groupsOfRoute[0]!,cell(low,diags[route]!))
    }
  }
  return out
}

/** What this build changed. */
export const RELEASE={version:'0.9.18',notes:[
  '多窗口手选订阅线路持锁按会话合并、上限扩至 2,000 个并优先淘汰已删会话；账号库单事务快照读且读不全不清除手选。',
  '付款账本改增量索引与尾同步（兼容旧版回退）；明确 HTTP 拒绝撤销标记遇锁忙时短暂退避补撤并校验令牌防误删，无状态码传输错仍保守拦防重复扣费。',
  '百炼个人版每分钟限流短冷却重试，不支持的旧团队版直接提示；按模型区分高峰提示并区分 MiMo 地区、拦下公司根域名误存。',
  '休眠静默唤醒即撤旧预告；同毫秒回执滑窗不收起明细；6 天及以上、夏令时回拨（含排队倒计时）与跨年手选时刻显示更清晰。',
  '280px 窄窗故障词优先、300%–400% 缩放底栏随滚动且焦点滚入可视区、交互目标 ≥24px 与唯一读屏标签；Shift+Tab 经过链接，DSH 0.4 设置跳转全入口确认。',
  '网关 401 先排空大请求体、支持 /v1/models 只读分页与精确提示；命令行 scan/diag/status 兼容大配置、UTF-16 BOM 及合法混写/路径长模型名。',
  '从 0.9.5 或更早版本升级时，请核对订阅地址和官方余额设置。单独安装的命令行也请同步升级。',
]}
const RELEASE_EN:readonly string[]=[
  'Concurrent windows merge manual route picks per session up to 2,000 sessions with deleted-first eviction, and incomplete account reads keep custom picks.',
  'The paid-step ledger uses an O(1) incremental index (byte-compatible on rollback); outright HTTP refusal cancels retry safely on lock contention with per-mark tokens while statusless errors stay fail-closed.',
  'Bailian Personal per-minute limits use short retries and unsupported legacy Team plans say so directly; peak notices are model-aware, MiMo regions are distinguished, and company root domains are blocked.',
  'Stale (>2 min) forecasts hide immediately on silent wake, 30-item receipt evictions keep open details intact, and 6-day, DST (including queued countdowns), and cross-year timestamps are disambiguated.',
  '280 px fault lines lead with the fault, 300%–400% zoom scrolls the footer and keeps focused controls in view, interactive targets meet 24 px with unique labels, Shift+Tab walks links, and DSH 0.4 Settings navigation confirms opening.',
  'Gateway drains large unauthorized bodies before 401, supports read-only /v1/models pagination and exact hints; CLI scan/diag/status handle large configs, UTF-16 BOMs, and mixed-case or slash-path custom model IDs.',
  'Coming from 0.9.5 or earlier? Check your subscription URLs and Official Balance settings. Update any separately installed CLI too.',
]
function RuntimeInfo({version}:{version:string|undefined}):JSX.Element|null {
  const [open,setOpen]=useState(false)
  if(version===undefined)return null
  const text='Smart Flash '+version
  // 收着和后台选项并排，展开就占满一行。
  const wide={flex:open?'1 1 100%':'2 1 210px'}
  if(version!==RELEASE.version)return <p className="sfl-version-note" data-sfl="runtime-version" data-sfl-base="" style={wide}>{text}</p>
  return <details className="sfl-version" key={version} style={wide} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary data-sfl-base="">
      <span data-sfl="runtime-version">{text}</span>
      <span className="sfl-version-toggle">{t('本版变化',"What's new")}</span>
    </summary>
    <ul>{(isEn()?RELEASE_EN:RELEASE.notes).map(note=><li key={note}>{note}</li>)}</ul>
  </details>
}

/** 「3 个 Go 都有，Ollama 没有」：开着的订阅账号里，哪些有这个模型。 */
export function whoHas(view:LiveViewExt,model:LiveModelRow):string {
  const missing=new Set(view.endpoints.filter(e=>e.status?.kind==='unset'||e.status?.kind==='gone').map(e=>e.id))
  const on=new Set(view.endpointPlan.endpoints.filter(e=>e.enabled&&!missing.has(e.id)&&!isPaygRoute(view,e.route)).map(e=>e.group))
  if(!model.groups.some(g=>on.has(g)))return t('现在开着的账号都没有它','None of the enabled accounts have it')
  return routesOf(view).filter(r=>!isPaygRoute(view,r)).flatMap(route=>{
    const all=view.endpointPlan.groups.filter(g=>g.route===route&&on.has(g.id)),n=all.length,name=pickShort(route,view)
    const k=all.filter(g=>model.groups.includes(g.id)).length
    if(n===0)return []
    return [isEn()
      ?(k===0?`Not on ${name}`:n===1?`On ${name}`:k===n?`All ${n} ${name} accounts`:`${k} of ${n} ${name} accounts`)
      :(k===0?name+' 没有':n===1?name+' 有':k===n?n+' 个 '+name+' 都有':n+' 个 '+name+' 里 '+k+' 个有')]
  }).join(t('，',', '))
}

/** 输入栏的模型菜单里，「智能订阅」下面放哪些。单子是这些账号能有的模型，勾上只记在插件自己这里，不改 DSH 的账号。 */
function ModelsSection({view,models,busy,onChange}:{view:LiveViewExt;models:readonly LiveModelRow[];busy:boolean;onChange?:((id:string,on:boolean)=>void)|undefined}):JSX.Element {
  const names=['Flash 1214',...models.filter(m=>m.on).map(m=>m.name)]
  return <details className="sfl-topo-details sfl-advanced" data-sfl="models">
    <summary>{t(`模型菜单里放哪些：${names.join('、')}`,`Models in menu: ${names.join(', ')}`)}</summary>
    <ul className="sfl-models">
      <li><label><input type="checkbox" checked disabled readOnly/><b>Flash 1214</b><span>{t('一直在','Always on')}</span></label></li>
      {models.map(m=><li key={m.id}><label data-sfl-model={m.id}>
        <input type="checkbox" checked={m.on} aria-disabled={busy||!onChange||undefined} onChange={()=>{if(!busy)onChange?.(m.id,!m.on)}}/>
        <b>{m.name}</b><span>{whoHas(view,m)}</span></label></li>)}
    </ul>
    <p className="sfl-note">{t('勾上的会出现在输入栏模型菜单里，和 Flash 1214 一样自动选账号、换账号、排队，只用订阅额度、不用官方余额。只会分给已有该模型的账号，不会改动 DSH 设置；账号里没有的，需到「设置 → 模型」自行添加。接口不兼容的模型不在这里列出。','Checked models appear in the input bar model menu and share Flash 1214 routing, failover, and queueing using subscription quota only (never Official Balance). Requests go only to accounts that already have the model without changing DSH settings; add missing models in Settings → Models. Incompatible APIs are omitted.')}</p>
  </details>
}

export interface BackgroundSwitch {
  'data-sfl':string
  label:string
  /** The switch, not what runs now: keep-awake on battery or failed stays on. */
  on:boolean
  onToggle:((on:boolean)=>void)|undefined
  note:JSX.Element
  /** Its short name, when it can send requests by itself. */
  spends?:string
}

/** 后台选项，按管理页上的顺序。加一个开关就在这里加一项：管理页那一格、「已开 N 项」和接好账号前那句提醒都从这里来。
 * 服务没报的、这台电脑不支持的，不显示，也不算作关着。 */
export function backgroundSwitches(view:LiveViewExt,props:PanelProps):BackgroundSwitch[] {
  const {keepWarm:warm,keepAwake:awake}=view,out:BackgroundSwitch[]=[]
  if(warm!==undefined)out.push({'data-sfl':'keep-warm',label:t('全会话自动缓存保温','Auto cache keep-warm (all sessions)'),on:warm.on,
    onToggle:props.onSetKeepWarm,spends:t('缓存保温','Cache keep-warm'),note:keepWarmNote(warm)})
  if(awake&&awake.state!=='unsupported')out.push({'data-sfl':'keep-awake-section',label:t('干活时不让电脑睡着','Keep computer awake while working'),on:awake.enabled===true,
    onToggle:props.onSetKeepAwake,note:keepAwakeNote(awake)})
  return out
}

/** 设置里的一格：名字和开关一行，下面是说明；没有 `on` 就没有开关，选项自己放进 children。 */
function Setting({'data-sfl':marker,label,on,busy,onToggle,note,children}:{
  'data-sfl':string;label:string;on?:boolean;busy?:boolean;onToggle?:((on:boolean)=>void)|undefined;note:JSX.Element;children?:ReactNode
}):JSX.Element {
  return <section className="sfl-parent sfl-awake-setting" data-sfl={marker}>
    <div className="sfl-group">
      <div className="sfl-awake-row">
        <span className="sfl-awake-title">{label}</span>
        {on!==undefined&&<Switch checked={on} label={label} busy={busy} disabled={!onToggle} onChange={next=>onToggle?.(next)}/>}
      </div>
      {children}
      {note}
    </div>
  </section>
}

/** 「后台选项 已开 N 项」, the same words on the management page and on the not-set-up page. */
export function BackgroundCount({list}:{list:readonly BackgroundSwitch[]}):JSX.Element {
  useLocale()
  const n=list.filter(s=>s.on).length
  return <><span className="sfl-bg-name">{t('后台选项','Background options')}</span>{' '}<span className="sfl-bg-count">{t(`已开 ${n} 项`,`${n} on`)}</span></>
}

/** One sentence before the first message, naming only the switches that can send requests by themselves. Turning 官方余额 off does not make them free. Defaults are left as they are. */
export function backgroundSpend(list:readonly BackgroundSwitch[]):string {
  const names=list.flatMap(s=>s.spends??[])
  return names.length?t(`${names.join('和')}开着时，也可能用掉订阅额度。`,`When ${names.join(' and ')} ${names.length>1?'are':'is'} on, subscription quota may also be used.`):''
}

const COMPACTION_NAME:Readonly<Record<CompactionPreset,readonly [string,string]>>={compact:['超省额','Compact'],balanced:['省额','Balanced'],full:['长文','Long']}
/** Shown smallest window first; the Host's own order (contracts.ts) is left as it is. */
const COMPACTION_ORDER:readonly CompactionPreset[]=['compact','balanced','full']
const shownPresets=():CompactionPreset[]=>[...COMPACTION_ORDER.filter(p=>COMPACTION_PRESETS.includes(p)),...COMPACTION_PRESETS.filter(p=>!COMPACTION_ORDER.includes(p))]
const COMPACTION_USE:Readonly<Record<CompactionPreset,readonly [string,string]>>={
  compact:['更早压缩，适合额度紧张或频繁换线。','Compacts earlier—best when quota is tight or routes switch often.'],
  balanced:['没用上缓存时少重读一半前文，长对话更省额度。','Cuts cold re-reads in half for better quota efficiency on long chats.'],
  full:['适合一次读很多文件；没用上缓存时，重读更慢。','Best for reading many files at once; cold re-reads take longer.'],
}

function windowBadge(tokensCount:number):string {
  if(tokensCount>=1_000_000)return (tokensCount/1_000_000).toFixed(tokensCount%1_000_000===0?0:1)+'M'
  return Math.round(tokensCount/1_000)+'k'
}

function triggerWan(tokensCount:number):string {
  const wan=tokensCount/10_000
  return wan>=20?String(Math.round(wan)):wan.toFixed(1).replace(/\.0$/,'')
}

/** Three presets as buttons, smallest window first, each naming the window it gives on the lines in use now; the
 * note says when compaction starts and what the preset is for. Busy keeps the buttons focusable (aria-disabled). */
function CompactionSetting({compaction,busy,onChange}:{
  compaction:LiveCompaction;busy:boolean;onChange?:(preset:CompactionPreset)=>void
}):JSX.Element {
  const trigger=triggerWan(compaction.triggerTokens)
  // The picked preset shows what the Host declared; the others what they would give on the lines in use now.
  const windowOf=(p:CompactionPreset):number=>p===compaction.preset?compaction.declaredWindow
    :Math.min(COMPACTION_PRESET_CAPS[p]??compaction.lineWindow,compaction.lineWindow)
  const longNoBigger=windowOf('full')<=windowOf('balanced')
  const use=COMPACTION_USE[compaction.preset]
  const note=isEn()
    ?`Auto-compacts around ${windowBadge(compaction.triggerTokens)} tokens. ${use[1]}`
      +(longNoBigger?` Current routes top out at ${windowBadge(compaction.lineWindow)}, so "Long" matches "Balanced".`:'')
    :`聊到约 ${trigger} 万 token 时自动压缩前文。${use[0]}`
      +(longNoBigger?`现在的线路最多到 ${windowBadge(compaction.lineWindow)}，选「长文」和「省额」一样。`:'')
  const label=t('自动压缩前文','Auto context compaction')
  return <Setting data-sfl="compaction-preset" label={label} note={<p className="sfl-note" data-sfl="compaction-preset-note">{note}</p>}>
    <div className="sfl-preset-row" role="group" aria-label={label}>
      {shownPresets().map(preset=><button key={preset} type="button" className="sfl-btn"
        data-sfl-preset={preset}
        aria-pressed={compaction.preset===preset}
        aria-disabled={busy||!onChange||undefined}
        onClick={()=>{if(busy||!onChange||preset===compaction.preset)return;onChange(preset)}}>
        {`${t(COMPACTION_NAME[preset][0],COMPACTION_NAME[preset][1])} ${windowBadge(windowOf(preset))}${preset==='balanced'?t('（推荐）',' (Recommended)'):''}`}
      </button>)}
    </div>
  </Setting>
}

/** 没轮到保温的原因，按这个顺序说。后台加了新的，这里没写就不提，不显示代码。 */
const WARM_SKIPS:readonly (readonly [keyof NonNullable<LiveKeepWarm['skipped']>,string,string])[]=[
  ['room','无空位','no slots'],['queue','有请求在排队','queued'],['quota','额度快用完','low quota'],
  ['yield','给正式请求让路','yielded to chat'],['line','线路暂时用不了','route unavailable'],
  ['session','会话正在跑','session busy'],['expired','缓存已过期','cache expired'],['idle','太久没聊','idle too long'],['failed','失败','failed'],
]

/** 一行说一件事（样式里照着换行显示）。 */
function keepWarmNote(kw:LiveKeepWarm):JSX.Element {
  const en=isEn(),{sessions:chats=0,warms:pings=0}=kw.tools??{}
  const skips=WARM_SKIPS.flatMap(([k,zh,enWord])=>{const n=kw.skipped?.[k]??0;return n>0?[en?`${enWord} ×${n}`:`${zh} ${n} 次`]:[]})
  const lines=[!kw.on?t('已关闭，不发任何保温请求。','Off. No keep-warm requests are sent.')
    :!kw.measured?t('已开启，但还没测出缓存能留多久，测出来以前不发任何保温请求。','On, waiting to measure cache TTL before sending keep-warm requests.')
    :kw.sessions?t(`当前保温 ${kw.sessions} 个会话（${kw.here?'含本会话':'不含本会话'}${chats?`，工具里 ${chats} 个`:''}）`,`Warming ${kw.sessions} ${kw.sessions===1?'session':'sessions'} (${kw.here?'including this one':'excluding this one'}${chats?`, ${chats} in tools`:''}).`)
    :t('已开启，正在等待符合条件的活跃会话。重开 DSH 后，要在原来的对话里再说一句，才接着保温。','On, waiting for eligible active sessions. After you reopen DSH, a chat is kept warm again once you write in it.')]
  if(kw.on&&kw.measured)lines.push(t('长对话空闲时会定时保温，看各家缓存能留多久，每 4 到 30 分钟一次，最长 3 小时。','Idle long chats get a keep-warm ping every 4 to 30 min, depending on how long the provider keeps its cache, for up to 3 hours.'))
  if(kw.warms)lines.push(en
    ?`${kw.warms} keep-warm ${kw.warms===1?'ping':'pings'} since launch${pings?` (${pings} in tools)`:''}`+(finite(kw.lastHit)?` · Last cache hit ${Math.round(kw.lastHit*100)}%`:'')
    :`本次启动后累计保温 ${kw.warms} 次${pings?`（工具里 ${pings} 次）`:''}`+(finite(kw.lastHit)?` · 最近命中缓存 ${Math.round(kw.lastHit*100)}%`:''))
  const u=kw.usage
  if(u?.samples)lines.push(
    t(`${u.samples} 次有用量，共输入 ${tokens(u.input)}，输出 ${tokens(u.output)} token`,`${u.samples} metered · ${tokens(u.input)} in, ${tokens(u.output)} out tokens`),
    u.cacheSamples
      ?t(`其中 ${u.cacheSamples} 次报告缓存读取 ${tokens(u.cacheRead)} token`,`${u.cacheSamples} reported ${tokens(u.cacheRead)} cached read tokens`)
      :t('线路未单列缓存读取量。','Route did not report separate cache read tokens.'))
  else if(u&&kw.warms)lines.push(t('线路未返回用量。','Route returned no token usage.'))
  if(kw.on&&skips.length)lines.push(t('跳过：','Skipped: ')+skips.join(t('、',', ')))
  lines.push(t('只用订阅额度，绝不扣官方余额，不写入聊天记录。','Uses subscription quota only—never charges Official Balance or writes to chat history.'))
  return <p className="sfl-note" data-sfl="keep-warm-note">{lines.join('\n')}</p>
}

function keepAwakeNote(keepAwake:LiveKeepAwake):JSX.Element {
  const note=keepAwake.enabled
    ?keepAwake.state==='active'
      ?t('正在拦着电脑自动睡眠。请求都结束后，过几分钟就放开。','Preventing automatic sleep. Releases a few minutes after all requests finish.')
      :keepAwake.state==='battery'?t('正在用电池，不拦自动睡眠。插上电源后自动恢复。','On battery power; automatic sleep is allowed. Resumes when plugged in.')
        :keepAwake.state==='failed'?t(AWAKE_FAILED,'Could not prevent sleep. Adjust the sleep timeout in system power settings.')
          :t('有请求在跑或排队时，不让电脑自动睡眠。用电池时不拦；合盖、手动睡眠和息屏也不拦。','Prevents automatic sleep while requests are running or queued. Allows sleep on battery, lid close, manual sleep, and screen off.')
    :t('已关闭。电脑按系统设置自动睡眠。','Off. System sleep follows OS settings.')
  const failed=keepAwake.enabled&&keepAwake.state==='failed'
  return <p className={failed?'sfl-warn-text':'sfl-note'} role={failed?'status':undefined} data-sfl="keep-awake-note">{note}</p>
}
