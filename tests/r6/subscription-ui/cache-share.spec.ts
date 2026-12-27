// @vitest-environment jsdom
/** 卡 B1 · 缓存比例：tokenLine 的文字（cacheRead ÷ input 向下取整，没报不写），以及 sessionFacts 从 receipt
 * 和同一接入点的 projection 里取 cacheRead（input 对不上不借）。只用内存里的 LiveView。 */
import {describe,expect,it} from 'vitest'
import {tokenLine} from '../../../subscription/client-live.tsx'
import {T0,makeView} from './fixture.tsx'
import {sessionFacts} from './served.ts'

// fixture.tsx defaultPlan() 里 Go 接入点的 id。
const GO_EP='go-1'

const goReceipt=(over:{input?:number;cacheRead?:number}={})=>({
  route:'go' as const,endpointId:GO_EP,label:'x',provider:'opencode-go',state:'ok',
  at:T0-1000,input:14200,output:860,cacheRead:13632,...over,
})

describe('B1 · tokenLine：缓存比例＝cacheRead ÷ input，向下取整；没报或 input 为 0 不写',()=>{
  it('报了就写在括号里，紧跟在「入」后面',()=>{
    expect(tokenLine(14200,860,13632)).toBe('输入 14,200（缓存 96%）· 输出 860')
  })

  it('没报 cacheRead 时和现在的写法一字不差',()=>{
    expect(tokenLine(14200,860)).toBe('输入 14,200 · 输出 860')
  })

  it('报了 0 就写缓存 0%',()=>{
    expect(tokenLine(14200,860,0)).toBe('输入 14,200（缓存 0%）· 输出 860')
  })

  it('input 为 0 不写缓存这一段',()=>{
    expect(tokenLine(0,5,0)).toBe('输入 0 · 输出 5')
  })

  it('入、出都没报时写 token 未报告，哪怕报了 cacheRead',()=>{
    expect(tokenLine(undefined,undefined,100)).toBe('没收到用量')
  })

  it('cacheRead 超过 input 按 100% 封顶，向下取整不四舍五入',()=>{
    expect(tokenLine(100,1,150)).toContain('（缓存 100%）')
    expect(tokenLine(1000,1,999)).toContain('（缓存 99%）')
  })
})

describe('B1 · sessionFacts 取 cacheRead：receipt 直接带；projection 只在同一接入点且 input 相同时借用',()=>{
  it('receipt 上的 cacheRead 进 lastUsed',()=>{
    const v=makeView({receipts:[goReceipt()]})
    const last=sessionFacts(v).lastUsed
    expect(last).toBeDefined()
    expect(last!.cacheRead).toBe(13632)
  })

  it('projection 的 lastReceipt 不带 cacheRead：同一接入点那条 receipt 的 input 和它一样时借过来',()=>{
    const v=makeView({
      receipts:[goReceipt()],
      projection:{lastReceipt:{route:'go',endpointId:GO_EP,provider:'opencode-go',model:'m',admittedAt:T0-2000,state:'ok',input:14200,output:860}},
    })
    const last=sessionFacts(v).lastUsed
    expect(last).toBeDefined()
    expect(last!.at).toBe(T0-2000)
    expect(last!.cacheRead).toBe(13632)
  })

  it('projection 的 input 和那条 receipt 对不上：不借 cacheRead，不猜',()=>{
    const v=makeView({
      receipts:[goReceipt({input:9999})],
      projection:{lastReceipt:{route:'go',endpointId:GO_EP,provider:'opencode-go',model:'m',admittedAt:T0-2000,state:'ok',input:14200,output:860}},
    })
    const last=sessionFacts(v).lastUsed
    expect(last).toBeDefined()
    expect(last!.at).toBe(T0-2000)
    expect(last!.cacheRead).toBeUndefined()
  })
})
