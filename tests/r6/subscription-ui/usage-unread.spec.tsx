// @vitest-environment jsdom
/**
 * 读不到用量不等于限流：只有服务商真的拒绝（429）才写「限流中」。
 * 主面板、输入栏小条、管理页用同一份假数据，在一道题里一起看。
 */
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {asLiveView} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,defaultPlan,goUsed,makeView,mountDock,setViewport,statusesOf,view3} from './fixture.tsx'

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,800)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

/** lines.ts #read 第一次就失败时写下的读数：没有数字，只有原因。账号本身没停，接入点仍是 ready。 */
const neverRead=(reason:string):LiveMeter=>({eligible:false,reason,checkedAt:T0-5_000,readFailed:true})
/** 读到过、后来失败：旧数字留着，标成过期。 */
const readBefore:LiveMeter={...goUsed(36,20,10),reason:'fetch failed',readFailed:true,stale:true,lastAttemptAt:T0-4_000}

// 后两个是查用量的网页自己回 429、503：说的是查询，不是这条线路。
it.each(['fetch failed','额度读不到','没读到用量','The operation was aborted due to timeout','SERVICE_HTTP_429','SERVICE_HTTP_503'])('第一次读用量就失败（%s）：三处都写待刷新，真限流的号照写',async reason=>{
  const d=await mountDock(container,asLiveView(view3({a:neverRead(reason),b:readBefore,c:goUsed(10,20,15)},{pick:'go'},{
    'go-c1':{state:'cooldown',checkState:'cooldown',reason:'被限流',retryAtMs:T0+30_000},
  })))
  const chip=d.trigger()
  // 输入栏：没有读数的号是空灰格，只点名真限流的三号。
  expect([...chip.querySelectorAll('.sfl-cell')].map(c=>c.getAttribute('data-kind'))).toEqual(['unknown','stale','lim'])
  expect(chip.textContent).toContain('三号 限流中')
  expect(chip.textContent).not.toMatch(/主号|个限流中/)
  expect(chip.getAttribute('aria-label')).toContain('主号：待更新 · 没读到用量，会自动再查')

  await click(chip)
  const row=(g:string)=>d.panel()!.querySelector(`[data-sfl-account="${g}"]`)!
  const word=(g:string)=>row(g).querySelector('[data-sfl="account-word"]')
  expect(word('go-a')?.textContent).toBe('待更新 · 没读到用量，会自动再查')
  expect(word('go-a')?.getAttribute('data-tone')).toBe('mute')
  expect(word('go-b')?.textContent).toBe('待更新 · 没读到用量，会自动再查')
  expect(row('go-b').getAttribute('data-sfl-left')).toBe('64')
  expect(word('go-c')?.textContent).toMatch(/^限流中 · 约 /)

  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  const go=d.panel()!.querySelector('[data-sfl-parent="go"]')!
  const manage=(g:string)=>go.querySelector(`[data-sfl-group-edit="${g}"] [data-sfl="endpoint-status"]`)?.textContent
  // 管理页和主面板用同一个词。读不到的剩余写「—」。
  expect(manage('go-a')).toBe('待更新')
  expect(go.querySelector('[data-sfl-group-edit="go-a"] [data-sfl="account-remain"]')?.textContent).toBe('—')
  expect(manage('go-b')).toBe('待更新')
  expect(manage('go-c')).toBe('限流中')
  expect(go.querySelector('[data-sfl="parent-summary"]')?.textContent).toBe('3 个账号 · 1 个限流中 · 2 个待更新')
})

it.each(['fetch failed','SERVICE_HTTP_429','SERVICE_HTTP_503'])('只有一个号、又读不到用量（%s）：提示框不说线路坏了，也不说不能发',async reason=>{
  for(const pick of ['go','auto'] as const){
    const d=await mountDock(container,asLiveView(makeView({pick,meters:{go:neverRead(reason)},
      endpoints:statusesOf(defaultPlan(),{'ollama-1':{state:'disabled'}})})))
    await click(d.trigger())
    const text=d.panel()!.querySelector('[data-sfl="actionable-issue"]')?.textContent??''
    expect(text,pick).toBe('')
    expect(d.panel()!.querySelector('[data-sfl-account] [data-sfl="account-word"]')?.textContent,pick).toBe('待更新 · 没读到用量，会自动再查')
    for(const fn of cleanups.splice(0))fn()
  }
})

it('服务商说额度用完：主面板、管理页、输入栏都写已用完，不写限流',async()=>{
  const until=T0+30*60_000
  const d=await mountDock(container,asLiveView(view3({a:goUsed(60,20,10),b:goUsed(10,10,10),c:goUsed(10,20,15)},{pick:'go'},{
    'go-a1':{state:'cooldown',checkState:'cooldown',reason:'额度用完',retryAtMs:until},
  })))
  expect(d.trigger().getAttribute('aria-label')).toMatch(/主号：额度用完/)
  await click(d.trigger())
  expect(d.panel()!.querySelector('[data-sfl-account="go-a"] [data-sfl="account-word"]')?.textContent).toMatch(/^额度用完 · /)
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  const go=d.panel()!.querySelector('[data-sfl-parent="go"]')!
  expect(go.querySelector('[data-sfl-group-edit="go-a"] [data-sfl="endpoint-status"]')?.textContent).toBe('额度用完')
  expect(go.querySelector('[data-sfl="parent-summary"]')?.textContent).toBe('3 个账号 · 1 个额度用完')
})
