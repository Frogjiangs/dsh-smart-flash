/** 同时处理几条，和 DSH 里其他能用的供应商。
 * - TotalLimitControl：所有账号合计。管理页最上面那一块，设置页里也用它。
 * - GroupLimitDetails：一个账号的上限，收着是一句话，点开能改。管理页放在账号卡里，设置页由 ConcurrencyControl 一行一个地列。
 * - DiscoveredChannels：DSH 里已有、还没加入选路的供应商。
 * 上限都按账号算，几把密钥共用一个数。官方余额只有固定，没有自动。
 * 这里只用已有的 `.sfl-*` 样式，不引 `node:*`。 */
import {observedAccount,type EditSource} from './account-edit.ts'
import {useEffect,useId,useLayoutEffect,useRef,useState,type FocusEvent,type JSX,type KeyboardEvent} from 'react'
import {isEn,t,tr,trOpt,useLocale} from './client-i18n.ts'
import {QUOTA_UNKNOWN_TEXT,capacityOf,isLiveRoute,isUnnamed,limitSourceText,limitSummaryText,routeName,type DiscoveredChannel,type LimitMode,type LiveChannelInfo,type LiveGroupStatus,type LiveViewExt} from './client-live.tsx'
import {accountSpeed} from './client-metrics.ts'
import {LIMIT_GUARD} from '../src/endpoints.ts'
import {Tag} from './client-ui.tsx'
import type {Note} from './client-panel-types.ts'
import {isCoreBuiltinRoute} from './profiles/builtin.ts'
import {canLinkDiscovered,linkSelection} from './channels.ts'
import {SHARED_MODELS} from './account-references.ts'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {providerLabel,wholeOf} from './client-providers.ts'
import {PROBE_I18N,planNoticeKey} from './probe-format-i18n.mjs'
import {SavedQuotaProbe} from './client-accounts.tsx'
import {TeamCopyNotice} from './client-account-entry.tsx'
import {sharedEdition} from './setup-address.ts'
import {CellHead,NotSaved,describedBy,type Save,type Saves} from './client-cells.tsx'

/** 设置页用的一整块：合计加每个账号各一行。 */
export function ConcurrencyControl({view,groups,channels,busy,note,onSetLimitMode,onSetTotalLimit}:{
  view:LiveViewExt
  groups:readonly LiveGroupStatus[]
  channels?:readonly LiveChannelInfo[]
  busy:boolean
  note?:Note
  onSetLimitMode?:(groupId:string,mode:LimitMode,limit?:number,observed?:string)=>void
  onSetTotalLimit?:(limit:number|null)=>void
}):JSX.Element|null {
  useLocale()
  const headingId=useId()
  const liveGroups=groups.filter(g=>isLiveRoute(g.route))
  if(liveGroups.length===0)return null
  return <section className="sfl-parent" aria-labelledby={headingId} data-sfl="concurrency-section">
    <header>
      <b id={headingId} role="heading" aria-level={3}>{t('最多同时几条','Concurrency limits')}</b>
    </header>
    {onSetTotalLimit&&<TotalLimitControl view={view} busy={busy} onSetTotalLimit={onSetTotalLimit}/>}
    {liveGroups.map(g=>{
      const billing=channels?.find(c=>c.id===g.route)?.billing,official=billing==='payg'
      const members=view.endpointPlan.endpoints.filter(e=>e?.route===g.route&&e.group===g.id)
      return <GroupLimitDetails key={g.id} id={g.id} name={limitName(routeName(g.route,view),g.label,g)}
        limit={g.limit} mode={official?'fixed':g.limitMode} canAuto={!official} official={official}
        stopped={members.length>0&&members.every(e=>e.enabled===false)} source={g.limitSource} speed={g.speed} busy={busy}
        basis={view} onSet={onSetLimitMode&&((mode,limit,typedOn)=>{
          const observed=observedAccount({kind:'setLimitMode',groupId:g.id,mode},typedOn??view)
          if(observed)onSetLimitMode(g.id,mode,limit,observed)
          else onSetLimitMode(g.id,mode,limit)
        })}/>
    })}
    {note&&<p className={note.tone==='error'?'sfl-field-error':'sfl-note'} role={note.tone==='error'?'alert':'status'}
      data-sfl="limit-note">{tr(note.text)}</p>}
  </section>
}

