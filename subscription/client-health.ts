/** 状态的唯一词表：服务报一种状态（panel-view.ts statusOf），这里查出一个代号、一个词和一种颜色，每个地方都用它，不再看原因文字。
 * 判断只看代号，词只拿来显示，改词不会改行为。绿能用，蓝在干活，橙等等会好（「待确认」等你勾一下），红要你处理，灰是你关的或没接。原因和恢复时刻写进 note，不靠悬停。 */
import {ADDRESS_ISSUES,isAddressIssue} from './address-issues.ts'
import {PAYMENT_RECOVERY,type LiveStatus,type LiveStatusKind,type LiveWaitDetail} from './contracts.ts'
import type {Tone} from './client-ui.tsx'
import {isEn,t,tr} from './client-i18n.ts'

export function paymentWaitText(detail?:LiveWaitDetail):string|undefined{
  if(detail?.paymentRecordBusy)return t('付款记录正忙，这一步只等订阅，不使用官方余额','The payment record is busy. This step is waiting for a subscription only')
  if(detail?.paymentRecordUnavailable)return t('无法读取付款记录，这一步只等订阅，不使用官方余额','Cannot read the payment record. This step is waiting for a subscription only')
  if(detail?.paidOnce)return t('这一步已经用过一次官方余额，不会再扣','Your official balance was already charged for this step. You won’t be charged again')
}

/** rank：组里排序用，小的排前。待更新不是要你处理的事，和可用同档，不把号往前挪。
 * 对话报错里的那几个词在 failures.ts（BRIEF），两边要一样，tests/r6/service/one-word.spec.ts 守着。 */
// Resolve labels on access so callers can keep using WORDS[code].word after a locale change.
const entry=<T extends Tone,R extends number>(zh:string,en:string,tone:T,rank:R)=>({get word(){return t(zh,en)},tone,rank} as const)
export const WORDS={
  ok:entry('可用','Available','ok',3),running:entry('在跑','Running','busy',3),full:entry('已满','Full','busy',3),
  unread:entry('待更新','Update pending','mute',3),reading:entry('读取中','Reading','mute',3),
  billing:entry('计费待核对','Check billing','warn',1),terms:entry('套餐或余额待核对','Check plan or balance','warn',1),
  unsupported:entry('不支持接入','Unsupported','warn',2),
  'usage-key':entry('管理密钥无效','Invalid management key','warn',1),refused:entry('用量查询被拒','Usage check denied','warn',1),
  rate:entry('限流中','Rate limited','warn',1),fault:entry('线路故障','Route error','warn',1),quota:entry('额度用完','Quota exhausted','warn',1),
  key:entry('密钥无效','Invalid key','bad',0),signin:entry('登录已过期','Sign-in expired','bad',0),permission:entry('没权限','Access denied','bad',0),model:entry('找不到模型','Model not found','bad',0),
  gone:entry('已删除','Removed','bad',0),balance:entry('余额不足','Insufficient balance','bad',0),
  unset:entry('未接入','Not connected','mute',2),off:entry('已停用','Disabled','mute',4),absent:entry('没有这个模型','Model unavailable','mute',2),confirm:entry('待确认','Not confirmed','warn',1),manual:entry('要手选模型','Model not selected','warn',1),
  // 不是服务报的状态：开关正在存；主面板和小条上的提示。none 不画标签。
  window:entry('上下文窗口太小','Context window too small','bad',0),
  binding:entry('账号配置不符','Configuration mismatch','bad',0),
  'chat-denied':entry('对话曾被拒','Chat was refused','warn',1),
  saving:entry('保存中…','Saving…','mute',3),low:entry('快用完','Low quota','warn',2),next:entry('下一条用它','Up next','busy',3),
  none:{word:'',tone:'mute',rank:3},
} as const satisfies Readonly<Record<string,{word:string;tone:Tone;rank:number}>>
export type HealthCode=keyof typeof WORDS
const USAGE_CHECKS=['billing','terms','usage-key','refused'] as const
export const needsUsageCheck=(code:HealthCode)=>USAGE_CHECKS.some(c=>c===code)
export const WARNING_ORDER=['quota','fault','rate',...USAGE_CHECKS] as const

