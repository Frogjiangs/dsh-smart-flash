/** Pure display row keys for the 30-item receipt window. Never mutates or alters receipt storage. */
import type {LiveReceiptExt,LiveViewExt} from './client-live-helpers.ts'
import {isAuxiliaryReceipt,recentReceipts} from './client-session-facts.ts'

export const RECEIPT_KEEP=30
const ISSUE_STATES:ReadonlySet<string>=new Set(['refused','unknown','unsent','error','failed'])
const isIssueReceipt=(r:LiveReceiptExt):boolean=>typeof r.state==='string'&&ISSUE_STATES.has(r.state)

const isPendingReceipt=(r:LiveReceiptExt):boolean=>r.state==='pending'||r.state==='running'

/** Reservation-time fields shared across a pending receipt and its settled replacement. */
const receiptBaseKey=(r:LiveReceiptExt):string=>JSON.stringify([
  r.at,r.endpointId,r.route,r.localSequence,r.provider,r.auxiliary===true,
])

/** Immutable receipt facts; omits mutable display projections (currentLabel, bindingChanged, endpointRemoved). */
const receiptFullKey=(r:LiveReceiptExt):string=>JSON.stringify([
  r.at,r.endpointId,r.route,r.localSequence,r.provider,r.auxiliary===true,
  r.sentAt,r.endedAt,r.model,r.state,r.input,r.output,r.cacheRead,r.cacheWrite,
  r.usageUncertain===true,r.effort,r.refusal,r.tokenLimit,r.retryAfterMs,
  r.routeReason,r.balancePick,r.earlierRejection===true,
])

export type ReceiptRow=LiveReceiptExt&{rowKey:string}
export type ReceiptSets={all:ReceiptRow[];mainRows:ReceiptRow[];issueRows:ReceiptRow[]}

export function receiptSets(view:LiveViewExt):ReceiptSets {
  // Number ties oldest first across all supplied receipts before slicing to the 30-item window.
  const occurrences=new Map<string,number>()
  const all=recentReceipts(view,view.receipts.length).reverse().map(r=>{
    const id=receiptFullKey(r)
    const n=occurrences.get(id)??0
    occurrences.set(id,n+1)
    return {...r,rowKey:id+':'+n}
  }).slice(-RECEIPT_KEEP).reverse()
  return {all,mainRows:all.filter(r=>!isAuxiliaryReceipt(r)),issueRows:all.filter(isIssueReceipt)}
}

type KeyEntry={base:string;full:string;pending:boolean;key:string}
export type ReceiptKeyState={entries:KeyEntry[];seq:number}

const sameEntry=(prev:KeyEntry,next:Omit<KeyEntry,'key'>):boolean=>
  prev.base===next.base&&(prev.pending||prev.full===next.full)

/** Preserve row keys across 30-item sliding-window evictions, including identical same-ms ties. */
export function reconcileReceiptKeys(prev:ReceiptKeyState,rowsNewestFirst:readonly ReceiptRow[]):{state:ReceiptKeyState;keys:Map<ReceiptRow,string>} {
  const cur=[...rowsNewestFirst].reverse().map(row=>({
    row,base:receiptBaseKey(row),full:receiptFullKey(row),pending:isPendingReceipt(row),
  }))
  const old=prev.entries,matched=new Array<string|undefined>(cur.length)
  // 1) Prefer the smallest contiguous sliding-window shift k where prev[k..] matches a prefix of cur.
  let shift=-1
  for(let k=0;k<old.length;k++){
    const len=old.length-k
    if(len>cur.length)continue
    let ok=true
    for(let j=0;j<len;j++)if(!sameEntry(old[k+j]!,cur[j]!)){ok=false;break}
    if(ok){shift=k;break}
  }
  if(shift>=0){
    for(let j=0;j<old.length-shift;j++)matched[j]=old[shift+j]!.key
  }else{
    // 2) Fallback when tail rows were replaced or inserted out of order: match oldest-first in sequence.
    let start=0
    for(const entry of old){
      for(let j=start;j<cur.length;j++){
        if(!matched[j]&&sameEntry(entry,cur[j]!)){matched[j]=entry.key;start=j+1;break}
      }
    }
  }
  let seq=prev.seq
  const keys=new Map<ReceiptRow,string>()
  const entries:KeyEntry[]=cur.map((c,i)=>{
    const key=matched[i]??`r:${++seq}`
    keys.set(c.row,key)
    return {base:c.base,full:c.full,pending:c.pending,key}
  })
  return {state:{entries,seq},keys}
}
