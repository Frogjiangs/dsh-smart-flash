// Pure browser helpers and form sub-components for subscription/client-accounts.tsx (0 node:* / host imports).
import type {JSX,RefObject} from 'react'
import {planAccount,type AccountPlan,type AccountSource,type CatalogModel} from './account-plan.ts'
import type {AdditionReceipt} from './account-edit.ts'
import {addKeyIfOwned,checkAddedProfile,readKeyStates,sameAddition,type AccountsApi,type Loaded} from './account-storage.ts'
import type {LiveView} from './contracts.ts'
import {CopyPreview,EditionNotice,PlanLimitNote,PlanDetails,PresetTarget,officialAddressNote,planReference,sourceLabels} from './client-account-entry.tsx'
import {keyPageFor,keyPageLabel} from './client-plan-guide.tsx'
import {catalogSubscriptionPlanOf,postAddNoteOf} from './profiles/builtin.ts'
import {getCatalogProfile} from './profiles/catalog-0615.mjs'
import {providerSearchMeta} from './profiles/catalog-search.mjs'
import {filterAccountSources,sharedEdition,teamCopy,websitePreset} from './setup-address.ts'
import {isEn,t,tr} from './client-i18n.ts'
import {LABEL_MAX,labelProblem,providerLabel} from './client-providers.ts'

export {loadAccounts,writeAccountConfig,unwrap,type AccountRemotes,type AccountsApi,type Loaded,type NsView,type Res} from './account-storage.ts'
export type Step={kind:'idle'}|{kind:'busy';text:()=>string}|{kind:'done';text:(directAction?:boolean)=>string;tone:'ok'|'warn'|'bad';pendingConsent?:true;undoAddition?:true;dshOnly?:true}
  /** `added`: the account was saved and linked, but the key was refused. */
  |{kind:'fail';text:()=>string;retry?:'all'|'key'|'flash'|'unset'|'remove';added?:true}
export type Retry='all'|'key'|'flash'

export function AddAccountHeader({titleId,correcting,another,closeBtnRef,busy,onClose}:{
  titleId:string;correcting:boolean;another:boolean;closeBtnRef:RefObject<HTMLButtonElement|null>;busy:boolean;onClose:()=>void
}):JSX.Element {
  return (
    <header className="sfl-acc-head">
      <h2 id={titleId}>{correcting?t('更正密钥','Correct key'):another?t('再加一个账号','Add another account'):t('加账号','Add account')}</h2>
      <button ref={closeBtnRef} type="button" className="sfl-acc-x" data-sfl="acc-close" aria-label={t('关闭','Close')} disabled={busy} onClick={onClose}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
      </button>
    </header>
  )
}

export function chatSetupNote(maySend:boolean):string {
  return t('未发送对话，模型能否回复仍待验证。','No chat was sent. Model replies still need verification.')
    +(maySend?t('主动发送消息可能消耗额度。',' Sending a message may use quota.'):'')
}

function accountCheckText(prepaid?:boolean):string {
  return prepaid?t('已核实为预付费。此套餐不提供用量读数。','Prepaid billing confirmed. This plan does not report usage.')
    :t('已查到用量。','Usage check passed.')
}
export type FormProps={api:AccountsApi;route?:string;onChanged?:()=>void|Promise<void>
  /** List only what Smart Flash can use: another account of any other provider is DSH's own Models page's business. */
  subscriptions?:boolean;view?:Pick<LiveView,'discovered'|'endpointsLocked'|'model'|'compaction'>}
export type InputEnterEvent={key:string;keyCode:number;nativeEvent:{isComposing:boolean};preventDefault():void;stopPropagation():void}

