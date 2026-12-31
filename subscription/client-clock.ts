/** One clock for visible plan cards, forms and route previews. Browser timers can pause during sleep.
 * Check the wall clock once a second but notify only on a new minute, a zone change or a wake event. */
const listeners=new Set<()=>void>()
let timer:ReturnType<typeof setTimeout>|undefined
let minute:number,offset:number

function check(force=false){
  clearTimeout(timer)
  if(!listeners.size||document.hidden)return
  const now=Date.now(),nextMinute=Math.floor(now/60_000),nextOffset=new Date(now).getTimezoneOffset()
  const changed=minute!==nextMinute||offset!==nextOffset
  minute=nextMinute
  offset=nextOffset
  timer=setTimeout(check,Math.min(1_000,(minute+1)*60_000-now))
  if(changed||force)for(const notify of listeners)notify()
}
const wake=()=>check(true)

export function watchLocalClock(notify:()=>void):()=>void{
  listeners.add(notify)
  if(listeners.size===1){
    const now=Date.now()
    minute=Math.floor(now/60_000)
    offset=new Date(now).getTimezoneOffset()
    document.addEventListener('visibilitychange',wake)
    window.addEventListener('focus',wake)
    window.addEventListener('pageshow',wake)
    check()
  }
  return ()=>{
    listeners.delete(notify)
    if(listeners.size)return
    clearTimeout(timer)
    document.removeEventListener('visibilitychange',wake)
    window.removeEventListener('focus',wake)
    window.removeEventListener('pageshow',wake)
  }
}
