/** 「平时怎么分」：新对话和新任务按什么分给各个订阅账号。管理页里紧跟在「所有账号合计」后面，设置页也用它。
 *
 * - 只分订阅账号，按量付费和官方余额不参与。
 * - 点选、上移下移当场存；比例拖着、按着的时候只在本地预览，松手才存最后那个数。
 * - 没存上就退回服务记着的样子，旁边说为什么，点一下再试。 */
import {useEffect,useId,useRef,useState,type JSX,type KeyboardEvent,type PointerEvent} from 'react'
import {DEFAULT_WEIGHT,stepWeight} from './choose.ts'
import type {ShareEdit,ShareMode} from './contracts.ts'
import {WINDOW,accountShort,isPaygRoute,remainText,type LiveViewExt} from './client-live.tsx'
import {WORDS} from './client-health.ts'
import {isEn,t,tr,useLocale} from './client-i18n.ts'
import {quotaLines} from './client-quota.ts'

export interface SharePolicyInput {mode:ShareMode;weights?:Record<string,number>;order?:string[];edit?:ShareEdit}

export const SHARE_MODES:readonly Readonly<{id:ShareMode;title:string;desc:string}>[]=[
  {id:'balance',title:'按本月余额平分',desc:'优先剩余多、快重置的账号，差不多的轮着用。新对话也看速度，峰时可能用掉双倍套餐额度。后台任务优先避峰。'},
  {id:'ratio',title:'按我定的比例',desc:'用滑块定每个账号分多少。拉到 0 的，只在别的账号都满了或用不了时才用。'},
  {id:'order',title:'按顺序',desc:'先用排第一的账号，满了再用下一个。'},
]

const SHARE_MODE_EN:Readonly<Record<ShareMode,Readonly<{title:string;desc:string}>>>={
  balance:{title:'Balance by monthly quota',desc:'Favors accounts with more remaining quota or sooner resets, rotating similar ones. New chats also consider speed and may use 2× quota at peak times. Background tasks favor off-peak routes.'},
  ratio:{title:'Custom ratio',desc:"Use sliders to set each account's share. Accounts at 0 are only used when others are full or unavailable."},
  order:{title:'Priority order',desc:'Uses the top account first and spills over to the next when full.'},
}

export const shareModeLabel=(mode:ShareMode):string=>{
  const zh=SHARE_MODES.find(m=>m.id===mode)?.title??'按本月余额平分'
  return isEn()?SHARE_MODE_EN[mode]?.title??SHARE_MODE_EN.balance.title:zh
}

/** 每个账号的本月余量，取主面板那一份读数（quotaLines）：取整相同；失效、余额不足只写原因，过期的旧数变灰。 */
function monthLeftOf(view:LiveViewExt):Map<string,{text:string;old:boolean}> {
  const out=new Map<string,{text:string;old:boolean}>()
  for(const line of quotaLines(view))for(const a of line.accounts){
    const left=(line.mode==='windows'?a.windows.find(w=>w.name===WINDOW.month):a.money)?.left
    if(a.kind==='bad')out.set(a.group,{text:tr(a.word?.text??a.health.text),old:false})
    else if(left!==undefined)out.set(a.group,{text:t('本月余 ','Month left ')+remainText(left)+(a.stale?' · '+t(WORDS.unread.word,'Pending'):''),old:a.stale})
  }
  return out
}

function subscriptionLabels(view:LiveViewExt):Map<string,string> {
  const labels=new Map<string,string>(),sub=(route:string)=>route!=='official'&&!isPaygRoute(view,route)
  const add=(id:string|undefined,item:{route:string;label:string})=>{if(id&&!labels.has(id))labels.set(id,accountShort(view,item))}
  if(Array.isArray(view.accounts)&&view.accounts.length>0){
    for(const a of view.accounts)if(sub(a.route)&&!a.status?.confirm)add(a.group,a)
  }else{
    // Legacy Host fallback without view.accounts: derive from enabled subscription groups in endpointPlan.
    const on=new Set(view.endpointPlan.endpoints.filter(e=>e.enabled===true&&sub(e.route)).map(e=>e.group))
    for(const g of view.endpointPlan.groups)if(on.has(g.id))add(g.id,g)
  }
  return labels
}

/** 停用的账号不显示，但它原来的比例要留着：看得见的盖上去，其余照旧。 */
function mergeWeights(host:Readonly<Record<string,number>>|undefined,shown:Readonly<Record<string,number>>):Record<string,number> {
  return Object.fromEntries(Object.entries({...host,...shown}).flatMap(([id,raw])=>{const w=stepWeight(raw);return w===undefined?[]:[[id,w] as const]}))
}