const ERR:Record<string,readonly [string,string]>={
  SOURCE_INCOMPLETE:['读不到这家的地址或模型。请用上方「自定义 API」添加。','Could not read the endpoint URL or models for this provider. Add it via "Custom API" above.'],
  BAD_NAME:['名称不能为空，最多 40 个字。','Name is required (up to 40 characters).'],
  BAD_ROUTE:['这个名称用不了，请换一个。','This name cannot be used. Choose another.'],
  ACCOUNT_ALREADY_BOUND:['Smart Flash 已经在用这个账号。','Smart Flash is already using this account.'],
  ACCOUNT_LINK_CHANGED:['线路已关闭或更改，请在「管理线路和账号」核对。','This route was turned off or changed. Check Manage routes & accounts.'],
  PROVIDER_NOT_CONFIGURED:['DSH 里还没有这个账号，请稍后重试。','This account is not in DSH yet. Try again shortly.'],
  MODEL_NOT_CONFIGURED:['这个账号没有 Flash 1214，请到「设置 → 模型」核对模型名。','This account does not have Flash 1214. Check the model name in Settings → Models.'],
  UNAPPROVED_PROVIDER_TARGET:['这个账号的地址不是订阅地址，请到「设置 → 模型」核对。','This account URL is not a subscription endpoint. Check it in Settings → Models.'],
  INVALID_PROVIDER_BINDING:['这个账号用不了订阅，请到「设置 → 模型」核对地址和模型名。','This account cannot be used for subscriptions. Check URL and model name in Settings → Models.'],
  '找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后再打开。':['找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后再打开。','Model not found: check the model name in DSH Settings → Models, then turn it back on.'],
  'DSH 里找不到这个提供商：请到「设置 → 模型」核对后再打开。':['DSH 里找不到这个提供商：请到「设置 → 模型」核对后再打开。','This provider was not found in DSH: check Settings → Models, then turn it back on.'],
  '这个账号的地址、接口或密钥配置不对：请到 DSH「设置 → 模型」核对后再打开。':['这个账号的地址、接口或密钥配置不对：请到 DSH「设置 → 模型」核对后再打开。','This account’s URL, API, or key configuration does not match: check DSH Settings → Models, then turn it back on.'],
  '这个套餐无法确认只扣订阅额度，Smart Flash 暂不支持接入':['这个套餐无法确认只扣订阅额度，Smart Flash 暂不支持接入','Smart Flash cannot verify subscription-only billing for this plan and cannot use it'],
  '读不到 DSH 自带的型号目录，暂时不用这个账号。请更新 Smart Flash，或到「设置 → 模型」把地址和型号写全。':['读不到 DSH 自带的型号目录，暂时不用这个账号。请更新 Smart Flash，或到「设置 → 模型」把地址和型号写全。','Could not read DSH’s built-in model catalog; this account is paused. Update Smart Flash, or fill in the URL and models under Settings → Models.'],
  NO_OPEN_SESSION:['请先打开一个对话，再点「只重试接入」。','Open a chat first, then click "Retry connect".'],
  // host-commands.ts 加账号时的核对：这家（Command Code、Synthetic）原来的账号没加入选路或关着，重试多少次都一样。
  '点「加入选路」':['这家原来的账号还没加入选路，或者关着。请先到「管理线路和账号」加入或打开它，再点「只重试接入」。','The original account for this provider is not enabled for routing. Enable it in Manage routes & accounts, then click "Retry connect".'],
}
const PLAN_EN:Readonly<Record<string,string>>={
  '这是管理密钥，请填写对话密钥':'This is a management key. Enter a chat API key.',
  '请填写 API 密钥':'Enter an API key.','密钥里有空格、引号或其他不能用的字符':'API key contains spaces, quotes, or invalid characters.',
  '这个密钥不是该套餐支持的格式':'This key format is not supported for this plan.',
  '要到它自己的设置里加':'add in its own settings','只支持登录，没有密钥':'sign-in only, no API key',
  '到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global':'select Global under Settings › Privacy › Regions in the OpenCode Console',
}
export const trPlan=(s:string)=>{
  if(!isEn())return s
  const m=/^这个套餐要用 ([^\s]+) 开头的专用密钥$/.exec(s)
  return m?`This plan requires a dedicated key starting with ${m[1]}.`:PLAN_EN[s]??s
}
export const errText=(k:string)=>{const p=ERR[k];return p?t(p[0],p[1]):undefined}
/** Answers that are about the key or subscription itself; any other failed read (offline, timeout, 5xx) says nothing about it. */
export const KEY_REFUSED=/^(?:SERVICE_HTTP_401|INVALID_CREDENTIAL|NOT_CONFIGURED)$/
export const SUBSCRIPTION_REFUSED=/^SERVICE_HTTP_40[23]$/
export const REGION_REFUSED=/REGION|privacy settings|select global/i
/** Only what this table can say in the user's words; DSH's own text (paths, English, codes) is never shown. */
export const reasonPair=(e:unknown)=>{
  const m=e instanceof Error?e.message:String(e)
  return ERR[m]??Object.entries(ERR).find(([k])=>m.includes(k))?.[1]
}
export const reasonOf=(e:unknown)=>{const pair=reasonPair(e);return pair?t(...pair):undefined}

/** Validate a proposed name and preset against this provider's models and the existing DSH accounts. */
export function presetAccount(source:AccountSource,name:string,route:string,loaded:Loaded,
  catalog?:{models:CatalogModel[]|null;error?:string}):{plan?:AccountPlan;error?:string;nameInvalid?:boolean} {
  if(!source.first&&source.subscription){
    const problem=labelProblem(name)
    if(problem)return {error:problem,nameInvalid:true}
  }
  try{
    const plan=planAccount(source,{name,route},catalog?.models??undefined,loaded.rows.find(r=>r.provider===source.route))
    const taken=name.trim().toLowerCase()
    if(!source.first&&loaded.names.some(n=>n.trim().toLowerCase()===taken))
      return {error:t('已有同名的账号，请换个名称。','An account with this name already exists. Choose another name.'),nameInvalid:true}
    return {plan}
  }catch(e){
    const error=(e as Error)?.message==='SOURCE_INCOMPLETE'&&catalog?.error==='NO_OPEN_SESSION'
      ?t('要读这家的模型，先打开一个对话，再回来添加。',"Open a chat first to load this provider's models, then return to add it.")
      :reasonOf(e)??t('这家在这里加不了，请到「设置 → 模型」添加。','Cannot add this provider here. Add it in Settings → Models.')
    return {error,nameInvalid:error===errText('BAD_NAME')}
  }
}



export function unfinishedStep(plan:AccountPlan,key:boolean):Step{
  return {kind:'fail',retry:key?'flash':'key',text:()=>isEn()
    ?`"${plan.displayName}" wasn't finished. `+(key?'Click "Retry connect" to link Smart Flash, or delete it.':'Enter the API key and click "Retry key", or delete it.')
    :`「${plan.displayName}」还没加完。`+(key?'点「只重试接入」接上 Smart Flash，或删除它。':'填好密钥后点「只重试密钥」，或删除它。')}
}

