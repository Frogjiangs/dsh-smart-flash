import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines } from '../../../subscription/lines.ts'
import { targetOf } from '../lite-router.ts'
import { MemoryStore, plan, signal, useClock } from '../routing/harness.ts'

const peak = Date.UTC(2027,0,4,2,0,10)
const lines: Lines[] = []
beforeEach(() => { useClock(); vi.setSystemTime(peak - 3_600_000) })
afterEach(() => { for (const l of lines.splice(0)) l.dispose(); vi.useRealTimers() })
function router() {
  const groups = ['go','ollama'].map(route => ({ id: route + '-g', route, limit: 3 }))
  const store = new MemoryStore(plan(groups, groups.map(g => ({ id: g.route + '-1', group:g.id, route:g.route, limit:3 }))))
  const l = new Lines({ store, registry:DEFAULT_REGISTRY, target:targetOf })
  lines.push(l)
  return l
}
async function send(l:Lines, estimate?:number, reported?:number, title=false, session='mine') {
  const s = await l.acquire(session, signal(), undefined, title?'session-title':undefined, {
    primary:!title, estimatedInputTokens:estimate, until:Date.now(), noQuotaWait:true,
  })
  expect(s.admit()).toBe(true)
  s.finish({state:'ok', ...reported===undefined ? {} : {usage:{inputTokens:reported,cacheReadTokens:0,outputTokens:5,totalTokens:reported+5}} })
  return s.endpointId
}
const view=(l:Lines)=>{
  const v=l.view('mine'),row=v.accounts!.find(a=>a.route==='go')!
  return { preferred:v.preferredEndpoint, go:row.idleReason, next:v.nextAuto?.group, peak:v.channels!.find(c=>c.id==='go')?.peakMultiplier }
}
async function fromGo(l:Lines, estimate?:number, reported?:number) {
  l.pick('mine','go')
  expect(await send(l,estimate,reported)).toBe('go-1')
  l.pick('mine','auto')
  vi.setSystemTime(peak)
}
it.each([
  [20_000, 20_000, 'ollama-1'], [150_000, 90_000, 'ollama-1'], [150_001, 10_000, 'go-1'],
  [undefined, 40_000, 'ollama-1'], [undefined, 210_000, 'go-1'],
] as const)('用上次请求估算 %s（服务商记账 %s）核对高峰预告和下一条实际线路',async (estimate,reported,dest)=>{
  const l=router()
  await fromGo(l,estimate,reported)
  const before=view(l)
  expect(await send(l,estimate??reported)).toBe(dest)
  expect(before.peak).toBe(2)
  expect(before.preferred).toBe(dest)
  expect(before.go==='peak-2x').toBe(dest==='ollama-1')
})
it.each(['order','ratio'] as const)('%s 模式不承诺避峰', async mode=>{
  const l=router()
  await fromGo(l,20_000)
  l.setSharePolicy({mode,order:['go-g','ollama-g'],weights:{'go-g':60,'ollama-g':40}})
  expect(view(l)).toMatchObject({preferred:'go-1',peak:2})
  expect(view(l).go).not.toBe('peak-2x')
  expect(await send(l,20_000)).toBe('go-1')
})
it('手选高峰套餐仍能用，换回自动时才预告这次避峰',async()=>{
  const l=router()
  await fromGo(l,20_000)
  l.pick('mine','go')
  expect(view(l).go).not.toBe('peak-2x')
  expect(await send(l,20_000)).toBe('go-1')
  l.pick('mine','auto')
  expect(view(l)).toMatchObject({preferred:'ollama-1',go:'peak-2x'})
})
it('长对话不被短标题的用量带偏，时段切换也不主动发请求', async()=>{
  const l=router()
  await fromGo(l,200_000,200_000)
  await send(l,500,500,true)
  const before=l.view('mine').receipts.length
  expect(view(l).preferred).toBe('go-1')
  expect(view(l).go).not.toBe('peak-2x')
  vi.setSystemTime(peak + 3_600_000 * 3)
  expect(view(l).peak).not.toBe(2)
  expect(l.view('mine').receipts.length).toBe(before)
})
it('非高峰线路没空位时，不把仍能接首句的高峰账号标成在避峰',async()=>{
  const l=router()
  await fromGo(l, 20_000,20_000)
  l.setLimitMode('ollama-g','fixed',1)
  l.pick('other','ollama')
  const busy=await l.acquire('other',signal(),undefined,undefined,{primary:true,until:Date.now()})
  expect(busy.admit()).toBe(true)
  expect(view(l)).toMatchObject({preferred:'go-1',peak:2})
  expect(view(l).go).not.toBe('peak-2x')
  busy.finish({state:'cancelled'})
  expect(view(l)).toMatchObject({preferred:'ollama-1',go:'peak-2x'})
})

it.each([false,true])('顺序里排在后面，实际因原账号或手选继续使用时，不再说先用别人，手选 %s', async manual=>{
  const l=router()
  await fromGo(l, 20_000,20_000)
  l.setSharePolicy({ mode:'order',order:['ollama-g','go-g'],weights:{} })
  if (manual) l.pick('mine','go')
  const state=view(l)
  expect(state.next).toBe('ollama-g')
  expect(await send(l,20_000)).toBe('go-1')
  expect(state.go).toBeUndefined()
  expect(l.view('new').accounts?.find(a=>a.route==='go')?.idleReason).toBe('order')
})
it('其他账号退回过这么长的请求时不预告避峰换去它',async()=>{
  const l=router()
  const first=await l.acquire('mine',signal(),undefined,undefined,{primary:true,estimatedInputTokens:10_000,excludeEndpoints:['go-1']})
  expect(first.endpointId).toBe('ollama-1')
  first.admit()
  first.finish({state:'refused',reason:'request'})
  await fromGo(l,20_000,20_000)
  expect(view(l).go).not.toBe('peak-2x')
  expect(view(l).preferred).toBe('go-1')
  expect(await send(l,20_000)).toBe('go-1')
})
