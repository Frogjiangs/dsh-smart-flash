/** 旧题摆场面用（不是考题本身）：把一份方案里的一行拨成开或关，别的原样；没有这一行就是 null。
 * 从前页面上的开关发的就是这样一整份。现在页面只发改了的那一格，服务那边「整份一起存」还留着（桥接器在用），这些题照旧考它。 */
import type {EndpointPlan} from '../../../src/endpoints.ts'

export function switchPlan(plan:EndpointPlan,id:string,enabled:boolean):EndpointPlan|null {
  if(!plan.endpoints.some(e=>e.id===id&&e.route!=='official'))return null
  const endpoints=plan.endpoints.map(e=>e.route==='official'?{...e,enabled:false}:e.id!==id?{...e}
    :e.route==='deepseek-api'?{...e,enabled,paidApproved:enabled}:{...e,enabled})
  return {revision:plan.revision,groups:plan.groups.filter(g=>endpoints.some(e=>e.group===g.id)),endpoints}
}
