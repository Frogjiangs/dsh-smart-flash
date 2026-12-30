import {useEffect,useState,type JSX} from 'react'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {guideFor,type PlanGuide,type UnitPrice} from './profiles/plan-guide.mjs'
import {peakIsEstimate,planHours,planTime,type PlanTime} from './plan-time.ts'
import {t,useLocale} from './client-i18n.ts'

type GuideLink=PlanGuide['links'][number]
type Props={route:string;model?:string;hideLink?:string}

/** Only catalog links are actionable. A custom URL or a credential must never reach an anchor. */
export function keyPageFor(route:string,legacy?:string):string|undefined{
  const key=guideFor(route)?.links.find(l=>l.kind==='key')
  return key?.direct?key.href.slice(8):legacy??key?.href.slice(8)
}

function linkText(link:GuideLink){
  return ({
    key:link.direct?t('对话密钥','Chat keys'):t('密钥说明','Key guide'),
    usage:link.direct?t('查用量','View usage'):t('用量说明','Usage guide'),
    pricing:t('套餐价格','Plan pricing'),terms:t('使用条款','Terms'),
    setup:t('接入文档','Setup guide'),
    management:link.direct?t('管理密钥','Management keys'):t('管理密钥说明','Management key guide'),
  })[link.kind]
}

function linksOf(guide:PlanGuide,hide?:string){
  const links=guide.links.filter(l=>l.href!==hide)
  return <div data-sfl="plan-official-links" className="sfl-probe-actions">
    {links.map(l=><a className="sfl-acc-link" href={l.href} target="_blank" rel="noopener noreferrer" key={l.href}>{linkText(l)}</a>)}
  </div>
}

const displayMoney=(currency:'USD'|'CNY',n:number)=>currency==='CNY'?'¥'+n:'US$'+n
function feesOf(guide:PlanGuide){
  const rows=new Map<string,string[]>()
  for(const fee of guide.fees){
    const who=fee.unit==='team'?t('每团队','per team'):fee.unit==='seat'?t('每人','per seat'):''
    const period=fee.period==='year'?t('/年','/yr'):t('/月','/mo')
    const tier=[fee.tier,who].filter(Boolean).join(' · ')
    rows.set(tier,[...rows.get(tier)??[],displayMoney(fee.currency,fee.amount)+period])
  }
  return <section data-sfl="plan-fees">
    <b>{t('套餐标价','Plan prices')}</b>
    {!rows.size?<p>{t('这版没有核实到订阅价格。','No verified subscription price in this release.')}</p>:
      <ul className="sfl-rows">
        {[...rows].map(([tier,rates])=><li className="sfl-probe-summary" key={tier}>
          <span>{tier}</span><span style={{marginInlineStart:'auto'}}>{rates.join(' · ')}</span>
        </li>)}
      </ul>}
  </section>
}

function ratesOf(rate:NonNullable<PlanGuide['rate']>){
  const price=(v?:number)=>v===undefined?t('未核实','Unknown'):displayMoney(rate.currency,v)
  const values=(v:UnitPrice)=>[v.input,v.output,v.cacheRead,v.cacheWrite]
  const regular=values(rate.regular),peak=rate.peak&&values(rate.peak)
  return <section data-sfl="plan-rates">
    <b>{t('每百万 token 扣额参考','Allowance use per million tokens')}</b>
    <p className="sfl-mono">{rate.model}</p>
    <table style={{width:'100%',textAlign:'start',fontSize:12,fontVariantNumeric:'tabular-nums'}}>
      <thead><tr><th scope="col">{t('用量','Usage')}</th><th scope="col">{t('平时','Standard')}</th>{peak&&<th scope="col">{t('高峰','Peak')}</th>}</tr></thead>
      <tbody>{[t('输入','Input'),t('输出','Output'),t('缓存读取','Cache read'),t('缓存写入','Cache write')].map((name,i)=>
        <tr key={name}><th scope="row" style={{fontWeight:400,textAlign:'start'}}>{name}</th><td>{price(regular[i])}</td>{peak&&<td>{price(peak[i])}</td>}</tr>)}</tbody>
    </table>
    <p className="sfl-acc-note"><a className="sfl-acc-link" href={rate.source} target="_blank" rel="noopener noreferrer">{t('单价依据','Rate source')}</a> · {rate.asOf}</p>
  </section>
}

