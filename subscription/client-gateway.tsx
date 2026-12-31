/** Settings card for the local multi-client gateway. It works with no open session and polls only while the gateway runs.
 * A plaintext token lives in one ref and one uncontrolled field until it is copied, closed or out of date. It never enters
 * React state, props, attributes, live regions, storage or logs. Raw Host errors are never shown. */
import {useCallback,useEffect,useId,useLayoutEffect,useRef,useState,type JSX} from 'react'
import {errorKey,gt,type GatewayText} from './client-gateway-i18n.ts'
import {CLI_PORT,GatewayPicker,TOKEN_ENV,WIRE_NAMES,copyText,setupError,type ToolInfo} from './client-gateway-picker.tsx'
import {isEn,useLocale} from './client-i18n.ts'
import {Switch,Tag,type Tone} from './client-ui.tsx'
import {GATEWAY_ERROR_CODES,GATEWAY_WIRES,isRetiredGemini,tokenVariable,type GatewayAccount,type GatewayPreview,type GatewayCall,type GatewayCommand,type GatewayIssuedToken,type GatewayPhase,type GatewayStatus} from './gateway-contract.ts'
import {GatewayTelemetryPanel,type FormatGatewayRefusal} from './client-gateway-telemetry.tsx'
import {ToolUsagePart,isToolUsage,usedByTools} from './client-tool-usage.tsx'
import {isGatewayTelemetrySnapshot} from './gateway-telemetry.mjs'
import {GATEWAY_REFUSALS,formatGatewayErrorHint,gatewayRefusal} from './harness/error-hints.mjs'
import {getHarness} from './harness/templates/index.mjs'
import {needsTask} from './harness/templates/launchers.mjs'

const POLL_MS=2000
const refusalText:FormatGatewayRefusal=({reason,at,guess},about)=>{
  const known=GATEWAY_REFUSALS.find(r=>r===reason)
  return known&&gatewayRefusal(known,{...about,at,guess})
}
const TONES:Readonly<Record<GatewayPhase,Tone>>={off:'mute',starting:'busy',running:'ok',stopping:'busy',error:'bad'}
type Row=Record<string,unknown>
type Wants={[key in 'power'|'metered']?:{n:number;on:boolean}|undefined}
/** `done` clears the message once a later status shows the change went through after all. */
type Fault={key:GatewayText;retry?:()=>void;done?:(status:GatewayStatus)=>boolean}
type Mint=Extract<GatewayCommand,{kind:'gatewayCreateClient'|'gatewayRotateClient'}>

const rec=(v:unknown):v is Row=>typeof v==='object'&&v!==null&&!Array.isArray(v)
const nat=(v:unknown):v is number=>Number.isSafeInteger(v)&&(v as number)>=0
const str=(v:unknown,max=256):v is string=>typeof v==='string'&&v.length>0&&v.length<=max
const flag=(v:unknown)=>typeof v==='boolean'
const opt=(v:unknown,ok:(v:unknown)=>boolean)=>v===undefined||ok(v)
const oneOf=(list:readonly string[])=>(v:unknown)=>list.includes(v as string)
const every=(v:unknown,ok:(row:Row)=>boolean)=>Array.isArray(v)&&v.every(row=>rec(row)&&ok(row))
const isWire=oneOf(GATEWAY_WIRES)
/** Replies cross JSON, so the whole shape is checked. A mask as long as a token is refused too. */
export function asGatewayStatus(v:unknown):GatewayStatus|undefined {
  const ok=rec(v)&&nat(v.revision)&&flag(v.enabled)&&flag(v.allowMeteredPools)&&opt(v.meteredPoolAvailable,flag)&&opt(v.hasMeteredPool,flag)
    &&opt(v.meteredReady,flag)&&opt(v.meteredPending,l=>every(l,a=>str(a.id)&&str(a.route)&&str(a.group)&&str(a.label)))
    &&str(v.phase)&&Object.hasOwn(TONES,v.phase)&&opt(v.port,p=>nat(p)&&p>0&&p<65536)&&nat(v.activeClients)
    &&rec(v.leases)&&nat(v.leases.held)&&nat(v.leases.active)&&nat(v.leases.uncertain)
    &&every(v.models,m=>str(m.id)&&Array.isArray(m.wires)&&m.wires.every(isWire)&&opt(m.contextWindow,nat)&&opt(m.maxOutputTokens,nat))
    &&every(v.clients,c=>str(c.clientId)&&str(c.harnessId)&&str(c.model)&&isWire(c.wire)&&str(c.maskedPrefix,16)
      &&opt(c.removalOnly,x=>x===true&&isRetiredGemini(c))
      &&opt(c.connection,a=>rec(a)&&str(a.env,80)&&flag(a.windows)&&str(a.launch,4096)&&opt(a.changed,flag)&&opt(a.updateFailed,flag)
        &&opt(a.elsewhere,l=>Array.isArray(l)&&l.length>0&&l.every(n=>str(n,60)))))
    &&opt(v.reopens,flag)&&opt(v.unsaved,oneOf(['off','consent']))&&opt(v.errorCode,oneOf(GATEWAY_ERROR_CODES))&&opt(v.telemetry,isGatewayTelemetrySnapshot)&&opt(v.usage,isToolUsage)
    &&opt(v.capStore,c=>rec(c)&&flag(c.unreadable)&&nat(c.rejected)&&opt(c.unsupported,flag))
  return ok?v as unknown as GatewayStatus:undefined
}

