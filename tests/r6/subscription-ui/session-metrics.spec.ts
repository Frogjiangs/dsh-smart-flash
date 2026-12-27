import { describe,expect,it } from 'vitest'
import { mapUsage } from '@deepseek-ai/dsh-llm-pi-ai/src/stream.ts'
import { summarizeRequests } from '../../../subscription/client-metrics.ts'
import type { LiveReceiptExt } from '../../../subscription/client-live.tsx'
const row=(patch:Partial<LiveReceiptExt>={}):LiveReceiptExt=>({
  at: 1, route:'go', provider:'opencode-go', endpointId:'go-1', label:'A', state:'ok', ...patch
})
describe('本会话主订阅读数',()=>{
  it('用输入量加权，区分未报告和报告零，不从结果未知、取消和辅助工作推算',()=>{
    const all=[
      row({input:9000,cacheRead:8100}),row({input:1000,cacheRead:0}),row({input:1000}),
      row({input:1000,cacheRead:900,auxiliary:true}),row({input:1000,cacheRead:800,auxiliary:true}),
      ...['unsent','cancelled','unknown','pending'].map(state=>row({state,input:1000,cacheRead:900})),
      row({route:'deepseek-api',input:1000,cacheRead:999}),
    ]
    expect(summarizeRequests(all)).toEqual({completed:3,measured:3,reported:2,input:11000,hits:8100,percent:73.6,limited:0})
  })
  it('切换账号时，适配器省略的零命中也应把输入计入分母',()=>{
    const sent=(id:string,cacheRead:number)=>{
      const u=mapUsage({input:100_000-cacheRead,cacheRead,cacheWrite:0,output:50,
        totalTokens:100_050,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}})
      return row({endpointId:id,input:(u.inputTokens??0)+(u.cacheReadTokens??0),cacheRead:u.cacheReadTokens})
    }
    const a=sent('go-1',95_000),b=sent('go-2',0)
    const result=summarizeRequests([a,row({state:'refused',refusal:'rate'}),b])
    expect(result).toMatchObject({measured:2,reported:b.cacheRead===0?2:1,input:200_000,hits:95_000,percent:47.5,limited:1})
    expect(summarizeRequests([row({input:400}),row({input:100})])).toMatchObject({reported:0,measured:2,percent:undefined})
  })
  it('只按路由器归类的限流计数，当前冷却和本地等待均不倒推',()=>{
    const rows=[row({state:'refused',refusal:'rate'}),row({state:'refused',refusal:'quota'}),
      row({state:'refused'}),row({}),row({state:'refused',refusal:'rate',auxiliary:true}),
      row({route:'deepseek-api',state:'refused',refusal:'rate'})]
    expect(summarizeRequests(rows)).toMatchObject({completed:1,measured:0,percent:undefined,limited:1})
  })
  it('缺失和矛盾读数均不计，真实零命中仍显示 0%',()=>{
    const bad=[row({input:0,cacheRead:0}),row({input:1,cacheRead:2}),row({input:123,cacheRead:-1}),
      row({input:NaN,cacheRead:12}),row({input:5,cacheRead:Infinity}),row({cacheRead:21})]
    expect(summarizeRequests(bad).percent).toBeUndefined()
    expect(summarizeRequests([...bad,row({input:5300,cacheRead:0})])).toMatchObject({measured:1,hits:0,percent:0})
  })
})
