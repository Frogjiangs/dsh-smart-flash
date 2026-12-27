// @vitest-environment jsdom
/**
 * 0.4.27 · 被拒绝的那一笔写明上游当时建议等多久（真实 Dock/面板，纯内存视图，不触网）：
 * - 只认宿主随当笔记下的 retryAfterMs。原因、状态、用量和选路说明照旧。
 * - 不从线路现在的状态、相邻行、报错文字或旧回执推断，没有就不写（哪些行会有，见 service/retry-after-receipts）。
 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,makeView,mountDock,setViewport,statusesOf,visibleText} from './fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

type BaseReceipt=LiveViewExt['receipts'][number]
/** 新字段按 unknown 传入：同一份题在旧版也能执行并显示失败。 */
type Row=Partial<Omit<BaseReceipt,'refusal'|'retryAfterMs'>>&{refusal?:unknown;retryAfterMs?:unknown;reason?:string}

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,780)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const go=(secondsAgo:number,over:Row={}):Row=>({
  route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'refused',refusal:'rate',at:T0-secondsAgo*1000,...over,
})
const squash=(s:string|null|undefined)=>(s??'').replace(/\s+/g,' ').trim()

async function open(rows:Row[],over:Partial<LiveViewExt>={}){
  const dock=await mountDock(container,asLiveView(makeView({receipts:rows as unknown as BaseReceipt[],...over})))
  await click(dock.trigger())
  const panel=dock.panel()!
  const more=panel.querySelector<HTMLButtonElement>('[data-sfl="receipt-more"]')
  if(more)await click(more)
  const items=[...panel.querySelectorAll<HTMLElement>('[data-sfl="receipts"] li')]
  return {dock,panel,items,wait:items.map(li=>li.querySelector('[data-sfl="retry-after"]')?.textContent??undefined)}
}

describe('最近的请求 · 上游当时建议等多久',()=>{
  it('按收到的数值写，短的精确到 0.1 秒，长的不截成 7 天',async()=>{
    const cases:[number,string][]=[
      [1_500,'服务商建议等 1.5 秒'],
      [60_000,'服务商建议等 60 秒'],
      [90_000,'服务商建议等 90 秒'],
      [150_000,'服务商建议等 2 分钟 30 秒'],
      [300_000,'服务商建议等 5 分钟'],
      [90_000_000,'服务商建议等 1 天 1 小时'],
      [20*86_400_000,'服务商建议等 20 天'],
      // 上游给的是日期时，换算后不是整数：舍掉了零头就写「约」。
      [59_873,'服务商建议等约 59.9 秒'],
      [3_599_800,'服务商建议等约 1 小时'],
    ]
    const {wait}=await open(cases.map(([retryAfterMs],i)=>go(i+1,{retryAfterMs})))
    expect(wait).toEqual(cases.map(([,text])=>text))
  })

  it('限流、额度和服务故障都可以带，原因、状态、用量和选路说明照旧',async()=>{
    const {items}=await open([
      go(1,{retryAfterMs:60_000,routeReason:'retained'}),
      go(2,{refusal:'quota',retryAfterMs:172_800_000,input:100,output:20,routeReason:'retry'}),
      go(3,{refusal:'upstream',retryAfterMs:60_000}),
    ])
    expect(items.map(li=>squash(li.querySelector('.sfl-receipt-tokens')!.textContent))).toEqual([
      '原因：限流中 服务商建议等 60 秒 没收到用量 沿用原账号',
      '原因：额度用完 服务商建议等 2 天 输入 100 · 输出 20 上次没成功，换到这个账号',
      '原因：线路故障 服务商建议等 60 秒 没收到用量',
    ])
    expect(items.every(li=>li.querySelector('.sfl-receipt-tags')!.textContent==='被拒绝')).toBe(true)
    // 原因仍是警示色，等待时间是记录，不抢。
    expect(items[0]!.querySelector('.sfl-warn-text')!.textContent).toContain('限流')
    expect(items[0]!.querySelector('[data-sfl="retry-after"]')!.closest('.sfl-warn-text')).toBeNull()
  })

  it('两笔同时被拒，只有收到时间的那笔写，线路现在的冷却不补给另一笔',async()=>{
    const cooling=statusesOf(makeView().endpointPlan,{
      'go-1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+60_000,retrySource:'provider',reason:'被限流'} as never,
    })
    const rows=[go(1),go(1,{retryAfterMs:60_000}),go(2,{refusal:'upstream'})]
    const during=await open(rows,{endpoints:cooling})
    // 同一时刻的两笔，后记下的排在前面。
    expect(during.wait).toEqual(['服务商建议等 60 秒',undefined,undefined])
    during.dock.unmount()
    // 冷却过去、后来又成功：过去那笔不变。
    const later=await open([go(0,{state:'ok',refusal:undefined,input:9,output:9}),...rows])
    expect(later.wait).toEqual([undefined,...during.wait])
    expect(later.panel.textContent).not.toMatch(/上游(?:没|未)/)
  })
})
