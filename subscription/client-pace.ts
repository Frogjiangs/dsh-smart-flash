/** 额度还能撑到几点（0.3.4 起，0.4.56 加上每周的）：照一个周期到现在的平均速度推到重置那一刻，会剩多少，或者几点用完。
 * 只算数：不读 view，不发请求。给哪个号算、用哪个读数，由 client-quota.ts 决定。 */
import {cycleOfDay,dayOf} from './allowance.ts'
import {isEn,t,tr} from './client-i18n.ts'
export {cycleOfDay}

const HOUR=3_600_000,DAY=24*HOUR,WEEK=7*DAY
/** 这么久以内用完的写到钟点；再远的，平均速度说不准几点，只写哪天。 */
const SOON_MS=3*DAY

export type Cycle={start:number;resetAt:number}
export type Pace={kind:'left';leftPct:number}|{kind:'out';at:number}

/** 每周的周期：重置时刻往前 7 天。上游按 UTC 重置，不随本地的夏令时挪。 */
export const weekOfReset=(resetAt:number):Cycle=>({start:resetAt-WEEK,resetAt})

/** 把上游给的本月重置时刻往前推一个日历月，就是这个周期的开始。按 UTC 算，时分秒照抄，月短取月末。 */
export function cycleOfReset(resetAt:number):Cycle|undefined {
  if(!Number.isFinite(resetAt))return undefined
  const d=new Date(resetAt)
  const midnight=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),d.getUTCDate())
  return {start:dayOf(d.getUTCFullYear(),d.getUTCMonth()-1,d.getUTCDate())+(resetAt-midnight),resetAt}
}

/** 照这个周期到现在的平均速度推到 resetAt：会剩多少（0–100），或者哪一刻用完。
 * 估不了就返回 undefined：数不对、已经用完，或周期刚开始，每周的不到半天、每月的不到 1 天，一两次请求就能把速度推得很离谱。 */
export function windowPace(usedPct:number,cycle:Cycle,now:number):Pace|undefined {
  const {start,resetAt}=cycle
  if(![usedPct,start,resetAt,now].every(Number.isFinite))return undefined
  if(usedPct<0||usedPct>=100||!(start<now&&now<resetAt))return undefined
  const elapsed=now-start
  if(elapsed<Math.min(DAY,(resetAt-start)/14))return undefined
  const projected=usedPct*(resetAt-start)/elapsed
  return projected<100?{kind:'left',leftPct:100-projected}:{kind:'out',at:start+elapsed*100/usedPct}
}

/** 三天以内的一刻是本地的哪天、几点：['明天',10]。取最近的整点，但不早于下一个整点：还没用完，就不写已经过去的钟点。 */
function dayHour(at:number,now:number):[string,number] {
  const d=new Date(Math.max(at+HOUR/2,now+HOUR)),today=new Date(now)
  const days=Math.round((Date.UTC(d.getFullYear(),d.getMonth(),d.getDate())-Date.UTC(today.getFullYear(),today.getMonth(),today.getDate()))/DAY)
  if(isEn())return [['today','tomorrow'][days]??d.toLocaleDateString('en-US',{weekday:'short'}),d.getHours()]
  return [['今天','明天','后天'][days]??'周'+'日一二三四五六'[d.getDay()],d.getHours()]
}

/** 面板上显示的字和读屏句。会剩下的：按金额计的号传 allowanceUsd，写成整美元，其余按 5% 取整。
 * 会用完的：那句说清是按哪段的平均用法推的、先到哪个上限（limit）、几点恢复（back）；格子窄，「用完」前面留一个空格好折行。 */
export function paceWords(p:Pace,now:number,limit:'每周'|'每月',back:string|undefined,allowanceUsd?:number):{text:string;warn:boolean;speech:string} {
  if(p.kind==='out'){
    const day=new Date(p.at),date=`${day.getMonth()+1}月${day.getDate()}日`,soon=p.at-now<SOON_MS?dayHour(p.at,now):undefined
    if(isEn()){
      const weekly=limit==='每周'
      const when=soon?`${soon[0]} ${String(soon[1]).padStart(2,'0')}:00`:new Date(p.at).toLocaleDateString('en-US',{month:'short',day:'numeric'})
      const period=weekly?'week':'month'
      return {text:'Out '+when,warn:true,
        speech:`Based on this ${period}’s average usage, you’ll reach the ${weekly?'weekly':'monthly'} limit first, around ${when}. Heavier evening use could bring that forward.`+(back?' '+tr(back):'')}
    }
    return {text:soon?soon.join('')+'点 用完':date+' 用完',warn:true,
      speech:`照这${limit==='每周'?'周':'个月'}到现在的平均用法推，约${soon?soon.join(' ')+' 点':` ${date} `}用完，晚上用得多会更早。先到${limit}上限，${back}`}
  }
  const v=allowanceUsd!==undefined&&Number.isFinite(allowanceUsd)&&allowanceUsd>0
    ?'$'+Math.round(allowanceUsd*p.leftPct/100):Math.round(p.leftPct/5)*5+'%'
  return {text:'≈'+v,warn:false,speech:t('照这速度，到重置时剩约 '+v,`At this rate, about ${v} will be left at reset.`)}
}