/** 停用的账号留在原来的位置，看得见的按新顺序填进其余的位置。 */
function mergeOrder(host:readonly string[]|undefined,shown:readonly string[]):string[] {
  const rest=[...shown]
  return [...[...new Set((host??[]).filter(Boolean))].map(id=>shown.includes(id)?rest.shift()!:id),...rest]
}

interface Share {mode:ShareMode;weights:Record<string,number>;order:string[]}

const isComposing=(e:KeyboardEvent):boolean=>e.nativeEvent.isComposing||e.keyCode===229
const SLIDER_STEP:Readonly<Record<string,number>>={ArrowRight:10,ArrowUp:10,ArrowLeft:-10,ArrowDown:-10,PageUp:20,PageDown:-20}

export function SharePolicySection({view,busy,error,onChange}:{
  view:LiveViewExt;busy:boolean;error?:string;onChange?:(policy:SharePolicyInput)=>void
}):JSX.Element {
  useLocale()
  const titleId=useId()
  const labels=subscriptionLabels(view),groups=[...labels.keys()],host=view.sharePolicy
  const visibleShare=(policy:Share|undefined):Share=>{
    const weights=policy?.weights??{},order=policy?.order??[]
    return {
      mode:policy?.mode??'balance',
      weights:Object.fromEntries(groups.map(id=>[id,(Object.hasOwn(weights,id)?stepWeight(weights[id]):undefined)??DEFAULT_WEIGHT])),
      order:[...new Set([...order.filter(id=>labels.has(id)),...groups])],
    }
  }
  const stored=()=>visibleShare(host)
  /** 眼前显示的：点了、拖了先变，没存上就退回 stored()。 */
  const [shown,setShown]=useState(stored)
  const radioRefs=useRef<Array<HTMLButtonElement|null>>([])
  /** 拖着、按着、还没交出去的比例；`from` 是动手前的，拖回原处就不算改。 */
  const revision=view.editEpochs?view.endpointPlan?.revision:undefined
  const draft=useRef<{from:Record<string,number>;weights:Record<string,number>;revision?:number}|null>(null)
  const holding=useRef(false)
  /** 最后交出去的那一次，没存上时「再试一次」用。 */
  const lastTry=useRef<{next:Share;field:ShareEdit['field'];seen?:number}|undefined>(undefined)

  const {mode,weights,order}=visibleShare(shown)
  const hasPayg=Boolean(view.channels?.some(c=>isPaygRoute(view,c.id)&&c.enabled))

  /** 手上还拖着的时候不动它，松手再说。 */
  const rollback=()=>{if(!draft.current)setShown(stored())}
  useEffect(rollback,[JSON.stringify([host?.mode,host?.weights,host?.order,groups])])
  // 没存上：连着两次说同一句也要退回去，所以忙完、换了读数都再看一次。
  useEffect(()=>{if(error)rollback()},[error,busy,host])

  const commit=(next:Share,field:ShareEdit['field'],seen=revision)=>{
    lastTry.current={next,field,seen}
    setShown(next)
    onChange?.({mode:next.mode,weights:mergeWeights(host?.weights,next.weights),order:mergeOrder(host?.order,next.order),
      ...seen===undefined?{}:{edit:{revision:seen,field}}})
  }

  const pickMode=(next:ShareMode)=>{if(!busy&&onChange&&next!==mode)commit({mode:next,weights,order},'mode')}

  const onRadioKeyDown=(idx:number,e:KeyboardEvent<HTMLButtonElement>)=>{
    const n=SHARE_MODES.length
    const map:Record<string,number>={ArrowDown:(idx+1)%n,ArrowRight:(idx+1)%n,ArrowUp:(idx-1+n)%n,ArrowLeft:(idx-1+n)%n,Home:0,End:n-1}
    const next=map[e.key]
    if(isComposing(e)||typeof next!=='number')return
    e.preventDefault()
    if(busy||!onChange)return
    radioRefs.current[next]?.focus()
    pickMode(SHARE_MODES[next]!.id)
  }

  /** 松手：把最后那个数交出去。别的设置正在存就先留着，存完再交；`force`：页面要关了，不等。 */
  const release=(force=false)=>{
    holding.current=false
    const d=draft.current
    if(!d||busy&&!force)return
    draft.current=null
    const changed=Object.keys(d.from).filter(id=>d.from[id]!==d.weights[id])
    if(!changed.length)rollback()
    else commit({mode:'ratio',weights:d.weights,order},changed,d.revision)
  }
  const releaseNow=useRef(release)
  releaseNow.current=release
  useEffect(()=>{if(!busy&&!holding.current)releaseNow.current()},[busy])
  // 手还没松，页面就关了：照样存。
  useEffect(()=>()=>releaseNow.current(true),[])

  /** 只改眼前的预览。没有按住就变了的（读屏、自动化工具直接改值），当场交。 */
  const previewWeight=(group:string,raw:number)=>{
    const to=stepWeight(raw)??DEFAULT_WEIGHT
    if(!onChange||weights[group]===to)return
    const next={...weights,[group]:to}
    draft.current={from:draft.current?.from??weights,weights:next,revision:draft.current?.revision??revision}
    setShown({mode,weights:next,order})
    if(!holding.current)release()
  }

  /** 按住滑块：松手可能在滑块外面，所以在整个窗口上等。 */
  const holdSlider=(e:PointerEvent<HTMLInputElement>)=>{
    const win=e.currentTarget.ownerDocument.defaultView
    if(!win)return
    holding.current=true
    const events=['pointerup','pointercancel'] as const
    const up=()=>{
      for(const ev of events)win.removeEventListener(ev,up,true)
      // 等滑块自己把最后一个位置报完。
      win.setTimeout(()=>releaseNow.current(),0)
    }
    for(const ev of events)win.addEventListener(ev,up,true)
  }

  const onSliderKeyDown=(group:string,cur:number,e:KeyboardEvent<HTMLInputElement>)=>{
    if(isComposing(e))return
    const step=SLIDER_STEP[e.key]
    const next=typeof step==='number'?cur+step:e.key==='Home'?0:e.key==='End'?100:undefined
    if(next===undefined)return
    e.preventDefault()
    holding.current=true
    previewWeight(group,next)
  }

  const monthLeft=monthLeftOf(view),en=isEn()
  const labelOf=(group:string)=>labels.get(group)??''
  const nameAndLeft=(group:string):JSX.Element=>{
    const left=monthLeft.get(group)
    // 样式表里这行字不折行；带上原因后变长，窄屏会压到右边的按钮。
    return <>
      <span className="sfl-share-name">{labelOf(group)}</span>
      <span className={'sfl-share-used'+(left?.old?' sfl-mute':'')} style={{whiteSpace:'normal'}} data-sfl="share-used">{left?.text??t('没有本月余量','No monthly quota data')}</span>
    </>
  }
  const weightTotal=groups.reduce((sum,id)=>sum+weights[id]!,0)

  const orderRow=(group:string,idx:number)=>{
    const name=labelOf(group)
    const moveProps=(zh:string,enText:string,to:number)=>{
      const text=t(zh,enText),disabled=busy||!onChange||to===idx||to<0||to>=order.length
      const move=()=>{
        if(disabled)return
        const next=[...order]
        next.splice(idx,1)
        next.splice(to,0,group)
        commit({mode:'order',weights,order:next},'order')
      }
      return {type:'button' as const,className:'sfl-btn sfl-share-move',children:text,onClick:move,
        'aria-label':en?(to===0?`Move ${name} to top`:`Move ${name} ${enText.toLowerCase()}`):`把 ${name} ${zh}`,'aria-disabled':disabled||undefined}
    }
    return <div key={group} className="sfl-share-row sfl-share-order-row" data-sfl-share-order-row={group}>
      <span className="sfl-share-rank" aria-hidden="true">{idx+1}</span>
      <span className="sfl-share-name-wrap">{nameAndLeft(group)}</span>
      <span className="sfl-share-order-btns">
        <button data-sfl="share-move-top" {...moveProps('置顶','Top',0)}/>
        <button data-sfl="share-move-up" {...moveProps('上移','Up',idx-1)}/>
        <button data-sfl="share-move-down" {...moveProps('下移','Down',idx+1)}/>
      </span>
    </div>
  }

  return <section className="sfl-parent sfl-share" data-sfl="share-policy" aria-labelledby={titleId}>
    <header className="sfl-share-head" data-sfl-base="">
      <b id={titleId} role="heading" aria-level={3}>{t('平时怎么分','Account distribution')}</b>
      <span className="sfl-mute">{t('改了立刻生效','Applies immediately')}</span>
    </header>
    <p className="sfl-note" data-sfl="share-scope">{mode==='balance'
      ?t('老对话留在原账号保缓存，只有它明显慢时，才在你发新消息时换到快的。新对话与新任务按此策略分流。','Existing chats stay on their account to keep cache, switching on new messages only if noticeably slow. New chats and tasks follow this policy.')
      :t('老对话继续留在原账号保缓存，新对话与新任务按此策略分流。','Existing chats stay on their account to keep cache. New chats and tasks follow this policy.')}</p>
    <div className="sfl-share-modes" role="radiogroup" aria-labelledby={titleId} data-sfl-base="">
      {SHARE_MODES.map((opt,idx)=>{
        const checked=mode===opt.id
        return <button key={opt.id} ref={el=>{radioRefs.current[idx]=el}} type="button"
          className="sfl-share-mode" role="radio" aria-checked={checked}
          tabIndex={checked?0:-1} aria-disabled={busy||!onChange||undefined}
          data-sfl-share-mode={opt.id}
          onClick={()=>pickMode(opt.id)}
          onKeyDown={e=>onRadioKeyDown(idx,e)}>
          <span className="sfl-share-radio" aria-hidden="true"><span/></span>
          <span className="sfl-share-mode-text">
            <span className="sfl-share-mode-title">
              <b>{en?SHARE_MODE_EN[opt.id].title:opt.title}</b>
              {opt.id==='balance'&&<span className="sfl-mute">{t('默认','Default')}</span>}
            </span>
            <span className="sfl-share-mode-desc" data-sfl="share-mode-desc">{en?SHARE_MODE_EN[opt.id].desc:opt.desc}</span>
          </span>
        </button>
      })}
    </div>

    {groups.length>0&&<div className="sfl-share-accounts" data-sfl="share-accounts" data-sfl-mode={mode} aria-busy={busy||undefined}>
      {mode==='balance'&&groups.map(group=><div key={group} className="sfl-share-row sfl-share-balance-row" data-sfl-share-account={group}>
        {nameAndLeft(group)}
      </div>)}

      {mode==='ratio'&&<>
        {groups.map(group=>{
          const w=weights[group]!,name=labelOf(group)
          const shareText=weightTotal===0?t('均分','Equal'):w===0?t('平时不用','Standby'):t(`约 ${Math.round(w/weightTotal*100)}%`,`~${Math.round(w/weightTotal*100)}%`)
          return <div key={group} className="sfl-share-row sfl-share-ratio-row" data-sfl-share-ratio-row={group}>
            <div className="sfl-share-ratio-top">
              <span className="sfl-share-name-wrap">{nameAndLeft(group)}</span>
              <b className={'sfl-share-pct'+(w===0&&weightTotal>0?' sfl-mute':'')} data-sfl="share-ratio-pct">{shareText}</b>
            </div>
            <div className="sfl-share-slider-wrap">
              <input type="range" className="sfl-share-slider" min={0} max={100} step={10} value={w}
                aria-label={t(`${name} 分配比例`,`${name} share ratio`)}
                aria-valuetext={t(`${w}，${shareText}`,`${w}, ${shareText}`)}
                aria-disabled={!onChange||undefined}
                aria-busy={busy||undefined}
                data-sfl-share-slider={group}
                onChange={e=>previewWeight(group,Number(e.currentTarget.value))}
                onPointerDown={holdSlider} onPointerUp={()=>release()}
                onKeyDown={e=>onSliderKeyDown(group,w,e)} onKeyUp={()=>release()} onBlur={()=>release()}/>
              <span className="sfl-share-val">{w}</span>
            </div>
          </div>
        })}
        {weightTotal===0&&<p className="sfl-note" data-sfl="share-all-zero">{t('全为 0 时等于按账号平分。','All zeros splits traffic evenly across accounts.')}</p>}
      </>}

      {mode==='order'&&order.map(orderRow)}
    </div>}

    {groups.length<2&&<p className="sfl-note" data-sfl="share-single-hint">
      {groups.length===0?t('至少加两个订阅账号，这里的分法才生效。','Add at least two subscription accounts for distribution rules to apply.'):t('现在只有 1 个订阅账号，都用它。再加账号后，分法自动生效。','Only 1 subscription account is active, so all requests use it. Distribution applies once you add more.')}
    </p>}
    {hasPayg&&<p className="sfl-note">{t('官方余额排在订阅后面，不参与这里的分法。','Official Balance is used only after subscriptions and is excluded from these rules.')}</p>}
    {error&&<p className="sfl-field-error" role="alert" data-sfl="share-error">{tr(error)}{' '}
      {lastTry.current&&<button type="button" className="sfl-btn" data-sfl="share-again" aria-disabled={busy||undefined}
        onClick={()=>{const last=lastTry.current;if(!busy&&last)commit(last.next,last.field,last.seen)}}>{t('再试一次','Try again')}</button>}</p>}
  </section>
}