/** The accounts are fine and only the user's word is missing: for all of them, or for one that is new. */
export function missingWord(s:GatewayStatus):'flipSwitch'|'allowAccount'|undefined {
  const asks=!!s.meteredPending?.length||!s.allowMeteredPools&&s.meteredPoolAvailable
  return s.phase!=='running'||s.models.length||!asks||s.meteredReady===false?undefined:s.allowMeteredPools?'allowAccount':'flipSwitch'
}

function asIssued(v:unknown):GatewayIssuedToken|undefined {
  return rec(v)&&str(v.clientId)&&typeof v.token==='string'&&/^[\w-]{43}$/.test(v.token)?{clientId:v.clientId,token:v.token}:undefined
}

/** `arrive`: the user came for this card and what stands above it is drawn. */
/** `switches`: what to turn off on each provider's own site, in the names that site uses. */
export function GatewayCard({call,accountOf=a=>a.label,arrive=false,switches=[]}:{call:GatewayCall;accountOf?:(account:GatewayAccount)=>string;arrive?:boolean
  switches?:readonly {readonly zh:string;readonly en:string}[]}):JSX.Element {
  const lang=useLocale(),uid=useId()
  const [status,setStatus]=useState<GatewayStatus|null>(null),[stale,setStale]=useState(false)
  const [wants,setWants]=useState<Wants>({}),[minting,setMinting]=useState(''),[revoking,setRevoking]=useState<readonly string[]>([])
  const [fault,setFault]=useState<Fault|null>(null),[said,setSaid]=useState<GatewayText|null>(null)
  const [reveal,setReveal]=useState<{clientId:string;name:string;setup?:boolean}|null>(null)
  const [tools,setTools]=useState<ToolInfo>(),[checking,setChecking]=useState('')
  const [result,setResult]=useState<{id:string;key:GatewayText}|null>(null)
  const [left,setLeft]=useState<{env?:string;file?:string;extra?:string;kept?:string;entry?:string}>({})
  // `life` ends with this mount or `call`. `turn` ends with each token shown, so a late reply cannot bring one back.
  const life=useRef(0),seq=useRef(0),turn=useRef(0),reading=useRef(0),newest=useRef({power:0,metered:0})
  const last=useRef({n:0,revision:-1,barrier:0}),shown=useRef<{clientId:string;n:number}|null>(null)
  const secret=useRef(''),field=useRef<HTMLInputElement|null>(null),from=useRef<Element|null>(null)
  const card=useRef<HTMLDivElement>(null),box=useRef<HTMLDivElement>(null),copyButton=useRef<HTMLButtonElement>(null),heading=useRef<HTMLElement>(null)
  const hold=useCallback((node:HTMLInputElement)=>{
    field.current=node;node.value=secret.current
    return ()=>{node.value='';field.current=null}
  },[])

  const wipe=(refocus=true)=>{
    const inside=box.current?.contains(document.activeElement)
    turn.current++;secret.current='';shown.current=null
    if(field.current)field.current.value=''
    setReveal(null);setSaid(null)
    if(inside&&refocus)(from.current?.isConnected?from.current as HTMLElement:heading.current)?.focus()
  }
  // Keep raw Host errors out of the page: a failed call and a malformed reply both end as "no usable reply".
  const ask=async(cmd:GatewayCommand):Promise<unknown>=>{try{return await call(cmd)}catch{return undefined}}
  /** Applies a status unless it is older than the one on screen. A request sent after that one arrived always counts. */
  const accept=(n:number,raw:unknown):boolean=>{
    const next=asGatewayStatus(raw),prev=last.current
    if(!next)return false
    if(n<=prev.barrier&&(next.revision<prev.revision||(next.revision===prev.revision&&n<prev.n)))return true
    last.current={n,revision:next.revision,barrier:seq.current}
    setStatus(next);setStale(false);setFault(f=>f?.done?.(next)?null:f)
    const token=shown.current
    if(token&&n>token.n&&(next.phase!=='running'||!next.clients.some(c=>c.clientId===token.clientId)))wipe()
    return true
  }
  const read=async(force=false)=>{
    if(reading.current&&!force)return
    const mine=life.current,n=reading.current=++seq.current
    const raw=await ask({kind:'gatewayStatus'})
    if(reading.current===n)reading.current=0
    if(mine===life.current&&!accept(n,raw)&&n>last.current.barrier)setStale(true)
  }
  /** Both switches stay live while a change is on its way. The last click wins. */
  const flip=async(which:'power'|'metered',on:boolean,accounts?:readonly string[]):Promise<GatewayStatus|undefined>=>{
    const mine=life.current,n=newest.current[which]=++seq.current,power=which==='power'
    if(power&&!on)wipe()
    setWants(w=>({...w,[which]:{n,on}}));setFault(null);setSaid(null)
    const raw=await ask(power?{kind:'setGatewayEnabled',enabled:on}:{kind:'setGatewayMeteredPools',allow:on,...on&&accounts?.length?{accounts}:{}})
    if(mine!==life.current)return
    const next=asGatewayStatus(raw),applied=accept(n,raw)
    if(newest.current[which]===n){
      setWants(w=>({...w,[which]:undefined}))
      // Allowing metered pools is the user's own statement, so a failure never offers a one-click repeat of it.
      if(!applied)setFault(power?{key:on?'failOn':'failOff',retry:()=>void flip('power',on),done:s=>s.enabled===on&&s.phase===(on?'running':'off')}
        :{key:'failMetered',done:s=>s.allowMeteredPools===on})
      else if(!power&&on){
        const waits=(s:GatewayStatus|undefined)=>accounts?.length?accounts.every(id=>s?.meteredPending?.some(a=>a.id===id)):!s?.allowMeteredPools
        if(waits(next))setFault({key:'failAccount',done:s=>!waits(s)})
      }
    }
    void read(true)
    return newest.current[which]===n?next:undefined
  }
  const leftovers=(raw:Row,id:string,target?:string,wire?:string)=>{
    const entry=wire&&id==='zed'?'language_models.'+(wire==='anthropic-messages'?'anthropic':'openai')+'_compatible.smart_flash'
      :id==='openclaw'?'models.providers.smart-flash':undefined
    setLeft({entry,extra:typeof raw.extraLeft==='string'?raw.extraLeft:undefined,env:raw.envLeft===true?tokenVariable(id):undefined,
      kept:raw.configKept===true&&raw.configLeft===false&&str(raw.target)&&raw.target.startsWith('~/')?raw.target:undefined,
      file:raw.configLeft===true?(typeof raw.target==='string'?raw.target:target??gt('settingsFile')):undefined})
  }
  const entryHint=left.entry&&<code style={{display:'block',overflowWrap:'anywhere'}}>{left.entry}</code>
  const manage=async(cmd:Extract<GatewayCommand,{kind:'gatewayConnect'|'gatewayRotateClient'}>,id:string,plan?:GatewayPreview)=>{
    if(minting)return
    from.current=document.activeElement
    wipe();setFault(null);setLeft({});setResult(null)
    const mine=life.current,mark=turn.current
    setMinting(cmd.kind==='gatewayConnect'?'new':cmd.clientId)
    const made=await ask(cmd)
    if(mine!==life.current)return
    setMinting('')
    if(!rec(made)||made.ok!==true||!str(made.clientId)){
      if(rec(made))leftovers(made,id,plan?.target)
      setFault({key:rec(made)&&made.revoked===true?'rotateLost':cmd.kind==='gatewayConnect'?setupError(rec(made)&&made.error):'failRotate'})
    }else if(made.setup!==undefined){
      const start=" export "+tokenVariable(id)+"='"
      if(mark!==turn.current||document.hidden||typeof made.setup!=='string'||!made.setup.startsWith(start)||!/^[-\w]{43}'$/.test(made.setup.slice(start.length)))setFault({key:'unshown'})
      else{
        secret.current=made.setup;shown.current={clientId:made.clientId,n:seq.current}
        setReveal({clientId:made.clientId,name:id,setup:true})
      }
    }else if(cmd.kind==='gatewayRotateClient')setSaid('rotated')
    void read(true)
  }
  const check=async(clientId:string)=>{
    const mine=life.current
    setChecking(clientId);setResult(null)
    const raw=await ask({kind:'gatewayCheck',clientId})
    if(mine!==life.current)return
    setChecking('')
    const code=rec(raw)&&str(raw.error)?raw.error:''
    const key=rec(raw)&&raw.ok===true?'checked':/^(TOKEN|AUTH_FAILED|UNAUTHORIZED)/.test(code)?'tokenCheck':
      /^(CONFIG|BACKUP)/.test(code)?'configCheck':/^(NO_MODELS|MODEL|WIRE|TOOLS|NO_SUBSCRIPTION)/.test(code)?'modelCheck':'networkCheck'
    setResult({id:clientId,key})
  }
  const mint=async(cmd:Mint,harnessId:string)=>{
    if(cmd.kind==='gatewayRotateClient'&&status?.clients.some(c=>c.clientId===cmd.clientId&&c.connection))
      return manage(cmd,harnessId)
    if(minting)return
    from.current=document.activeElement
    wipe();setFault(null)
    const mine=life.current,mark=turn.current,create=cmd.kind==='gatewayCreateClient'
    setMinting(create?'new':cmd.clientId)
    const made=asIssued(await ask(cmd))
    if(mine!==life.current)return
    setMinting('')
    if(!made)setFault({key:create?'failIssue':'failRotate'})
    else if(mark!==turn.current||document.hidden)setFault({key:'unshown'})
    else{
      secret.current=made.token;shown.current={clientId:made.clientId,n:seq.current}
      setReveal({clientId:made.clientId,name:harnessId});setSaid('tokenReady')
    }
    void read(true)
  }
  const revoke=async(clientId:string,trigger:HTMLElement,disconnect=false)=>{
    if(revoking.includes(clientId)||minting===clientId)return
    if(shown.current?.clientId===clientId)wipe()
    const mine=life.current,n=++seq.current
    // A failed save stops the gateway and empties the list, which does not prove that the token is dead.
    const gone=(s:GatewayStatus|undefined)=>s?.phase==='running'&&!s.clients.some(c=>c.clientId===clientId)
    setRevoking(list=>[...list,clientId]);setFault(null);setSaid(null)
    setLeft({});setResult(null)
    const raw=await ask(disconnect?{kind:'gatewayDisconnect',clientId}:{kind:'gatewayRevokeClient',clientId})
    if(mine!==life.current)return
    setRevoking(list=>list.filter(id=>id!==clientId))
    if(rec(raw)&&raw.revoked===true){
      const c=status?.clients.find(c=>c.clientId===clientId)
      if(c)leftovers(raw,c.harnessId,undefined,c.wire)
      setSaid(disconnect?'disconnected':'revoked');heading.current?.focus()
    }else if(accept(n,raw)&&gone(asGatewayStatus(raw))){setSaid('revoked');if(document.activeElement===trigger)heading.current?.focus()}
    else setFault({key:'failRevoke',done:gone})
    void read(true)
  }
  const copyToken=async()=>{
    const mark=turn.current,ok=await copyText(secret.current)
    if(mark!==turn.current)return
    if(ok)wipe();else{field.current?.focus();field.current?.select()}
    setSaid(ok?'tokenCopied':'tokenManual')
  }

  useLayoutEffect(()=>{
    const seen=()=>{if(document.hidden)wipe(false);else void read(true)}
    document.addEventListener('visibilitychange',seen)
    void read(true)
    return ()=>{
      life.current++;reading.current=0;last.current={n:0,revision:-1,barrier:0}
      document.removeEventListener('visibilitychange',seen);wipe(false);setStatus(null);setStale(false);setWants({});setMinting('');setRevoking([]);setFault(null)
    }
  },[call])
  const landing=arrive&&(status!==null||stale)
  useLayoutEffect(()=>{
    if(!landing)return
    card.current?.scrollIntoView?.({block:'start'})
    // The card, not its switch: Enter must not turn anything on.
    card.current?.focus({preventScroll:true})
  },[landing])
  const live=status!==null&&status.phase!=='off'&&status.phase!=='error'
  useEffect(()=>{
    if(status?.phase!=='running'){setTools(undefined);setResult(null);return}
    let active=true
    void ask({kind:'gatewayTools'}).then(r=>{
      if(active&&rec(r)&&Array.isArray(r.installed)&&r.installed.every(id=>str(id))&&typeof r.windows==='boolean'&&str(r.cli,4096))
        setTools({installed:r.installed,windows:r.windows,cli:r.cli})
    })
    return ()=>{active=false}
  },[status?.phase,call])
  // The owner may still recover by itself: a port or lock it waits for, or a change it saves again.
  const polls=live||!!status?.reopens||!!status?.unsaved
  useEffect(()=>{
    if(!polls)return
    const timer=setInterval(()=>{if(!document.hidden)void read()},POLL_MS)
    return ()=>clearInterval(timer)
  },[polls,call])
  useLayoutEffect(()=>{
    const at=document.activeElement
    if(reveal&&(!at||at===document.body||at===from.current))copyButton.current?.focus()
  },[reveal])

  const running=status?.phase==='running',phase=wants.power?(wants.power.on?'starting':'stopping'):status?.phase
  const code=status?.errorCode??(running&&!status.models.length?'NO_ELIGIBLE_MODEL':undefined),empty=code==='NO_ELIGIBLE_MODEL'
  const missing=empty&&status?missingWord(status):undefined
  const open=status!==null&&(status.enabled||status.phase!=='off'||code!==undefined||wants.power?.on===true)
  // Older hosts only report the hint. A working model can coexist with a metered pool.
  const noMetered=running&&!status.allowMeteredPools&&
    (status.hasMeteredPool===undefined?!status.meteredPoolAvailable&&!status.models.length:!status.hasMeteredPool)
  const pending=running?status.meteredPending??[]:[]
  const restoring=running&&!status.allowMeteredPools&&!pending.length&&status.meteredReady===false
  const retryError=async()=>{
    if(!status)return
    if(status.phase==='error'||status.phase==='off'){void flip('power',code!=='DRAIN_TIMEOUT'&&status.unsaved!=='off');return}
    const stopped=await flip('power',false)
    if(stopped&&(stopped.phase==='off'||(stopped.phase==='error'&&stopped.errorCode!=='DRAIN_TIMEOUT')))void flip('power',true)
  }
  const facts:[GatewayText,string|number][]=status&&live?[['address',status.port?'127.0.0.1:'+status.port:'—'],['clients',status.activeClients],
    ['active',status.leases.active],...(status.leases.held?[['held',status.leases.held] as [GatewayText,number]]:[]),...(status.leases.uncertain?[['uncertain',status.leases.uncertain] as [GatewayText,number]]:[])]:[]
  const label=(id:string)=>getHarness(id,lang)?.label??id
  const clientMeta=Object.fromEntries((status?.clients??[]).map(c=>[c.clientId,
    {label:label(c.harnessId),harnessId:c.harnessId,model:c.model,maskedPrefix:c.maskedPrefix,tokenEnv:c.connection?.env,removalOnly:isRetiredGemini(c)}]))
  return <div ref={card} tabIndex={arrive?-1:undefined} className="sfl-settings-card sfl-gateway" role="group" aria-labelledby={uid+'t'} data-sfl="gateway-card">
    <div className="sfl-settings-head">
      <div className="sfl-settings-status"><b id={uid+'t'}>{gt('title')}</b>
        <Tag data-sfl="gateway-phase" tone={!phase?'mute':phase==='running'&&empty?'warn':TONES[phase]}>
          {gt(!phase?(stale?'unknown':'loading'):phase==='running'&&empty?missing?'oneStep':'noModels':phase)}</Tag></div>
      <Switch label={gt('power')} checked={wants.power?.on??(status?.enabled||status?.reopens)??false} disabled={!status} busy={status?.phase==='stopping'} onChange={on=>void flip('power',on)}/>
    </div>
    {stale&&<div className="sfl-gateway-row" data-sfl="gateway-stale"><span className="sfl-warn-text" role="status">{gt('failLoad')}</span>
      <button type="button" className="sfl-btn" onClick={()=>void read(true)}>{gt('retry')}</button></div>}
    {status&&(code||status.phase==='error')&&!wants.power&&<div className="sfl-gateway-row" data-sfl="gateway-error">
      <span className={empty?'sfl-warn-text':'sfl-field-error'} role={empty?'status':'alert'}>{gt(status.unsaved?'unsaved':missing??errorKey(code),{port:status.port??CLI_PORT})}</span>
      {(status.phase==='error'||status.errorCode==='STORE_ERROR')&&<button type="button" className="sfl-btn" onClick={()=>void retryError()}>{gt('retry')}</button>}</div>}
    {fault&&<div className="sfl-gateway-row" data-sfl="gateway-fault"><span className="sfl-field-error" role="alert">{gt(fault.key,{file:gt('settingsFile')})}</span>
      {fault.retry&&<button type="button" className="sfl-btn" onClick={fault.retry}>{gt('retry')}</button>}</div>}
    {status&&!open&&<p className="sfl-note" data-sfl="gateway-about">{gt('about')}</p>}
    {open&&<>
      <p className="sfl-note">{gt('scope')}</p>
      {facts.length>0&&<dl className="sfl-gateway-facts" data-sfl="gateway-status">{facts.map(([key,value])=><div key={key}><dt>{gt(key)}</dt><dd>{value}</dd></div>)}</dl>}
      <div className="sfl-gateway-part" data-sfl="gateway-metered" role="group" aria-labelledby={uid+'m'} aria-describedby={uid+'n'}>
        <b id={uid+'m'}>{gt('meteredTitle')}</b>
        {status.meteredPoolAvailable&&!status.allowMeteredPools&&status.meteredReady!==false&&<p className="sfl-warn-text" data-sfl="gateway-metered-hint">{gt('meteredHint')}</p>}
        {restoring&&<p className="sfl-note">{gt('meteredChecking')}</p>}
        <div className="sfl-gateway-choice"><Switch label={gt('metered')} checked={wants.metered?.on??(status.allowMeteredPools||restoring)} disabled={!running||noMetered} onChange={on=>void flip('metered',on,pending.map(a=>a.id))}/>
          <span aria-hidden="true">{gt('metered')}</span></div>
        {!noMetered&&switches.length>0&&<ul className="sfl-note" data-sfl="gateway-overage-where">{switches.map(s=><li key={s.en}>{s[lang]}</li>)}</ul>}
        {pending.length>0&&!status.allowMeteredPools&&<p data-sfl="gateway-covers">{gt('meteredCovers',{names:pending.map(a=>accountOf(a)).join(isEn()?', ':'、')})}</p>}
        {pending.length>0&&status.allowMeteredPools&&<ul data-sfl="gateway-pending">{pending.map(a=>{const name=accountOf(a);return <li key={a.id}>
          <span className="sfl-warn-text">{gt('accountPending',{name})}</span>
          <button type="button" className="sfl-btn" aria-label={gt('accountAllowName',{name})} disabled={!!wants.metered} onClick={()=>void flip('metered',true,[a.id])}>{gt('accountAllow')}</button></li>})}</ul>}
        <p className="sfl-note" id={uid+'n'} data-sfl={noMetered?'gateway-metered-empty':undefined}>{gt(noMetered?'meteredEmpty':'meteredNote')}</p>
      </div>
      <GatewayPicker models={status.models} port={status.port} running={running} issuing={!!minting} onChange={()=>wipe()}
        tools={tools} connected={status.clients.filter(c=>c.connection||c.removalOnly).map(c=>c.harnessId)}
        preview={scope=>ask({kind:'gatewayPreview',...scope})}
        confirm={(plan,id)=>void manage({kind:'gatewayConnect',ticket:plan.ticket},id,plan)}
        onIssue={(harnessId,model,wire)=>void mint({kind:'gatewayCreateClient',harnessId,model,wire},harnessId)}/>
      {reveal&&<div ref={box} className="sfl-gateway-token" role="group" aria-labelledby={uid+'k'} data-sfl="gateway-token"
        onKeyDown={e=>{if(e.key==='Escape'&&!e.nativeEvent.isComposing){e.preventDefault();e.stopPropagation();wipe()}}}>
        <b id={uid+'k'}>{gt(reveal.setup?'setupLine':'tokenTitle',{name:label(reveal.name)})}</b>
        <input ref={hold} type="text" readOnly className="sfl-mono" aria-label={gt(reveal.setup?'setupLine':'tokenField')} autoComplete="off" spellCheck={false} translate="no"/>
        <div className="sfl-gateway-row"><button ref={copyButton} type="button" className="sfl-btn sfl-btn-primary" onClick={()=>void copyToken()}>{gt(reveal.setup?'copySetup':'copyToken')}</button>
          <button type="button" className="sfl-btn" onClick={()=>wipe()}>{gt('close')}</button></div>
        <p className="sfl-note">{gt(reveal.setup?'setupNote':'tokenNote',{env:TOKEN_ENV})}</p>
      </div>}
      <p className="sfl-note sfl-gateway-live" role="status" data-sfl="gateway-said">{said&&gt(said)}</p>
      {left.kept&&<p role="status" className="sfl-note" data-sfl="gateway-kept">{gt('configKept',{file:left.kept})}{entryHint}</p>}
      {left.extra&&<p role="alert" className="sfl-warn-text">{gt('extraLeft',{file:left.extra})}</p>}
      {left.file&&<p role="alert" className="sfl-warn-text">{gt('configLeft',{file:left.file})}{entryHint}</p>}
      {left.env&&<p role="alert" className="sfl-warn-text">{gt('envLeft',{env:left.env})}</p>}
      {status.clients.map(c=>c.connection&&<div key={c.clientId} data-sfl="gateway-connected" data-sfl-id={c.harnessId} className="sfl-gateway-part sfl-gateway-guide">
        <b>{gt('connected',{name:label(c.harnessId)})}</b>
        {c.connection.changed&&<p role="status" className="sfl-warn-text">{gt('connectionEdited')}</p>}
        {c.connection.updateFailed&&<p role="status" className="sfl-warn-text">{gt('connectionUpdateFailed')}</p>}
        <p>{gt(c.connection.windows?'launchWin':'launchSh')}</p>
        <pre data-sfl="gateway-launch" tabIndex={0} className="sfl-mono">{c.connection.launch}</pre>
        {c.connection.elsewhere&&<p className="sfl-warn-text" data-sfl="gateway-elsewhere">{gt('elsewhere',{names:c.connection.elsewhere.join(isEn()?', ':'、')})}</p>}
        {c.harnessId==='claude-code'&&<p className="sfl-note">{gt('claudeHint')}</p>}
        {c.harnessId==='nanobot'&&<p>{gt('nanobotHint')}</p>}
        {needsTask(c.harnessId)&&<p>{gt('taskHint',{name:label(c.harnessId)})}</p>}
        {c.harnessId==='copilot-byok'&&<p>{gt('copilotHint')}</p>}
        <div className="sfl-gateway-row">
          <button type="button" className="sfl-btn" data-sfl="gateway-copy-launch" onClick={async()=>{
            const ok=await copyText(c.connection!.launch)
            setResult({id:c.clientId,key:ok?'copied':'copyFailed'})
          }}>{gt('copy_launch')}</button>
          <button type="button" className="sfl-btn sfl-btn-primary" data-sfl="gateway-check" disabled={!running||!!checking||revoking.includes(c.clientId)}
            onClick={()=>void check(c.clientId)}>{gt(checking===c.clientId?'wait':'check')}</button>
          <button type="button" className="sfl-btn" data-sfl="gateway-disconnect" disabled={!running||revoking.includes(c.clientId)}
            onClick={e=>void revoke(c.clientId,e.currentTarget,true)}>{gt('disconnect')}</button>
        </div>
        {result?.id===c.clientId&&<p role="status" data-sfl="gateway-result" data-result={result.key}
          className={['checked','copied'].includes(result.key)?'sfl-note':'sfl-field-error'}>{gt(result.key)}</p>}
      </div>)}
      {status.capStore&&<p className="sfl-warn-text" role="status">{status.capStore.unsupported
        ?lang==='zh'
          ?'当前版本无法完整读取 client-caps.v1.json，部分限流可能未生效。原文件已保留。请使用保存它的版本或升级 Smart Flash，然后重启网关。'
          :'Some limits in client-caps.v1.json may not apply. The original file is unchanged. Use the version that saved it or upgrade Smart Flash, then restart the gateway.'
        :lang==='zh'?'部分限流规则无法加载。请检查 client-caps.v1.json 并重启网关。'
          :'Some limits could not be loaded. Check client-caps.v1.json and restart the gateway.'}</p>}
      <GatewayTelemetryPanel cli={tools?.cli} used={usedByTools(status.usage)} snapshot={status.telemetry} lang={lang} port={status.port} clientMeta={clientMeta}
        formatErrorHint={formatGatewayErrorHint} formatRefusal={refusalText} disabled={!running} busyClientId={minting||revoking[0]}
        onRotate={id=>{const c=status.clients.find(x=>x.clientId===id);if(c&&!isRetiredGemini(c))void mint({kind:'gatewayRotateClient',clientId:id},c.harnessId)}}
        onRevoke={id=>{if(heading.current)void revoke(id,heading.current)}}/>
      {status.usage&&<ToolUsagePart rows={status.usage} accountOf={accountOf}/>}
      <div className="sfl-gateway-part" data-sfl="gateway-grants">
        <b ref={heading} tabIndex={-1}>{gt('grants')}</b>
        {status.clients.length?<ul>{status.clients.map(c=>{
          const who=label(c.harnessId)+' '+c.maskedPrefix,rotating=minting===c.clientId,gone=revoking.includes(c.clientId)
          return <li key={c.clientId} data-sfl="gateway-grant" data-sfl-id={c.harnessId}><div><b>{label(c.harnessId)}</b> <span className="sfl-mono">{c.maskedPrefix}</span>
            <div className="sfl-note">{c.model} · {WIRE_NAMES[c.wire]}</div>
            {isRetiredGemini(c)&&<p className="sfl-warn-text" data-sfl="gateway-dropped">{gt('connectionDropped',{name:label(c.harnessId)})}</p>}</div>
            <div className="sfl-gateway-row">
            {c.removalOnly&&<button type="button" className="sfl-btn" data-sfl="gateway-disconnect" disabled={!running||gone}
              onClick={e=>void revoke(c.clientId,e.currentTarget,true)}>{gt('disconnect')}</button>}
            {!isRetiredGemini(c)&&<button type="button" className="sfl-btn" data-sfl="gateway-rotate" title={gt('rotateTip')} aria-label={gt('rotate')+' · '+who} disabled={!running}
              aria-disabled={minting!==''||gone||undefined} aria-busy={rotating||undefined} onClick={()=>{if(!gone)void mint({kind:'gatewayRotateClient',clientId:c.clientId},c.harnessId)}}>{gt('rotate')}</button>}
            <button type="button" className="sfl-btn" data-sfl="gateway-revoke" title={gt('revokeTip')} aria-label={gt('revoke')+' · '+who} disabled={!running}
              aria-disabled={rotating||gone||undefined} aria-busy={gone||undefined} onClick={e=>void revoke(c.clientId,e.currentTarget)}>{gt('revoke')}</button></div></li>
        })}</ul>:<p className="sfl-note">{gt('noGrants')}</p>}
      </div>
    </>}
  </div>
}
