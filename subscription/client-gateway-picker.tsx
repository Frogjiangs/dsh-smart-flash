/** Client picker and setup guide for the local gateway card. It sees public models and the port, never a token. */
import {useId,useRef,useState,type JSX,type ReactNode} from 'react'
import {gt,type GatewayText} from './client-gateway-i18n.ts'
import {useLocale,type UiLocale} from './client-i18n.ts'
import {Tag} from './client-ui.tsx'
import type {GatewayModelSummary,GatewayWire,GatewayPreview,GatewaySelection} from './gateway-contract.ts'
import {powerShellLaunch} from './harness/templates/launchers.mjs'
import {
  getHarness,listHarnesses,renderHarnessPlan,takesContextWindow,takesOutputLimit,type HandoffId,type HarnessPlan,type HarnessRow,type HarnessShell,type HarnessWire,
} from './harness/templates/index.mjs'

export const TOKEN_ENV='SMART_FLASH_TOKEN'
/** CLI defaults (scripts/cli/usage.mjs). The setup command spells out only what differs from them. */
export const CLI_PORT=18432,CLI_MODEL='deepseek-v4.1-flash-1214',CLI_CONTEXT_WINDOW=128_000
const QUICK:readonly string[]=['hermes','pi','claude-code','codex-cli','gemini-cli','opencode']
const WIRES:Readonly<Record<HarnessWire,GatewayWire>>={
  chat:'openai-chat',responses:'openai-responses',messages:'anthropic-messages',gemini:'gemini-generate',
}
export const WIRE_NAMES:Readonly<Record<GatewayWire,string>>={
  'openai-chat':'OpenAI Chat','openai-responses':'OpenAI Responses','anthropic-messages':'Anthropic Messages','gemini-generate':'Google Gemini',
}
type Part={key:'write'|'snippet'|'launch'|'steps';text:string}

/** False when the browser refuses or has no clipboard. The caller then offers manual selection. */
export async function copyText(text:string):Promise<boolean> {
  try{await navigator.clipboard.writeText(text);return true}catch{return false}
}

/** Protocols both sides speak. A Gemini route has the model in its path, so an ID with a slash cannot use it. */
export function wiresFor(row:HarnessRow,model:GatewayModelSummary):HarnessWire[] {
  return row.wires.filter(w=>model.wires.includes(WIRES[w])&&!(w==='gemini'&&model.id.includes('/')))
}

/** An exact name, ID or alias comes first, because Enter picks the first match. Retired clients come last. */
export function searchHarnesses(rows:readonly HarnessRow[],query:string,lang:UiLocale):readonly HarnessRow[] {
  const q=query.trim().toLowerCase()
  if(!q)return rows
  const named=getHarness(q,lang)?.id
  const hits=rows.filter(r=>r.id!==named&&[r.label,r.id,...r.aliases].some(s=>s.toLowerCase().includes(q)))
  return [...rows.filter(r=>r.id===named),...hits.filter(r=>!r.retired),...hits.filter(r=>r.retired)]
}

type Choice={lang:UiLocale;port?:number|undefined;model?:GatewayModelSummary|undefined;wire?:HarnessWire|undefined;shell?:HarnessShell|undefined}

function planFor(row:HarnessRow,{lang,port,model,wire,shell}:Choice):HarnessPlan|undefined {
  try{
    if(row.transport!=='http')return renderHarnessPlan(row.id as HandoffId,{lang})
    if(port===undefined||!model||!wire)return
    return renderHarnessPlan(row.id,{lang,port,model:model.id,wire,tokenEnv:TOKEN_ENV,
      ...(shell&&{shell}),...(model.contextWindow&&{contextWindow:model.contextWindow}),...(model.maxOutputTokens&&{maxOutputTokens:model.maxOutputTokens}),...(model.images&&{images:true})})
  }catch{return}
}

/** `smart-flash init … --write`, only for clients the CLI can edit safely. */
export function writeCommand(row:HarnessRow,{port,model,wire,shell}:Omit<Choice,'lang'>):string|undefined {
  if(!row.patch||!row.writeFormats.length||port===undefined||!model||!wire)return
  const context=takesContextWindow(row.id)?model.contextWindow:undefined
  const output=takesOutputLimit(row.id,wire)?model.maxOutputTokens:undefined
  return ['init',row.id,'--write',
    ...(port===CLI_PORT?[]:['--port '+port]),...(model.id===CLI_MODEL?[]:['--model '+model.id]),
    ...(wire===row.defaultWire?[]:['--wire '+wire]),...(context?['--context-window '+context]:[]),
    ...(output?['--max-output-tokens '+output]:[]),...(model.images?['--images']:[]),...(shell==='pwsh'?['--shell pwsh']:[])].join(' ')
}

