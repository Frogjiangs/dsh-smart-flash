/** Popover placement, sizing, focus restoration, IME/Esc/Tab and outside-click behavior (for `client.tsx` LiveDock). */
import {useEffect,useLayoutEffect,useRef,type KeyboardEvent as ReactKey,type MutableRefObject} from 'react'
import {useLocale} from './client-i18n.ts'
import type {Page} from './client-panel-types.ts'

const PANEL_WIDTH=468,EDITOR_WIDTH=596,HEAD=64
const NARROW=560,GUTTER=12,NARROW_GUTTER=8,GAP=8,ROOM=240,MIN_ROOM=160,SHORT=380,FOOT_SCROLL_ROOM=300,FOOT_SCROLL_VH=360
// A single selector keeps controls and disclosure links in document order.
const FOCUSABLE=':is(a[href],button,input,select,textarea,summary,[tabindex])'

function visibleFocusables(root:HTMLElement):HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el=>{
    const ti=el.getAttribute('tabindex')
    if(el.matches(':disabled')||(ti!==null&&Number(ti)<0)||el.closest('[hidden],[inert]'))return false
    if(el.closest('details:not([open])>:not(summary)'))return false
    return true
  })
}

function inBodyView(el:HTMLElement):boolean {
  const body=el.closest<HTMLElement>('.sfl-body')
  if(!body)return true
  const b=body.getBoundingClientRect(),r=el.getBoundingClientRect()
  if(b.height===0||r.height===0)return true
  return r.top>=b.top-0.5&&r.bottom<=b.bottom+0.5
}

/** The composer row the trigger sits in: its nearest inline-size container. */
export function composerRow(trigger:HTMLElement,win:Window):HTMLElement|null {
  let row=trigger.parentElement
  while(row&&!/inline-size/.test(win.getComputedStyle(row).containerType??''))row=row.parentElement
  return row
}

/** The shortest useful height of this page: the fixed head, the fixed foot when the page has one, the body's padding, and the
 * blocks marked `data-sfl-base` with the gaps between them; undefined while the page marks none. Added up from the blocks
 * alone, never read from the panel, the stretched body or `scrollHeight`, so nothing opened, warned about or once shown can
 * hold room open. */
function baseHeight(panel:HTMLElement,win:Window):number|undefined {
  const body=panel.querySelector<HTMLElement>('.sfl-body')
  if(!body)return undefined
  const px=(el:HTMLElement,...names:string[])=>{
    const style=win.getComputedStyle(el)
    return names.reduce((sum,name)=>sum+(Number.parseFloat(style.getPropertyValue(name))||0),0)
  }
  const tall=(name:string)=>panel.querySelector(`[data-sfl="${name}"]`)?.getBoundingClientRect().height??0
  const flow=body.querySelector<HTMLElement>('.sfl-flow')??body
  let sum=0,last:HTMLElement|undefined
  for(const el of body.querySelectorAll<HTMLElement>('[data-sfl-base]')){
    const {height}=el.getBoundingClientRect()
    if(height===0||el.parentElement?.closest('[data-sfl-base]'))continue
    if(last)sum+=px(el.parentElement===last.parentElement?el.parentElement!:flow,'row-gap')
    sum+=height+px(el,'margin-top','margin-bottom')
    last=el
  }
  return last&&Math.ceil((tall('header')||HEAD)+tall('panel-foot')
    +px(panel,'border-top-width','border-bottom-width')+px(body,'padding-top','padding-bottom')+sum)
}

/** Popover placement and size, focus restoration, IME/Esc/Tab and outside click.
 *
 * The size follows the window, the composer row and `structure` (which lines and accounts the page lists) and nothing
 * else: readings, notices, folds and saves scroll inside it. It is the page's own height or the room there is, whichever is
 * less; no other cap, or a tall window would leave accounts hidden above empty screen. Every pass writes fresh values, so it
 * can shrink as well as grow. Without a `structure` (first read, nothing set up, an error, another version) the page keeps
 * its own height.
 *
 * Returns the key handler for the panel element. It has to be a React one: a native listener on the panel runs before
 * every React handler inside it, so Esc in a field would leave the page before the field could take its edit back. */