/** 「OpenCode Go（工作号）」：没起过名字的账号只叫线路名。 */
export function limitName(line:string,label:string,group?:{id:string;route:string}):string {
  return label&&label!==line&&!isUnnamed(label,group)?t(`${line}（${label}）`,`${line} (${label})`):line
}

/** 「自动 / 几条」共用的一格。`shown`：没打字时框里写什么。`blank`：留空算不算自动。
 * `send(null)` 是改回自动；`sure`：按了回车或按钮，不是随手离开。和存着的一样就由它自己不发。 */
function useLimitBox({shown,busy,blank,send,basis}:{
  shown:string;busy:boolean;blank:boolean;send:(limit:number|null,sure:boolean,from:string,basis?:EditSource)=>void;basis?:EditSource|undefined
}) {
  // typed 是打过、还没存的字；wrong 表示输入不对，还没改好。
  const [typed,setTyped]=useState<{text:string;from:string;basis?:EditSource|undefined}|null>(null),[wrong,setWrong]=useState(false)
  // null 没有待存项，false 只失焦，true 已明确确认。后来的失焦沿用回车的决定。
  const input=useRef<HTMLInputElement>(null),late=useRef<boolean|null>(null)
  const reset=()=>{late.current=null;setTyped(null);setWrong(false)}
  // 没打过就什么都不做。回车或点按钮时，数不对就把光标放回框里。
  const commit=(sure=late.current??false)=>{
    if(typed===null)return
    // 别的设置正在存：先记着，存完马上补上，不让人再按一遍。
    if(busy){late.current=sure;return}
    const text=typed.text.trim(),n=text||!blank?wholeOf(text):null
    if(Number.isNaN(n)){
      late.current=null
      setWrong(true)
      if(sure)input.current?.focus()
      return
    }
    reset()
    send(n,sure,typed.from,typed.basis)
  }
  const now=useRef(commit)
  now.current=commit
  useEffect(()=>{if(!busy&&late.current!==null)now.current()},[busy])
  // 面板当场收起时等不到「离开」，收起的时候存。
  useEffect(()=>()=>now.current(),[])
  return {input,value:typed?.text??shown,wrong,dirty:typed!==null,reset,commit,
    type:(text:string)=>{setTyped(prev=>({text,from:prev?.from??shown,basis:prev?prev.basis:basis}));setWrong(false)},
    // 挂在整组控件外面：焦点真的离开这一组才存，点同组的按钮不算；回车存，Esc 先撤掉没存的字。
    group:{
      onBlur:(e:FocusEvent<HTMLElement>)=>{if(!e.currentTarget.contains(e.relatedTarget))commit()},
      onKeyDownCapture:(e:KeyboardEvent<HTMLElement>)=>{
        if(e.nativeEvent.isComposing||e.keyCode===229)return
        if(e.key==='Enter'&&e.target===input.current){e.preventDefault();e.stopPropagation();commit(true)}
        else if(e.key==='Escape'&&typed!==null){e.preventDefault();e.stopPropagation();reset()}
      },
    }}
}

const pressed=(on:boolean)=>on?'sfl-btn sfl-btn-primary':'sfl-btn'

/** 所有账号合计：自动（各账号自己的上限加起来）、2 / 4 / 6 条，或自己填一个数。
 * `note`：上一次改成了没有，原位替掉那句说明，页面不跳。 */