export function linkFailedStep(p:AccountPlan,error:unknown):Step{
  const why=reasonPair(error)
  return {kind:'fail',retry:'flash',text:()=>isEn()
    ?`"${p.displayName}" was added, but Smart Flash could not connect${why?': '+why[1]:'. Click "Retry connect", or restart DSH and try again.'}`
    :`「${p.displayName}」已加上，Smart Flash 没接上${why?'：'+why[0]:'。请点「只重试接入」；还不行就重启 DSH 再试。'}`}
}

export type RejectedAccount={plan:AccountPlan;endpointId:string;source:string;share:boolean;addition?:AdditionReceipt}
// In memory for this DSH window only. The plan holds a credential reference, never the typed key.
const corrections=new WeakMap<AccountsApi,Map<string,RejectedAccount>>()
export const rejectedAccount={
  get(api:AccountsApi,route:string){return corrections.get(api)?.get(route)},
  set(api:AccountsApi,entry:RejectedAccount){
    const rows=corrections.get(api)??new Map<string,RejectedAccount>()
    rows.delete(entry.plan.route);rows.set(entry.plan.route,entry);corrections.set(api,rows)
  },
  latest(api:AccountsApi,sources:readonly AccountSource[],view?:FormProps['view']){
    const rows=corrections.get(api)
    if(!rows)return
    for(const route of rows.keys()){
      if(!sources.some(s=>s.route===route&&!s.first)||view?.discovered?.some(d=>d.providerId===route&&d.bound===false))rows.delete(route)
    }
    return [...rows.values()].at(-1)
  },
  forget(api:AccountsApi,p:AccountPlan){
    const rows=corrections.get(api)
    if(rows?.get(p.route)?.plan===p)rows.delete(p.route)
  },
}

/** The account or its credentials may have changed since the previous dialog closed. Verify the original link
 * before replacing a key, never recreate it or turn it on here. */
export async function correctKey(api:AccountsApi,entry:RejectedAccount,draft:string):Promise<Step>{
  const {plan:p,endpointId,source,share}=entry
  const verify=async(track=false)=>await api.host({kind:'bindAccount',route:p.subscription,ref:p.route,label:p.displayName,
    expectedEndpoint:endpointId,source,share,...track?{trackAddition:true}:{}}) as AccountCheck|undefined
  const unchanged:Step={kind:'done',tone:'warn',text:()=>t(
    '没有更改密钥。原账号已变化，或暂时无法确认旧密钥仍然无效。请到「设置 → 模型」核对。',
    'The key was not changed. The account changed or the previous key could not be checked. Review it in Settings → Models.')}
  try{
    await checkAddedProfile(api,p,true)
    if(!entry.addition||!await sameAddition(api,p,entry.addition)){rejectedAccount.forget(api,p);return unchanged}
    const current=await verify()
    if(current?.endpointId!==endpointId||current.verified!==false||!KEY_REFUSED.test(current.reason??'')){
      if(current?.verified)rejectedAccount.forget(api,p)
      return unchanged
    }
    if(rejectedAccount.get(api,p.route)!==entry||(await readKeyStates(api,[p.ref])).get(p.ref)!==true)return unchanged
    if(!await sameAddition(api,p,entry.addition)){rejectedAccount.forget(api,p);return unchanged}
    await addKeyIfOwned(api,p,draft,true)
  }catch(error){
    if((error as {code?:string})?.code==='settings/conflict')rejectedAccount.forget(api,p)
    return unchanged
  }
  const after=await verify(true).catch(()=>undefined)
  if(after?.verified===false&&KEY_REFUSED.test(after.reason??'')){
    if(entry.addition&&after.addition?.observed===entry.addition.observed)entry.addition=after.addition
    return {kind:'fail',text:()=>t(
    '新密钥也没通过检查。请核对密钥、订阅和地区，再试一次。',
    'The new key also failed verification. Check the key, subscription and region and try again.')}
  }
  rejectedAccount.forget(api,p)
  if(!after||after.endpointId!==endpointId)return {kind:'done',tone:'warn',text:()=>t(
    '已更换密钥。请到「管理线路和账号」核对账号状态。','Key replaced. Check the account status in Manage routes & accounts.')}
  const product=getCatalogProfile(p.subscription??'')
  if(after.verified&&after.reason===undefined&&!product?.overageConsent)
    return {kind:'done',tone:'ok',text:()=>t('已更正原账号的密钥。','The account key was replaced. ')+accountCheckText(product?.requirePrepaid)}
  return checkResult(p,after)
}

