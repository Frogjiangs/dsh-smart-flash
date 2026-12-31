/** 改完就存的格子：打字的离开这一格或按回车就存，Esc 变回原来的；下拉、开关、删除一点就存。
 *
 * 打着的字只在那一格手里。发出去以后怎么样了（正在存、存好了、没存上）都记在 useSaves，它挂在输入栏那一层，
 * 收起账号、翻页、关面板都不丢。每一格各存各的：不等别的设置，也不锁住别的设置。 */
import {useEffect,useId,useRef,useState,type JSX,type KeyboardEvent,type ReactNode} from 'react'
import {isEn,t,tr,trBuiltinName,trOpt,useLocale} from './client-i18n.ts'
import type {LiveCommand,LiveView} from './contracts.ts'
import {ACCOUNT_CHANGED,observedAccount,rebase,type EditSource} from './account-edit.ts'
import {RUN_BUSY,isDefaultEndpoint,type Mutation,type RunResult} from './client-live.tsx'

/** 存一格用的命令：只带改了的那一处。 */
export type CellCommand=Extract<LiveCommand,{kind:'changePlan'}|{kind:'setMonthlyResetDay'}|{kind:'setLimitMode'}|{kind:'setOverageConsent'}>
type EditBasis=EditSource&{pendingProviders?:ReadonlyMap<string,string>}
export interface Save {
  state:'saving'|'saved'|'failed'
  /** 要存的那个值；存着的已经是它，「没存上」就不用再说。 */
  want:string
  why?:string
  again:()=>void
}
export interface Saves {
  of:(cell:string)=>Save|undefined
  /** 名字以它开头的格子里，有没有哪一格没存上。 */
  failed:(cell:string)=>boolean
  any:(state:Save['state'])=>boolean
  /** Retain the outcome when discovery drops a card before its failed save returns. */
  failedJoins?:readonly string[]
  source?:EditSource|undefined
  save:(cell:string,command:CellCommand,want:string,source?:EditSource)=>Promise<RunResult>
  /** 离开管理页：看过的「没存上」收掉，还在路上的留着，下次进来说。 */
  leave:()=>void
}

