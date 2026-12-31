/** 「管理线路和账号」改一格存一格：把一处改动放进现在用着的方案，别的原样。几个窗口同时改不会互相盖掉，改同一格后到的算数。
 * 这里只管方案变成什么样；能不能存、官方余额的开关、正在跑的请求，都走 index.ts 的 saveChecked，和整张表一起存时同一套规矩。 */
import {canLinkDiscovered,type DiscoveredChannel} from './channels.ts'
import {isUnverifiablePlan,UNVERIFIABLE_PLAN} from './profiles/builtin.ts'
import {ROUTES} from '../src/contracts.ts'
import type {EndpointPlan} from '../src/endpoints.ts'

export type PlanChange=
  |{addProvider:string;expected?:Pick<DiscoveredChannel,'route'|'model'|'billing'|'elsewhere'|'customTarget'|'sharedCredential'>}
  |{group:string;set:{label:string}|{limit:number}}
  /** providerRef 空着：用这条线默认的提供商。 */
  |{key:string;set:{label:string}|{providerRef:string}|{enabled:boolean}}
  /** 给这个账号再加一把密钥，编号和名字接着往下数。 */
  |{addKey:string;providerRef:string}
  /** seen：点删除时看到的提供商，一一对应。编号会重新用：别处删了这把又加一把，还是这个编号。 */
  |{remove:readonly string[];seen?:readonly string[];keyStamp?:string}

/** 旧版本起的「API Key 2」「接入点 2」也算占了 2。 */
const OLD_NAME=/^(?:API Key|接入点)(?= \d+$)/i

export function changePlan(plan:EndpointPlan,change:PlanChange,discovered:readonly DiscoveredChannel[]=[]):EndpointPlan {
  const groups=plan.groups.map(g=>({...g}))
  let endpoints=plan.endpoints.map(e=>({...e}))
  const keysOf=(group:string)=>endpoints.filter(e=>e.group===group)
  const account=(id:string)=>{
    const g=groups.find(x=>x.id===id)
    if(!g)throw Error('找不到这个账号，可能在别处删了。')
    return g
  }
  if('addProvider' in change){
    // Use current DSH discovery for the new row. The selection only guards against a stale click.
    const d=discovered.find(x=>x.providerId===change.addProvider)
    if(d?.bound&&d.status!=='excluded')throw Error('这个提供商已经在用，请换一个。')
    if(d?.route&&!d.reason&&isUnverifiablePlan(d.route))throw Error(UNVERIFIABLE_PLAN)
    if(!d?.route||!canLinkDiscovered(d))throw Error(d?.reason??'加入失败，请到「设置 → 模型」检查这个提供商。')
    const seen=change.expected
    if(seen&&(seen.route!==d.route||seen.model!==d.model||seen.billing!==d.billing||!!seen.elsewhere!==!!d.elsewhere||!!seen.sharedCredential!==!!d.sharedCredential
      ||(seen.customTarget!==undefined&&seen.customTarget!==d.customTarget)))throw Error('这个账号刚被另一个窗口改过。')
    const {route,providerId,limit,limitSource}=d
    const names=new Set([...groups,...endpoints].filter(r=>r.route===route).map(r=>r.label.toLowerCase()))
    const name=[...d.name],labelFor=(suffix:string)=>name.slice(0,32-suffix.length).join('').trim()+suffix
    let n=1,label=labelFor('')
    while(groups.some(g=>g.id===route+'-g'+n)||endpoints.some(e=>e.id===route+'-'+n)||names.has(label.toLowerCase()))
      label=labelFor(' '+(++n))
    const group=route+'-g'+n
    groups.push({id:group,route,label,limit,limitSource})
    endpoints.push({id:route+'-'+n,route,label,group,limit,limitSource,providerRef:providerId,enabled:true})
  }else if('group' in change){
    const g=account(change.group),own=keysOf(g.id),oldLimit=g.limit
    const {label,limit}=change.set as {label?:string;limit?:number}
    // 只有一把密钥的账号在页面上是一行，名字两边写成一样；账号级上限同步约束组内全部密钥不越界。
    if(label!==undefined){
      g.label=label
      if(own.length===1)own[0]!.label=label
    }
    if(limit!==undefined){
      g.limit=limit
      for(const e of own)if(own.length===1||e.limit===oldLimit||e.limit>limit)e.limit=limit
    }
  }else if('key' in change){
    const e=endpoints.find(x=>x.id===change.key)
    if(!e)throw Error('找不到这把密钥，可能在别处删了。')
    const {label,providerRef,enabled}=change.set as {label?:string;providerRef?:string;enabled?:boolean}
    if(label!==undefined)e.label=label
    if(enabled!==undefined)e.enabled=enabled
    if(providerRef)e.providerRef=providerRef
    else if(providerRef==='')delete e.providerRef
  }else if('addKey' in change){
    const {id,route,limit}=account(change.addKey)
    const ids=new Set(endpoints.map(e=>e.id.toLowerCase()))
    const names=new Set(endpoints.filter(e=>e.route===route).map(e=>e.label.trim().replace(OLD_NAME,'密钥')))
    let n=1
    while(ids.has((route+'-'+n).toLowerCase())||names.has('密钥 '+n))n++
    endpoints.push({id:route+'-'+n,label:'密钥 '+n,route,group:id,limit,enabled:true,...change.providerRef?{providerRef:change.providerRef}:{}})
  }else for(const [i,id] of change.remove.entries()){
    const e=endpoints.find(x=>x.id===id),seen=change.seen?.[i]
    if(e&&seen!==undefined&&seen!==(e.providerRef??''))throw Error('这个账号刚被另一个窗口改过。')
    // OpenCode Go 和 Ollama Cloud 各要留一把：最后一把只关掉。
    if(e&&(ROUTES as readonly string[]).includes(e.route)&&endpoints.filter(x=>x.route===e.route).length===1)e.enabled=false
    else endpoints=endpoints.filter(x=>x!==e)
  }
  // 最后一把密钥删了，账号跟着没有。
  return {...plan,groups:groups.filter(g=>keysOf(g.id).length>0),endpoints}
}