export type AccountCheck={endpointId?:string;verified?:boolean;reason?:string;addition?:AdditionReceipt;created?:boolean}
export function checkResult(p:AccountPlan,bound?:AccountCheck,canUndo=false):Step {
  const product=getCatalogProfile(p.subscription??'')
  // Xiaomi MiMo and Qianfan have no Flash 1214, which a new chat starts with.
  const byHand=product?.flash1214Ids.length===0&&catalogSubscriptionPlanOf(p.subscription)?.joinable
  if(bound?.verified===false&&KEY_REFUSED.test(bound.reason??'')){
    if(product&&/^(cn|intl|global|sgp|ams)(-|$)/.test(product.variant))return {kind:'fail',retry:'key',added:true,text:()=>t(
      `「${p.displayName}」的密钥没通过检查。请核对密钥和套餐地区。选错地区可以撤销这次添加，再选正确的地区。`,
      `The key for “${p.displayName}” failed verification. Check the key and plan region. If the region is wrong, undo this addition and choose the right one.`)}
    return {kind:'fail',retry:'key',added:true,text:()=>t(`「${p.displayName}」已加上，但密钥没通过检查。请重新贴一次，并确认开通了订阅；不想加了就点「撤销这次添加」。`,`"${p.displayName}" was added, but key verification failed. Paste the key again and confirm your subscription is active, or click "Undo add".`)}
  }else if(bound?.verified===false&&REGION_REFUSED.test(bound.reason??'')){
    return {kind:'done',tone:'warn',text:()=>t(
      `「${p.displayName}」已加上，但还没选 Global：用 1214 前先在 Privacy › Regions 选 Global，再点「刷新用量」。`,
      `"${p.displayName}" was added, but Global region is not selected yet. Before using Flash 1214, select Global under Privacy › Regions, then click "Refresh usage".`)}
  }else if(product?.requirePrepaid&&bound?.verified===false){
    if(bound.reason==='BILLING_DENIED'&&canUndo)return {kind:'done',tone:'bad',undoAddition:true,text:available=>available?t(
      '此账号未通过预付费核验，暂不使用。若选错账号，点「撤销这次添加」会移除本次新增的 DSH 账号和密钥。再用预付费 Step Plan 的密钥添加。',
      'This account did not pass the prepaid check and stays off. If you chose the wrong account, “Undo add” removes the new DSH account and its key. Then add your prepaid Step Plan account.')
      :t('此账号未通过预付费核验，暂不使用。线路设置暂时不可用，请稍后再试。',
        'This account did not pass the prepaid check and stays off. Route settings are unavailable. Try again shortly.')}
    return {kind:'done',tone:'bad',text:()=>bound.reason==='BILLING_DENIED'
      ?t('此账号未通过预付费核验，暂不使用。要换账号，请到「管理线路和账号」展开原账号，点「删除这个账号」。再从「加账号 → 推荐配置」选国际区 Step Plan，用预付费密钥添加并点「接入账号」。',
        'This account did not pass the prepaid check and stays off. To switch, open “Manage routes and accounts”. Expand the old account and choose “Delete account”. In “Add account” → “Presets”, choose Step Plan Global, add the prepaid key and click “Link account”.')
      :t('账号已添加。暂时无法核实是否为预付费，核验通过前不会使用。点「完成」，稍后打开输入栏的闪电，点「刷新用量」重试。',
        'Account added. We could not verify prepaid billing. The account stays off until verified. Click “Done”, then open the lightning panel later and click “Refresh usage” to try again.')}
  }else if(bound?.verified===false&&(bound.reason==='SUBSCRIPTION_UNPROVEN'||bound.reason==='BILLING_DENIED')){
    return {kind:'done',tone:'warn',text:()=>t(
      '账号已保存，暂不使用。请到服务商控制台核对套餐是否生效和超额计费设置，再刷新用量。',
      'Account saved. It stays off. Check your plan status and extra charges in the provider console, then refresh usage.')}
  }else if(product?.overageConsent&&(bound?.verified!==false||bound.reason==='UNSUPPORTED_QUOTA_KIND'||bound.reason==='QUOTA_KEY_NOT_CONFIGURED')){
    return {kind:'done',tone:'warn',pendingConsent:true,text:direct=>{
      const check=bound?.verified===true&&bound.reason!=='QUOTA_LOW'?accountCheckText(product.requirePrepaid):''
      const zh=direct?'请确认这个账号的付款条件':'请点输入栏的闪电，到「管理线路和账号」勾上它的确认'
      const en=direct?'Confirm the billing terms for this account.':'Click the lightning icon in the input bar and confirm it in Manage routes & accounts.'
      return t(
        `「${p.displayName}」已加上，还没开始用。${check}${zh}${byHand?'，再勾选要用的模型，然后到模型菜单的「智能订阅」下面选它':''}。`,
        `"${p.displayName}" was added but is not used yet. ${check?check+' ':''}${en}${byHand?' Tick a model there too, then select it under Smart Subscription in the model menu.':''}`)
    }}
  }else if(bound?.verified===false&&bound.reason==='UNSUPPORTED_QUOTA_KIND'){
    return {kind:'done',tone:'warn',text:()=>t(
      `「${p.displayName}」已加上。这家不支持查询额度。首次请求时请留意密钥是否被接受。`,
      `Added "${p.displayName}". This provider does not support quota checks. Check whether it accepts the key on your first request.`)}
  }else if(bound?.verified===false){
    // The Host read the quota once with the new key: report that reading, never a promise.
    const refused=SUBSCRIPTION_REFUSED.test(bound.reason??'')
    return {kind:'done',tone:refused?'bad':'warn',text:()=>refused
      ?t(`「${p.displayName}」已加上，但现在用不了：可能没开通订阅，或余额不足。请先看订阅，再到「设置 → 模型」核对密钥。`,`"${p.displayName}" was added, but cannot be used right now: subscription may be inactive or balance insufficient. Check your plan, then verify the key in Settings → Models.`)
      :t(`「${p.displayName}」已加上。没查到额度，还不知道密钥能不能用。请稍后点输入栏的闪电，再点右上角「刷新用量」。`,`"${p.displayName}" was added. Quota could not be read yet to verify the key—open the lightning button later and click "Refresh usage".`)}
  }else{
    const note:readonly [string,string]|undefined=bound?.verified!==true||bound.reason==='QUOTA_LOW'?undefined
      :byHand?['它不能用 Flash 1214，要手动选模型：到「管理线路和账号」的「模型菜单里放哪些」勾选一个，再到模型菜单的「智能订阅」下面选它。',
        'It can’t use Flash 1214. Tick a model under “Models in menu” in Manage routes & accounts, then select it under Smart Subscription in the model menu.']
      :postAddNoteOf(p.subscription!)
    return {kind:'done',tone:bound?.verified===true&&bound.reason!=='QUOTA_LOW'?'ok':'warn',text:()=>{
      const added=t(`已加上「${p.displayName}」。`,`Added "${p.displayName}". `)
      if(bound?.verified!==true)return added+t('核对过密钥和额度后才会用它。','It will be used once key and quota are verified.')
      if(bound.reason==='QUOTA_LOW')return added+t('额度用完，暂时不会用它。','Quota is exhausted. This account is paused for now.')
      return added+accountCheckText(product?.requirePrepaid)+(note?t(note[0],' '+note[1]):'')
    }}
  }
}

