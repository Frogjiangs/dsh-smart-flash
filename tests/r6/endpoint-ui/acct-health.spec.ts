/** 卡 A · 状态词表：服务报的每一种状态查出哪个代号、哪个词、什么颜色；一个账号几把密钥时谁说了算；组标题的计数。 */
import {describe,expect,it} from 'vitest'
import type {EndpointPlan,EndpointStatus} from '../../../src/endpoints.ts'
import type {LiveStatus,LiveStatusKind} from '../../../subscription/contracts.ts'
import {
  SUMMARY_ORDER,WORDS,brokenKeys,healthCounts,healthOf,statusHealth,withFlight,type Health,type HealthCode,
} from '../../../subscription/client-health.ts'
import {routeAccountsStatus,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {nearestStatus,statusOf} from '../../../subscription/lines.ts'
import {accountsOf,diagnoseRouteMeter} from '../subscription-ui/served.ts'

const NOW=Date.UTC(2026,11,16,6,0,0),BACK=NOW+20*60_000

/** 绿能用，蓝在干活，橙等等会好，红要用户处理，灰是用户关的、没接的，或还不知道的。 */
const TABLE:Record<LiveStatusKind,[code:HealthCode,word:string,tone:Health['tone'],note?:string]>={
  ok:['ok','可用','ok'],running:['running','在跑','busy'],full:['full','已满','busy'],
  rate:['rate','限流中','warn'],fault:['fault','线路故障','warn'],quota:['quota','额度用完','warn','不知几点恢复'],floor:['quota','额度用完','warn','剩不到 $1 · 不知几点恢复'],
  key:['key','密钥无效','bad'],permission:['permission','没权限','bad'],model:['model','找不到模型','bad'],balance:['balance','余额不足','bad'],gone:['gone','已删除','bad','在 DSH 里删的'],
  unread:['unread','待更新','mute','没读到用量，会自动再查'],stale:['unread','待更新','mute'],
  unset:['unset','未接入','mute'],login:['unset','未接入','mute','要加 API 密钥'],off:['off','已停用','mute'],
}

describe('卡 A · 状态词表',()=>{
  it.each(Object.entries(TABLE))('%s → %j',(kind,[code,word,tone,note])=>{
    const h=statusHealth({kind:kind as LiveStatusKind},NOW)
    expect({code:h.code,word:h.word,tone:h.tone,text:h.text,note:h.note,rank:h.rank}).toEqual({code,word,tone,text:word,note,rank:WORDS[code].rank})
  })

  it.each([
    ['服务商说的时刻','rate',{source:'provider'},/^服务商要求等到 \d\d:\d\d$/],['我们自己定的时刻','rate',{source:'router'},/^\d\d:\d\d 再试$/],
    ['故障','fault',{},/^约 \d\d:\d\d 恢复$/],['剩不到 $1','floor',{},/^剩不到 \$1 · 约 \d\d:\d\d 恢复$/],
  ] as const)('恢复时刻写在小字里：%s',(_name,kind,more,note)=>{
    expect(statusHealth({kind,until:BACK,...more},NOW).note).toMatch(note)
    // 过了那一刻就不再写。
    expect(statusHealth({kind,until:NOW-1,...more},NOW).note??'').not.toMatch(/\d\d:\d\d/)
  })

  it('没有状态，或读到不认识的状态：不画标签',()=>{
    for(const status of [undefined,{kind:'新的一种'} as unknown as LiveStatus])expect(statusHealth(status,NOW)).toMatchObject({code:'none',tone:'mute',text:''})
  })

  it('在跑、已满后面带条数，别的词不带',()=>{
    expect(withFlight(statusHealth({kind:'running'}),2,3).text).toBe('在跑 2/3')
    expect(withFlight(statusHealth({kind:'full'}),2,2).text).toBe('已满 2/2')
    expect(withFlight(statusHealth({kind:'rate'}),1,2).text).toBe('限流中')
  })

  it('正在保存的行由管理页自己说',()=>{
    expect(healthOf('saving')).toMatchObject({tone:'mute',text:'保存中…'})
  })

  it('官方余额不足：开关已关也说余额不足，不说已停用',()=>{
    const facts={busy:0,limit:4,metered:false,insufficient:true}
    for(const on of [true,false])expect(statusHealth(statusOf({...facts,on},NOW))).toMatchObject({word:'余额不足',tone:'bad'})
  })
})

describe('卡 A · 一个账号几把密钥，和组标题的计数',()=>{
  const both=(a:LiveStatusKind,b:LiveStatusKind,busy=false)=>[nearestStatus([{kind:a},{kind:b}],busy).kind,nearestStatus([{kind:b},{kind:a}],busy).kind]
  it.each([
    ['一把限流、一把可用：这个号能用','rate','ok','ok'],['两把都停用','off','off','off'],
    ['一把限流、一把余额不足：等得来的先说','rate','balance','rate'],['一把在跑、一把满了','running','full','running'],
  ] as const)('%s，和先后无关',(_name,a,b,want)=>{expect(both(a,b)).toEqual([want,want])})

  it('坏掉的密钥另说一句，账号自己已经是这个状态就不重复',()=>{
    const keys=[{kind:'ok'},{kind:'key'},{kind:'key'},{kind:'balance'},{kind:'rate'}] as const
    expect(brokenKeys('ok',keys)).toBe('2 个密钥无效 · 1 个余额不足')
    expect(brokenKeys('key',keys)).toBe('1 个余额不足')
    expect(brokenKeys('ok',[{kind:'ok'},{kind:'rate'},{kind:'off'}])).toBeUndefined()
  })

  it('healthCounts 区分线路故障和限流，保留原顺序，待刷新最后，且不含 0',()=>{
    const h=(code:HealthCode):Health=>healthOf(code)
    const counts=healthCounts([h('ok'),h('off'),h('unset'),h('rate'),h('fault'),h('balance'),h('quota'),h('gone'),h('gone'),h('key'),h('running')])
    expect(SUMMARY_ORDER.map(c=>WORDS[c].word)).toEqual(['密钥无效','登录已过期','没权限','找不到模型','已删除','余额不足','额度用完','线路故障','限流中','已停用','未接入','待更新','读取中'])
    expect(healthCounts([h('unread'),h('unset'),h('unread')])).toEqual([
      {word:'未接入',count:1,tone:'mute'},
      {word:'待更新',count:2,tone:'mute'},
    ])
    expect(counts).toEqual([
      {word:'密钥无效',count:1,tone:'bad'},
      {word:'已删除',count:2,tone:'bad'},
      {word:'余额不足',count:1,tone:'bad'},
      {word:'额度用完',count:1,tone:'warn'},
      {word:'线路故障',count:1,tone:'warn'},
      {word:'限流中',count:1,tone:'warn'},
      {word:'已停用',count:1,tone:'mute'},
      {word:'未接入',count:1,tone:'mute'},
    ])
    expect(counts.some(c=>c.count===0)).toBe(false)
    expect(healthCounts([h('ok'),h('running'),h('full'),h('saving')])).toEqual([])
  })
})

describe('卡 A 第二步验收 · 主面板多账号里已删供应商的汇总',()=>{
  it('一个号的供应商被删 → 1/2 已失效（红），不再是 1/2 读取失败',()=>{
    const T0=Date.UTC(2026,11,16,8,0,0)
    const HOUR=3_600_000
    const iso=(ms:number)=>new Date(ms).toISOString()
    const plan:EndpointPlan={
      revision:1,
      groups:[
        {id:'go-a',route:'go',label:'Go 主号',limit:2},
        {id:'go-b',route:'go',label:'Go 备用号',limit:2},
      ],
      endpoints:[
        {id:'go-1',label:'Go 主号',route:'go',group:'go-a',limit:2,enabled:true,providerRef:'opencode-go'},
        {id:'go-2',label:'Go 备用号',route:'go',group:'go-b',limit:2,enabled:true,providerRef:'opencode-go-2'},
      ],
    }
    const statuses=[
      {...plan.endpoints[0]!,inFlight:0,groupInFlight:0,groupLimit:2,state:'ready'},
      {...plan.endpoints[1]!,inFlight:0,groupInFlight:0,groupLimit:2,state:'cooldown',checkState:'fail',reason:'PROVIDER_REMOVED'},
    ] as EndpointStatus[]
    const okMeter={eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:15,resetsAt:iso(T0+HOUR),status:'ok'}]}
    const view={
      endpointPlan:plan,
      endpoints:statuses,
      pick:'auto',
      meters:{go:okMeter},
      accounts:[
        {route:'go',group:'go-a',label:'Go 主号',meter:okMeter,limit:2,limitSource:'default',inFlight:0,usable:true},
        {route:'go',group:'go-b',label:'Go 备用号',meter:{eligible:false,checkedAt:T0-5_000,reason:'PROVIDER_REMOVED'},limit:2,limitSource:'default',inFlight:0,usable:false},
      ],
      receipts:[],
    } as unknown as LiveViewExt
    const accts=accountsOf(view,'go',T0)
    const removed=accts.find(a=>a.group==='go-b')!
    expect(removed.diag).toMatchObject({state:'unavailable',tag:'已删除',tone:'bad'})
    const summary=routeAccountsStatus(diagnoseRouteMeter(view,'go',T0),accts)
    expect(summary).toEqual({tag:'1/2 已删除',tone:'bad'})
    expect(summary?.tag).not.toContain('读取失败')
  })
})