function Field({label,children}:{label:string;children:(id:string)=>ReactNode}):JSX.Element {
  const id=useId()
  return <div className="sfl-gateway-field"><label htmlFor={id}>{label}</label>{children(id)}</div>
}

export interface ToolInfo {installed:readonly string[];windows:boolean;cli:string}

export function setupError(code:unknown):GatewayText {
  switch(code){
    case 'CONFIG_CONFLICT':return 'conflict'
    case 'CONFIG_INVALID':case 'CONFIG_UNSAFE':return 'unsafe'
    case 'BACKUP_EXISTS':return 'backup'
    case 'CONFIG_CHANGED':return 'changed'
    case 'ENV_CONFLICT':return 'envConflict'
    case 'ENV_FAILED':return 'envFailed'
    case 'CONNECTED':return 'connectedAlready'
    case 'REVOKE_FAILED':return 'failRevoke'
    default:return 'setupFailed'
  }
}

function ToolChoice({rows,row,installed,choose}:{
  rows:readonly HarnessRow[];row:HarnessRow;installed:readonly string[];choose:(id:string)=>void
}){
  const lang=useLocale(),uid=useId(),[query,setQuery]=useState(''),[open,setOpen]=useState(false),[index,setIndex]=useState(0)
  // A retired client is listed only for someone who searches for it or still has it.
  const hits=searchHarnesses(query.trim()?rows:rows.filter(r=>!r.retired||installed.includes(r.id)),query,lang),option=(n:number)=>uid+'-'+n
  const close=()=>{setQuery('');setOpen(false);setIndex(0)}
  const select=(id:string)=>{choose(id);close()}
  return <div className="sfl-gateway-field" onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget))close()}}>
    <label htmlFor={uid}>{gt('setup')}</label>
    <input id={uid} role="combobox" aria-expanded={open} aria-controls={uid+'list'} aria-autocomplete="list"
      aria-activedescendant={open&&hits[index]?option(index):undefined} autoComplete="off" spellCheck={false}
      data-sfl="gateway-search" value={open?query:row.label} placeholder={gt('searchHint')}
      onClick={()=>setOpen(true)} onFocus={()=>setOpen(true)} onChange={e=>{setOpen(true);setQuery(e.target.value);setIndex(0)}}
      onKeyDown={e=>{
        if(e.nativeEvent.isComposing)return
        if(e.key==='Escape'&&open){e.preventDefault();e.stopPropagation();close()}
        if(e.key==='Enter'&&open){e.preventDefault();if(hits[index])select(hits[index].id)}
        if(e.key==='ArrowDown'||e.key==='ArrowUp'){
          e.preventDefault();setOpen(true)
          const next=open?Math.max(0,Math.min(hits.length-1,index+(e.key==='ArrowDown'?1:-1))):0
          setIndex(next);document.getElementById(option(next))?.scrollIntoView?.({block:'nearest'})
        }
      }}/>
    {open&&<div className="sfl-gateway-options" role="listbox" id={uid+'list'} data-sfl="gateway-client" aria-label={gt('client')}>
      {hits.map((item,n)=><div key={item.id} role="option" id={option(n)} data-sfl-id={item.id} aria-selected={n===index}
        onMouseDown={e=>e.preventDefault()} onClick={()=>select(item.id)}>
        {item.label}{installed.includes(item.id)&&<Tag tone="ok">{gt('installed')}</Tag>}{item.retired&&<Tag>{gt('retired')}</Tag>}
      </div>)}
    </div>}
    <p className="sfl-note sfl-gateway-live" role="status" data-sfl="gateway-found">{open&&query.trim()&&(hits.length?gt('found',{n:hits.length}):gt('none'))}</p>
  </div>
}