/** 服务这么久没回话，就先当没存上；它后来又回了，以它说的为准。 */
export const ANSWER_MS=10_000
const SILENT={ok:false,error:'服务没回话。'} as const satisfies RunResult
const RETRY='请稍后再试。'
// Save failures are kept across page changes. Resolve their copy when the error is shown.
const SAVE_ERRORS=new Map([
  [SILENT.error,'The service did not respond.'],
  [RETRY,'Try again later.'],
  [RUN_BUSY,'Another change is in progress. Wait for it to finish and try again.'],
  ['找不到这个账号，可能在别处删了。','Account not found. It may have been deleted elsewhere.'],
  ['找不到这把密钥，可能在别处删了。','Key not found. It may have been deleted elsewhere.'],
  ['这个账号刚被另一个窗口改过。','Another window just changed this account.'],
  ['这个提供商已经在用，请换一个。','This provider is already in use. Choose another.'],
  ['加入失败，请到「设置 → 模型」检查这个提供商。','Could not add this provider. Check it under Settings → Models.'],
  ['这个提供商不能加入，请到「设置 → 模型」检查接口、地址和模型。','Check the provider API, URL and model under Settings → Models before adding it.'],
  ['请先关掉官方余额，再换提供商。','Turn off the official balance before switching providers.'],
  ['请从主会话修改线路','Change routes from the main session.'],
  ['请填 1 到 31 的整数，或留空自动','Enter a whole number from 1 to 31 or leave blank for Auto.'],
  ['最多同时几条，请填正整数。','Enter a positive whole number for the concurrency limit.'],
  ['并发上限模式只能是自动或固定。','Select Auto or Fixed for the concurrency limit.'],
  ['上限没改成，请稍后再试。','Could not change the limit. Try again later.'],
  ['v2 配置文件读不了。请先执行默认重建。','Cannot read the v2 configuration. Restore defaults first.'],
  ['别处刚改过设置。请再试一次。','Settings changed elsewhere. Try again.'],
  ['没读到这个套餐的密钥。请检查密钥，再勾一次。','Could not read this plan’s key. Check the key, then check the box again.'],
  ['这把不是订阅密钥（不能用按量或管理密钥）。请到 DSH「设置 → 模型」换成订阅专用密钥后再勾。','Wrong key type: requires a plan key starting with sk-ss-v1-, not a pay-as-you-go or management key. Replace it in DSH Settings → Models, then check again.'],
  ['这把不是腾讯云套餐专用密钥（不能用按量密钥）。请到 DSH「设置 → 模型」更换后再勾。','Wrong key type: requires a plan key starting with sk-tp-, not a pay-as-you-go key. Replace it in DSH Settings → Models, then check again.'],
  ['这把不是百炼套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。','Wrong key type: requires a plan key starting with sk-sp-. Replace it in DSH Settings → Models, then check again.'],
  ['这把不是 MiniMax 套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。','Wrong key type: requires a plan key starting with sk-cp-. Replace it in DSH Settings → Models, then check again.'],
  ['这把不是 Kimi Code 套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。','Wrong key type: requires a plan key starting with sk-kimi-. Replace it in DSH Settings → Models, then check again.'],
  ['这把不是小米个人版套餐专用密钥（需要 tp- 开头）。请到 DSH「设置 → 模型」更换后再勾。','Wrong key type: requires a personal plan key starting with tp-. Replace it in DSH Settings → Models, then check again.'],
  ['这把密钥类型不对（不能用管理密钥或按量专用密钥）。请到 DSH「设置 → 模型」核对并更换后再勾。','Wrong key type (management or incompatible key). Check and replace it in DSH Settings → Models, then check again.'],
  ['这把密钥里有空格、换行或其他不能用的字符。请到 DSH「设置 → 模型」重新粘贴后再勾。','This API key contains spaces, line breaks, or invalid characters. Paste it again in DSH Settings → Models, then check again.'],
  ['找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后再打开。','Model not found: check the model name in DSH Settings → Models, then turn it back on.'],
  ['DSH 里找不到这个提供商：请到「设置 → 模型」核对后再打开。','This provider was not found in DSH: check Settings → Models, then turn it back on.'],
  ['这个账号的地址、接口或密钥配置不对：请到 DSH「设置 → 模型」核对后再打开。','This account’s URL, API, or key configuration does not match: check DSH Settings → Models, then turn it back on.'],
  ['读不到 DSH 自带的型号目录，暂时不用这个账号。请更新 Smart Flash，或到「设置 → 模型」把地址和型号写全。','Could not read DSH’s built-in model catalog; this account is paused. Update Smart Flash, or fill in the URL and models under Settings → Models.'],
  ['磁盘写不进去。请稍后再试一次。','Could not write to disk. Try again later.'],
  ['磁盘写不进去。请稍后再点一次','Could not write to disk. Try again later.'],
  ['线路设置读不了。请先到「管理线路和账号」点「用默认重建」，原来的设置会另存一份。','Route settings are unreadable. Open Manage routes & accounts and click "Restore defaults" first; your original settings will be backed up.'],
  ['设置文件正被别的程序占用。请稍后再试，或先关掉那个程序。','The settings file is in use by another program. Try again later or close that program first.'],
  ['磁盘满了，或设置文件是只读的。请先清出磁盘空间，再试一次。','The disk is full or the settings file is read-only. Free up disk space and try again.'],
])
const SAVE_ERRORS_ZH=new Map([
  ['这把不是订阅密钥（不能用按量或管理密钥）。请到 DSH「设置 → 模型」换成订阅专用密钥后再勾。','这把不是订阅密钥：需要 sk-ss-v1- 开头的套餐密钥，不是按量或管理密钥。请到 DSH「设置 → 模型」更换后再勾。'],
  ['这把不是腾讯云套餐专用密钥（不能用按量密钥）。请到 DSH「设置 → 模型」更换后再勾。','这把不是套餐专用密钥：需要 sk-tp- 开头的密钥，不是按量密钥。请到 DSH「设置 → 模型」更换后再勾。'],
  ['这把不是百炼套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。','这把不是套餐专用密钥：需要 sk-sp- 开头的密钥。请到 DSH「设置 → 模型」更换后再勾。'],
  ['这把不是 MiniMax 套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。','这把不是套餐专用密钥：需要 sk-cp- 开头的密钥。请到 DSH「设置 → 模型」更换后再勾。'],
  ['这把不是 Kimi Code 套餐专用密钥。请到 DSH「设置 → 模型」更换后再勾。','这把不是套餐专用密钥：需要 sk-kimi- 开头的密钥。请到 DSH「设置 → 模型」更换后再勾。'],
])
function failureReason(why:string|undefined):string|undefined {
  if(!why)return why
  const stripped=why.replace(/^设置没存上：/,'')
  if(!isEn())return SAVE_ERRORS_ZH.get(why)??SAVE_ERRORS_ZH.get(stripped)??why
  return SAVE_ERRORS.get(why)??SAVE_ERRORS.get(stripped)??tr(why)
}
/** 「已保存」停多久。 */
export const SAID_MS=1_600
/** 别的设置正在存时，上限这类一次只收一个：隔一会儿再发，最多这么多次，不当成没存上。 */
const BUSY_MS=150,BUSY_TRIES=20