export function localBoundary(time:number,en:boolean):string{
  const date=new Date(time)
  try{
    const parts=new Intl.DateTimeFormat(en?'en-US':'zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',
      hourCycle:'h23',timeZoneName:'short'}).formatToParts(date)
    const offset=parts.find(p=>p.type==='timeZoneName')?.value
    const local=parts.filter(p=>p.type!=='timeZoneName').map(p=>p.value).join('').replace(/\s+/g,' ').trim()
    return offset?local+' ('+offset+')':local
  }catch{return date.toISOString().slice(0,16).replace('T',' ')+' UTC'}
}

function describeTime(p:PlanTime,en:boolean,discount:boolean,estimate:boolean):string{
  const state=discount?(p.busy?t('日间','Daytime'):t('夜间','Nighttime'))
    :p.busy?t('高峰','Peak'):t('平时','Standard')
  const change=discount?t('时段变化','period changes'):p.nextBusy?t('进入高峰','peak starts'):t('恢复平时','peak ends')
  const now=discount?t('存档参考 ','Archived estimate '):estimate?t('预估扣额 ','Estimated quota '):t('额度 ','Quota ')
  const next=p.nextAt===undefined?'':en?' · '+change+' '+localBoundary(p.nextAt,true):' · 本地 '+localBoundary(p.nextAt,false)+' '+change
  return state+' · '+now+'×'+p.multiplier+next
}

function hasSummary(route:string){
  const product=getCatalogProfile(route)
  return !!product&&(product.peakRules.length>0||product.id.startsWith('mimo-'))
}

function Schedule({route,model,embedded}:Props&{embedded:boolean}){
  const timing=planHours(route,model)
  const id=getCatalogProfile(route)?.id
  if(!timing?.windows.length)return embedded&&!hasSummary(route)?<p data-sfl="plan-hours">
    {timing?t('全天扣额','All-day quota rate')+' ×'+timing.calm:
      t('尚未核实该模型是否分时扣额。','No verified time-based quota rules for this model.')}
  </p>:null
  const cn=timing.zone==='Asia/Shanghai'
  const label=cn?t('北京时间','China time (UTC+8)'):'UTC'
  if(id?.startsWith('mimo-'))return <p data-sfl="plan-hours">
    {t('存档提到北京时间 00:00–08:00 按 0.8 倍扣额。适用地区和周末规则待核实。','Archived notes list 0.8× from 00:00 to 08:00 China time. Region and weekend coverage are unconfirmed.')}
  </p>
  const step=id?.startsWith('stepfun-')
  const exception=timing.holidays
    ?step?t('Flash 在中国法定节假日不加倍，其他调休日待核实。Step 5 在这些高峰时段仍按 ×2 计算。',
      'Flash skips the multiplier on Chinese statutory holidays. Other days off are unconfirmed. Step 5 still counts as ×2 during these hours.')
      :t('中国法定节假日除外。其他调休日是否优惠待核实。','Excludes Chinese statutory holidays. Discounts on additional days off are unconfirmed.')
    :id==='minimax-m-plan-cn'
      ?t('中国区时段按常规规则估算，节假日例外待核实。','The CN schedule is an estimate. Holiday exceptions are unconfirmed.')
      :t('节假日照常按周一至周五的时段计算。','The weekday schedule also applies on holidays.')
  return <section data-sfl="plan-hours">
    <b>{t('高峰时段','Peak hours')} · {label}</b>
    <p>{t('周一至周五','Mon–Fri')} {timing.windows.join(' / ')} · ×{timing.busy}</p>
    <p className="sfl-acc-note">{exception}</p>
    {id==='stepfun-step-plan-cn'&&timing.holidays&&<p className="sfl-acc-note">{t('部分旧套餐的 Step 5 除外。','Some older plans exempt Step 5.')}</p>}
  </section>
}

