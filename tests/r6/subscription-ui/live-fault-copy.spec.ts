/** Model-name faults must not be swallowed by the generic NOT_CONFIGURED key rule, in either the meter
 * classification or the route guidance. */
import {describe,expect,it} from 'vitest'
import type {EndpointPlan,EndpointStatus} from '../../../src/endpoints.ts'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {diagnoseRouteMeter,routeIssue} from './served.ts'

const T0=Date.UTC(2026,11,16,8,0,0)
const iso=(ms:number)=>new Date(ms).toISOString()

function basePlan():EndpointPlan {
  return {
    revision:1,
    groups:[
      {id:'go-main',route:'go',label:'Go 主组',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama 主组',limit:3},
    ],
    endpoints:[
      {id:'go-1',label:'Go 主接入',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'ollama-1',label:'Ollama 主接入',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
    ],
  }
}

function statusesOf(plan:EndpointPlan):EndpointStatus[] {
  return plan.endpoints.map(e=>({
    ...e,inFlight:0,groupInFlight:0,groupLimit:plan.groups.find(g=>g.id===e.group)?.limit??0,
    state:e.enabled?'ready':'disabled',
  }) as EndpointStatus)
}

function viewWith(reason:string,over:Partial<LiveMeter>={}):LiveViewExt {
  const endpointPlan=basePlan()
  const meter={eligible:false,checkedAt:T0-5_000,reason,...over} as LiveMeter
  return {
    endpointPlan,
    endpoints:statusesOf(endpointPlan),
    pick:'auto',
    meters:{go:meter},
    receipts:[],
  }
}

function check(reason:string):{diag:ReturnType<typeof diagnoseRouteMeter>;issue:ReturnType<typeof routeIssue>;view:LiveViewExt} {
  const view=viewWith(reason)
  const diag=diagnoseRouteMeter(view,'go',T0)
  const issue=routeIssue('go',diag,false,false,T0,view)
  return {diag,issue,view}
}

describe('模型名错误不被密钥规则吞掉',()=>{
  it.each([
    {code:'MODEL_NOT_CONFIGURED',tag:'找不到模型',tone:'bad',next:/核对模型名，改好后自动恢复/},
    {code:'MODEL_NOT_FOUND',tag:'找不到模型',tone:'bad',next:/核对模型名，改好后自动恢复/},
    {code:'HTTP_404',tag:'找不到模型',tone:'bad',next:/核对模型名，改好后自动恢复/},
  ])('$code → 模型名不对，指引核对模型名称',({code,tag,tone,next})=>{
    const {diag,issue}=check(code)
    expect(diag).toMatchObject({state:'unavailable',tag,tone})
    expect(issue?.next).toMatch(next)
    expect(issue?.next).not.toContain('凭据')
  })

  it('HTTP_401 → 密钥失效，指引检查 API Key',()=>{
    const {diag,issue}=check('HTTP_401')
    expect(diag).toMatchObject({state:'unavailable',tag:'密钥无效',tone:'bad'})
    expect(issue?.next).toContain('核对密钥，改好后自动恢复')
  })

  it('PROVIDER_NOT_CONFIGURED → 未接入，指引换一个已配好的账号并核对 API Key，不说核对供应商 ID',()=>{
    const {diag,issue}=check('PROVIDER_NOT_CONFIGURED')
    expect(diag).toMatchObject({state:'unavailable',tag:'未接入',tone:'mute'})
    for(const word of ['管理线路和账号','换一个账号','设置 → 模型','添加'])expect(issue?.next).toContain(word)
    expect(issue?.next).not.toContain('核对供应商 ID')
    expect(issue?.next).not.toContain('核对密钥')
  })

  it('UPSTREAM_FAULT → 线路故障，统一指引为排队请求自动继续',()=>{
    const {diag,issue}=check('UPSTREAM_FAULT')
    expect(diag).toMatchObject({state:'unavailable',tag:'线路故障',tone:'warn'})
    expect(issue?.next).toContain('排队的消息恢复后自动发')
    expect(issue?.next).not.toContain('隔一会儿再试')
  })

  it('PROVIDER_NOT_CONFIGURED with stale readings is still 未接入, never a key fault',()=>{
    const view=viewWith('PROVIDER_NOT_CONFIGURED',{
      windows:[{key:'rolling',percent:10,resetsAt:iso(T0+3_600_000),status:'ok'}],
    })
    expect(diagnoseRouteMeter(view,'go',T0)).toMatchObject({state:'unavailable',tag:'未接入',tone:'mute'})
  })

  it('HTTP_403 → 没权限，和 meter 分类一致，不指引核对密钥',()=>{
    const {diag,issue}=check('HTTP_403')
    expect(diag).toMatchObject({state:'unavailable',tag:'没权限',tone:'bad'})
    expect(issue?.next).toContain('开通了订阅')
    expect(issue?.next).not.toContain('核对密钥')
  })

  it('请求被拒停下的接入点也用同一套词：401/402/403/404 是红色的具体原因，429 是橙色的限流中',()=>{
    const AT=(e:string)=>({state:'cooldown',checkState:'cooldown',reason:e})
    for(const [reason,tag,tone] of [
      ['HTTP_401','密钥无效','bad'],['「Go」余额不足（402），已暂停 10 分钟','余额不足','bad'],['HTTP_403','没权限','bad'],['HTTP_404','找不到模型','bad'],['HTTP_429','限流中','warn'],
    ] as const){
      const v=viewWith('')
      const view={...v,meters:{},endpoints:v.endpoints.map(e=>e.route==='go'?{...e,...AT(reason)} as EndpointStatus:e)}
      expect(diagnoseRouteMeter(view,'go',T0),reason).toMatchObject({tag,tone})
    }
  })
})
