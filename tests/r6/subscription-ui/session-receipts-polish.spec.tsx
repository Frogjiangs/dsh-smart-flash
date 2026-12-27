// @vitest-environment jsdom
/** 0.6.6 UI session polish · 本会话摘要分层、最近请求主次与红橙色阶、排队提示可读性与样式契约。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {asLiveView,refusalTone,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,makeView,mountDock,setViewport} from './fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

const css=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8').replace(/\/\*[\s\S]*?\*\//g,'')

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
})

const row=(secondsAgo:number,over:Partial<LiveViewExt['receipts'][number]>={}):LiveViewExt['receipts'][number]=>({
  route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-secondsAgo*1000,...over,
})

async function open(receipts:LiveViewExt['receipts'],over:Partial<LiveViewExt>={}) {
  const dock=await mountDock(container,asLiveView(makeView({receipts,...over})))
  await click(dock.trigger())
  return {dock,panel:dock.panel()!}
}

describe('0.6.6 · 本会话与最近请求的可读性打磨',()=>{
  it('拒绝严重度按红（要你处理）/橙（等等重试）区分，与全站色阶一致',()=>{
    for(const k of ['auth','permission','model','billing'] as const)expect(refusalTone(k),k).toBe('bad')
    for(const k of ['rate','quota','upstream','connect','request',undefined] as const)expect(refusalTone(k),String(k)).toBe('warn')
  })

  it('本会话状态摘要拆出抬头、状态标签、用量行与语义色提示条',async()=>{
    const {panel}=await open([
      row(1,{state:'refused',refusal:'auth',input:1200,output:0}),
    ])
    const last=panel.querySelector<HTMLElement>('[data-sfl="last-used"]')!
    expect(last.querySelector('.sfl-fact-head .sfl-tag')?.getAttribute('data-tone')).toBe('bad')
    expect(last.querySelector('.sfl-fact-head .sfl-tag')?.textContent).toBe('被拒绝')
    expect(last.querySelector('.sfl-fact-meta')?.textContent).toContain('输入 1,200 · 输出 0')
    const hint=last.querySelector<HTMLElement>('.sfl-fact-hint')!
    expect(hint.getAttribute('data-tone')).toBe('bad')
    expect(hint.textContent).toContain('密钥无效')
  })

  it('系统正在自动换线重试时，本会话提示条用进行中（busy）色阶而非警示橙',async()=>{
    const {panel}=await open([
      row(1,{state:'pending',routeReason:'retry'}),
      row(5,{state:'refused',refusal:'rate',input:1200,output:0}),
    ])
    expect(panel.querySelector('[data-sfl="in-flight"] .sfl-tag')?.getAttribute('data-tone')).toBe('busy')
    const hint=panel.querySelector<HTMLElement>('[data-sfl="last-used"] .sfl-fact-hint')!
    expect(hint.getAttribute('data-tone')).toBe('busy')
    expect(hint.textContent).toContain('正在换一条线路重试，不用重发')
  })

  it('最近的请求把拒绝原因提到用量前面，并区分要修（红）与临时拒绝（橙），时间列带固定类',async()=>{
    const {panel}=await open([
      row(1,{state:'refused',refusal:'auth',routeReason:'first'}),
      row(2,{state:'refused',refusal:'rate',retryAfterMs:7_000,input:14200,output:0,routeReason:'retry'}),
      row(3,{state:'ok',input:14200,output:860,cacheRead:13632,routeReason:'retained'}),
    ])
    const items=[...panel.querySelectorAll<HTMLElement>('[data-sfl="receipts"] li')]
    expect(items).toHaveLength(3)
    expect(items.every(li=>li.querySelector('.sfl-receipt-time')!==null)).toBe(true)

    // 密钥无效：红标签 + 红原因，且原因排在没收到用量之前
    expect(items[0]!.querySelector('.sfl-receipt-tags .sfl-tag')?.getAttribute('data-tone')).toBe('bad')
    const authDetail=items[0]!.querySelector('.sfl-receipt-tokens')!
    expect(authDetail.children[0]!.classList.contains('sfl-receipt-cause')).toBe(true)
    expect(authDetail.children[0]!.querySelector('.sfl-bad-text')?.textContent).toBe('原因：密钥无效')
    expect(authDetail.children[1]!.classList.contains('sfl-receipt-meta')).toBe(true)
    expect(authDetail.children[1]!.textContent).toContain('没收到用量')
    expect(authDetail.children[1]!.textContent).toContain('自动分配')

    // 限流中：橙标签 + 橙原因，服务商建议等不带悬挂逗号、不在橙色节点里
    expect(items[1]!.querySelector('.sfl-receipt-tags .sfl-tag')?.getAttribute('data-tone')).toBe('warn')
    const rateCause=items[1]!.querySelector('.sfl-receipt-cause')!
    expect(rateCause.querySelector('.sfl-warn-text')?.textContent).toBe('原因：限流中')
    expect(rateCause.querySelector('[data-sfl="retry-after"]')?.textContent).toBe('服务商建议等 7 秒')
    expect(rateCause.querySelector('[data-sfl="retry-after"]')?.closest('.sfl-warn-text')).toBeNull()

    // 正常行：无 cause 行，只有 meta 行，用量与选路说明分开
    expect(items[2]!.querySelector('.sfl-receipt-cause')).toBeNull()
    expect(items[2]!.querySelector('.sfl-receipt-meta')?.textContent).toContain('输入 14,200（缓存 96%）· 输出 860')
    expect(items[2]!.querySelector('[data-sfl="route-reason"]')?.textContent).toBe('沿用原账号')
  })

  it('样式表放宽输入框排队小条上限、排队说明去整段橙字并解除窄窗强断词，强制高对比保边框',()=>{
    expect(css).toContain('.sfl-trigger[data-sfl-waiting][data-sfl-wait-compact=true]{padding:0 4px;gap:3px;max-width:min(196px,100%)}')
    expect(css).toContain('.sfl-trigger[data-sfl-waiting]{padding:0 4px;gap:3px;max-width:min(196px,100%)}')
    expect(css).toContain('.sfl [data-sfl="waiting"]{flex:1 0 100%;margin-top:4px;text-wrap:pretty;word-break:normal}')
    expect(css).toContain('.sfl :is(.sfl-acc-status,[data-sfl="waiting"])>span{color:inherit}')
    expect(css).toContain('.sfl-receipts li{display:grid;grid-template-columns:minmax(4.6em,auto) minmax(0,1fr) auto;align-items:start;')
    expect(css).toContain('.sfl-panel[data-sfl-narrow=true] .sfl-auto-next:not([data-sfl="waiting"]){text-wrap:balance;word-break:keep-all}')
    expect(css).toMatch(/@media\s*\(forced-colors:active\)\{[\s\S]*\.sfl\.sfl-pending-notice[\s\S]*\.sfl-fact-hint[\s\S]*\[data-sfl="waiting"\]/)
  })
})
