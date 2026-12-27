// @vitest-environment jsdom
/** 卡 Q1 · 小条 A 与面板 B 共用的数（client-quota.ts）：每号一格、每线合计、状态词只用 client-health 词表。只用内存里的 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointStore} from '../../../src/endpoints.ts'
import {WORDS} from '../../../subscription/client-health.ts'
import {chipWord,quotaSpeech,stripLines} from '../../../subscription/client-quota.ts'
import {T0,goUsed as go,makeView,ollamaLeft as ol,plan3,planWithOfficial,statusesOf,view3} from './fixture.tsx'
import {capacityOf,officialRow,quotaLines} from './served.ts'
import {quotaLines as linesOf} from '../../../subscription/client-quota.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {liteRouter} from '../lite-router.ts'

const HOUR=3_600_000
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0)})
afterEach(()=>{vi.restoreAllMocks()})

describe('Q1 · 每号一格、每线合计',()=>{
  it('只有一个号的老样子：整条线的读数当一个号；Go 取最紧窗口，Ollama 按金额',()=>{
    const [g,o]=quotaLines(makeView(),T0)
    expect(g!.route).toBe('go')
    expect(g!.mode).toBe('windows')
    expect(g!.columns).toEqual(['5 小时','本周','本月'])
    expect(g!.accounts).toHaveLength(1)
    expect(g!.accounts[0]!.label).toBe('Go 主组')
    expect(g!.accounts[0]!.left).toBe(70)
    expect(g!.accounts[0]!.windows.map(w=>w.text)).toEqual(['85%','70%','80%'])
    expect(g!.accounts[0]!.windows.map(w=>w.tight)).toEqual([false,true,false])
    expect(g!.pool).toBe(70)
    expect(o!.mode).toBe('money')
    expect(o!.columns).toEqual([])
    expect(o!.accounts[0]!.money).toMatchObject({now:'$18.50',of:'$20'})
    expect(o!.pool).toBeCloseTo(92.5)
  })

  it('号按方案顺序排，不按状态挪；合计＝各号最紧剩余的平均，Ollama＝$余合计/$总合计',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{},{})
    const [g,o]=quotaLines(v,T0)
    expect(g!.accounts.map(a=>a.group)).toEqual(['go-a','go-b','go-c'])
    expect(g!.accounts.map(a=>a.left)).toEqual([76,64,55])
    expect(g!.pool).toBeCloseTo((76+64+55)/3)
    expect(o!.pool).toBeCloseTo((18.1+22)/(25+25)*100)
    expect(quotaSpeech([g!])).toContain('OpenCode Go 3 个账号合计 余 65%')
  })

  it('快用完：剩余 < 25% 的号是 low，词是「快用完 · …重置」，小条补「2 个快用完」',()=>{
    const v=view3({a:go(42,78,18),b:go(10,20,30),c:go(30,96,60)})
    const [g]=quotaLines(v,T0)
    const [a,,c]=g!.accounts
    expect(a!.kind).toBe('low')
    expect(a!.word?.text).toMatch(/^快用完 · .+重置$/)
    expect(a!.word?.tone).toBe(WORDS.low.tone)
    expect(c!.left).toBe(4)
    expect(chipWord(stripLines(quotaLines(v,T0),'auto'))).toEqual({text:'2 个快用完',tone:'warn'})
  })

  it('已用完：空橙框，名字后写「已用完 · …」，小条补「三号 已用完」',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,100,29,{eligible:false})})
    const [g]=quotaLines(v,T0)
    const c=g!.accounts[2]!
    expect(c.health.word).toBe('额度用完')
    expect(c.kind).toBe('out')
    expect(c.word?.text.startsWith('额度用完')).toBe(true)
    expect(c.windows.find(w=>w.name==='本周')?.kind).toBe('out')
    expect(chipWord(stripLines(quotaLines(v,T0),'auto'))).toEqual({text:'三号 额度用完',tone:'warn'})
  })

  it('在跑和下一个是蓝格；没在跑时下一个号写「下一个」',()=>{
    const busy=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)})
    busy.accounts=busy.accounts!.map(a=>a.group==='go-b'?{...a,inFlight:1}:a)
    const [g1]=quotaLines(busy,T0)
    expect(g1!.accounts[1]!.kind).toBe('cur')
    expect(g1!.accounts[1]!.word).toEqual({text:'在跑',tone:'busy'})
    expect(g1!.on).toBe(true)
    const idle=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{nextAuto:{route:'go',group:'go-c',label:'三号',reason:'余量最多'}})
    const [g2]=quotaLines(idle,T0)
    expect(g2!.accounts.map(a=>a.kind)).toEqual(['ok','ok','cur'])
    expect(g2!.accounts[2]!.word).toEqual({text:'下一条用它',tone:'busy'})
  })

  it('停用的号不画；整条线都停用时线上只写「已停用」',()=>{
    const p=plan3()
    p.endpoints=p.endpoints.map(e=>e.group==='go-b'?{...e,enabled:false}:e)
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{endpointPlan:p,endpoints:statusesOf(p)})
    expect(quotaLines(v,T0)[0]!.accounts.map(a=>a.group)).toEqual(['go-a','go-c'])
    const off=plan3()
    off.endpoints=off.endpoints.map(e=>e.route==='go'?{...e,enabled:false}:e)
    const v2=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{endpointPlan:off,endpoints:statusesOf(off)})
    const g=quotaLines(v2,T0)[0]!
    expect(g.accounts).toEqual([])
    expect(g.note).toEqual({text:'已停用',tone:'mute'})
    expect(stripLines(quotaLines(v2,T0),'auto').map(l=>l.route)).toEqual(['ollama'])
  })

  // 服务的 accounts 里没有停用的账号，上一题手写的视图有。
  it('真实服务的视图：一条线的几个号全停用，也不多出一行没有内容的号',()=>{
    const off=plan3()
    off.endpoints=off.endpoints.map(e=>e.route==='ollama'?{...e,enabled:false}:e)
    const router=liteRouter({read:()=>structuredClone(off),save:(n:unknown)=>n} as unknown as EndpointStore)
    const v=router.view('me') as LiveViewExt
    router.dispose()
    expect(v.accounts!.map(a=>a.group)).toEqual(['go-a','go-b','go-c'])
    const [g,o]=linesOf(v,T0)
    expect(g!.accounts).toHaveLength(3)
    expect(o!.accounts).toEqual([])
    expect(o!.note).toEqual({text:'已停用',tone:'mute'})
    expect(stripLines(linesOf(v,T0),'auto').map(l=>l.route)).toEqual(['go'])
  })

  it('选了某条线，小条只画那条；选了官方余额一格不画',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)})
    expect(stripLines(quotaLines(v,T0),'go').map(l=>l.route)).toEqual(['go'])
    expect(stripLines(quotaLines(v,T0),'deepseek-api')).toEqual([])
  })
  it('空闲时“下一个”不是活动请求，服务说在跑、却没给条数时也不猜条数',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},
      {nextAuto:{route:'go',group:'go-a',label:'主号',reason:'余量最多'}})
    const current=()=>quotaLines(v,T0,capacityOf(v))[0]!.accounts[0]!
    expect(current().speech).toContain('下一条用它')
    expect(current().speech).not.toMatch(/在跑/)
    v.accounts=v.accounts!.map(a=>a.group==='go-a'?{...a,status:{kind:'running'}}:a)
    expect(current().speech).toContain('在跑')
    expect(current().speech).not.toMatch(/在跑 \d+ 条|下一条用它|NaN/)
  })

  it('限流中：橙斜纹，词写「限流中 · 约 HH:MM 恢复」，小条补「备用 限流中」',()=>{
    const at=T0+20*60_000
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{},{'go-b1':{state:'cooldown',checkState:'cooldown',retryAtMs:at}})
    const b=quotaLines(v,T0)[0]!.accounts[1]!
    expect(b.health.word).toBe('限流中')
    expect(b.kind).toBe('lim')
    expect(b.word?.text).toMatch(/^限流中 · (?:约 \d{2}:\d{2} 恢复|\d{2}:\d{2} 再试)$/)
    expect(b.windows.map(w=>w.kind)).toEqual(['lim','lim','lim'])
    expect(chipWord(stripLines(quotaLines(v,T0),'auto'))).toEqual({text:'备用 限流中',tone:'warn'})
  })

  it('密钥失效只说明一次，不算进合计，保留输入栏状态',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{},{'go-c1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+HOUR,reason:'HTTP 401 INVALID_CREDENTIAL'}})
    const g=quotaLines(v,T0)[0]!
    const c=g.accounts[2]!
    expect(c.health.word).toBe('密钥无效')
    expect(c.kind).toBe('bad')
    expect(c.word).toEqual({text:'密钥无效',tone:'bad'})
    expect(c.speech.match(/密钥无效/g)).toHaveLength(1)
    expect(g.pool).toBeCloseTo((76+64)/2)
    expect(chipWord(stripLines(quotaLines(v,T0),'auto'))).toEqual({text:'三号 密钥无效',tone:'bad'})
  })

  it('窗口报 rate-limited：这个窗口的额度到头了，和服务、等待说明一样叫「已用完」',()=>{
    const b=go(36,20,12,{eligible:false}); b.windows![0]!.status='rate-limited'
    const g=quotaLines(view3({a:go(19,24,4),b,c:go(8,45,29)}),T0)[0]!
    expect(g.accounts[1]!.health.word).toBe('额度用完')
    expect(g.accounts[1]!.kind).toBe('out')
  })

  it('恢复时间：一天以上写「… 恢复」；Ollama 没有窗口时间就写每月重置日',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,100,29,{eligible:false}),o1:ol(2,25)})
    v.accounts=v.accounts!.map(a=>a.group==='ol-1'?{...a,monthlyResetDay:1}:a)
    const [g,o]=quotaLines(v,T0)
    expect(g!.accounts[2]!.word?.text).toMatch(/^额度用完 · 周. \d{2}:\d{2} 恢复$/)
    expect(o!.accounts[0]!.word?.text).toBe('快用完 · 每月1日重置')
  })

  it('合计后面的字说清按几个号算；旧读数和没读数写「待刷新」',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{},{'go-c1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+HOUR,reason:'HTTP 401 INVALID_CREDENTIAL'}})
    const [g,o]=quotaLines(v,T0)
    expect(g!.scope).toBe('3 个账号，只算了 2 个')
    expect(o!.scope).toBe('2 个账号合计')
    const old=quotaLines(view3({a:go(19,24,4,{stale:true}),b:go(36,20,12),c:go(8,45,29)}),T0)[0]!.accounts[0]!
    expect(old.stale).toBe(true)
    expect(old.word).toEqual({text:'待更新',tone:'mute'})
  })

  it('号名太长时小条写个数，不写名字',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,100,29,{eligible:false})})
    v.accounts=v.accounts!.map(a=>a.group==='go-c'?{...a,label:'OpenCode Go 三号'}:a)
    expect(chipWord(stripLines(quotaLines(v,T0),'auto'))).toEqual({text:'1 个额度用完',tone:'warn'})
  })

  it('官方余额那一格：方案里没有就不画；关、开＋余额、余额不足、未接入',()=>{
    expect(officialRow(view3({a:go(1,1,1),b:go(1,1,1),c:go(1,1,1)}))).toBeUndefined()
    const at=(on:boolean,over:Parameters<typeof makeView>[0]={},status:Record<string,object>={})=>{
      const p=planWithOfficial(on)
      return officialRow(makeView({endpointPlan:p,endpoints:statusesOf(p,status),...over}))
    }
    expect(at(false)).toEqual({id:'deepseek-api-1',on:false,text:'没开，不扣费',tone:'mute'})
    expect(at(true,{meters:{'deepseek-api':{eligible:true,checkedAt:T0,balanceCny:86.2}}})).toMatchObject({on:true,text:'开 · ¥86.20'})
    expect(at(true)).toMatchObject({on:true,text:'开'})
    expect(at(false,{meters:{'deepseek-api':{eligible:false,checkedAt:T0,reason:'官方余额不足'}}},{'deepseek-api-1':{reason:'官方余额不足'}})).toMatchObject({on:false,text:'余额不足',tone:'bad'})
    expect(at(true,{},{'deepseek-api-1':{state:'cooldown',checkState:'fail',reason:'DSH 中没有这个供应商'}})).toMatchObject({on:true,text:'开 · 未接入'})
  })
})

describe('0.4.14 · 合计中的旧读数',()=>{
  it('部分号读数过期：旧值仍按 Go 最紧剩余平均和 Ollama 额度合计计入，合计说明含旧读数',()=>{
    const v=view3({
      a:go(19,24,4,{stale:true}),
      b:go(36,20,12),
      c:go(8,45,29),
      o1:{...ol(18.1,25),stale:true},
      o2:ol(22,50),
    })
    const [g,o]=quotaLines(v,T0)
    expect(g!.accounts[0]!.stale).toBe(true)
    expect(o!.accounts[0]!.stale).toBe(true)
    expect(g!.scope).toContain('3 个账号合计')
    expect(g!.pool).toBeCloseTo((76+64+55)/3)
    expect(g!.speech).toMatch(/含.*旧|部分.*待更新/)
    expect(o!.scope).toContain('2 个账号合计')
    expect(o!.pool).toBeCloseTo((18.1+22)/(25+50)*100)
    expect(o!.speech).toMatch(/含.*旧|部分.*待更新/)
  })

  it('全部号读数过期：合计仍保留上次算出的值，并写待刷新提示',()=>{
    const v=view3({
      a:go(19,24,4,{stale:true}),
      b:go(36,20,12,{stale:true}),
      c:go(8,45,29,{stale:true}),
    })
    const [g]=quotaLines(v,T0)
    expect(g!.accounts.map(a=>a.left)).toEqual([76,64,55])
    expect(g!.accounts.map(a=>a.stale)).toEqual([true,true,true])
    expect(g!.scope).toContain('3 个账号合计')
    expect(g!.pool).toBeCloseTo((76+64+55)/3)
    expect(g!.poolKind).toBe('stale')
    expect(g!.speech).toContain('待更新')
  })

  it('失效号和没读数的号不参与合计时，合计不因它们带旧读数而凭空标成旧读数或待刷新',()=>{
    const v=view3({
      a:go(19,24,4),
      b:go(36,20,12,{stale:true,windows:[]}),
      c:go(8,45,29,{stale:true}),
    },{},{'go-c1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+3_600_000,reason:'HTTP 401 INVALID_CREDENTIAL'}})
    const [g]=quotaLines(v,T0)
    expect(g!.accounts[1]!.left).toBeUndefined()
    expect(g!.accounts[2]!.kind).toBe('bad')
    expect(g!.scope).toContain('3 个账号，只算了 1 个')
    expect(g!.pool).toBeCloseTo(76)
    expect(g!.poolKind).toBe('ok')
    expect(g!.speech).not.toMatch(/旧|待更新/)
  })
})