// A single selector keeps controls and disclosure links in document order.
const DIALOG_FOCUSABLE=':is(a[href],button,input,select,textarea,summary,[tabindex])'

/** 建议的名字太长就截短，留着后面的编号：订阅账号在管理页也是这个名字，那边最多 LABEL_MAX 个字。 */
export function shorten(name:string):string {
  const all=[...name],tail=/ \d+$/.exec(name)?.[0]??''
  return all.length<=LABEL_MAX?name:all.slice(0,LABEL_MAX-tail.length).join('').trimEnd()+tail
}

/** Modal keyboard guard: trap Tab/Shift+Tab inside the dialog, block Esc while busy or composing IME,
 * and never let Esc leak through to close underlying panels. */
export function handleDialogKeyDown(
  e:KeyboardEvent,root:HTMLDivElement|null,composing:boolean,busy:boolean,onClose:()=>void,
):void {
  if(e.key==='Escape'){
    if(composing||e.isComposing||e.keyCode===229){e.stopPropagation();return}
    e.preventDefault();e.stopPropagation()
    if(!busy)onClose()
    return
  }
  if(e.key==='Tab'&&root){
    e.stopPropagation()
    const items=[...root.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE)]
      .filter(el=>el.tabIndex>=0&&!el.matches(':disabled')&&!el.closest('[hidden],[inert]')&&!el.closest('details:not([open])>:not(summary)'))
    if(items.length===0){e.preventDefault();root.focus({preventScroll:true});return}
    const active=root.ownerDocument.activeElement
    const idx=active instanceof HTMLElement?items.indexOf(active):-1
    if(e.shiftKey){if(idx<=0){e.preventDefault();items[items.length-1]?.focus()}}
    else if(idx<0||idx===items.length-1){e.preventDefault();items[0]?.focus()}
  }
}

export function focusFallback(root:HTMLElement):void {
  const doc=root.ownerDocument,active=doc.activeElement
  if(!root.isConnected||(active!==null&&active!==doc.body&&active!==doc.documentElement&&active!==root))return
  const target=root.querySelector<HTMLElement>('button[data-sfl-route][aria-pressed="true"]')
    ??root.querySelector<HTMLElement>('button[data-sfl-route]')
    ??root.querySelector<HTMLElement>('button[data-sfl="settings-pick-btn"][aria-pressed="true"]:not(:disabled)')
    ??root.querySelector<HTMLElement>('button[data-sfl="settings-open-endpoints"]:not(:disabled,[aria-disabled="true"])')
    ??root.querySelector<HTMLElement>('button[data-sfl="settings-refresh"]:not(:disabled,[aria-disabled="true"])')
    ??root.querySelector<HTMLElement>('button:not(:disabled,[aria-disabled="true"])')
  ;(target??root).focus({preventScroll:true})
}

export function restoreAccountFocus(back:HTMLElement|null,root:HTMLElement|null,didChange:true|Promise<void>|null,
  disarm:RefObject<(()=>void)|null>):void {
  let live=true
  disarm.current=()=>{live=false}
  queueMicrotask(()=>{
    if(!live)return
    disarm.current=null
    if(!back?.isConnected){if(root?.isConnected)focusFallback(root);return}
    back.focus({preventScroll:true})
    const doc=root?.ownerDocument
    if(!didChange||!root?.isConnected||!doc||doc.activeElement!==back)return
    disarm.current=armFocusHandoff(back,root,didChange,stop=>{if(disarm.current===stop)disarm.current=null})
  })
}

/** One-shot focus handoff across async empty -> configured refresh while the removed opener still owns focus. */
export function armFocusHandoff(
  back:HTMLElement,root:HTMLElement,didChange:true|Promise<void>,onStop:(stop:()=>void)=>void,
):()=>void {
  const doc=root.ownerDocument
  let live=true,timer:ReturnType<typeof setTimeout>|undefined
  const stop=()=>{
    if(!live)return
    live=false;observer?.disconnect();clearTimeout(timer)
    doc.removeEventListener('focusin',onFocusIn,true)
    doc.removeEventListener('pointerdown',onPointerDown,true)
    back.removeEventListener('blur',onBlur)
    onStop(stop)
  }
  const onFocusIn=(e:FocusEvent)=>{if(e.target!==back)stop()}
  const onPointerDown=(e:Event)=>{if(!(e.target instanceof Node&&back.contains(e.target)))stop()}
  const onBlur=(e:FocusEvent)=>{
    if(e.relatedTarget!==null){stop();return}
    queueMicrotask(()=>{if(live&&back.isConnected&&doc.activeElement!==back)stop()})
  }
  const MO=doc.defaultView?.MutationObserver
  const observer=MO?new MO(()=>{
    if(!live)return
    if(!back.isConnected){stop();focusFallback(root);return}
    if(doc.activeElement!==back)stop()
  }):undefined
  observer?.observe(root,{childList:true,subtree:true})
  doc.addEventListener('focusin',onFocusIn,true)
  doc.addEventListener('pointerdown',onPointerDown,true)
  back.addEventListener('blur',onBlur)
  // Settings returns its read. Allow the resulting React commit before cleaning up.
  // The panel queues a reread without a promise, so watch for the transition itself.
  if(didChange===true)timer=setTimeout(stop,120_000)
  else void didChange.then(()=>{if(live)timer=setTimeout(stop,2_000)})
  return stop
}