export function TotalLimitControl({view,busy,note,onSetTotalLimit}:{
  view:LiveViewExt;busy:boolean;note?:Note|undefined;onSetTotalLimit:(limit:number|null)=>void
}):JSX.Element {
  useLocale()
  const id=useId(),{capacity}=view
  const current=capacity?.userTotalLimit,{totalInFlight:running,totalEffectiveLimit:effective}=capacityOf(view),over=running-effective
  const summary=current===undefined?t(`自动 · 当前最多 ${effective} 条`,`Auto · Current limit ${effective}`)
    :current===effective?t(`最多同时 ${current} 条`,`Up to ${current} at once`)
    :t(`当前最多 ${effective} 条 · 已设最多同时 ${current} 条`,`Current limit ${effective} · Set to ${current}`)
  const waiting=over>0?t(`等 ${over} 条结束`,`Waiting for ${over} to finish`)
    :capacity?.queuedByTotalCap?t(`已到总上限 · 排队 ${capacity.queuedByTotalCap} 条`,`Total limit reached · ${capacity.queuedByTotalCap} queued`)
    :capacity?.atTotalCap?t('已到总上限','Total limit reached'):''
  const sent=useRef<number|null>(undefined)
  const send=(limit:number|null)=>{sent.current=limit;onSetTotalLimit(limit)}
  const change=(limit:number|null)=>{if(limit!==(current??null))send(limit)}
  const box=useLimitBox({shown:current===undefined?'':String(current),busy,blank:true,send:change})
  const pick=(limit:number|null)=>{if(busy)return;box.reset();change(limit)}
  const failed=note?.tone==='error',again=sent.current
  return <div className="sfl-group" data-sfl="total-limit-control" role="group" aria-labelledby={id+'-title'} {...box.group}>
    <header className="sfl-group-head" style={{alignItems:'baseline'}} data-sfl-base="">
      <b id={id+'-title'} role="heading" aria-level={3}>{t('所有账号合计','All accounts combined')}</b>
      <span data-sfl="total-limit-running" style={{fontVariantNumeric:'tabular-nums'}}>{t('在跑','Running')} {running} / {effective}</span>
      {waiting&&<span className="sfl-warn-text" data-sfl="total-limit-waiting">{waiting}</span>}
      <span className="sfl-mute" data-sfl="total-limit-summary" style={{marginLeft:'auto'}}>{summary}</span>
    </header>
    <div className="sfl-group-head" data-sfl-base="">
      <button type="button" className={pressed(current===undefined)} data-sfl="total-limit-auto" aria-pressed={current===undefined}
        aria-disabled={busy||undefined} onClick={()=>pick(null)}>{t('自动','Auto')}</button>
      {[2,4,6].map(n=><button key={n} type="button" className={pressed(current===n)} data-sfl="total-limit-preset"
        data-sfl-total-preset={n} aria-pressed={current===n} aria-disabled={busy||undefined} onClick={()=>pick(n)}>{n}{t(' 条','')}</button>)}
      <div className="sfl-inline-group" style={{alignItems:'center'}} data-sfl="total-limit-custom">
        <label className="sfl-field" htmlFor={id}>{t('自定义','Custom')}</label>
        <div className="sfl-field sfl-field-limit">
          <input ref={box.input} id={id} className="sfl-input" data-sfl="total-limit-input" type="text" inputMode="numeric" maxLength={8}
            spellCheck={false} autoComplete="off" value={box.value} placeholder={t('自动','Auto')} readOnly={busy}
            aria-invalid={box.wrong||undefined} aria-describedby={describedBy(box.wrong&&id+'-error',id+'-note')}
            onChange={e=>box.type(e.target.value)}/>
        </div>
        <button type="button" className="sfl-btn" data-sfl="total-limit-apply" aria-disabled={busy||undefined} onClick={()=>box.commit(true)}>{t('应用','Apply')}</button>
      </div>
    </div>
    {box.wrong&&<p id={id+'-error'} className="sfl-field-error" role="alert" data-sfl="total-limit-error">{t('请填写正整数，或点「自动」。','Enter a positive whole number or select Auto.')}</p>}
    {note?<p id={id+'-note'} className={failed?'sfl-field-error':'sfl-note'} role={failed?'alert':'status'} data-sfl="limit-note">{tr(note.text)}{' '}
      {failed&&again!==undefined&&<button type="button" className="sfl-btn" data-sfl="limit-again" aria-disabled={busy||undefined}
        onClick={()=>{if(!busy)send(again)}}>{t('再试一次','Try again')}</button>}</p>
      :<p id={id+'-note'} className="sfl-note">{current===undefined
        ?t('各账号的上限加起来算。想少占一点，点一个数就行。','Auto adds up the account limits. Choose a number to use fewer slots. ')
        :t(`已设总上限 ${current} 条，全部账号加起来不超过它。`,`All accounts share a limit of ${current}. `)}
        {t('改小以后，已经在跑的不打断。','Lowering the limit lets running requests finish.')}</p>}
  </div>
}

