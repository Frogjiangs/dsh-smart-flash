import type {JSX} from 'react'
import type {LiveView} from './contracts.ts'
import type {StoredProfile} from './account-plan.ts'
import {DEFAULT_REGISTRY,otherModels} from './channels.ts'
import {declaredContextWindow,LIVE_CONTEXT_WINDOW} from './compaction.ts'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {t,useLocale} from './client-i18n.ts'

type WindowView=Pick<LiveView,'model'|'compaction'>
type Impact={before:number;after:number}

function reduction(before?:number,after?:number):Impact|undefined {
  if(before===undefined||after===undefined||!Number.isSafeInteger(before)||!Number.isSafeInteger(after))return
  if(after>=LIVE_CONTEXT_WINDOW&&after<before)return {before,after}
}

/** A link result may already describe a different foreground conversation or preset. */
export function changedWindow(view?:WindowView,reply?:WindowView):Impact|undefined {
  if(view?.model?.id!==reply?.model?.id||view?.compaction?.preset!==reply?.compaction?.preset)return
  return reduction(view?.compaction?.declaredWindow,reply?.compaction?.declaredWindow)
}

function sizes({before,after}:Impact,en:boolean){
  const size=(n:number)=>!en&&n%1000===0?(n/10000)+' 万':n.toLocaleString('en-US')
  return [size(before),size(after)]
}

/** Preview only an explicit window of the model this view describes. No other account or provider is queried. */
type Preview={view?:WindowView;profile:StoredProfile;route:string;provider:string;flash?:string}
function selectedWindow({view,profile,route,provider,flash}:Preview):number|undefined{
  if(!Array.isArray(profile.models))return
  const product=getCatalogProfile(route)
  const id=view?.model?.id?otherModels(profile,DEFAULT_REGISTRY.get(route),provider,1).get(view.model.id)?.id
    :flash??product?.flash1214Ids[0]
  if(!id||!view?.model?.id&&product&&!product.flash1214Ids.includes(id))return
  const raw=profile.models.find(m=>m?.id===id)?.contextWindow
  return Number.isSafeInteger(raw)&&raw>0?raw:undefined
}
export const undersized=(input:Preview)=> (selectedWindow(input)??Infinity)<LIVE_CONTEXT_WINDOW

export function WindowImpact(input:Preview):JSX.Element|null{
  const en=useLocale()==='en'
  const c=input.view?.compaction,raw=selectedWindow(input)
  if(raw===undefined)return null
  if(raw<LIVE_CONTEXT_WINDOW){
    const [size,minimum]=sizes({before:raw,after:LIVE_CONTEXT_WINDOW},en)
    return <p data-sfl="acc-window-minimum" className="sfl-warn-text" role="status">{t(
      `这个型号的上下文窗口是 ${size} token，智能订阅至少需要 ${minimum}。接入后，这个账号也不能回答该型号的对话。请在 DSH「设置 → 模型」核对，或换一个账号。`,
      `This model has a ${size}-token context window. Smart Subscription needs at least ${minimum}. Linking this account won’t make it available for this model. Check DSH Settings → Models or select another account.`)}</p>
  }
  if(!c)return null
  const effect=reduction(c.declaredWindow,declaredContextWindow(raw,c.preset))
  if(!effect)return null
  const [from,to]=sizes(effect,en)
  return <p data-sfl="acc-window-impact" className="sfl-warn-text" role="status">{t(
    `接入后，同一型号的智能订阅对话可用的上下文将从 ${from} 降到 ${to} token。已有长对话下次发送时可能提前压缩。撤销接入不会还原已压缩的内容。`,
    `The context window for Smart Flash chats using the same model will shrink from ${from} to ${to} tokens. Long chats may compact sooner, even on the next message. Undoing the link cannot restore compacted history.`)}</p>
}

export function WindowChanged({effect}:{effect:Impact}):JSX.Element {
  const [from,to]=sizes(effect,useLocale()==='en')
  return <p data-sfl="acc-window-changed" className="sfl-warn-text">{t(
    `同型号的智能订阅对话可用的上下文已从 ${from} 降到 ${to} token。撤销接入不会还原已压缩的内容。`,
    `The context window for Smart Flash chats using the same model dropped from ${from} to ${to} tokens. Undoing the link cannot restore compacted history.`)}</p>
}
