/** D34 · 账号行开关发出的计划交给真的选路核心（lines.ts save）：磁盘写不进去时，关官方余额必须当场生效、不报错，
 * 开官方余额必须失败且保持关。界面那半在 d34-instant-switch.spec.tsx。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {defaultEndpoints,validateEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import {DEFAULT_REGISTRY} from '../../../subscription/channels.ts'
import {switchPlan} from './switch-plan.ts'
import {Lines} from '../../../subscription/lines.ts'
import {MemoryStore,useClock} from '../routing/harness.ts'

const OFFICIAL='deepseek-api-1'
/** 组名保持出厂的「默认额度组」：面板把它显示成「默认账号」，发回时若改了名就不再是「只拨了开关」。 */
const stored=(on:boolean):EndpointPlan=>{
  const base=defaultEndpoints()
  return validateEndpoints({...base,
    groups:[...base.groups,{id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4}],
    endpoints:[...base.endpoints.map(e=>e.route==='official'?{...e,enabled:false}:e),
      {id:OFFICIAL,label:'DeepSeek 官方余额',route:'deepseek-api',group:'deepseek-api-main',limit:4,enabled:on,paidApproved:on,providerRef:'deepseek'}]})
}
function rig(on:boolean) {
  const store=new MemoryStore(stored(on))
  const lines=new Lines({store,registry:DEFAULT_REGISTRY,check:async()=>{throw Error('OFFLINE')},target:()=>{throw Error('OFFLINE')}})
  const write=vi.spyOn(store,'save')
  return {store,lines,write,
    flip:(to:boolean)=>lines.save(switchPlan(lines.view('s').endpointPlan,OFFICIAL,to)!,true)} // 0.3.5: the switch (setOfficial) is save(plan, true)
}

beforeEach(useClock)
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks()})

describe('D34 · 开关计划进宿主',()=>{
  it('磁盘写不进去：关官方不报错、当场停；订阅线路原样',()=>{
    const {lines,write,flip}=rig(true)
    try{
      expect(lines.isOfficialEnabled()).toBe(true)
      const before=lines.view('s').endpointPlan
      write.mockImplementation(()=>{throw Error('database is locked')})
      const after=flip(false)
      expect(lines.isOfficialEnabled()).toBe(false)
      expect(after.endpoints.find(e=>e.id===OFFICIAL)).toMatchObject({enabled:false,paidApproved:false})
      const subs=(p:EndpointPlan)=>p.endpoints.filter(e=>e.route!=='deepseek-api').map(e=>[e.id,e.label,e.enabled])
      expect(subs(after)).toEqual(subs(before))
    }finally{lines.dispose()}
  })
  it('磁盘写不进去：开官方报错，仍是关',()=>{
    const {lines,write,flip}=rig(false)
    try{
      write.mockImplementation(()=>{throw Error('database is locked')})
      expect(()=>flip(true)).toThrow('database is locked')
      expect(lines.isOfficialEnabled()).toBe(false)
    }finally{lines.dispose()}
  })
  it('磁盘正常：一拨就落盘，关和开都是',()=>{
    const {store,lines,flip}=rig(true)
    try{
      flip(false)
      expect(store.read().endpoints.find(e=>e.id===OFFICIAL)).toMatchObject({enabled:false,paidApproved:false})
      flip(true)
      expect(store.read().endpoints.find(e=>e.id===OFFICIAL)).toMatchObject({enabled:true,paidApproved:true})
    }finally{lines.dispose()}
  })
})
