import type { LiveGroupStatus } from './contracts.ts'
import { DEFAULT_REGISTRY } from './channels.ts'
import { isEn, t } from './client-i18n.ts'
import { nonnegative, isAuxiliaryReceipt, type LiveReceiptExt, type LiveViewExt } from './client-live.tsx'

/** 首页低于 90% 才用提醒色。缺读数时只显示大于零的下限。 */
const CACHE_LOW=90
export function accountCache(cache: LiveGroupStatus['cache']) {
  if(!cache||!Number.isSafeInteger(cache.samples)||cache.samples<=0)return undefined
  const {hitPct,samples,unreported}=cache
  if(!nonnegative(hitPct)||hitPct>100)return undefined
  const bleed=!unreported&&cache.bleed===true
  const text=unreported&&hitPct===0?t('缓存读数不全','Incomplete cache data')
    :t(`缓存${unreported?'至少':bleed?'偏低':''} ${hitPct}%`,`${unreported?'Cache hit rate ≥':bleed?'Low cache hit rate':'Cache hit rate'} ${hitPct}%`)
  return {text,samples,unreported,bleed,low:bleed&&hitPct<CACHE_LOW}
}

export function accountSpeed(speed: LiveGroupStatus['speed']) {
  if(!speed?.ready)return undefined
  const {ttftMs,tokPerSec,quality}=speed
  const seconds=nonnegative(ttftMs)?(ttftMs/1000).toFixed(1):undefined
  const rate=nonnegative(tokPerSec)?Math.round(tokPerSec):undefined
  const first=seconds===undefined?'':t(`首字 ${seconds}s`,`First token ${seconds}s`)
  const single=rate===undefined?'':t(`单路 ${rate} tok/s`,`Per stream ${rate} tok/s`)
  const text=[first,single].filter(Boolean).join(' · ')
  const speech=isEn()?[single&&`About ${rate} tokens per second per stream`,first&&`first token in about ${seconds} ${seconds==='1.0'?'second':'seconds'}`].filter(Boolean).join(', ')
    :[single&&`单路速度约每秒 ${rate} tok`,first&&`首字约 ${seconds} 秒`].filter(Boolean).join('，')
  return text?{text,first,single,speech,quality}:undefined
}

/** 本会话按输入量加权。缺少缓存读数的请求仍计入分母，因此部分读数只能给出下限。 */
export function summarizeRequests(rows: readonly LiveReceiptExt[], channels?: LiveViewExt['channels']) {
  let completed=0, capped=0, measured=0, reported=0, input=0, hits=0, limited=0
  for(const r of rows){
    const ch=DEFAULT_REGISTRY.get(r.route)??channels?.find(c=>c.id===r.route)
    // A built-in plan that has to prove itself first (NanoGPT, MiniMax) is `unknown` here. What it answered was on the plan.
    if(isAuxiliaryReceipt(r)||!(ch?.billing==='subscription'||ch?.billing==='unknown'&&'catalog' in ch&&ch.catalog))continue
    if(r.refusal==='rate')limited++
    if(r.state!=='ok')continue
    completed++
    if(r.tokenLimit==='output')capped++
    const size=r.input, cached=r.cacheRead
    if(size===undefined||!Number.isSafeInteger(size)||size<=0)continue
    if(cached!==undefined){
      if(!Number.isSafeInteger(cached)||cached<0||cached>size)continue
      hits+=cached
      reported++
    }
    input+=size
    measured++
  }
  const percent=reported&&(hits>0||measured===reported)?Math.floor(1000*hits/input)/10:undefined
  return {completed,measured,reported,input,hits,percent,limited,...capped?{capped}:{}}
}