/** 过一会儿。`stop`：不用等了，当场放行。组件没了就全部放行，一个计时器都不留。 */
function useWaits():{alive:()=>boolean;wait:(ms:number)=>{done:Promise<void>;stop:()=>void}} {
  const live=useRef(true),ends=useRef(new Set<()=>void>())
  useEffect(()=>{
    live.current=true
    return ()=>{live.current=false;for(const end of [...ends.current])end()}
  },[])
  return {alive:()=>live.current,wait:ms=>{
    let stop=()=>{}
    const done=new Promise<void>(resolve=>{
      if(!live.current){resolve();return}
      const timer=setTimeout(()=>stop(),ms)
      stop=()=>{clearTimeout(timer);ends.current.delete(stop);resolve()}
      ends.current.add(stop)
    })
    return {done,stop:()=>stop()}
  }}
}

export function useSaves(run:(command:Mutation)=>Promise<RunResult>,source?:EditSource):Saves {
  const [all,setAll]=useState<Readonly<Record<string,Save>>>({})
  const newest=useRef(new Map<string,Promise<RunResult>>())
  const applied=useRef<NonNullable<LiveView['editApplied']>[]>([])
  const underway=useRef(new Set<{account:string|undefined;moves:boolean;done:Promise<unknown>}>())
  const {alive,wait}=useWaits()
  const pendingProviders=new Map<string,string>()
  for(const {id} of source?.endpointPlan.endpoints??[]){
    const binding=all['e:'+id+':ref']
    if(binding?.state==='saving')pendingProviders.set(id,binding.want)
  }
  const basis:EditBasis|undefined=source&&pendingProviders.size?{...source,pendingProviders}:source
  const send=async(command:CellCommand):Promise<RunResult>=>{
    for(let tries=0;;tries++){
      const r=await run(command)
      if(r.ok||r.error!==RUN_BUSY||tries>=BUSY_TRIES||!alive())return r
      await wait(BUSY_MS).done
    }
  }
  const save=(cell:string,command:CellCommand,want:string,shown=basis):Promise<RunResult>=>{
    const again=()=>{void save(cell,command,want,shown)}
    const put=(state:Save['state'],why?:string)=>{if(alive())setAll(a=>({...a,[cell]:{state,want,again,...why?{why}:{}}}))}
    const tell=(r:RunResult)=>{
      if(newest.current.get(cell)!==mine)return
      const clear=()=>{
        if(!alive()||newest.current.get(cell)!==mine)return
        newest.current.delete(cell)
        setAll(({[cell]:_,...rest})=>rest)
      }
      if(r.ok&&command.kind==='setOverageConsent'&&!command.allow&&
        r.view.channels?.some(c=>c.overageConsent?.pending?.includes(command.endpoint)))return clear()
      put(r.ok?'saved':'failed',r.ok?undefined:r.error.replace(/^设置没存上：/,''))
      if(r.ok)void wait(SAID_MS).done.then(clear)
    }
    const change=command.kind==='changePlan'?command.change:undefined
    // Within one window, an edit that moves the account (switch, provider, key added or removed) and any other edit of it keep their order.
    const id=command.kind==='setOverageConsent'?command.endpoint:change&&'key' in change?change.key:change&&'remove' in change?change.remove[0]:undefined
    const account='groupId' in command?command.groupId:change&&'group' in change?change.group:change&&'addKey' in change?change.addKey
      :shown?.endpointPlan.endpoints.find(e=>e.id===id)?.group??(id?'key:'+id:undefined)
    const moves=change!==undefined&&('addKey' in change||'remove' in change||'key' in change&&!('label' in change.set))
    const metadata=command.kind==='setLimitMode'||command.kind==='setMonthlyResetDay'||change&&('group' in change||'key' in change&&'label' in change.set)
    const before=[newest.current.get(cell),...[...underway.current].filter(u=>account!==undefined&&u.account===account&&(moves||u.moves)).map(u=>u.done)]
    const mine:Promise<RunResult>=(async()=>{
      // 同一格连着改：前一次有了回音才发后一次，最后存着的一定是最后改的。
      await Promise.all(before)
      const rebased=rebase(command,shown,applied.current),pending=metadata&&shown?.pendingProviders
      // 字是对着当时显示的提供商打的。换绑没存上，由服务按账号是否还是那一个来决定能不能存。
      const snapshot=rebased&&pending?{...rebased,endpointPlan:{...rebased.endpointPlan,endpoints:rebased.endpointPlan.endpoints.map(row=>{
        const providerRef=pending.get(row.id)
        return providerRef===undefined?row:{...row,providerRef}
      })}}:rebased
      const observed=observedAccount(command,snapshot)
      const answer=send(observed?{...command,observed}:command).then(r=>{
        if(r.ok&&r.view.editApplied?.rows)applied.current=[...applied.current,r.view.editApplied].slice(-100)
        return r
      }).catch(():RunResult=>({ok:false,error:RETRY})),silent=wait(ANSWER_MS)
      const first=await Promise.race([answer,silent.done.then(()=>SILENT)])
      silent.stop()
      tell(first)
      if(first===SILENT)void answer.then(tell)
      return first
    })()
    newest.current.set(cell,mine)
    const turn={account,moves,done:mine}
    underway.current.add(turn)
    void mine.then(()=>underway.current.delete(turn))
    put('saving')
    return mine
  }
  return {
    of:cell=>all[cell],save,source:basis,
    failedJoins:Object.entries(all).flatMap(([cell,s])=>s.state==='failed'&&cell.startsWith('join:')?[s.want]:[]),
    failed:cell=>Object.entries(all).some(([k,s])=>s.state==='failed'&&k.startsWith(cell)),
    any:state=>Object.values(all).some(s=>s.state===state),
    leave:()=>setAll(a=>Object.fromEntries(Object.entries(a).filter(([,s])=>s.state!=='failed'))),
  }
}