export function GatewayPicker({models,port,running,issuing,onChange,onIssue,tools,preview,confirm,connected}:{
  tools?:ToolInfo;preview?:(selection:GatewaySelection)=>Promise<unknown>;confirm?:(plan:GatewayPreview,id:string)=>void
  connected?:readonly string[]
  models:readonly GatewayModelSummary[];port:number|undefined;running:boolean;issuing:boolean
  /** The selection changed, so a token on screen no longer belongs to it. */
  onChange:()=>void
  onIssue:(harnessId:string,model:string,wire:GatewayWire)=>void
}):JSX.Element {
  const lang=useLocale()
  const [id,setId]=useState(''),[review,setReview]=useState<GatewayPreview|null>(null),request=useRef(0)
  const [problem,setProblem]=useState<{key:GatewayText;target?:string}|null>(null),[waiting,setWaiting]=useState(false)
  const [modelId,setModelId]=useState(''),[wirePick,setWirePick]=useState('')
  const [shellPick,setShellPick]=useState('')
  const [copied,setCopied]=useState<{text:string;ok:boolean}|null>(null),[open,setOpen]=useState(false)

  const installed=tools?.installed??[]
  const rank=(r:HarnessRow)=>(installed.includes(r.id)?0:100)+(QUICK.includes(r.id)?QUICK.indexOf(r.id):10)
  const rows=[...listHarnesses({lang})].sort((a,b)=>rank(a)-rank(b))
  const row=getHarness(id,lang)??rows[0]!,http=row.transport==='http'
  const supported=http&&(row.patch||row.shells.length>0)
  const [previous,setPrevious]=useState('')
  // Every choice is checked against the current lists, so a model or protocol that went away cannot linger.
  const fit=models.filter(m=>wiresFor(row,m).length>0),model=fit.find(m=>m.id===modelId)??fit[0]
  const wires=model?wiresFor(row,model):[],wire=wires.find(w=>w===wirePick)??wires[0]
  const system=(tools?.windows??/Windows/i.test(navigator.userAgent))?'pwsh':'sh'
  const shell=row.shells.find(s=>s===(shellPick||system))??row.shells[0]
  const plan=planFor(row,{lang,port,model,wire,shell}),command=plan?.patch&&writeCommand(row,{port,model,wire,shell})
  const parts:Part[]=[]
  if(command&&tools?.cli)parts.push({key:'write',text:tools.cli+' '+command})
  if(plan){
    const {snippet,launch}=plan.guide,windows=(shell??system)==='pwsh'
    const executable=windows&&(snippet.includes('pwsh -NoProfile')||row.id==='letta-code')
    parts.push({key:http?'snippet':'steps',text:executable?powerShellLaunch(snippet):snippet})
    if(launch)parts.push({key:'launch',text:windows?powerShellLaunch(launch):launch})
  }
  // The rendered guide knows the status of the selected protocol. The row knows only its default one.
  const quality:string=row.realClientTested?'verified':plan?.guide.status??row.status,note=copied&&parts.some(p=>p.text===copied.text)?copied:null

  const signature=[row.id,model?.id,wire,port,running].join('|')
  const reset=()=>{request.current++;setReview(null);setProblem(null);setWaiting(false)}
  if(signature!==previous){setPrevious(signature);reset()}
  const change=()=>{reset();onChange();setCopied(null)}
  const choose=(next:string)=>{change();setId(next);setWirePick('')}
  const start=async()=>{
    if(!preview||!model||!wire)return
    change();const n=request.current;setWaiting(true)
    const raw=await preview({harnessId:row.id,model:model.id,wire:WIRES[wire]}) as Partial<GatewayPreview>&{ok?:boolean;error?:unknown}|undefined
    if(n!==request.current)return
    setWaiting(false)
    if(raw?.ok===true&&typeof raw.ticket==='string'&&typeof raw.env==='string'&&typeof raw.windows==='boolean'
      &&['created','updated','unchanged','launch'].includes(raw.action??'')&&(raw.action==='launch'||typeof raw.target==='string')
      &&(raw.paths===undefined||(Array.isArray(raw.paths)&&raw.paths.every(p=>typeof p==='string'&&p.length>0&&p.length<=256)))
      &&(raw.settingsTarget===undefined||(typeof raw.settingsTarget==='string'&&raw.settingsTarget.length>0&&raw.settingsTarget.length<=256)))
      setReview(raw as GatewayPreview)
    else setProblem({key:setupError(raw?.error),target:typeof raw?.target==='string'?raw.target:undefined})
  }
  const copy=async(text:string)=>{
    const ok=await copyText(text)
    setCopied({text,ok})
    if(!ok)setOpen(true)
  }
  return <div className="sfl-gateway-part" data-sfl="gateway-picker">
    <ToolChoice rows={rows} row={row} installed={installed} choose={choose}/>
    <div className="sfl-gateway-row" data-sfl="gateway-facts">
      {installed.includes(row.id)&&<Tag tone="ok">{gt('installed')}</Tag>}{row.retired&&<Tag>{gt('retired')}</Tag>}<Tag>{gt(`cat_${row.category}`)}</Tag><Tag>{gt(`via_${row.transport}`)}</Tag>
      <Tag tone={quality==='verified'?'ok':quality==='fixture'?'busy':'mute'}>{gt(quality==='verified'?'q_verified':quality==='fixture'?'q_fixture':'q_guide')}</Tag>
    </div>
    {!http?<p className="sfl-note">{gt('handoff')}</p>:!plan&&<p className="sfl-note" data-sfl="gateway-no-plan">{gt(running&&models.length>0&&!model?'noWire':'noModel')}</p>}
    {problem&&<p role="alert" data-sfl="gateway-conflict" className="sfl-field-error">{gt(problem.key,{file:problem.target??gt('settingsFile')})}</p>}
    {review&&<div className="sfl-gateway-token" role="group" data-sfl="gateway-preview">
      <b>{gt('review',{name:row.label})}</b>
      <p>{gt(review.action==='launch'?'noFile':review.action,{file:review.target??''})}</p>
      {review.paths&&review.paths.length>0&&review.action!=='unchanged'&&review.action!=='launch'&&<p data-sfl="gateway-preview-paths">{gt('previewPaths',{paths:review.paths.join(', ')})}</p>}
      {review.settingsTarget&&<p data-sfl="gateway-preview-settings">{gt('previewSettings',{file:review.settingsTarget})}</p>}
      {review.extra&&<p>{gt(row.id==='codex-cli'?'profile':'wrapper',{file:review.extra})}</p>}
      <p>{gt('localToken')}</p><p>{gt(review.windows?'windows':'posix',{env:review.env})}</p>
      <div className="sfl-gateway-row">
        <button type="button" className="sfl-btn sfl-btn-primary" data-sfl="gateway-confirm" disabled={issuing||!running}
          onClick={()=>{confirm?.(review,row.id);reset()}}>{gt('confirm')}</button>
        <button type="button" className="sfl-btn" data-sfl="gateway-cancel" onClick={reset}>{gt('cancel')}</button>
      </div>
    </div>}
    {!review&&<div className="sfl-gateway-row">
      {supported&&preview&&!connected?.includes(row.id)&&<button type="button" className="sfl-btn sfl-btn-primary" data-sfl="gateway-connect"
        disabled={waiting||issuing||!running||!plan} onClick={()=>void start()}>{gt(issuing?'connecting':waiting?'wait':'connect',{name:row.label})}</button>}
      {http&&<button type="button" className="sfl-btn" data-sfl="gateway-issue" disabled={!running||!plan} aria-disabled={issuing||undefined}
        aria-busy={issuing||undefined} onClick={()=>{if(!issuing&&model&&wire)onIssue(row.id,model.id,WIRES[wire])}}>{gt(issuing?'issuing':'issue')}</button>}
    </div>}
    {plan&&<details className="sfl-gateway-guide" data-sfl="gateway-guide" open={open} onToggle={e=>setOpen(e.currentTarget.open)}>
      <summary>{gt('guide')}</summary>
      <div className="sfl-gateway-grid">
        {http&&model&&wire&&<>
          <Field label={gt('model')}>{fid=><select id={fid} data-sfl="gateway-model" value={model.id} onChange={e=>{change();setModelId(e.target.value)}}>
            {fit.map(m=><option key={m.id} value={m.id}>{m.id}</option>)}</select>}</Field>
          <Field label={gt('wire')}>{fid=><select id={fid} data-sfl="gateway-wire" value={wire} onChange={e=>{change();setWirePick(e.target.value)}}>
            {wires.map(w=><option key={w} value={w}>{WIRE_NAMES[WIRES[w]]}</option>)}</select>}</Field>
        </>}
      </div>
      {plan&&shell&&<Field label={gt('shell')}>{fid=><select id={fid} data-sfl="gateway-shell" value={shell} onChange={e=>setShellPick(e.target.value)}>
        {row.shells.map(s=><option key={s} value={s}>{s==='pwsh'?'PowerShell':'sh / bash / zsh'}</option>)}</select>}</Field>}
      <div className="sfl-gateway-row">
      {parts.map(p=><button key={p.key} type="button" className="sfl-btn" data-sfl="gateway-copy" data-sfl-part={p.key} onClick={()=>void copy(p.text)}>{gt(`copy_${p.key}`)}</button>)}
      </div>
      <p className="sfl-note sfl-gateway-live" role="status" data-sfl="gateway-copied">{note&&gt(note.ok?'copied':'copyFailed')}</p>
      {command&&tools?.cli&&<p className="sfl-note">{gt('writeNote')}{(row.id==='pi'||row.id==='oh-my-pi')&&' '+gt('sharedPi')}</p>}
      <ol>{plan.guide.steps.map(step=><li key={step}>{step}</li>)}</ol>
      <p className="sfl-warn-text">{plan.guide.securityNote}</p>
      {parts.map(p=><div key={p.key}><b>{gt(p.key)}</b><pre className="sfl-mono" tabIndex={0} role="region" aria-label={gt(p.key)}>{p.text}</pre></div>)}
    </details>}
  </div>
}
