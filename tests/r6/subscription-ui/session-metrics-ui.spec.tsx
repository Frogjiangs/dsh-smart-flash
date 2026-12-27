// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {T0,cleanups,click,makeView,mountDock,setViewport} from './fixture.tsx'
import type {LiveReceiptExt} from '../../../subscription/client-live.tsx'
;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let container: HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(360,780)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const dispose of cleanups.splice(0))dispose()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})
const row=(p:Partial<LiveReceiptExt>={}):LiveReceiptExt=>({
  route:'go',endpointId:'go-1',provider:'opencode-go',label:'示例',at:T0,state:'ok',...p
})
async function open(receipts:LiveReceiptExt[]){
  const dock=await mountDock(container,makeView({receipts}))
  await click(dock.trigger())
  const panel=dock.panel()!
  return {dock,panel,info:panel.querySelector<HTMLDetailsElement>('[data-sfl="session-metrics"]')}
}
it('按完整摘要展示当前会话主请求，折叠和筛选都不发送命令',async()=>{
  const {dock,panel,info}=await open([
    row({input:9000,cacheRead:8100}),row({input:1000,cacheRead:0}),row({input:99}),
    row({state:'refused',refusal:'rate'}),row({input:100,cacheRead:100,auxiliary:true})
  ])
  expect(info).toBeTruthy()
  const sent=dock.sent.length
  expect(info!.open).toBe(false)
  expect(info!.querySelector('summary')!.textContent).toContain('至少 80.2% 来自缓存')
  await click(info!.querySelector('summary')!)
  expect(info!.open).toBe(true)
  expect(info!.textContent).toContain('8,100')
  expect(info!.textContent).toContain('10,099')
  expect(info!.textContent).toContain('订阅答完了 3 条，')
  expect(info!.textContent).toContain('，2 条有缓存数据')
  expect(info!.textContent).toContain('限流 1 次')
  await click(panel.querySelector<HTMLButtonElement>('[data-sfl="receipt-filter-issues"]')!)
  expect(panel.querySelector('[data-sfl="session-metrics"]')).toBeNull()
  expect(dock.sent).toHaveLength(sent)
})
it('没有有效的缓存读数时不展示假零',async()=>{
  const {info}=await open([row({input:155}),row({input:22})])
  expect(info?.textContent).toContain('没有缓存数据')
  expect(info?.textContent).not.toContain('0%')
})
it('只记录了辅助请求或付费请求时不虚构订阅统计',async()=>{
  const {info}=await open([row({auxiliary:true,input:100,cacheRead:60}),row({route:'deepseek-api',input:900,cacheRead:450})])
  expect(info).toBeNull()
})