export {filterAccountSources}

type FieldsProps={
  id:string;loaded:Loaded;route:string;search:string;requestedRoute?:string;subscriptions?:boolean;missingRequested?:string
  source?:AccountSource;name:string;nameInvalid:boolean;keyInvalid:boolean;locked:boolean;busy:boolean;finished:boolean
  hasPlan:boolean;hasKey:boolean;removing?:boolean;addedFailed:boolean;ready:boolean;plan?:AccountPlan;planError?:string
  subscription?:string;alsoDo?:string;flash:boolean;share:boolean;keyRef:RefObject<HTMLInputElement|null>
  addSeparate?:()=>void
  onCustom:()=>void;onSearchChange:(q:string)=>void;onRouteChange:(route:string,base?:string)=>void;onNameChange:(name:string)=>void;onKeyChange:()=>void
  onInputEnter:(e:InputEnterEvent)=>void;onFlashChange:(v:boolean)=>void;onShareChange:(v:boolean)=>void
  onOpenModels?:(doc:Document)=>void;modelsFallback?:boolean;dshOnly?:boolean
  onPreset?:(route:string)=>void
}
export function ModelsLink(p:{busy:boolean;onOpenModels:(doc:Document)=>void;modelsFallback?:boolean;afterSave?:boolean}):JSX.Element{
  const link=<button type="button" className="sfl-acc-link" data-sfl="acc-open-models" disabled={p.busy}
    onClick={e=>p.onOpenModels(e.currentTarget.ownerDocument)}>{t('设置 → 模型','Settings → Models')}</button>
  return <p className="sfl-acc-sub" data-sfl="acc-other-models">
    {p.afterSave?link:isEn()?<>Manage DSH accounts in {link}.</>:<>到{link}管理 DSH 账号。</>}
    {p.modelsFallback&&<><br/><span role="status" data-sfl="acc-models-fallback">{t('未能自动打开，请从左下角「更多 → 设置 → 模型」进入。','Could not open automatically. Go to bottom-left “More → Settings → Models”.')}</span></>}
  </p>
}