/** 没存上：格子已经变回存着的值，这里说为什么，点一下再存一次。`now`：现在存着的值。`says`：要存的那个怎么念。
 * `again`：不能原样再发一遍的（删除要重新问），点了做什么。 */
export function NotSaved({save,now,says,again}:{save:Save|undefined;now?:string;says?:string|undefined;again?:()=>void}):JSX.Element|null {
  useLocale()
  if(save?.state!=='failed'||save.want===now)return null
  if(save.why===ACCOUNT_CHANGED&&!again)return <p className="sfl-field-error sfl-not-saved" role="alert" data-sfl="not-saved">
    {t('另一个窗口改过这个账号。请核对当前设置后再操作。','Another window changed this account. Check the current settings before editing again.')}
  </p>
  return <p className="sfl-field-error sfl-not-saved" role="alert" data-sfl="not-saved">{t('没存上，原来的没变。','Could not save. The previous value is unchanged. ')}{failureReason(save.why)}{' '}
    <button type="button" className="sfl-btn" data-sfl="save-again" onClick={e=>{
      // 这一句马上收起，键盘回到那一格。
      e.currentTarget.closest('.sfl-field')?.querySelector<HTMLElement>('input,select')?.focus()
      ;(again??save.again)()
    }}>
      {says===undefined?t('再试一次','Try again'):says?t('再存一次「'+says+'」',`Retry saving “${says}”`):t('再存一次（留空）','Retry with an empty value')}</button></p>
}

