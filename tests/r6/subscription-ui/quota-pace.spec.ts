// @vitest-environment jsdom
/** 卡 A1 · 面板/小条共用数（client-quota.ts）里的本月节奏：按窗口的线用「本月」读数，按金额计的线用 $余/$总，估不了不给。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {quotaSpeech,stripLines} from '../../../subscription/client-quota.ts'
import {T0,goUsed as go,ollamaLeft as ol,view3} from './fixture.tsx'
import {quotaLines} from './served.ts'

beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0)})
afterEach(()=>{vi.restoreAllMocks()})

describe('A1 · quotaLines 的本月节奏',()=>{
  it('1 · Go 三个号按本月已用％估算，列和读屏句不变',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)})
    const [g]=quotaLines(v,T0)
    expect(g!.pace).toBe(true)
    expect(g!.accounts.map(a=>a.pace?.text)).toEqual(['≈95%','≈80%','≈55%'])
    expect(g!.accounts.map(a=>a.pace?.warn)).toEqual([false,false,false])
    expect(g!.columns).toEqual(['5 小时','本周','本月'])
    for(const a of g!.accounts) expect(a.speech).not.toContain('照这速度')
  })

  it('2 · 会在重置前用完的号写哪天用完并标 warn',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,80)})
    const day=new Date(Date.UTC(2026,11,21,8,30)).getDate()
    const c=quotaLines(v,T0)[0]!.accounts[2]!
    expect(c.pace?.text).toBe(day+'日用完')
    expect(c.pace?.warn).toBe(true)
  })

  it('3 · Ollama 没填重置日就不估',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)})
    const [,o]=quotaLines(v,T0)
    expect(o!.pace).toBe(false)
    expect(o!.accounts.every(a=>a.pace===undefined)).toBe(true)
  })

  it('4 · Ollama 填了重置日 1 的号按每月 1 日估，没填的号不估',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)})
    v.accounts=v.accounts!.map(a=>a.group==='ol-1'?{...a,monthlyResetDay:1}:a)
    const [,o]=quotaLines(v,T0)
    expect(o!.pace).toBe(true)
    expect(o!.accounts[0]!.pace?.text).toBe('≈$11')
    expect(o!.accounts[1]!.pace).toBeUndefined()
  })

  it('4b · Ollama 接口返回 period.until（resetsAt）时，不填重置日也自动按该周期估',()=>{
    const resetsAt=new Date(Date.UTC(2027,0,1)).toISOString()
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29),o1:{...ol(18.1,25),resetsAt}})
    const [,o]=quotaLines(v,T0)
    expect(o!.pace).toBe(true)
    expect(o!.accounts[0]!.pace?.text).toBe('≈$11')
    expect(o!.accounts[1]!.pace).toBeUndefined()
  })

  it('5 · 读数过期的号不估',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12,{stale:true}),c:go(8,45,29)})
    const b=quotaLines(v,T0)[0]!.accounts[1]!
    expect(b.stale).toBe(true)
    expect(b.pace).toBeUndefined()
  })

  it('6 · 已用完的号不估',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,100,29,{eligible:false})})
    const c=quotaLines(v,T0)[0]!.accounts[2]!
    expect(c.pace).toBeUndefined()
  })

  it('7 · 本月窗口没给重置时间时用每月重置日；没填重置日就不估',()=>{
    const custom={eligible:true,checkedAt:T0-5_000,windows:[{key:'monthly',percent:10,resetsAt:'',status:'ok'}]}
    const bare=view3({a:go(19,24,4),b:go(36,20,12),c:custom})
    expect(quotaLines(bare,T0)[0]!.accounts[2]!.pace).toBeUndefined()
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:custom})
    v.accounts=v.accounts!.map(a=>a.group==='go-c'?{...a,monthlyResetDay:1}:a)
    expect(quotaLines(v,T0)[0]!.accounts[2]!.pace?.text).toBe('≈80%')
  })

  it('8 · 周期刚开始不到 1 天不估',()=>{
    const c=go(8,45,29)
    c.windows=c.windows!.map(w=>w.key==='monthly'?{...w,resetsAt:new Date(Date.UTC(2027,0,16)).toISOString()}:w)
    const v=view3({a:go(19,24,4),b:go(36,20,12),c})
    const acc=quotaLines(v,T0)[0]!.accounts[2]!
    expect(acc.pace).toBeUndefined()
  })

  it('9 · 小条的读屏句不含节奏文字',()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)})
    expect(quotaSpeech(stripLines(quotaLines(v,T0),'auto'))).not.toContain('照这速度')
  })
})