export function usePopoverBehavior({open,trigger,panel,page,structure,composing,setPage,close}:{
  open:boolean;trigger:HTMLButtonElement|null;panel:HTMLDivElement|null;page:Page;structure:string|undefined
  composing:MutableRefObject<boolean>;setPage:(p:Page)=>void;close:(restoreFocus:boolean)=>void
}):(e:ReactKey<HTMLDivElement>)=>void {
  const locale=useLocale()
  /** How far left of its row's right edge the trigger ended when the popover opened. */
  const inset=useRef<number|undefined>(undefined)
  useLayoutEffect(()=>{
    if(!open||!trigger||!panel){inset.current=undefined;return}
    const doc=trigger.ownerDocument,win=doc.defaultView
    if(!win)return
    const editing=page==='endpoints',row=composerRow(trigger,win),style=panel.style
    const put=(name:string,value:string)=>{if(style.getPropertyValue(name)!==value)style.setProperty(name,value)}
    const mark=(name:string,on:boolean)=>{if(panel.dataset[name]!==String(on))panel.dataset[name]=String(on)}
    let measuredFor='',base:number|undefined
    const place=()=>{
      const layoutW=doc.documentElement.clientWidth||win.innerWidth,layoutH=doc.documentElement.clientHeight||win.innerHeight
      const vv=win.visualViewport,vx=vv?.offsetLeft??0,vy=vv?.offsetTop??0,vw=vv?.width??layoutW,vh=vv?.height??layoutH
      const chip=trigger.getBoundingClientRect(),dock=trigger.parentElement?.getBoundingClientRect()
      const anchorTop=dock&&dock.height>0&&dock.height<80?Math.min(chip.top,dock.top):chip.top
      // The chip's words change with every read, and its width with them. Only a moving row moves the popover.
      const rowRight=row?.getBoundingClientRect().right||layoutW
      const anchorRight=rowRight-(inset.current??=rowRight-chip.right)
      const narrow=vw<NARROW,gutter=narrow?NARROW_GUTTER:GUTTER
      const width=Math.min(Math.max(0,vw-2*gutter),narrow?Infinity:editing?EDITOR_WIDTH:PANEL_WIDTH)
      const left=Math.max(vx+gutter,Math.min(anchorRight-width,vx+vw-gutter-width))
      const topSafe=vy+(doc.location.protocol==='dsh-app:'?52:GUTTER),bottomSafe=vy+vh-gutter
      const aboveEdge=Math.min(anchorTop-GAP,bottomSafe),belowEdge=Math.max(chip.bottom+GAP,topSafe)
      const up=aboveEdge-topSafe,down=bottomSafe-belowEdge
      const above=up>=ROOM||(up>=MIN_ROOM&&up>=down),below=!above&&down>=MIN_ROOM
      const room=Math.max(0,Math.floor(above?up:below?down:bottomSafe-topSafe)),short=room<SHORT
      const footScroll=room<=FOOT_SCROLL_ROOM||vh<=FOOT_SCROLL_VH
      put('left',left+'px');put('width',width+'px')
      put('top',above?'auto':(below?belowEdge:topSafe)+'px');put('bottom',above?(layoutH-aboveEdge)+'px':'auto')
      put('--room',room+'px');put('max-height',room+'px')
      mark('sflNarrow',narrow);mark('sflShort',short);mark('sflCompact',width<EDITOR_WIDTH);mark('sflFootScroll',footScroll)
      const key=[width,narrow,short,footScroll].join()
      if(key!==measuredFor){measuredFor=key;base=structure===undefined?undefined:baseHeight(panel,win)}
      if(base===undefined)style.removeProperty('--canvas')
      else put('--canvas',Math.min(room,base)+'px')
    }
    let frame:number|undefined
    const schedule=()=>{frame??=win.requestAnimationFrame(()=>{frame=undefined;place()})}
    const remeasure=()=>{measuredFor='';schedule()}
    const onScroll=(e:Event)=>{if(!e.composedPath().includes(panel))schedule()}
    // Rows the user filtered away take no room; clearing the filter gives it back.
    const onFilter=(e:Event)=>{if((e.target as Element).matches('[data-sfl="account-filter"]'))remeasure()}
    place()
    win.addEventListener('resize',schedule)
    win.addEventListener('scroll',onScroll,{capture:true,passive:true})
    win.visualViewport?.addEventListener('resize',schedule);win.visualViewport?.addEventListener('scroll',schedule)
    doc.fonts?.addEventListener?.('loadingdone',remeasure)
    panel.addEventListener('input',onFilter,true);panel.addEventListener('keydown',onFilter,true)
    // Never the panel itself: its height is what `place` writes.
    const observer=win.ResizeObserver?new win.ResizeObserver(schedule):undefined
    observer?.observe(trigger);if(row)observer?.observe(row)
    return ()=>{
      if(frame!==undefined)win.cancelAnimationFrame(frame)
      win.removeEventListener('resize',schedule);win.removeEventListener('scroll',onScroll,true)
      win.visualViewport?.removeEventListener('resize',schedule);win.visualViewport?.removeEventListener('scroll',schedule)
      doc.fonts?.removeEventListener?.('loadingdone',remeasure)
      panel.removeEventListener('input',onFilter,true);panel.removeEventListener('keydown',onFilter,true)
      observer?.disconnect()
    }
  },[open,trigger,panel,page,structure,locale])

  const focused=useRef<string>(''),editorFromHome=useRef(false)
  useLayoutEffect(()=>{
    const key=open&&panel?page:''
    if(key&&focused.current!==key&&panel){
      const back=focused.current==='endpoints'
      let target:HTMLElement|null=null
      if(page==='endpoints'){editorFromHome.current=focused.current==='main';target=panel.querySelector<HTMLElement>('button[data-sfl="back"]')}
      else if(back&&editorFromHome.current){target=panel.querySelector<HTMLElement>('button[data-sfl="endpoints"]')}
      else{
        target=panel.querySelector<HTMLElement>('button[data-sfl-route][aria-pressed="true"]')??panel.querySelector<HTMLElement>('button[data-sfl-route]')
        if(back&&target&&!inBodyView(target))target=panel.querySelector<HTMLElement>('[data-sfl="header"] button:not([aria-disabled="true"])')
      }
      ;(target??panel).focus({preventScroll:true})
    }
    focused.current=key
  },[open,panel,page])

  useEffect(()=>{
    if(!open||!panel)return
    const onCompStart=()=>{composing.current=true},onCompEnd=()=>{composing.current=false}
    panel.addEventListener('compositionstart',onCompStart,true);panel.addEventListener('compositionend',onCompEnd,true)
    return ()=>{
      composing.current=false
      panel.removeEventListener('compositionstart',onCompStart,true);panel.removeEventListener('compositionend',onCompEnd,true)
    }
  },[open,panel,composing])

  const onKeyDown=(e:ReactKey<HTMLDivElement>)=>{
    // The account form is drawn in <body> but reaches here through React's tree; its keys are its own.
    if(!panel?.contains(e.target as Node))return
    const esc=e.key==='Escape'
    // Taken by a field or a question first, or by the input method: nothing left to do, and DSH must not hear the Esc.
    if(e.defaultPrevented||composing.current||e.nativeEvent.isComposing||e.keyCode===229){if(esc)e.stopPropagation();return}
    const active=panel.ownerDocument.activeElement
    if(esc){
      e.preventDefault();e.stopPropagation()
      const openDetails=active&&panel.contains(active)?active.closest('details[open]'):null
      if(openDetails&&panel.contains(openDetails)){openDetails.removeAttribute('open');openDetails.querySelector<HTMLElement>('summary')?.focus({preventScroll:true})}
      else if(page==='endpoints')setPage('main')
      else close(true)
    }else if(e.key==='Enter'&&e.target instanceof HTMLInputElement)e.preventDefault()
    else if(e.key==='Tab'){
      const items=visibleFocusables(panel)
      if(items.length===0)return
      const idx=active instanceof HTMLElement?items.indexOf(active):-1
      if(e.shiftKey){if(idx<=0){e.preventDefault();items[items.length-1]?.focus()}}
      else if(idx===items.length-1){e.preventDefault();items[0]?.focus()}
    }
  }

  useEffect(()=>{
    if(!open||!panel)return
    const doc=panel.ownerDocument
    const lost=()=>{const a=doc.activeElement;return a===null||a===doc.body||a===doc.documentElement}
    const onFocusOut=(e:FocusEvent)=>{if(e.relatedTarget===null)queueMicrotask(()=>{if(panel.isConnected&&lost())panel.focus({preventScroll:true})})}
    const onDocKey=(e:KeyboardEvent)=>{
      if(e.key!=='Escape'||!lost()||composing.current||e.isComposing||e.keyCode===229)return
      e.preventDefault();e.stopPropagation()
      if(page==='endpoints'){setPage('main');panel.focus({preventScroll:true});return}
      close(true)
    }
    panel.addEventListener('focusout',onFocusOut);doc.addEventListener('keydown',onDocKey,true)
    return ()=>{panel.removeEventListener('focusout',onFocusOut);doc.removeEventListener('keydown',onDocKey,true)}
  },[open,panel,page,close,setPage,composing])

  useEffect(()=>{
    if(!open||!trigger||!panel)return
    const doc=trigger.ownerDocument
    const onDown=(e:Event)=>{
      const path=typeof e.composedPath==='function'?e.composedPath():[],target=e.target
      const insidePanel=path.includes(panel)||(target instanceof Node&&panel.contains(target))
      const insideTrigger=path.includes(trigger)||(target instanceof Node&&trigger.contains(target))
      const insideForm=target instanceof Element&&target.closest('.sfl-acc-scrim')!==null
      if(!insidePanel&&!insideTrigger&&!insideForm)close(false)
    }
    doc.addEventListener('pointerdown',onDown,true)
    return ()=>doc.removeEventListener('pointerdown',onDown,true)
  },[open,trigger,panel,close])

  return onKeyDown
}