/** Re-read the local clock and time zone after sleep, a tab change or a clock correction. No network or model calls. */
export function usePlanNow():number{
  const [,tick]=useState(0)
  useEffect(()=>{
    let timer:ReturnType<typeof setTimeout>
    const schedule=()=>{
      clearTimeout(timer)
      if(!document.hidden)timer=setTimeout(refresh,60_000-Date.now()%60_000)
    }
    const refresh=()=>{tick(x=>x+1);schedule()}
    schedule()
    document.addEventListener('visibilitychange',refresh)
    window.addEventListener('focus',refresh)
    window.addEventListener('pageshow',refresh)
    return ()=>{
      clearTimeout(timer)
      document.removeEventListener('visibilitychange',refresh)
      window.removeEventListener('focus',refresh)
      window.removeEventListener('pageshow',refresh)
    }
  },[])
  return Date.now()
}

function PlanClock({route,model}:Props):JSX.Element|null{
  const en=useLocale()==='en'
  const now=usePlanNow(),p=planTime(route,now,model)
  const product=getCatalogProfile(route)
  if(!product)return null
  const mimo=product.id.startsWith('mimo-')
  const boundary=product.id==='stepfun-step-plan-cn'&&model?.toLowerCase()==='step-5'
  const uncertain=p?.nextAt===undefined&&planHours(route,model)?.holidays
  return <div data-sfl="plan-time">
    <span>{p?describeTime(p,en,mimo,peakIsEstimate(route,now,model)):t('未核实当前时段的扣额倍率。','No confirmed multiplier for this period.')}</span>
    {uncertain&&<p className="sfl-acc-note">{p
      ?t('下次变化待核实，具体时间取决于节假日规则。','Next change unconfirmed. It depends on the holiday schedule.')
      :t('节假日优惠待核实，自动避峰按 ×2 计算。','Holiday discount unconfirmed. Peak avoidance assumes ×2.')}</p>}
    {p&&mimo&&<p className="sfl-acc-note">{t('地区适用范围待核实，未计入节省。','Regional coverage is unconfirmed. Savings exclude this rate.')}</p>}
    {p&&boundary&&<p className="sfl-acc-note">{t('部分旧版 Step 5 套餐除外。','Some older Step 5 plans are exempt.')}</p>}
  </div>
}

/** This is the bundled price sheet, never a projection of the account's actual bill. */
export function PlanGuideDetails({route,model,hideLink,embedded=false}:Props&{embedded?:boolean}):JSX.Element|null{
  useLocale()
  const guide=guideFor(route)
  const [open,setOpen]=useState(false)
  if(!guide)return null
  const rate=guide.rate
  const body=<div className="sfl-acc-summary" style={{gap:10}} data-sfl="plan-reference">
    <Schedule route={route} model={model} embedded={embedded}/>
    {feesOf(guide)}
    {rate&&ratesOf(rate)}
    {linksOf(guide,hideLink)}
    <p className="sfl-acc-note">{t('随版资料','Bundled data')} · {guide.asOf} · {t('实际收费以供应商账单为准。','Check your provider’s bill for actual charges.')}</p>
  </div>
  if(embedded)return <>{body}</>
  return <details className="sfl-acc-detail" data-sfl="plan-details" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary>{t('套餐价格与时段','Plan pricing and hours')}</summary>
    {open&&<><PlanClock route={route} model={model}/>{body}</>}
  </details>
}

export function PlanSummary({route,model}:Props):JSX.Element|null{
  if(!hasSummary(route))return null
  return <div className="sfl-acc-sub"><PlanClock route={route} model={model}/></div>
}
