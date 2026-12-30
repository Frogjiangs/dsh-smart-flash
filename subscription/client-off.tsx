/** What switching this plugin off or removing it does to chats: said on its page in DSH's plugin list before it happens,
 * and in a small card once the panel is gone, because DSH itself then only shows "Select model". */
import {useEffect,useState,type JSX} from 'react'
import {LIVE_PROVIDER,type LiveView,type ModelChoice} from './contracts.ts'
import {isEn,t,useLocale} from './client-i18n.ts'

/** `auxiliarySlots`: DSH 0.4 and later, which chooses the model for titles and the like by itself. */
type Catalog={default?:ModelChoice;groups?:{id:string;models?:{id:string;name?:string}[]}[];auxiliarySlots?:unknown}
type CatalogAnswer={ok:boolean;value?:Catalog}
/** DSH's own list of models. */
export type ReadModels=()=>Promise<CatalogAnswer|undefined>

const nameOf=(catalog:Catalog|undefined,m:ModelChoice|undefined)=>
  m&&(catalog?.groups?.find(g=>g.id===m.provider)?.models?.find(x=>x.id===m.model)?.name??m.model)
const serves=(catalog:Catalog|undefined,m:{provider:string;model?:string}|undefined)=>
  m!==undefined&&catalog?.groups?.some(g=>g.id===m.provider&&(m.model===undefined?Boolean(g.models?.length):g.models?.some(x=>x.id===m.model)))===true

const pendingCheck=(v:LiveView):boolean=>{
  const provider=v.whenOff?.kind==='paid'?v.whenOff.model?.provider:undefined
  if(!provider||!Array.isArray(v.endpoints)||!Array.isArray(v.channels))return false
  return v.endpoints.some(ep=>{
    if(!ep.enabled)return false
    const ch=v.channels.find(c=>c.id===ep.route)
    const ref=ep.providerRef??ch?.defaultProvider
    return ref===provider&&ch?.billing==='subscription'&&!ch.overageConsent&&ch.quota!=='none'
      &&(ep.status?.kind==='stale'||ep.status?.kind==='unread'||(ep.status?.kind==='model'&&ep.status.manual!==undefined))
  })
}

export function OffNote({read,models}:{read:()=>Promise<LiveView>;models:ReadModels}):JSX.Element {
  useLocale()
  const [off,setOff]=useState<LiveView['whenOff']>()
  const [checking,setChecking]=useState(false)
  const [catalog,setCatalog]=useState<Catalog>()
  useEffect(()=>{
    let live=true,timer:ReturnType<typeof setTimeout>|undefined
    const delays=[120,300,700,1500]
    const poll=(step:number)=>{
      void read().then(v=>{
        if(!live)return
        setOff(v.whenOff)
        const waitMore=step<delays.length&&pendingCheck(v)
        setChecking(waitMore)
        if(waitMore)timer=setTimeout(()=>poll(step+1),delays[step])
      },()=>{if(live)setChecking(false)})
    }
    poll(0)
    void models().then(r=>{if(live)setCatalog(r?.value)},()=>{})
    return ()=>{live=false;clearTimeout(timer)}
  },[read,models])
  const name=nameOf(catalog,off?.model)
  const shownKind=checking&&off?.kind==='paid'?'checking':off?.kind==='paid'&&catalog&&!serves(catalog,off.model)?'ask':off?.kind
  const chats=off&&shownKind&&{
    checking:t(`正在核对你的「${name}」套餐状态…`,`Checking your ${name} plan status…`),
    keep:t(`新对话用的是「${name}」，不受影响。`,`New chats use ${name} and are not affected.`),
    back:t(`新对话会自动换回你原来的「${name}」。以后重新启用，再换回 Smart Flash。`,`New chats go back to ${name}, the model you had before. When you enable the plugin again, they return to Smart Flash.`),
    paid:t(`新对话要先点输入框右下角的「请选择模型」选一次。你原来的「${name}」可能按量扣费，所以不自动换回去。`,`For new chats, click Select model at the bottom right of the message box and pick one. ${name}, the model you had before, may charge per use, so it is not switched back by itself.`),
    ask:t('新对话要先点输入框右下角的「请选择模型」选一次。','For new chats, click Select model at the bottom right of the message box and pick one.'),
  // DSH names a default of its own before anybody has set it up. Nobody misses that one.
  }[shownKind]
  const p={margin:'0 0 8px'} as const
  return <div data-sfl="off-note" style={{fontSize:14,lineHeight:1.6,color:'var(--dsw-alias-label-secondary,inherit)',overflowWrap:'anywhere'}}>
    <p style={{...p,marginBottom:16}}>{t('账号和额度点输入框旁的 ⚡ 看。接编程工具和其他设置在「设置 → Flash 1214 · 订阅线路」。','For accounts and quota, click ⚡ next to the message box. Coding tools and other settings are under Settings → Flash 1214 · Subscription Routes.')}</p>
    <h3 style={{margin:'0 0 6px',fontSize:14,fontWeight:600,color:'var(--dsw-alias-label-primary,inherit)'}}>{t('停用或卸载以后','After you disable or uninstall it')}</h3>
    {chats&&<p style={p} data-sfl={'off-'+shownKind}>{chats}</p>}
    <p style={p}>{t('用过 Smart Flash 的旧对话，点输入框右下角的「请选择模型」选一个，就能接着聊，内容都在。','In older chats that used Smart Flash, click Select model at the bottom right of the message box, pick one and carry on. Nothing in them is lost.')}</p>
    {catalog?.auxiliarySlots!==undefined&&<p style={p} data-sfl="off-helpers">{t('起标题这类小活会回到 DSH 自己挑的模型，登录了 DeepSeek 账号的话，可能从余额扣。介意就先到「设置 → 模型 → 辅助模型」改好。','Small jobs such as chat titles go back to the model DSH picks, which may use your DeepSeek balance if you are signed in. To avoid that, first set one under Settings → Models → Auxiliary model.')}</p>}
    <p style={p}>{t('账号、密钥和设置都留着，重新装上接着用。','Accounts, keys and settings stay for when you come back.')}</p>
  </div>
}

