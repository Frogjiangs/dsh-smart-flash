import {useEffect,useState,type JSX} from 'react'
import {watchLocalClock} from './client-clock.ts'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {guideFor,PRICE_DAYS,rateWindow,planRateWindow,type PlanGuide,type UnitPrice} from './profiles/plan-guide.mjs'
import {peakIsEstimate,planHours,planTime,type PlanTime} from './plan-time.ts'
import {isEn,t,useLocale} from './client-i18n.ts'
import {modelKey} from './channels-helpers.ts'
import {knownModelId} from './profiles/builtin.ts'

type GuideLink=PlanGuide['links'][number]
type Props={route:string;model?:string;hideLink?:string}

/** Only catalog links are actionable. A custom URL or a credential must never reach an anchor. */
export function keyPageFor(route:string,legacy?:string):string|undefined{
  const key=guideFor(route)?.links.find(l=>l.kind==='key')
  return key?.direct?key.href.slice(8):legacy??key?.href.slice(8)
}

export function keyPageLabel(route:string,url:string){
  const key=guideFor(route)?.links.find(l=>l.kind==='key')
  if(!key||key.href!=='https://'+url)return t('控制台','Console')
  return linkText(key,true)
}

function linkText(link:GuideLink,primary=false){
  const base=link.also==='usage'?t('密钥与用量','Keys and usage')
    :link.also==='terms'?t('价格与使用须知','Pricing and usage rules')
    :link.destination==='console'?t('控制台','Console')
    :link.destination==='plan'?t('套餐页','Plan page')
    :link.destination==='prepaid'?t('预充价格','Prepaid pricing')
    :primary&&link.kind==='key'&&link.direct?t('获取密钥','Get a key')
    :({
      key:link.direct?t('对话密钥','Chat keys'):t('密钥说明','Key guide'),
      usage:link.direct?t('查用量','View usage'):t('用量说明','Usage guide'),
      pricing:t('套餐价格','Plan pricing'),terms:t('使用条款','Terms'),
      setup:t('接入文档','Setup guide'),
      management:link.direct?t('管理密钥','Management keys'):t('管理密钥说明','Management key guide'),
    })[link.kind]
  return link.lang==='zh'?t(base,base+' (Chinese)'):base
}

function planDisplayName(route:string):string{
  const product=getCatalogProfile(route)
  return product?.intro?(isEn()?product.intro.enName:product.intro.zhName):product?.name??route
}

function linksOf(guide:PlanGuide,hide?:string,planName?:string){
  const links=guide.links.filter(l=>l.href!==hide)
  return <div data-sfl="plan-official-links" className="sfl-probe-actions">
    {links.map(l=>{
      const text=linkText(l)
      return <a className="sfl-acc-link" href={l.href} hrefLang={l.lang==='zh'?'zh-CN':undefined} target="_blank" rel="noopener noreferrer" key={l.href}
        aria-label={planName?`${text} · ${planName}`:undefined}>{text}</a>
    })}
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
  const checked=guide.fees[0]?.asOf
  return <section data-sfl="plan-fees">
    <b>{t('套餐标价','Plan prices')}</b>{checked&&checked!==guide.asOf&&<span className="sfl-acc-note"> · {checked}</span>}
    {!rows.size?<p>{t('这版没有核实到订阅价格。','No verified subscription price in this release.')}</p>:
      <ul className="sfl-rows">
        {[...rows].map(([tier,rates])=><li className="sfl-probe-summary" key={tier}>
          <span>{tier}</span><span style={{marginInlineStart:'auto'}}>{rates.join(' · ')}</span>
        </li>)}
      </ul>}
  </section>
}

