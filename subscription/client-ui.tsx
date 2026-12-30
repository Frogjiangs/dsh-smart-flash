/** Small presentational pieces shared by the subscription panel and editor (.sfl- styles). */
import {useLayoutEffect,useRef,type JSX,type ReactNode} from 'react'
import {tr,trOpt,useLocale} from './client-i18n.ts'

export type Tone='ok'|'warn'|'bad'|'busy'|'mute'

/** Repeat only text that the user cannot read in full at the current width. */
export function useOverflowTitle<T extends HTMLElement>(text:string){
  const ref=useRef<T>(null)
  useLayoutEffect(()=>{
    const el=ref.current
    if(!el)return
    const measure=()=>{
      if(el.clientWidth&&el.scrollWidth>el.clientWidth)el.title=text
      else el.removeAttribute('title')
    }
    measure()
    const win=el.ownerDocument.defaultView
    const ro=win?.ResizeObserver?new win.ResizeObserver(measure):undefined
    ro?.observe(el)
    return ()=>ro?.disconnect()
  },[text])
  return ref
}

export function Tag({tone='mute',children,title,'data-sfl':marker}:{
  tone?:Tone;children:ReactNode;title?:string|undefined;'data-sfl'?:string
}):JSX.Element {
  useLocale()
  return <span className="sfl-tag" data-tone={tone} data-sfl={marker} title={trOpt(title)}>{typeof children==='string'?tr(children):children}</span>
}

/** Text for screen readers only (route descriptions, live status). */
export function SrOnly({id,children}:{id?:string;children:ReactNode}):JSX.Element {
  useLocale()
  return <span id={id} className="sfl-sr">{typeof children==='string'?tr(children):children}</span>
}

/** `busy` (a setting waiting for the Host) keeps the switch focusable: aria-disabled plus a click guard, so focus
 * and Esc stay put. `disabled` keeps its native meaning; callers that pass no `busy` render exactly as before. */
export function Switch({checked,label,disabled,busy,onChange}:{
  checked:boolean;label:string;disabled?:boolean;busy?:boolean;onChange:(next:boolean)=>void
}):JSX.Element {
  useLocale()
  return <button type="button" role="switch" className="sfl-switch" data-sfl="switch" aria-checked={checked} aria-label={label}
    aria-disabled={busy||undefined} disabled={disabled} onClick={()=>{if(busy)return;onChange(!checked)}}><span/></button>
}

export function BoltIcon():JSX.Element {
  return <svg className="sfl-ico" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M9.2 1.6 3.6 9h3.9l-.8 5.4L12.4 7H8.5l.7-5.4Z" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round"/>
  </svg>
}

export function CloseIcon():JSX.Element {
  return <svg className="sfl-ico" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <path d="M2.5 2.5l7 7m0-7-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/>
  </svg>
}

/** The same refresh line icon as Bridge's header (16px, 1.5 stroke). */
export function RefreshIcon():JSX.Element {
  return <svg className="sfl-ico" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
    <path d="M13.25 8A5.25 5.25 0 1 1 11.7 4.3L13.25 5.85M13.25 2.75v3.1h-3.1" fill="none" stroke="currentColor"
      strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
}

export function ChevronIcon({back=false}:{back?:boolean}):JSX.Element {
  return <svg className="sfl-ico" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <path d={back?'M7.5 2.5 4 6l3.5 3.5':'M4.5 2.5 8 6 4.5 9.5'} fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round"/>
  </svg>
}