const CARD='data-sfl-off'
const clearOffCard=():void=>{for(const el of document.querySelectorAll(`[${CARD}]`))el.remove()}

const wait=(ms:number)=>new Promise<void>(r=>{setTimeout(r,ms)})

/** The panel has gone. An update brings it back within seconds, and DSH answers for the model until then: no card. */
export async function sayOff(models:ReadModels,en=isEn(),pause=wait):Promise<void> {
  let catalog:Catalog|undefined,served=false
  // Up to a minute for the uninstall window to close, and a few seconds for the host to put the default back.
  for(let i=0;i<30;i++) {
    await pause(2000)
    if(document.querySelector('[role=dialog][aria-modal=true]'))continue
    const answer=await models().catch(()=>undefined)
    if(!answer?.ok||!answer.value)continue
    catalog=answer.value
    if(serves(catalog,{provider:LIVE_PROVIDER}))return
    served=serves(catalog,catalog.default)
    if(served||i>1)break
  }
  if(!catalog)return
  clearOffCard()
  const name=nameOf(catalog,catalog.default)
  const card=document.createElement('div'),title=document.createElement('strong'),text=document.createElement('p'),close=document.createElement('button')
  card.setAttribute(CARD,'')
  card.setAttribute('role','status')
  title.textContent=en?'Smart Flash is off':'Smart Flash 已关掉'
  text.textContent=served
    ?en?`New chats now use ${name}. To carry on in an older chat that used Smart Flash, click Select model at the bottom right of its message box and pick one.`
      :`新对话现在用「${name}」。用过 Smart Flash 的旧对话，点输入框右下角的「请选择模型」，选一个就能接着聊。`
    :en?'In new chats, and in older ones that used Smart Flash, click Select model at the bottom right of the message box and pick one to carry on. DeepSeek’s own models charge your balance.'
      :'新对话和用过 Smart Flash 的旧对话，都要点输入框右下角的「请选择模型」，选一个就能接着聊。DeepSeek 官方模型会从余额扣费。'
  close.type='button'
  close.textContent=en?'Got it':'知道了'
  close.onclick=()=>card.remove()
  // The stylesheet went with the panel, so the card carries its own.
  card.style.cssText='position:fixed;top:104px;right:16px;z-index:1000;box-sizing:border-box;width:min(360px,calc(100vw - 32px));padding:14px 16px;border-radius:var(--dsw-radius-lg,16px);background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,0 0 0 1px rgba(128,128,128,.3),0 8px 24px rgba(0,0,0,.18));font:400 14px/1.55 var(--dsw-font-family,system-ui);overflow-wrap:anywhere'
  title.style.cssText='display:block;font-weight:600'
  text.style.cssText='margin:4px 0 10px;color:var(--dsw-alias-label-secondary,inherit)'
  close.style.cssText='display:block;margin-left:auto;min-height:32px;padding:0 14px;border:0;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.16));color:inherit;font:inherit;cursor:pointer'
  card.append(title,text,close)
  document.body.append(card)
}

interface Host {
  effect(run:()=>()=>void,label:string):unknown
  slots:{inject(name:string,run:()=>unknown):unknown;register(entry:object,view:unknown):unknown}
}
export function connectOff(ctx:object,key:string,read:()=>Promise<LiveView>):void {
  const host=ctx as Host
  // Only the root context still answers once this plugin is gone.
  const root=(ctx as Record<symbol,{get(name:string):unknown}|undefined>)[Symbol.for('cordis.root')]
  const models:ReadModels=async()=>(root?.get('remote') as {models?:{catalog():Promise<CatalogAnswer>}}|undefined)?.models?.catalog()
  host.effect(()=>{clearOffCard();return ()=>{void sayOff(models)}},'smart-flash-live: say what being off means')
  host.slots.inject('plugins.bundle.config',()=>host.slots.register({name:'plugins.bundle.config',key,inject:()=>({read,models})},OffNote))
}