export interface GroupLimitProps {
  id:string
  /** 线路和账号名。设置页写出来；账号卡里名字就在上一行，只念给读屏听。 */
  name:string
  /** 账号卡里的那一行：摘要不重复写名字，跟着账号一起展开（open），改完一格一格地存（save）。 */
  card?:boolean
  open?:boolean
  /** 现在最多几条，和这个数是自动调的还是固定的。 */
  limit:number
  mode:LimitMode
  /** 能不能交给自动：官方余额不能。 */
  canAuto:boolean
  official:boolean
  /** 这个账号的密钥都停用了。 */
  stopped?:boolean
  source?:LiveGroupStatus['limitSource']|undefined
  speed?:LiveGroupStatus['speed']
  busy:boolean
  save?:Save|undefined
  onSet?:((mode:LimitMode,limit?:number,basis?:EditSource)=>void)|undefined
  /** The screen the owner is looking at; a number typed on it belongs to that account. */
  basis?:EditSource|undefined
}

/** 一个账号最多同时几条。只此一处能改，多把密钥也只有这一个数。
 * 框里始终是现在生效的数；「自动」「固定」哪个亮着，就是谁定的。 */
export function GroupLimitDetails({id,name,card=false,open,limit,mode,canAuto,official,stopped,source,speed,busy,save,onSet,basis}:GroupLimitProps):JSX.Element {
  useLocale()
  const uid=useId(),root=useRef<HTMLDetailsElement>(null)
  const stored=mode==='auto'?'':String(limit),wait=busy||save?.state==='saving'
  // 正在存的先显示要存的那个（自动是空字）；没存上就回到存着的，旁边说一声（NotSaved）。
  const want=save?.state==='saving'?save.want:stored,fixed=want!=='',shown=want||String(limit)
  const send=(next:number|null,sure:boolean,from=shown,typedOn?:EditSource)=>{
    if(next===null){if(fixed)onSet?.('auto',undefined,typedOn)}
    // 自动上限会在打字时变。离开时和动手前的数比；回车或点「固定」则以输入为准。
    else if(fixed?String(next)!==shown:sure||String(next)!==from)onSet?.('fixed',next,typedOn)
  }
  const box=useLimitBox({shown,busy:wait,blank:canAuto,send,basis})
  const auto=()=>{if(wait)return;box.reset();send(null,true)}
  // 框里空着或没打字就点「固定」：按现在这个数固定下来。
  const pin=()=>{if(wait)return;if(box.dirty&&box.value.trim()){box.commit(true);return}box.reset();send(limit,true)}
  const stuck=box.wrong||save?.state==='failed'
  // 跟着账号开合，自己点开、收起照旧。填错的、没存上的不收；人还在里面时也不收。
  useLayoutEffect(()=>{
    const el=root.current
    if(!el||open===undefined&&!stuck)return
    if(open||stuck)el.open=true
    else if(!el.contains(el.ownerDocument.activeElement))el.open=false
  },[open,stuck])
  const state=mode==='auto'?t('自动调整','Auto'):t(`固定 ${limit} 条`,`Fixed at ${limit}`)
  const measured=accountSpeed(speed),slow=slowText(speed,mode)
  const label=card?t('最多同时','Concurrency limit'):t('固定上限','Fixed limit')
  const error=card?t(`请填 1 到 ${LIMIT_GUARD} 的整数。`,`Enter a whole number from 1 to ${LIMIT_GUARD}.`):t('请填写正整数。','Enter a positive whole number.')
  const showSource=Boolean(source&&!(card&&canAuto&&mode==='fixed'&&source==='user'))
  const hint=canAuto&&onSet&&<span id={uid+'-hint'} className="sfl-note" data-sfl="limit-mode-hint">{mode==='auto'
    ?t(`自动调整（当前 ${limit} 条），填数字即固定`,`Auto (currently ${limit}). Enter a number to set a fixed limit.`)
    :t(`已固定 ${limit} 条，留空改回自动`,`Fixed at ${limit}. Clear the field to return to Auto.`)}</span>
  const officialNote=official&&<p className="sfl-warn-text" data-sfl="payg-no-auto">{t('官方余额只按固定上限，不会自动增加。','The official balance has a fixed limit that never increases automatically.')}</p>
  const info=<>{card&&hint}
    {showSource&&<p className="sfl-note" data-sfl="limit-source">{t('来源：','Source: ')}{tr(limitSourceText(source!))}</p>}
    {measured&&<p className="sfl-note" data-sfl="limit-speed">{t('实测：','Measured: ')}{tr(measured.text)}</p>}{card&&officialNote}</>
  return <details ref={root} className="sfl-topo-details" data-sfl="limit-control" data-sfl-group-limit={id}>
    <summary data-sfl="limit-summary" data-sfl-base={card?'':undefined}>
      <span><span className={card?'sfl-sr':undefined}>{name}{t('：',': ')}</span>{stopped?t(`已停用 · ${state}`,`Disabled · ${state}`):tr(limitSummaryText(limit,mode))}</span>
      {card&&slow&&<span className="sfl-warn-text"> · {mode==='auto'?t('有点慢，已自动收紧','Slow · Limit reduced automatically'):t('有点慢','Slow')}</span>}
    </summary>
    <div className="sfl-group" data-sfl="limit-detail" {...box.group}>
      {onSet&&<div className="sfl-field">
        {card?<label htmlFor={uid} className="sfl-sr">{label}</label>:<CellHead id={uid} label={label} save={box.dirty?undefined:save}/>}
        <div className="sfl-group-head">
          {canAuto&&<button type="button" className={pressed(!fixed)} data-sfl="mode-auto" aria-pressed={!fixed} aria-disabled={wait||undefined} onClick={auto}>{t('自动','Auto')}</button>}
          <input ref={box.input} id={uid} className="sfl-input" style={{flex:'none',width:card?64:84}} type="text" inputMode="numeric" maxLength={8}
            data-sfl="fixed-limit-input" data-sfl-field={card?'g:'+id+':limit':undefined} aria-label={t(name+' 最多同时几条',`Concurrency limit for ${name}`)}
            spellCheck={false} autoComplete="off" value={box.value} placeholder={canAuto?t('自动','Auto'):undefined} readOnly={wait}
            aria-invalid={box.wrong||undefined} aria-describedby={describedBy(box.wrong&&uid+'-error',canAuto&&uid+'-hint')}
            onChange={e=>box.type(e.target.value)}/>
          <button type="button" className={pressed(fixed)} data-sfl="mode-fixed" aria-pressed={fixed} aria-disabled={wait||undefined} onClick={pin}>{t('固定','Fixed')}</button>
          {card&&!box.dirty&&save?.state==='saved'&&<span className="sfl-saved" data-sfl="saved" aria-hidden="true">{t('已保存','Saved')}</span>}
        </div>
        {box.wrong&&<p id={uid+'-error'} className="sfl-field-error" role="alert" data-sfl="fixed-limit-error">{error}</p>}
        {!box.dirty&&<NotSaved save={save} now={stored} says={save?.want||t('自动','Auto')}/>}
        {!card&&hint}
      </div>}
      {card?<div className="sfl-limit-meta">{info}</div>:info}
      {slow&&<p className="sfl-warn-text" data-sfl="limit-quality">{slow}</p>}
      {!card&&officialNote}
    </div>
  </details>
}