/** 格子上面那一行：名字，存好了后面轻轻说一声。 */
export function CellHead({id,label,save}:{id:string;label:string;save:Save|undefined}):JSX.Element {
  useLocale()
  return <span className="sfl-field-head"><label htmlFor={id}>{tr(label)}</label>
    {save?.state==='saved'&&<span className="sfl-saved" data-sfl="saved" aria-hidden="true">{t('已保存','Saved')}</span>}</span>
}

/** A key's text alone cannot distinguish an alias from a generated name. */
export function endpointLabel(label:string,source?:{id:string;route:string}):string {
  return source&&isDefaultEndpoint(label,source)?trBuiltinName(label):label
}

export const describedBy=(...ids:(string|false|undefined)[]):string|undefined=>ids.filter(Boolean).join(' ')||undefined

/** 打字的一格。`check`：哪里不对，对就是 null。`send`：改成这个要发什么。 */
export function TextCell({cell,label,name,value,check,send,saves,className,inputClass='',describe,children,...input}:{
  cell:string;label:string;name?:string|undefined;value:string
  check:(text:string)=>string|null;send:(text:string)=>CellCommand;saves:Saves
  className?:string;inputClass?:string;describe?:string|undefined;children?:ReactNode
  maxLength:number;inputMode?:'numeric';placeholder?:string;'data-sfl'?:string
}):JSX.Element {
  useLocale()
  const id=useId()
  const [typed,setTyped]=useState<{text:string;from:string;source:EditSource|undefined}|null>(null)
  const save=saves.of(cell)
  // 最后送出去的那个，还没回话也算；没有在路上的，就是存着的。
  const latest=save?.state==='saving'?save.want:value
  const shown=typed?.text??latest,text=shown.trim()
  // 改回动手前的样子，或者正好就是最后送出去的，都不算改。
  const changed=typed!==null&&text!==typed.from.trim()&&text!==latest.trim()
  const wrong=changed?check(text):null
  const commit=()=>{
    if(!typed||wrong)return
    setTyped(null)
    if(changed)void saves.save(cell,send(text),text,typed.source)
  }
  // 点到面板外面，面板当场就收起，这一格等不到「离开」：收起的时候存。
  const last=useRef(commit)
  last.current=commit
  useEffect(()=>()=>last.current(),[])
  return <div className={'sfl-field '+(className??'')}>
    <CellHead id={id} label={label} save={typed?undefined:save}/>
    <input {...input} id={id} type="text" className={'sfl-input '+inputClass} data-sfl-field={cell} value={shown}
      spellCheck={false} autoComplete="off" aria-label={name} placeholder={trOpt(input.placeholder)} aria-invalid={wrong!==null||undefined}
      aria-describedby={describedBy(wrong!==null&&id+'-error',describe)}
      onChange={e=>setTyped({text:e.target.value,from:typed?.from??shown,source:typed?typed.source:saves.source})} onBlur={commit}
      onKeyDownCapture={e=>{
        if(e.nativeEvent.isComposing||e.keyCode===229)return
        if(e.key==='Enter')commit()
        // 有打了没存的字，Esc 先变回原来的；没有就照旧往外退一层。
        else if(e.key==='Escape'&&typed){e.preventDefault();e.stopPropagation();setTyped(null)}
      }}/>
    {wrong!==null&&<p id={id+'-error'} className="sfl-field-error">{wrong}</p>}
    {!typed&&<NotSaved save={save} now={value} says={save?.want}/>}
    {children}
  </div>
}

/** 要删的那一行变成这一句。「留着」是刚才点的那个按钮自己变的，还在原地（client-endpoints.tsx useRemoval）：手快点两下也删不掉。 */
export function AskRemove({id,text,removing,yes=t('删掉','Delete'),busy=t('正在删…','Deleting…'),onYes,onKey}:{id:string;text:string;removing:boolean;yes?:string;busy?:string;onYes:()=>void;onKey:(e:KeyboardEvent)=>void}):JSX.Element {
  useLocale()
  return <div className="sfl-ask" data-sfl="ask-remove" onKeyDownCapture={onKey}>
    <span id={id}>{text}</span>
    <button type="button" className="sfl-btn" data-sfl="remove-yes" aria-describedby={id} aria-disabled={removing||undefined}
      onClick={()=>{if(!removing)onYes()}}>{removing?busy:yes}</button>
  </div>
}