function ratesOf(rate:NonNullable<PlanGuide['rate']>,planName?:string){
  const credits=rate.creditsPerYuan
  const price=(v?:number)=>v===undefined?t('未核实','Unknown'):credits
    ?<>{v*credits}{t(' 积分',' credits')}<small style={{display:'block'}}>{displayMoney(rate.currency,v)}</small></>
    :displayMoney(rate.currency,v)
  const values=(v:UnitPrice)=>[v.input,v.output,v.cacheRead,v.cacheWrite]
  const regular=values(rate.regular),peak=rate.peak&&values(rate.peak)
  const sourceLabel=t('单价依据','Rate source')
  return <section data-sfl="plan-rates">
    <b>{t('每百万 token 扣额参考','Allowance use per million tokens')}</b>
    <p className="sfl-mono">{rate.model}</p>
    <table style={{width:'100%',textAlign:'start',fontSize:12,fontVariantNumeric:'tabular-nums'}}>
      <thead><tr><th scope="col">{t('用量','Usage')}</th><th scope="col">{t('平时','Standard')}</th>{peak&&<th scope="col">{t('高峰','Peak')}</th>}</tr></thead>
      <tbody>{[t('输入','Input'),t('输出','Output'),t('缓存读取','Cache read'),t('缓存写入','Cache write')].map((name,i)=>
        <tr key={name}><th scope="row" style={{fontWeight:400,textAlign:'start'}}>{name}</th><td>{price(regular[i])}</td>{peak&&<td>{price(peak[i])}</td>}</tr>)}</tbody>
    </table>
    {credits&&<p className="sfl-acc-note">{t(
      '按原价折算，'+credits+' 积分约合 ¥1。限时优惠的截止日期未核实，表中未计折扣。时段按腾讯云收到请求的时间判断。',
      'List prices assume '+credits+' credits per ¥1. The table excludes a limited-time discount whose end date is unconfirmed. Tencent uses the time it receives the request.')}</p>}
    <p className="sfl-acc-note"><a className="sfl-acc-link" href={rate.source} target="_blank" rel="noopener noreferrer"
      aria-label={planName?`${sourceLabel} · ${planName}`:undefined}>{sourceLabel}</a> · {rate.asOf}</p>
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

function describeTime(p:PlanTime,en:boolean,discount:boolean,estimate:boolean,expires=Infinity):string{
  const state=discount?(p.busy?t('日间','Daytime'):t('夜间','Nighttime'))
    :p.busy?t('高峰','Peak'):t('平时','Standard')
  const change=discount?t('时段变化','period changes'):p.nextBusy?t('进入高峰','peak starts'):t('恢复平时','peak ends')
  const now=discount?t('存档参考 ','Archived estimate '):estimate?t('预估扣额 ','Estimated quota '):t('额度 ','Quota ')
  const next=p.nextAt===undefined||p.nextAt>=expires?'':en?' · '+change+' '+localBoundary(p.nextAt,true):' · 本地 '+localBoundary(p.nextAt,false)+' '+change
  return state+' · '+now+'×'+p.multiplier+next
}

function hasSummary(route:string){
  const product=getCatalogProfile(route)
  return !!product&&(product.peakRules.length>0||product.id.startsWith('mimo-'))
}

function Schedule({route,model,embedded}:Props&{embedded:boolean}){
  const timing=planHours(route,model)
  const id=getCatalogProfile(route)?.id
  if(!timing&&id==='nanogpt-subscription')return <p data-sfl="plan-hours">{t(
    'NanoGPT 只确认 v4-flash-latest 的六种写法全天按 1 倍扣额。带日期的 1214 是否分时扣额尚未核实。',
    'NanoGPT confirms 1× all day for the six v4-flash-latest variants. Peak pricing for the dated 1214 model is unconfirmed.')}</p>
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
    :timing.holidayUnknown?t('节假日和调休日是否适用这些时段待核实。','Whether these hours apply on holidays and extra days off is unconfirmed.')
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
export function usePlanNow(active=true):number{
  const [,tick]=useState(0)
  useEffect(()=>active?watchLocalClock(()=>tick(x=>x+1)):undefined,[active])
  return Date.now()
}

function PlanClock({route,model,now}:Props&{now:number}):JSX.Element|null{
  const en=useLocale()==='en'
  const validity=planRateWindow(route,now)
  if(validity?.expired)return <div data-sfl="plan-time">{t('时段资料已过期，请查看供应商价格。','Schedule expired. Check the provider’s rates.')}</div>
  const p=planTime(route,now,model)
  const product=getCatalogProfile(route)
  if(!product)return null
  const mimo=product.id.startsWith('mimo-')
  const boundary=product.id==='stepfun-step-plan-cn'&&model?.toLowerCase()==='step-5'
  const hours=planHours(route,model)
  if(p&&hours&&!hours.windows.length)return <div data-sfl="plan-time">{t('全天扣额','All-day quota rate')} ×{p.multiplier}</div>
  const uncertain=p?.nextAt===undefined&&(hours?.holidays||hours?.holidayUnknown)
  return <div data-sfl="plan-time">
    <span>{p?describeTime(p,en,mimo,peakIsEstimate(route,now,model),validity?.expires):t('未核实当前时段的扣额倍率。','No confirmed multiplier for this period.')}</span>
    {uncertain&&<p className="sfl-acc-note">{p
      ?t('下次变化待核实，具体时间取决于节假日规则。','Next change unconfirmed. It depends on the holiday schedule.')
      :t('节假日优惠待核实，自动避峰按 ×2 计算。','Holiday discount unconfirmed. Peak avoidance assumes ×2.')}</p>}
    {p&&mimo&&<p className="sfl-acc-note">{t('地区适用范围待核实，未计入节省。','Regional coverage is unconfirmed. Savings exclude this rate.')}</p>}
    {p&&boundary&&<p className="sfl-acc-note">{t('部分旧版 Step 5 套餐除外。','Some older Step 5 plans are exempt.')}</p>}
  </div>
}

/** The menu may supply the logical model key. Only a known catalog ID can label a rate. */
function listedModel(route:string,model:string){
  const profile=getCatalogProfile(route),id=model.toLowerCase()
  if(!profile)return
  const exact=profile.supportedModelIds.find(m=>m.toLowerCase()===id)
  if(exact)return exact
  if(id==='flash-1214'||id==='deepseek-v4.1-flash-1214')return profile.flash1214Ids[0]
  const matches=profile.supportedModelIds.filter(m=>modelKey(m)===id)
  if(matches.length===1)return matches[0]
}

function PlanExample({route,model,now,rate}:{route:string;model:string;now:number;rate?:PlanGuide['rate']}){
  const [open,setOpen]=useState(false)
  const planName=planDisplayName(route),head=t('查看参考型号','View example')+' · '+model
  return <details className="sfl-acc-detail" data-sfl="plan-example" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary aria-label={planName?`${head} · ${planName}`:undefined}>{t('查看参考型号','View example')} · <span className="sfl-mono">{model}</span></summary>
    {open&&<>
      <PlanClock route={route} model={model} now={now}/>
      <Schedule route={route} model={model} embedded={false}/>
      {rate?.model===model&&ratesOf(rate,planName)}
    </>}
  </details>
}

/** This is the bundled price sheet, never a projection of the account's actual bill. */
export function PlanGuideDetails({route,model:requested,hideLink,embedded=false,offerExample=false}:Props&{embedded?:boolean;offerExample?:boolean}):JSX.Element|null{
  useLocale()
  const guide=guideFor(route)
  const [open,setOpen]=useState(false)
  const now=usePlanNow(!!guide&&(open||embedded))
  if(!guide)return null
  const rate=guide.rate
  const {expired,asOf}=rateWindow(rate??guide,now)
  const selected=requested?listedModel(route,requested):undefined
  const model=selected??requested
  const noHours=offerExample&&requested&&!expired&&!planHours(route,model)
  const label=noHours?(selected??knownModelId(requested)):undefined
  const product=getCatalogProfile(route),planName=planDisplayName(route)
  const reference=noHours?rate?.model??product?.supportedModelIds.find(id=>planHours(route,id)):undefined
  const missing=[
    !rate&&t('每百万 token 扣额','allowance use per million tokens'),
    !guide.links.some(l=>l.kind==='usage'||l.also==='usage')&&t('用量查询入口','usage link'),
    !guide.links.some(l=>l.kind==='terms'||l.also==='terms')&&t('条款链接','terms link'),
  ].filter(Boolean)
  const body=<div className="sfl-acc-summary" style={{gap:10}} data-sfl="plan-reference">
    {expired?<p className="sfl-acc-note" data-sfl="plan-expired">
      {t(`价格与时段资料已过期（核于 ${asOf}，有效期 ${PRICE_DAYS} 天）。请查看供应商官网确认最新价格。`,
        `Rate and schedule data expired. Last checked ${asOf}, valid for ${PRICE_DAYS} days. Check the provider’s site for current prices.`)}
    </p>:<><Schedule route={route} model={model} embedded={embedded}/>{feesOf(guide)}</>}
    {getCatalogProfile(route)?.id==='mimo-ams'&&<p className="sfl-acc-note">{t(
      '国际站以美元标价，阿姆斯特丹是否用欧元结算尚未核实。',
      'The international price list uses USD. Billing in euros for Amsterdam is unconfirmed.')}</p>}
    {!expired&&rate&&(model===undefined||selected===rate.model?ratesOf(rate,planName):
      <p className="sfl-acc-note" data-sfl="plan-rate-missing">
        {selected&&<span className="sfl-mono">{selected} · </span>}{t('该型号的单价尚未核实。','No verified unit rate for this model.')}
      </p>)}
    {reference&&<PlanExample key={route+'-'+requested} route={route} model={reference} now={now} rate={rate}/>}
    {linksOf(guide,hideLink,planName)}
    {asOf!==guide.asOf&&<p className="sfl-acc-note" data-sfl="plan-links-date">{t('链接核于','Links checked')} · {guide.asOf}</p>}
    {missing.length>0&&<p className="sfl-acc-note" data-sfl="plan-missing">
      {t('本版未收录'+missing.join('、')+'。','Not included in this release · '+missing.join(', '))}
    </p>}
    <p className="sfl-acc-note" data-sfl="plan-data-date">{rate||guide.fees.length?t('价格资料核于','Pricing checked'):t('随版资料','Bundled data')} · {asOf} · {t('实际收费以供应商账单为准。','Check your provider’s bill for actual charges.')}</p>
  </div>
  if(embedded)return <>{body}</>
  const summaryText=t('套餐价格与时段','Plan pricing and hours')
  return <details className="sfl-acc-detail" data-sfl="plan-details" onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary aria-label={planName?`${summaryText} · ${planName}`:undefined}>{summaryText}</summary>
    {open&&<>
      {label&&<p className="sfl-acc-note" data-sfl="plan-model">{t('当前会话','Current chat')} · <span className="sfl-mono">{label}</span></p>}
      {!expired&&<PlanClock route={route} model={model} now={now}/>}
      {body}
    </>}
  </details>
}

export function PlanSummary({route,model}:Props):JSX.Element|null{
  useLocale()
  const product=getCatalogProfile(route)
  const hours=planHours(route,model)
  const hasClock=hasSummary(route)||!!hours
  const now=usePlanNow(hasClock||product?.id==='nanogpt-subscription')
  if(hasClock)return <div className="sfl-acc-sub"><PlanClock route={route} model={model} now={now}/></div>
  if(!product||!guideFor(route))return null
  const nano=product.id==='nanogpt-subscription'&&!planRateWindow(route,now)?.expired
  return <div className="sfl-acc-sub"><div data-sfl="plan-time">{nano
    ?t('这版尚未核实该模型高峰时段是否加倍扣额（仅确认 v4-flash-latest 六种写法全天 ×1）。',
      'Peak-hour quota rules are unverified for this model in this release (only the six v4-flash-latest variants are confirmed at 1× all day).')
    :t('这版尚未核实该模型高峰时段是否加倍扣额。',
      'Peak-hour quota rules are unverified for this model in this release.')}</div></div>
}
