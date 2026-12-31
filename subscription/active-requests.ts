import type {LiveCapacityHint} from './contracts.ts'
import type {LinesState} from './lines-state.ts'
import {bindingId} from './account-references.ts'

/** The plan can change before a request ends. Count it once on the account it used.
 * A removed account with no current alias is still working, but supplies no new capacity.
 * Only route and group IDs may cross the UI boundary. */
export function activeAfterEdits(state:LinesState,owner:(group:string)=>string):Pick<LiveCapacityHint,'inProgress'> {
  if(!state.seats.size)return {}
  const attached=(id:string)=>{
    const line=state.lines.get(id)
    if(!line||!state.on(line.ep))return
    return {slots:line.slots,group:owner(line.ep.group),route:line.ep.route,
      key:bindingId(line.ep.route,state.replay.seen.get(id)?.ref)}
  }
  let byKey:Map<string,string>|undefined
  const surviving=(key?:string)=>{
    if(!key)return
    if(!byKey){
      byKey=new Map()
      for(const id of state.lines.keys()){
        const row=attached(id)
        if(row?.key)byKey.set(row.key,row.group)
      }
    }
    return byKey.get(key)
  }
  let moved=false
  const rows:{route:string;group?:string;count:number}[]=[]
  for(const seat of state.seats){
    const {endpointId,route,binding}=seat,row=attached(endpointId)
    const current=row&&row.slots===seat.slots&&row.route===route&&(!binding||row.key===binding)
    if(!current)moved=true
    const group=current?row.group:surviving(binding)
    const match=rows.find(r=>r.route===route&&r.group===group)
    if(match)match.count++
    else rows.push({route,...group?{group}:{},count:1})
  }
  return moved?{inProgress:rows}:{}
}
