/** 管理页里和 DSH 提供商、名字有关的规矩：每条线默认用哪个提供商、下拉里有哪些可选、名字能不能用。只算，不画，不发。 */
import {LIMIT_GUARD,beginsLikeKey,type EndpointConfig,type EndpointPlan} from '../src/endpoints.ts'
import type {LiveChannelInfo,LiveView} from './contracts.ts'
import type {PlanNoticeKey} from './probe-format-i18n.mjs'
import {BUILTIN_PROFILE_DEFS,CORE_ROUTE_IDS,ROUTE_DEFAULT_PROVIDERS,ROUTE_LABELS} from './profiles/builtin.ts'
import {addressLike} from './channels-helpers.ts'
import {typedKey} from './secret-shape.ts'
import {t,trBuiltinName} from './client-i18n.ts'

const PARENT:Readonly<Record<string,string>>=ROUTE_LABELS
/** 没另选过时，每条线用的 DSH 提供商。 */
export const DEFAULT_REF:Readonly<Record<string,string>>=ROUTE_DEFAULT_PROVIDERS
/** 每个人都有的两条订阅线，各要留一把密钥。 */
export const CORE:readonly string[]=CORE_ROUTE_IDS
export type RouteMeta=Readonly<Record<string,{name?:string;defaultProvider?:string|undefined;subscription?:boolean
  model?:string;guideId?:string
  /** Which plan notice to show (planNoticeKey), never the catalog code itself. */
  overageWarning?:PlanNoticeKey
  overageConsent?:LiveChannelInfo['overageConsent']}>>
/** 服务列出的 DSH 提供商：编号、显示名、归哪条线。 */
export type Providers=LiveView['providers']
type Rows=Pick<EndpointPlan,'endpoints'>

/** Only sessions on a custom route lose their choice when its last binding is removed. */
export function removalNotice(row:EndpointConfig,plan:Rows):string {
  const keep=t('仅从 Smart Flash 移出，保留你在 DSH「设置 → 模型」里的账号与密钥。',' This only removes it from Smart Flash. Your account and keys will stay in DSH under Settings → Models.')
  if(BUILTIN_PROFILE_DEFS.some(p=>p.id===row.route)||plan.endpoints.some(e=>e.route===row.route&&e.id!==row.id))return keep
  return keep+t('指定此线路的会话将切回「自动」。',' Sessions set to this route will switch back to Auto.')
}

export const parentLabel=(route:string,meta?:RouteMeta):string=>{
  const name=meta?.[route]?.name??PARENT[route]??route
  return name===PARENT[route]?trBuiltinName(name):name
}
/** Only the registry's own provider and canonical label identify a built-in name. */
export function providerLabel(id:string,name:string):string {
  const builtin=Object.keys(DEFAULT_REF).find(route=>DEFAULT_REF[route]===id)
  return builtin&&name===PARENT[builtin]?trBuiltinName(name):name
}
export const defaultRefOf=(route:string,meta?:RouteMeta):string=>meta?.[route]?.defaultProvider??DEFAULT_REF[route]??''
/** 这把密钥真正在用的提供商。 */
export const refOf=(row:EndpointConfig,meta?:RouteMeta):string=>row.providerRef??defaultRefOf(row.route,meta)
const same=(a:string,b:string)=>a.toLowerCase()===b.toLowerCase()

/** 归这条线的提供商。没写归哪条线的，只认这条线默认的那个：别的线、按量付费的不混进来。 */
function providersOf(list:Providers,route:string,meta?:RouteMeta):{id:string;label:string}[] {
  const def=defaultRefOf(route,meta)
  return (list??[]).filter(p=>(p.route?p.route===route:same(p.id,def))&&refOk(p.id))
    .map(p=>({id:p.id,label:p.name&&labelProblem(p.name)===null?providerLabel(p.id,p.name.trim()):p.id}))
}
export const inDsh=(list:Providers,row:EndpointConfig,meta?:RouteMeta):boolean=>providersOf(list,row.route,meta).some(p=>same(p.id,refOf(row,meta)))
/** 服务标了缺模型资料、要用户点头才补的。 */
export const needsFill=(list:Providers,id:string):boolean=>list?.some(p=>p.fill===true&&same(p.id,id))===true