/** state：能不能派活，线路级的提示按它分。 */
export type LineState='ready'|'expired'|'unknown'|'exhausted'|'unavailable'|'disabled'
export const FLOOR_NOTE='剩不到 $1',UNREAD_NOTE='没读到用量，会自动再查',UNKNOWN_BACK='不知几点恢复'
const KIND:Readonly<Record<LiveStatusKind,{code:HealthCode;state:LineState;note?:string}>>={
  ok:{code:'ok',state:'ready'},running:{code:'running',state:'ready'},full:{code:'full',state:'ready'},
  rate:{code:'rate',state:'unavailable'},fault:{code:'fault',state:'unavailable'},
  quota:{code:'quota',state:'exhausted'},floor:{code:'quota',state:'exhausted',get note(){return t(FLOOR_NOTE,'Less than $1 left')}},
  key:{code:'key',state:'unavailable'},signin:{code:'signin',state:'unavailable'},permission:{code:'permission',state:'unavailable'},model:{code:'model',state:'unavailable'},
  balance:{code:'balance',state:'exhausted'},gone:{code:'gone',state:'unavailable',get note(){return t('在 DSH 里删的','Removed in DSH')}},
  unread:{code:'unread',state:'unknown',get note(){return t(UNREAD_NOTE,'Could not read usage. Retrying automatically.')}},stale:{code:'unread',state:'expired'},
  unset:{code:'unset',state:'unavailable'},login:{code:'unset',state:'unavailable',get note(){return t('要加 API 密钥','Add an API key')}},off:{code:'off',state:'disabled'},
  absent:{code:'absent',state:'disabled'},
}

/** text：标签上的字，比 word 多一个「在跑 2/3」这样的数。 */
export type Health={code:HealthCode;word:string;tone:Tone;text:string;note?:string;rank:number;state:LineState}
export const healthOf=(code:HealthCode,note?:string,state:LineState='unknown'):Health=>
  ({code,...WORDS[code],text:WORDS[code].word,...note?{note:tr(note)}:{},state})
/** 官方余额的开关点了、服务还没回话：关没关成还不算数，照实说正在关。 */
export const switching=(on:boolean):Health=>({...healthOf('saving'),text:on?t('正在开…','Turning on…'):t('正在关…','Turning off…')})
export const dayText=(day:number|undefined)=>{
  if(day===undefined)return undefined
  if(!isEn())return '每月'+day+'日重置'
  const suffix=day>=11&&day<=13?'th':({1:'st',2:'nd',3:'rd'} as Record<number,string>)[day%10]??'th'
  return `Resets on the ${day}${suffix} of each month`
}
export const paymentGuide=()=>tr(PAYMENT_RECOVERY)+t('。','.')

/** 服务报的状态。now 给了就在小字里写恢复时刻，用完了又没人说过几点恢复就直说；不认识的状态不画标签。 */
export function statusHealth(status:LiveStatus|undefined,now?:number):Health {
  if(status?.kind==='unset'&&status.paymentSourceUnavailable){
    const text=tr('付款来源待确认')
    return {...healthOf('unset',undefined,'unavailable'),word:text,text,tone:'warn'}
  }
  if(status?.windowTooSmall)return healthOf('window',t('至少需要 12.8 万 token','Requires at least 128,000 tokens'),'unavailable')
  if(isAddressIssue(status?.addressIssue)){
    const text=tr(ADDRESS_ISSUES[status.addressIssue][0])
    return {...healthOf('binding',undefined,'unavailable'),word:text,text}
  }
  if(status?.bindingMismatch)return healthOf('binding',undefined,'unavailable')
  if(status?.unsupportedPlan)return healthOf('unsupported',undefined,'unavailable')
  if(status?.chatDenied)return healthOf('chat-denied',t('尚未确认恢复','Recovery unconfirmed'),'unknown')
  if(status?.confirm)return healthOf('confirm',undefined,'disabled')
  if(status?.manual)return healthOf('manual',undefined,'unavailable')
  if(status?.billing)return healthOf('billing',undefined,'unavailable')
  if(status?.usagePending)return healthOf('unread',t('还没读到用量','No usage data yet'),'unknown')
  const k=status&&Object.hasOwn(KIND,status.kind)?KIND[status.kind]:undefined
  if(!k)return healthOf('none')
  const back=now===undefined?undefined
    :k.code==='quota'&&status!.until===undefined?dayText(status!.day)??t(UNKNOWN_BACK,'Recovery time unknown'):backTime(status!,now)
  return healthOf(status!.reading?'reading':k.code,[k.note,back].filter(Boolean).join(' · '),k.state)
}
export const isBusy=(h:Health):boolean=>h.code==='running'||h.code==='full'
/** 状态标签的字：在跑、已满后面带几条、最多几条。 */
export const withFlight=(h:Health,inFlight:number|undefined,limit?:number):Health=>
  isBusy(h)&&inFlight?{...h,text:tr(h.word)+' '+inFlight+(limit?'/'+limit:'')}:h

