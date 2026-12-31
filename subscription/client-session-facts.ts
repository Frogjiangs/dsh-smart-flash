/** Tie request facts to a unique receipt, separately for main and auxiliary work. */
import type {SubscriptionDispatch} from './bridge-port.ts'
import {DEFAULT_REGISTRY} from './channels.ts'
import type {LivePick,LiveRefusalReason,LiveRoute} from './contracts.ts'
import type {Endpoint,LiveReceiptExt,LiveViewExt,Receipt,RouteReason} from './client-live-helpers.ts'

export const isAuxiliaryReceipt=(receipt:Receipt):boolean=>receipt.auxiliary===true

export interface DispatchFact {
  route:LiveRoute;endpointId:string;label?:string;provider?:string;at?:number;state?:string
  defaultAccount?:true;currentLabel?:string;bindingChanged?:boolean;guideId?:string;endpointRemoved?:true
  tokenLimit?:Receipt['tokenLimit'];earlierRejection?:true;builtinModel?:true
  input?:number;output?:number;cacheRead?:number;refusal?:LiveRefusalReason;routeReason?:RouteReason;effort?:string
}

export interface SessionFacts {
  inFlight?:DispatchFact;lastUsed?:DispatchFact;auxiliaryInFlight?:DispatchFact;auxiliaryLast?:DispatchFact;nextPick:LivePick
}

export const findEndpoint=(view:LiveViewExt|undefined,route:LiveRoute,id:string)=>view?.endpoints?.find(e=>e.id===id&&e.route===route)
export const providerOf=(view:LiveViewExt|undefined,ep:Endpoint|undefined,route:LiveRoute)=>
  ep?.providerRef??view?.channels?.find(c=>c.id===route)?.defaultProvider

function accountAtSend(row:LiveReceiptExt){
  return {
    label:row.label,
    ...row.guideId!==undefined?{guideId:row.guideId}:{},
    ...row.defaultAccount?{defaultAccount:true as const}:{},
    ...row.currentLabel?{currentLabel:row.currentLabel}:{},
    ...row.endpointRemoved?{endpointRemoved:true as const}:{},
    ...row.bindingChanged===true?{bindingChanged:true}:{},
  }
}

function receiptToFact(row:LiveReceiptExt):DispatchFact {
  const {route,endpointId,provider,at,state,input,output,cacheRead,refusal,routeReason,effort}=row
  return {route,endpointId,provider,at,state,input,output,cacheRead,refusal,routeReason,effort,...accountAtSend(row)}
}

const isPendingState=(s:unknown):boolean=>s==='pending'||s==='running'
export const isSettledState=(s:unknown):boolean=>typeof s==='string'&&s!=='unsent'&&!isPendingState(s)

function matchingReceipts(rows:LiveReceiptExt[],d:DispatchFact,model:string):LiveReceiptExt[] {
  if(!d.provider||!d.state)return []
  // Several replies can share a provider and token totals. Never copy details from an unrelated send.
  return rows.filter(r=>r.endpointId===d.endpointId&&r.route===d.route&&r.provider===d.provider
    &&(!model||!r.model||r.model===model)
    &&(d.at===undefined||r.sentAt===undefined||(r.sentAt<=d.at&&(r.endedAt===undefined||r.endedAt<r.sentAt||d.at<=r.endedAt)))
    &&(d.state==='pending'?isPendingState(r.state):r.state===d.state)
    &&(d.input===undefined||r.input===undefined||r.input===d.input)
    &&(d.output===undefined||r.output===undefined||r.output===d.output))
}

function dispatchToFact(d:SubscriptionDispatch,view:LiveViewExt,rows:LiveReceiptExt[],state?:string,input?:number,output?:number):DispatchFact {
  const fact:DispatchFact={route:d.route,endpointId:d.endpointId,provider:d.provider,at:d.admittedAt,state,input,output}
  const matches=matchingReceipts(rows,fact,d.model)
  const match=matches.length===1?matches[0]:undefined
  if(match)Object.assign(fact,accountAtSend(match))
  else if(state==='pending'){
    const ep=findEndpoint(view,d.route,d.endpointId)
    if(ep&&providerOf(view,ep,d.route)===d.provider)fact.label=ep.label
  }else if(!DEFAULT_REGISTRY.get(d.route)){
    // A channel can now be named for a different account. Do not borrow it for a past send.
    fact.guideId=''
    // Legacy replies can lack a send time. An agreed name proves only the name, never a specific receipt.
    const label=matches[0]?.label
    if(label&&matches.every(r=>r.label===label))fact.label=label
  }
  if(!match||isAuxiliaryReceipt(match))return fact
  if(match.builtinModel===true&&match.model===d.model)fact.builtinModel=true
  fact.effort=match.effort
  if(state==='pending'){
    if(rows.filter(r=>isPendingState(r.state)).length===1)fact.routeReason=match.routeReason
  }else{
    fact.refusal=match.refusal
    if(match.earlierRejection===true&&!view.projection.active&&!view.projection.waiting)fact.earlierRejection=true
    if(match.tokenLimit)fact.tokenLimit=match.tokenLimit
    if(match.input===input)fact.cacheRead=match.cacheRead
  }
  return fact
}

export const recentReceipts=(view:LiveViewExt,limit=10):LiveReceiptExt[]=>
  view.receipts.map((r,i)=>({r,i}))
    .sort((a,b)=>(a.r.localSequence!==undefined&&b.r.localSequence!==undefined?b.r.localSequence-a.r.localSequence:b.r.at-a.r.at)||b.i-a.i)
    .slice(0,limit).map(x=>x.r)

/** Derive main in-flight, main last-used, next pick, and auxiliary facts without conflation. */
export function sessionFacts(view:LiveViewExt):SessionFacts {
  const receipts=recentReceipts(view,30)
  const main=receipts.filter(r=>!isAuxiliaryReceipt(r)),auxRows=receipts.filter(isAuxiliaryReceipt)
  const p=view.projection,aux=p.auxiliary
  const from=(d:SubscriptionDispatch|undefined,rows:LiveReceiptExt[],r?:{state:string;input?:number;output?:number})=>
    d&&dispatchToFact(d,view,rows,r?r.state:'pending',r?.input,r?.output)
  const auxSettled=aux?.lastReceipt?undefined:auxRows.find(r=>isSettledState(r.state))
  return {
    inFlight:from(p.active,main),
    lastUsed:from(p.lastReceipt,main,p.lastReceipt),
    auxiliaryInFlight:from(aux?.active,auxRows),
    auxiliaryLast:from(aux?.lastReceipt,auxRows,aux?.lastReceipt)??(auxSettled&&receiptToFact(auxSettled)),
    nextPick:view.pick,
  }
}