export function AddAccountFields(p:FieldsProps):JSX.Element {
  const en=isEn()
  const team=!p.finished&&!p.source?.first&&p.source&&p.plan&&teamCopy(p.source.route,p.plan.baseURL)
  const warn=!team&&p.dshOnly&&!p.hasPlan&&!p.addSeparate&&!p.finished
  const target=warn&&p.onPreset&&p.plan?websitePreset(p.plan.baseURL,p.loaded.sources):undefined
  const {matches:visible,byHost,savedMismatch,base,payg,official,hasSavedRoot,limit}=filterAccountSources(p.loaded.sources,p.subscriptions,p.route,p.search)
  const compare=!!p.search.trim()&&(visible.length>1||(byHost||limit)&&visible.length===1)
  const info=p.source&&p.plan&&!p.addSeparate?planReference(p.source,p.plan):undefined
  const meta=info&&providerSearchMeta(info.preset.route)
  const keyWhere=info&&keyPageFor(info.preset.route,info.preset.keyPage)
  const labels=sourceLabels(visible,s=>{
    const m=s.first?providerSearchMeta(s.route):undefined
    const label=m?(en?m.enName:m.zhName):providerLabel(s.route,s.displayName)
    return hasSavedRoot?(s.first?t('推荐配置','Preset'):'DSH')+' · '+label:label
  })
  const customAction=<button type="button" className="sfl-acc-link" data-sfl="acc-search-custom" disabled={p.locked} onClick={p.onCustom}>
    {t('用自定义配置添加','Add with custom settings')}
  </button>
  return <>
    {p.subscriptions&&!p.requestedRoute&&<label className="sfl-acc-field"><span>{t('搜索','Search')}</span>
      <input type="search" data-sfl="acc-search" value={p.search} disabled={p.locked} spellCheck={false} autoComplete="off"
        placeholder={t('名称、拼音、域名或链接','Name, domain or link')}
        onChange={e=>p.onSearchChange(e.target.value)}/>
    </label>}
    <label className="sfa-field sfl-acc-field">
      {compare?<span data-sfl="acc-choose" role="status">{hasSavedRoot?t('请选择已有账号或推荐配置','Choose a saved account or preset'):t('请选择套餐或地区','Choose a plan or region')}</span>:<span>{t('提供商','Provider')}</span>}
      <select data-sfl="acc-provider" size={compare?Math.min(Math.max(2,visible.length),5):undefined} value={p.route} disabled={p.locked} autoFocus={!p.requestedRoute||!!p.missingRequested} onChange={e=>p.onRouteChange(e.target.value,base)}>
        {!p.route&&<option value="" disabled hidden={compare}>{t('选择提供商…','Select a provider…')}</option>}
        {visible.map((s,i)=><option key={s.route} value={s.route}>{labels[i]}</option>)}
      </select>
    </label>
    {base&&visible.length>0&&!p.route&&/^https:\/\//i.test(p.search.trim())&&<p className="sfl-acc-sub">{customAction}</p>}
    {limit&&!p.route&&<PlanLimitNote limit={limit}/>}
    {!limit&&p.search.trim()&&visible.length===0&&<p className="sfl-acc-sub" data-sfl="acc-search-empty" role="status">
      {official?officialAddressNote()
        :payg?t('这个地址按量计费。使用订阅请搜索套餐名称或填写套餐接口地址。',
        'This URL is billed by usage. To use a subscription, search by plan name or paste the plan API URL. ')
        :savedMismatch?t('DSH 已有这家服务商的账号，但配置与套餐不符。请到「设置 → 模型」核对地址、协议和模型。',
        'The saved account does not match this plan. Check its URL, protocol and model in Settings → Models. ')
        :base?t('这个 API 地址暂无推荐配置。','No preset is available for this API URL. ')
        :byHost?t('已识别这个网站，当前没有可用的推荐配置。','This site is listed, but no preset is available. ')
        :t('没有匹配的提供商。','No matching provider. ')}
      {!official&&customAction}
    </p>}
    {p.missingRequested&&<p className="sfl-acc-err" data-sfl="acc-error" role="alert">{en
      ?<>No account for “{providerLabel(p.requestedRoute??'',p.missingRequested)}” exists yet. Add it in DSH Settings → Models first, or choose an existing provider above.</>
      :<>还没加过「{p.missingRequested}」的账号。请先到 DSH「设置 → 模型」添加，或在上面选已有的提供商。</>}</p>}
    {p.addSeparate&&!p.finished&&<p className="sfl-acc-sub" data-sfl="acc-correction">
      {t(`上次为「${p.plan?.displayName}」填写的密钥没有通过检查。可更正原账号的密钥，或`,`The last key for “${p.plan?.displayName}” failed verification. Correct it here, or `)}
      <button type="button" className="sfl-acc-link" data-sfl="acc-add-separate" disabled={p.locked} onClick={p.addSeparate}>{t('另加一个账号','add another account')}</button>{t('。','.')}
    </p>}
    {!p.addSeparate&&p.source&&!p.source.first&&<label className="sfa-field sfl-acc-field"><span>{t('名称','Name')}</span>
      <input data-sfl="acc-name" value={p.name} disabled={p.locked||!p.source} aria-invalid={p.nameInvalid||undefined} maxLength={64} onKeyDown={p.onInputEnter} onChange={e=>p.onNameChange(e.target.value)}/>
    </label>}
    {!p.addSeparate&&p.source&&!p.source.first&&!p.hasPlan&&(
      !p.ready?<p className="sfl-acc-sub">{t('正在读取这家的模型…','Loading models for this provider…')}</p>
        :p.planError?<p className="sfl-acc-err" data-sfl="acc-error">{tr(p.planError)}</p>
        :p.plan&&<CopyPreview key={p.source.route} source={p.source} plan={p.plan}/>)}
    {p.source?.first&&info&&p.plan&&<PresetTarget plan={p.plan}/>}
    {info&&<EditionNotice edition={sharedEdition(getCatalogProfile(info.preset.route))}/>}
    {warn&&<p className="sfl-acc-note" id={p.id+'dsh'} data-sfl="acc-dsh-only">
      {t('新账号只会保存到 DSH，Smart Flash 不会用它发消息。','This account will be saved only in DSH. Smart Flash will not use it for chats.')}
      {target&&<><br/><button type="button" className="sfl-acc-link" data-sfl="acc-website-preset" disabled={p.locked}
        onClick={()=>p.onPreset?.(target.defaultProvider)}>
        {t('改用推荐配置','Use preset')} · {target.intro?(en?target.intro.enName:target.intro.zhName):target.name}
      </button></>}
    </p>}
    {team&&<p className="sfl-acc-note" role="status" id={p.id+'team'} data-sfl="acc-team-copy">
      {t('原账号使用百炼团队版编号。团队版密钥只能保存到 DSH，Smart Flash 仅支持个人版。',
        'The original uses a Bailian Team ID. Team keys can only be saved in DSH. Smart Flash supports Personal keys only.')}
    </p>}
    <label className="sfa-field sfl-acc-field"><span>{t('API 密钥','API key')}</span>
      <input ref={p.keyRef} data-sfl="acc-key" type="password" autoComplete="off" spellCheck={false} autoFocus={!!p.requestedRoute&&!p.missingRequested} disabled={p.busy||p.finished||p.hasKey||p.removing||!p.source||!p.plan}
        aria-describedby={team?p.id+'team':warn?p.id+'dsh':undefined}
        aria-invalid={p.keyInvalid||undefined} placeholder={!p.source?t('请先选择提供商','Select a provider first'):p.hasKey?t('已保存','Saved'):p.addedFailed?t('重新粘贴正确的密钥','Paste the valid API key again'):t('粘贴这个账号的密钥',"Paste this account's API key")}
        onKeyDown={p.onInputEnter} onChange={p.onKeyChange}/>
    </label>
    {info&&keyWhere&&<p className="sfl-acc-sub" data-sfl="acc-key-page">
      {info.preset.core?t('密钥在 ','Create an API key at '):keyPageLabel(info.preset.route,keyWhere)+' · '}
      <a className="sfl-acc-where sfl-acc-link" href={'https://'+keyWhere} target="_blank" rel="noreferrer noopener">{keyWhere.replaceAll('%20',' ')}</a>{info?.preset.core&&t(' 创建。','.')}
    </p>}
    {p.alsoDo&&<p className="sfl-acc-sub" data-sfl="acc-also-do">{en?<>For new accounts, also {trPlan(p.alsoDo)} to use Flash 1214.</>:<>新账号还要{p.alsoDo}，才能用 Flash 1214。</>}</p>}
    {info&&p.plan&&<PlanDetails {...info} keyPage={keyWhere} plan={p.plan}/>}
    {meta?.planNote&&<p className="sfl-acc-sub" data-sfl="acc-plan-note">{en?meta.planNote.en:meta.planNote.zh}</p>}
    {meta?.tos&&<p className="sfl-acc-note" data-sfl="acc-tos">{en?meta.tos.en:meta.tos.zh}</p>}
    {!p.addSeparate&&p.subscription&&!p.source?.first&&<div className="sfl-acc-flash">
      <label className="sfl-acc-check"><input data-sfl="acc-use-flash" type="checkbox" checked={p.flash} disabled={p.locked} onChange={e=>p.onFlashChange(e.target.checked)}/>{t('让 Smart Flash 也使用这个账号','Also use this account in Smart Flash')}</label>
      {p.flash&&<div className="sfl-acc-radios" role="radiogroup" aria-label={t('额度','Quota')}>
        <label><input type="radio" name={p.id+'q'} checked={!p.share} disabled={p.locked} onChange={()=>p.onShareChange(false)}/>{t('另一个账号，额度独立','Separate account with independent quota')}</label>
        <label><input type="radio" name={p.id+'q'} checked={p.share} disabled={p.locked} onChange={()=>p.onShareChange(true)}/>{t('同一账号的另一把密钥，共用额度','Another key for the same account (shared quota)')}</label>
      </div>}
    </div>}
    {!p.subscriptions&&p.loaded.unavailable.length?<p className="sfl-acc-note">{en
      ?`Cannot add another: ${p.loaded.unavailable.map(u=>`${providerLabel(u.route,u.displayName)} (${trPlan(u.reason)})`).join(', ')}`
      :`不能再加：${p.loaded.unavailable.map(u=>`${u.displayName}（${u.reason}）`).join('、')}`}</p>:null}
    {p.subscriptions&&p.onOpenModels&&!p.finished&&<ModelsLink busy={p.busy} onOpenModels={p.onOpenModels} modelsFallback={p.modelsFallback}/>}
  </>
}

type FooterProps={
  correcting?:boolean;finished:boolean;undoAddition?:boolean;busy:boolean;hasPlan:boolean;canSubmit:boolean;doneBtnRef:RefObject<HTMLButtonElement|null>
  failure?:Extract<Step,{kind:'fail'}>;retry?:Extract<Step,{kind:'fail'}>['retry'];partial?:'key'|'flash'|'unset'|'remove'
  onClose:()=>void;onDiscard:()=>void;onSubmit:()=>void
}
export function AddAccountFooter(p:FooterProps):JSX.Element {
  // Done replaces Add under the pointer and gets focus as soon as the save finishes.
  return (
    <footer className="sfl-acc-foot"
      onKeyDownCapture={e=>{if(p.finished&&e.key==='Enter'&&e.repeat)e.preventDefault()}}
      onClickCapture={e=>{if(p.finished&&e.detail>1){e.preventDefault();e.stopPropagation()}}}>
      {p.finished?<>
        {p.undoAddition&&<button type="button" className="sfl-acc-btn" data-sfl="acc-discard" onClick={p.onDiscard}>{t('撤销这次添加','Undo add')}</button>}
        <button ref={p.doneBtnRef} type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-done" onClick={p.onClose}>{t('完成','Done')}</button>
      </>:<>
        <button type="button" className="sfl-acc-btn" data-sfl="acc-cancel" disabled={p.busy} onClick={p.onClose}>{p.failure?.added||p.retry==='unset'?t('关闭','Close'):t('取消','Cancel')}</button>
        {p.failure&&p.hasPlan&&p.retry!=='all'&&p.retry!=='unset'&&p.retry!=='remove'&&<button type="button" className="sfl-acc-btn" data-sfl="acc-discard"
          onClick={p.onDiscard}>{p.failure.added?t('撤销这次添加','Undo add'):t('删除这个账号','Delete this account')}</button>}
        {p.partial?<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl={'acc-retry-'+p.partial} onClick={p.onSubmit}>
          {({remove:t('重试撤销','Retry removal'),unset:t('只重试删密钥','Retry delete key'),key:t('只重试密钥','Retry key'),flash:t('只重试接入','Retry connect')})[p.partial]}</button>
          :<button type="button" className="sfl-acc-btn sfl-acc-primary" data-sfl="acc-submit" disabled={p.busy||!p.canSubmit} onClick={p.onSubmit}>
            {p.retry==='all'?t('重试','Retry'):p.correcting?t('更正密钥','Correct key'):t('添加','Add')}</button>}
      </>}
    </footer>
  )
}