function slowText(speed:LiveGroupStatus['speed'],mode:LimitMode):string|undefined {
  if(!speed?.ready||speed.quality!=='degraded')return undefined
  const cause=speed.qualityReason==='ttft'?t('高并发排队','Requests queue at high concurrency')
    :speed.qualityReason==='tps'?t('高并发降速','Generation slows at high concurrency'):t('高并发降速/排队','Requests slow down or queue at high concurrency')
  return mode==='auto'?cause+t('，已自动收紧并发','. The limit was reduced automatically.')
    :cause+t('（当前为固定上限，未自动收紧）','. The fixed limit stays in effect.')
}

// Discovery also returns model-specific reasons containing provider model IDs.
const DISCOVERY_REASONS=new Map([
  ['提供商名称格式不对','Invalid provider name'],
  ['这种接口这一版还没支持','This API is not supported in this version'],
  ['密钥没填或格式不对','Missing or invalid API key'],
  ['请到「设置 → 模型」检查供应商地址','Check the provider URL under Settings → Models.'],
  ['请检查自定义请求头，不能覆盖身份验证、主机或 Cookie','Custom headers cannot override authentication, Host or Cookie.'],
  ['暂不支持第三方按量计费，无法加入选路。','Third-party pay-as-you-go providers cannot join routing yet.'],
  ['此套餐不提供 Flash 1214，无法加入选路。','This plan does not include Flash 1214 and cannot join routing.'],
  ['供应商地址已变更，旧绑定已失效。','The provider URL changed. The previous link is no longer valid.'],
  ['还没添加模型，请到「设置 → 模型」添加 Flash','Add Flash under Settings → Models.'],
  ['请检查供应商地址','Check the provider URL.'],
  ['这个名称用不了，不参与自动选路','Invalid name. Excluded from automatic routing.'],
  ['密钥没填或格式不对，不参与自动选路','Missing or invalid API key. Excluded from automatic routing.'],
  ['供应商配置包含自定义请求头，不参与自动选路','Custom request headers prevent automatic routing.'],
  ['协议不受支持，不参与自动选路','Unsupported protocol. Excluded from automatic routing.'],
  ['供应商地址不是获准入口，不参与自动选路','Provider URL not approved for automatic routing.'],
  ['模型名里没写 1214，认不出是不是这一版。请到「设置 → 模型」核对模型名。','The model name does not specify 1214. Verify it under Settings → Models.'],
  ['模型对不上：配置的是 DeepSeek V4 Flash，不是 V4.1 Flash 1214','Model mismatch. DeepSeek V4 Flash is configured. V4.1 Flash 1214 is required.'],
  ['模型别名未标注 1214，请在自定义供应商中确认其指向 Flash 1214。','Check that the custom provider’s alias points to Flash 1214.'],
  ['模型别名未写明 1214，请在自定义供应商中确认其指向 Flash 1214。','Check that the custom provider’s alias points to Flash 1214.'],
  ['模型别名仅在自定义供应商手动加入后生效。','Add the custom provider manually to enable this model alias.'],
  ['模型对不上：未配置 DeepSeek V4.1 Flash 1214','DeepSeek V4.1 Flash 1214 is not configured.'],
  ['Synthetic 的模型名必须带 hf: 或 syn: 前缀，请到「设置 → 模型」改为 hf:deepseek-ai/DeepSeek-V4.1-Flash-1214 或 syn:large:text。','Synthetic requires an hf: or syn: model prefix. Change it to hf:deepseek-ai/DeepSeek-V4.1-Flash-1214 or syn:large:text under Settings → Models.'],
  ['这是腾讯云按量付费地址（/v1），不是套餐地址；请改用 https://tokenhub.tencentmaas.com/plan/v3。','This is the Tencent Cloud pay-as-you-go endpoint (/v1), not the plan endpoint; switch to https://tokenhub.tencentmaas.com/plan/v3.'],
  ['暂不支持腾讯云新加坡站，仅支持中国区通用 Token Plan 个人版（https://tokenhub.tencentmaas.com/plan/v3）。','Tencent Cloud Singapore endpoint is not supported; only China General Token Plan Personal (https://tokenhub.tencentmaas.com/plan/v3) is supported.'],
  ['暂不支持腾讯云 Coding Plan（当前仅列 Auto 模型且不含独立 Flash 1214）。','Tencent Cloud Coding Plan is not supported (lists only Auto and no standalone Flash 1214).'],
])
function discoveryReason(reason?:string):string|undefined {
  if(!reason||!isEn())return reason
  const direct=DISCOVERY_REASONS.get(reason)
  if(direct)return direct
  const variant=/^模型对不上：(.+) 是加速、批量这类版本，不是标准的 Flash 1214。请到「设置 → 模型」核对模型名。$/.exec(reason)
  if(variant)return `${variant[1]} is a specialized variant. Select standard Flash 1214 under Settings → Models.`
  const dated=/^模型对不上：配置的是 (.+) 那一版，不是 1214。请到「设置 → 模型」核对模型名。$/.exec(reason)
  if(dated)return `Version ${dated[1]} is configured. Select 1214 under Settings → Models.`
  const core=/^模型名与该线路要求不一致（需要 (.+)）$/.exec(reason)
  if(core)return `This route requires model ${core[1]}.`
  return tr(reason)
}