/** 还没给别的密钥用的：一个提供商只能给一把密钥用，另一条线默认的那个也不给。`mine`：这把密钥自己占着的不算。 */
export function freeProviders(plan:Rows,route:string,list:Providers,meta?:RouteMeta,mine?:string):{id:string;label:string}[] {
  const taken=[...plan.endpoints.filter(e=>e.id!==mine).map(e=>refOf(e,meta)),...CORE.filter(r=>r!==route).map(r=>DEFAULT_REF[r]!)]
  return providersOf(list,route,meta).filter(p=>!taken.some(t=>same(t,p.id)))
}

/** 下拉里的选项：没给别的密钥用的都在；自己用着、DSH 里却没有了的，排前面标出来。空值就是这条线默认的那个。 */
export function choicesOf(plan:Rows,row:EndpointConfig,list:Providers,meta:RouteMeta|undefined,unset:boolean):{value:string;text:string}[] {
  const all=providersOf(list,row.route,meta),free=freeProviders(plan,row.route,list,meta,row.id)
  const def=defaultRefOf(row.route,meta),now=row.providerRef??''
  const known=(id:string)=>all.find(p=>same(p.id,id))?.label
  const out:{value:string;text:string}[]=[]
  // A custom account always saves its actual id, even when it is currently first at this address.
  const value=!DEFAULT_REF[row.route]&&now===def?def:''
  if(def&&(!now||free.some(p=>same(p.id,def))))out.push({value,text:known(def)?known(def)+t('（默认）',' (default)'):def+(unset?t('（默认，未接入）',' (default, not connected)'):t('（默认，已删除）',' (default, removed)'))})
  if(now&&!free.some(p=>p.id===now))out.push({value:now,text:known(now)??now+(unset?t('（未接入）',' (not connected)'):t('（已删除）',' (removed)'))})
  for(const p of free)if(!same(p.id,def))out.push({value:p.id,text:p.label})
  return out
}

/** 账号和密钥的名字最多几个字。加账号的表单和管理页共用 labelProblem：那边能起的名，这边也一定能用。 */
export const LABEL_MAX=32
/** 名字要短、看得懂，不能是密钥、网址或端口。说哪里不对时不把打的字重复一遍。 */
export function labelProblem(raw:string):string|null {
  const text=raw.trim()
  if(!text)return t('请填写名称。','Enter a name.')
  if(/\p{C}/u.test(text))return t('名称含不可见字符，请重新输入。','The name contains invisible characters. Enter it again.')
  if(typedKey(text)||beginsLikeKey(text))return t('名称里像是有密钥，请换个名称。','This name looks like it contains an API key. Choose another name.')
  if(addressLike(text))return t('名称里不要写网址、主机或端口。','Remove URLs, hostnames, and ports from the name.')
  return [...text].length>LABEL_MAX?t(`名称最多 ${LABEL_MAX} 个字。`,`Use up to ${LABEL_MAX} characters.`):null
}
/** 能写在页面上的 DSH 提供商编号。 */
export const refOk=(id:string):boolean=>/^[A-Za-z0-9._-]{1,64}$/.test(id)&&!typedKey(id)&&!addressLike(id)

/** 填的整数；中文输入法打出来的全角数字也认。不是整数就是 NaN。 */
export function wholeOf(text:string):number {
  const raw=text.trim().replace(/[０-９]/g,d=>String.fromCharCode(d.charCodeAt(0)-0xfee0))
  const n=/^\d+$/.test(raw)?Number(raw):Number.NaN
  return n>=1&&n<=LIMIT_GUARD?n:Number.NaN
}