/** 一个账号的其他密钥里要你处理的。账号自己已经是这个状态就不再说。 */
export const badKeys=(code:HealthCode,keys:readonly (LiveStatus|undefined)[]):Health[]=>keys.map(k=>statusHealth(k)).filter(h=>h.tone==='bad'&&h.code!==code)
/** 按词数出来：「1 个密钥无效」。 */
export const brokenKeys=(code:HealthCode,keys:readonly (LiveStatus|undefined)[]):string|undefined=>
  healthCounts(badKeys(code,keys)).map(c=>isEn()?`${c.word} × ${c.count}`:c.count+' 个'+c.word).join(' · ')||undefined

/** 组标题的计数顺序；可用、在跑、已满不算问题。 */
export const SUMMARY_ORDER:readonly HealthCode[]=['key','signin','permission','model','window','gone','balance','binding','chat-denied',...USAGE_CHECKS,'confirm','manual','quota','fault','rate','unsupported','off','unset','unread','reading']
export const healthCounts=(list:readonly Health[],order=SUMMARY_ORDER):{word:string;count:number;tone:Tone}[]=>
  order.map(code=>({word:WORDS[code].word,count:list.filter(h=>h.code===code).length,tone:WORDS[code].tone})).filter(x=>x.count>0)

// ── 时刻 ─────────────────────────────────────────────────────────────────────────────────────────

const posMs=(ms:unknown):ms is number=>typeof ms==='number'&&Number.isFinite(ms)&&ms>0
const DAY=24*3_600_000
function utcOffsetTag(d:Date):string {
  const mins=-d.getTimezoneOffset()
  const sign=mins>=0?'+':'-',abs=Math.abs(mins),h=Math.floor(abs/60),m=abs%60
  return `UTC${sign}${h}${m?':'+String(m).padStart(2,'0'):''}`
}
export function clock(ms:unknown,seconds=false,now?:number):string|undefined {
  if(!posMs(ms))return undefined
  const d=new Date(ms)
  const hm=d.toLocaleTimeString(t('zh-CN','en-GB'),{hour:'2-digit',minute:'2-digit',...seconds?{second:'2-digit'}:{},hour12:false})
  if(posMs(now)&&Math.abs(ms-now)<=DAY&&d.getTimezoneOffset()!==new Date(now).getTimezoneOffset()){
    return `${hm} (${utcOffsetTag(d)})`
  }
  return hm
}
const WEEKDAYS=['周日','周一','周二','周三','周四','周五','周六'] as const
/** 「周五 23:40」（6 天内且不与今天同星期）、「1月8日 09:00」（6 天及以上或跨日同星期）。 */
export function dayClock(at:number,now:number):string|undefined {
  const hm=clock(at),d=new Date(at),cur=new Date(now)
  if(!hm)return undefined
  const sameDay=d.getFullYear()===cur.getFullYear()&&d.getMonth()===cur.getMonth()&&d.getDate()===cur.getDate()
  const byDate=at-now>=6*DAY||((at-now>DAY||!sameDay)&&d.getDay()===cur.getDay())
  if(isEn())return d.toLocaleDateString('en-US',byDate?{month:'short',day:'numeric'}:{weekday:'short'})+' '+hm
  return (byDate?(d.getMonth()+1)+'月'+d.getDate()+'日':WEEKDAYS[d.getDay()])+' '+hm
}
/** Unified recovery time across all cards/callouts: within 24h -> 「约 23:40 恢复」; 1–6d (diff weekday) -> 「周五 23:40」; >=6d or same weekday -> 「1月8日 09:00」. */
export function recoverTime(untilMs:unknown,now=Date.now()):string|undefined {
  if(!posMs(untilMs))return undefined
  const diff=untilMs-now
  if(diff<=0)return t('即将恢复','Back soon')
  // Use an absolute time, so a suspended panel cannot show a frozen countdown.
  if(diff>DAY)return dayClock(untilMs,now)
  const at=clock(untilMs,diff<=120_000,now)
  return t('约 '+at+' 恢复','Back around '+at)
}
/** The same, always ending in 恢复: 「周五 23:40 恢复」. */
export const backAt=(untilMs:number,now:number):string|undefined=>{
  const at=recoverTime(untilMs,now)
  return at&&untilMs-now>DAY?t(at+' 恢复','Back on '+at):at
}
/** 状态后面的恢复时刻。限流写清是谁定的：等到时刻是再试一次，不是服务商的承诺。没人说过什么时候好就不写。 */
export function backTime({until,source}:LiveStatus,now:number):string|undefined {
  if(typeof until!=='number'||!(until>now))return undefined
  if(source&&until-now<DAY){
    const at=clock(until,until-now<=120_000,now)
    return source==='provider'?t('服务商要求等到 '+at,'Provider requires waiting until '+at):t(at+' 再试','Retry at '+at)
  }
  return backAt(until,now)
}
