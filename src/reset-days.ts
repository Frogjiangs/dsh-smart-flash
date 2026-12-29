import { asObject, follower, layOver, readState, updateState, type FileRetryOptions } from '../subscription/files.ts'
import { LIMIT_GUARD, isValidMonthlyResetDay, type EndpointPlan } from './endpoints.ts'

type Days=ReadonlyMap<string,number>
const GROUP_ID=/^[a-zA-Z0-9._-]{1,64}$/
function parseDays(raw:unknown):Map<string,number> {
  const out=new Map<string,number>()
  for(const [id,day] of Object.entries(asObject(asObject(raw)?.groups)??{})){
    if(out.size>=LIMIT_GUARD)break
    if(GROUP_ID.test(id)&&isValidMonthlyResetDay(day))out.set(id,day)
  }
  return out
}
const daysOf=(plan:EndpointPlan):Days=>
  new Map(plan.groups.flatMap(g=>g.monthlyResetDay!==undefined?[[g.id,g.monthlyResetDay] as const]:[]))
const same=(a:Days,b:Days)=>a.size===b.size&&[...a].every(([id,day])=>b.get(id)===day)

/** 0.2.27: each group's monthlyResetDay, by group id, in `<db>.monthly-resets.json` (version 1, files.ts). Every DSH on
 * this folder writes that file, and it has no revision: a change is laid over what the file holds by then. */
export class ResetDays {
  private readonly file:string|undefined
  private readonly changed:()=>Record<string,unknown>|undefined
  /** In force in this process. */
  private days:Days
  /** The file as last read or written. Where `days` differs, a change still waits for the disk. */
  private kept:Days
  constructor(db:string|undefined){
    this.file=db===undefined||db.startsWith('file:')?undefined
      :/\.sqlite$/i.test(db)?db.replace(/\.sqlite$/i,'.monthly-resets.json'):`${db}.monthly-resets.json`
    this.changed=follower(this.file)
    this.days=this.kept=parseDays(readState(this.file).ours)
  }
  /** Take over what another DSH changed. A file that is missing, damaged or busy changes nothing. */
  follow():void {
    const now=this.changed()
    if(!asObject(now?.groups))return
    const disk=parseDays(now)
    this.days=layOver(this.kept,disk,this.days)
    this.kept=disk
  }
  /** A day already on the group (a row an earlier 0.2.27 build wrote into SQLite) stays; the next save moves it out. */
  on(plan:EndpointPlan):EndpointPlan {
    if(!this.days.size)return plan
    return {...plan,groups:plan.groups.map(g=>g.monthlyResetDay===undefined&&this.days.has(g.id)?{...g,monthlyResetDay:this.days.get(g.id)!}:g)}
  }
  /** What `plan` changed since `from`, on top of `current`, is in force and written out. Never throws: a file that will
   * not take it only loses it at the next restart (the 30-day fallback then applies; a reset day only orders subscription lines). */
  save(plan:EndpointPlan,from:EndpointPlan,current:EndpointPlan,locked:(write:()=>boolean)=>boolean,opts?:FileRetryOptions):void {
    const days=this.days=layOver(daysOf(from),daysOf(plan),daysOf(current)),kept=this.kept
    const file=this.file
    if(!file||same(days,kept))return
    let written=days
    if(!locked(()=>updateState(file,now=>{
      written=asObject(now?.groups)?layOver(kept,parseDays(now),days):days
      return {version:1,groups:Object.fromEntries(written)}
    },2,opts)))return
    this.days=this.kept=written
  }
}