export function DiscoveredChannels({items,removals,unbound,saves,locked}:{
  items:readonly DiscoveredChannel[]
  removals:ReadonlyMap<string,JSX.Element>
  /** 刚移除了绑定的那个提供商。 */
  unbound:{id:string}|undefined
  saves:Saves
  locked:boolean
}):JSX.Element|null {
  const lang=useLocale()
  const headingId=useId(),root=useRef<HTMLElement>(null)
  const landing=unbound&&(locked||!removals.has(unbound.id))?unbound.id:undefined
  // 移除按钮没了（移除成功，或拒删重读后绑定已被改走），键盘落到同一张卡上；卡也不在了就落到区里可见按钮；人已经去忙别的就不抢。
  useLayoutEffect(()=>{
    const at=document.activeElement
    if(!landing||at&&at!==document.body&&!at.matches('.sfl-panel'))return
    const target=[...root.current?.querySelectorAll<HTMLElement>('[data-sfl-discovered]')??[]].find(el=>el.dataset.sflDiscovered===landing)
      ??root.current?.querySelector<HTMLElement>('[data-sfl="save-again"]')
      ??root.current?.querySelector<HTMLElement>('[data-sfl="remove-endpoint"]:not(:disabled),[data-sfl="join-provider"]:not(:disabled),[data-sfl="add-provider"]:not(:disabled)')
    target?.focus()
  },[unbound,landing])
  // 同一线路还有其他订阅时，换址的账号可能既没有线路编号也没有移除按钮，仍要显示停用原因。
  const extra=items.filter(d=>d.bound?d.billing==='payg'&&d.status==='excluded'
    :d.status!=='auto-enrolled'||!isCoreBuiltinRoute(d.route??'')||d.bound===false)
  const missing=saves.failedJoins?.filter(id=>!extra.some(d=>d.providerId===id)).map(id=>{
    const linked=items.some(d=>d.providerId===id&&d.bound)
      ||saves.source?.endpointPlan.endpoints.some(e=>e.providerRef===id)
    return <p key={id} data-sfl="join-result" role={linked?'status':'alert'} className={linked?'sfl-note':'sfl-field-error'}>
      {linked?t(`「${id}」已接入。请在上方核对账号设置。`,`“${id}” is already linked. Check its settings above.`)
        :t(`当前列表里找不到「${id}」。请到「设置 → 模型」核对。`,`“${id}” is no longer listed. Check Settings → Models.`)}
    </p>
  })
  if(extra.length===0)return missing?.length?<>{missing}</>:null
  return <section ref={root} className="sfl-parent" aria-labelledby={headingId} data-sfl="discovered-channels">
    <header>
      <b id={headingId} role="heading" aria-level={3}>{t('DSH 里的其他供应商','Other providers in DSH')}</b>
      <span className="sfl-mute">{t('订阅线路默认不启用。加入前请确认超额后是否会扣费。','Subscription routes are off by default. Check for overage charges before adding one.')}</span>
    </header>
    {missing}
    <div className="sfl-rows" role="list" aria-labelledby={headingId}>
      {extra.map(item=>{
        const plan=getCatalogProfile(item.route??item.providerId)
        const name=providerLabel(item.providerId,item.name),notice=planNoticeKey(item.overageWarning??plan?.overageWarning)
        const noFlash=plan?.flash1214Ids.length===0,needsProof=plan?.billingBoundary==='requires-proof',needsConsent=Boolean(plan?.overageConsent)
        const available=canLinkDiscovered(item)
        const canRoute=available&&!noFlash&&!needsProof&&!needsConsent&&notice!=='paidPack'
        // A metered or consent-gated account can still be added for quota checks, confirmation or other supported models,
        // except plans with neither Flash 1214 nor verified subscription-only billing (e.g. Kimi Code),
        // which cannot pass save validation and only support direct quota preview.
        const canAdd=canRoute||(available&&(needsConsent||plan?.meterMode==='http'&&!(noFlash&&needsProof)))
        const detail=noFlash?canAdd?discoveryReason(item.reason)??(plan?.meterMode==='http'?tr('可查套餐积分，此模型不提供 Flash 1214。'):undefined)
          :plan?.meterMode==='http'?t('只能看额度，不能用来跑对话。','Quota view only; cannot be used for chats.')
          :tr('此套餐不提供 Flash 1214，无法加入选路。')
          :notice==='paidPack'||needsConsent?undefined
          :needsProof?tr('未确认仅扣订阅时，自动和手动选路都不会使用此套餐。')
          :item.quota==='none'&&t(QUOTA_UNKNOWN_TEXT,'Quota unknown until a request is sent')
        const cell='join:'+item.providerId,save=saves.of(cell),busy=save?.state==='saving',off=item.bound?t('已停用','Disabled'):t('不可用','Unavailable')
        return <div key={item.providerId} className="sfl-group" role="listitem"
          // 只接键盘，不是控件：停在上面时才算进 Tab 的顺序（同「后台选项」标题）。
          {...landing===item.providerId&&{tabIndex:-1,'aria-label':`${name} ${item.providerId} ${off}`,
            onFocus:(e:FocusEvent<HTMLElement>)=>{if(e.target===e.currentTarget)e.currentTarget.tabIndex=0},onBlur:(e:FocusEvent<HTMLElement>)=>{e.currentTarget.tabIndex=-1}}}
          data-sfl-discovered={item.providerId} data-sfl-status={item.status} data-sfl-billing={item.billing}>
          <div className="sfl-group-head">
            <b>{name}</b>
            <span className="sfl-mono sfl-mute">{item.providerId}</span>
            {!canAdd?<Tag tone="mute">{off}</Tag>
              :<button type="button" className="sfl-btn sfl-btn-primary" data-sfl={canRoute?'join-provider':'add-provider'} disabled={locked||busy}
                onClick={()=>void saves.save(cell,{kind:'changePlan',change:linkSelection(item)},item.providerId)}>
                {busy?t('正在加入…','Adding…'):canRoute?t('加入选路','Add to routing'):t('添加账号','Add account')}</button>}
          </div>
          <p className="sfl-note" data-sfl="discovered-reason">
            {item.status==='excluded'?discoveryReason(item.reason):[trOpt(item.model),!noFlash&&item.enrollment==='opt-in'&&discoveryReason(item.reason),detail].filter(Boolean).join(' · ')}
          </p>
          {canAdd&&<TeamCopyNotice provider={item.providerId} edition={sharedEdition(plan)}/>}
          {item.sharedCredential&&<p className="sfl-note" data-sfl="shared-models">{tr(SHARED_MODELS)}</p>}
          {notice&&<div className="sfl-warn-text" data-sfl={notice==='paidPack'?'paid-pack-warning':'plan-warning'}>{PROBE_I18N[lang][notice]}</div>}
          <SavedQuotaProbe providerRef={item.providerId} accountName={name} route={item.route} warningShown={!!notice}/>
          {!locked&&removals.get(item.providerId)}
          <NotSaved save={save}/>
        </div>
      })}
    </div>
  </section>
}
