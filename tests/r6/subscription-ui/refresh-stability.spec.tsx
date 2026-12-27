// @vitest-environment jsdom
/** F06 0.2.3 · jsdom: refresh keeps readings, pick, focus, open details, editor input and the header in place;
 * answers apply in order and never cross sessions; remaining meters, one expiry hint, narrow and short rooms,
 * and spoken labels that match what the card shows. All views are in-memory LiveView objects. */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveCommand} from '../../../subscription/contracts.ts'
import {clock,type LiveViewExt} from '../../../subscription/client-live.tsx'
import {Dock} from '../../../subscription/client.tsx'
import {
  T0,cleanups,click,deferred,defaultPlan,fakeDirectory,iso,key,makeView,mountDock,poll,setViewport,
  statusesOf,tick,visibleText,type Deferred,
} from './fixture.tsx'
import {served} from './served.ts'
import {expectAccountActivity} from './account-activity.ts'

let container:HTMLDivElement

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,720)
  container=document.createElement('div')
  document.body.append(container)
})

afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  Object.defineProperty(window,'visualViewport',{configurable:true,value:undefined})
  vi.restoreAllMocks()
})

const goBtn=(p:Element)=>p.querySelector<HTMLButtonElement>('[data-sfl-route="go"]')!
const olBtn=(p:Element)=>p.querySelector<HTMLButtonElement>('[data-sfl-route="ollama"]')!
const goCard=(p:Element)=>p.querySelector<HTMLElement>('[data-sfl-line="go"]')!
const olCard=(p:Element)=>p.querySelector<HTMLElement>('[data-sfl-line="ollama"]')!
const status=(p:Element)=>p.querySelector('[data-sfl="status"]')!
const refreshBtn=(p:Element)=>p.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!

describe('真窗回归：未核实不等于冷却',()=>{
  it('DSH 恢复会话时只补读一次本机快照，不报断线、不发额度或模型请求',async()=>{
    let calls=0
    const d=await mountDock(container,makeView(),{handler:(_,current)=>{
      if(++calls===1)throw {code:'smart-flash/session-unavailable'}
      return current
    }})
    expect(d.trigger().textContent).toContain('读取中')
    await act(async()=>{await new Promise(r=>setTimeout(r,650))})
    expect(d.trigger().textContent).toBe('GoOllama')
    expect(d.sent).toEqual([{kind:'read'},{kind:'read'}])
  })

  it('重启后收起的端点摘要显示待刷新，管理页账号行同样写待刷新，不写限流中',async()=>{
    const plan=defaultPlan()
    const endpoints=statusesOf(plan,{
      'go-1':{state:'cooldown',checkState:'check'},
      'ollama-1':{state:'cooldown',checkState:'check'},
    })
    const d=await mountDock(container,makeView({meters:{},endpoints}))
    await click(d.trigger())
    const panel=d.panel()!
    const topology=panel.querySelector('[data-sfl="topology-details"]')!
    expect(topology.querySelector('summary')?.textContent).toContain('2 个待更新')
    expect(topology.textContent).not.toContain('冷却')
    await click(panel.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    for(const id of ['go-1','ollama-1']){
      const row=d.panel()!.querySelector('[data-sfl-endpoint="'+id+'"]')!
      const groupEl=row.closest('[data-sfl-group-edit]')!
      expect(row.querySelector('[data-sfl="endpoint-status"] .sfl-tag')?.textContent).toBe('待更新')
      expect(groupEl.querySelector('.sfl-acct-note')?.textContent??'').toBe('')
    }
  })

  it('只对实际暂停的接入点计限流，读不到用量的不误报',async()=>{
    const endpoints=statusesOf(defaultPlan(),{
      'ollama-1':{state:'cooldown',checkState:'cooldown',reason:'被限流',retryAtMs:T0+20_000},
    })
    const unread={eligible:false,readFailed:true as const,checkedAt:T0-5_000,reason:'额度查询超时'}
    const d=await mountDock(container,makeView({endpoints,meters:{...makeView().meters,go:unread}}))
    await click(d.trigger())
    const topology=d.panel()!.querySelector('[data-sfl="topology-details"]')!
    const line=topology.querySelector('summary')?.textContent
    expect(line).toContain('1 个限流中')
    expect(line).toContain('1 个待更新')
    expect(topology.querySelector('[data-sfl-endpoint="ollama-1"]')?.textContent).toMatch(/限流中 · 约 \d\d:\d\d:20 恢复/)
  })
})

/** A fake Host that owns its state: picks change it at once; a held command answers whatever snapshot the test
 * resolves it with (e.g. one computed before a pick), without changing what later reads return. */
function gated(initial:LiveViewExt) {
  let host=initial
  const gates:Partial<Record<LiveCommand['kind'],Deferred<LiveViewExt>[]>>={}
  const hold=(kind:LiveCommand['kind'])=>{const d=deferred<LiveViewExt>();(gates[kind]??=[]).push(d);return d}
  const handler=async(cmd:LiveCommand)=>{
    if(cmd.kind==='pick')host={...host,pick:cmd.value}
    const next=gates[cmd.kind]?.shift()
    if(next)return next.promise
    return host
  }
  return {hold,handler}
}

describe('0.2.3 · 刷新时焦点不跳、Esc 可收起、旧读数与选路不闪退',()=>{
  it('keeps the focused refresh button focused (aria-disabled, never disabled), shows progress, Esc closes mid-refresh',async()=>{
    const hostEsc=vi.fn()
    const onWinKey=(e:KeyboardEvent)=>{if(e.key==='Escape')hostEsc()}
    window.addEventListener('keydown',onWinKey)
    cleanups.push(()=>window.removeEventListener('keydown',onWinKey))
    const g=gated(makeView())
    const d=await mountDock(container,makeView(),{handler:g.handler})
    await click(d.trigger())
    const p=d.panel()!
    const btn=refreshBtn(p)
    const gate=g.hold('refresh')
    btn.focus()
    await click(btn)

    expect(d.sent.at(-1)).toEqual({kind:'refresh'})
    expect(btn.hasAttribute('disabled')).toBe(false)
    expect(btn.getAttribute('aria-disabled')).toBe('true')
    expect(btn.getAttribute('aria-busy')).toBe('true')
    expect(btn.getAttribute('aria-label')).toBe('刷新中…')
    expect(document.activeElement).toBe(btn)
    expect(status(p).textContent).toBe('正在刷新用量…')
    // Old readings stay on screen while the refresh runs
    expect(visibleText(goCard(p))).toContain('85%')
    expect(visibleText(olCard(p))).toContain('$18.50 / $20')
    expect(olCard(p).querySelector('[data-sfl="pool"]')?.textContent).toBe('余 92%')
    // A second click while busy sends nothing
    await click(btn)
    expect(d.sent.filter(c=>c.kind==='refresh')).toHaveLength(1)

    key(btn,'Escape')
    expect(d.panel()).toBeNull()
    expect(document.activeElement).toBe(d.trigger())
    expect(hostEsc).not.toHaveBeenCalled()

    await act(async()=>{gate.resolve(makeView({meters:{go:{eligible:true,checkedAt:T0,windows:[
      {key:'rolling',percent:40,resetsAt:iso(T0+3_600_000),status:'ok'}]}}}));await tick()})
    await click(d.trigger())
    expect(visibleText(goCard(d.panel()!))).toContain('60%')
    expect(refreshBtn(d.panel()!).hasAttribute('aria-disabled')).toBe(false)
  })

  it('Esc still steps back or closes when focus fell to <body>, and lost focus returns to the popover',async()=>{
    const hostEsc=vi.fn()
    const onWinKey=(e:KeyboardEvent)=>{if(e.key==='Escape')hostEsc()}
    window.addEventListener('keydown',onWinKey)
    cleanups.push(()=>window.removeEventListener('keydown',onWinKey))
    const d=await mountDock(container,makeView())
    await click(d.trigger())
    const p=d.panel()!

    // The focused control drops focus (e.g. replaced under it): focus comes back to the dialog.
    refreshBtn(p).focus()
    await act(async()=>{refreshBtn(p).blur();await Promise.resolve()})
    expect(document.activeElement).toBe(p)

    // On the editor page with focus on <body>: Esc goes back to the main page, not out.
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(p.getAttribute('data-sfl-page')).toBe('endpoints')
    act(()=>{(document.activeElement as HTMLElement).blur();document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))})
    expect(d.panel()?.getAttribute('data-sfl-page')).toBe('main')

    // Main page, focus on <body>: Esc closes and gives focus back to the trigger.
    act(()=>{(document.activeElement as HTMLElement|null)?.blur();document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))})
    expect(d.panel()).toBeNull()
    expect(document.activeElement).toBe(d.trigger())
    expect(hostEsc).not.toHaveBeenCalled()

    // IME composition on <body> is left alone
    await click(d.trigger())
    act(()=>{
      ;(document.activeElement as HTMLElement).blur()
      document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',isComposing:true,bubbles:true,cancelable:true}))
    })
    expect(d.panel()).not.toBeNull()
  })

  it('picks in two clicks while a refresh runs; the late refresh answer cannot flip the pick back',async()=>{
    const g=gated(makeView())
    const d=await mountDock(container,makeView(),{handler:g.handler})
    await click(d.trigger())
    const gate=g.hold('refresh')
    await click(refreshBtn(d.panel()!))
    expect(goBtn(d.panel()!).getAttribute('aria-disabled')).toBeNull()

    await click(goBtn(d.panel()!))
    expect(d.sent.map(c=>c.kind)).toEqual(['read','refresh','pick'])
    expect(d.panel()).toBeNull()
    expect(d.trigger().textContent).toContain('Go')

    // The refresh answer was computed before the pick: it is dropped and the state read once more.
    await act(async()=>{gate.resolve(makeView({pick:'auto'}));await tick()})
    expect(d.sent.at(-1)).toEqual({kind:'read'})
    expect(d.trigger().textContent).toContain('Go')
    expect(d.trigger().textContent).not.toContain('自动')
  })

  it('宿主仍带旧自动继续字段时，换线只标记目标线路，失败后解锁且不发旧命令',async()=>{
    const gate=deferred<LiveViewExt>()
    const view=makeView({goalResume:{on:true,dueAt:T0+1000}})
    const d=await mountDock(container,view,{handler:(cmd,current)=>cmd.kind==='pick'?gate.promise:current})
    await click(d.trigger())
    const panel=d.panel()!
    await click(goBtn(panel))
    expect(goBtn(panel).getAttribute('aria-busy')).toBe('true')
    expect(olBtn(panel).hasAttribute('aria-busy')).toBe(false)
    expect(olBtn(panel).getAttribute('aria-disabled')).toBe('true')
    await click(olBtn(panel))
    await act(async()=>{gate.reject(new Error('busy'));await tick()})
    expect(goBtn(panel).hasAttribute('aria-busy')).toBe(false)
    expect(olBtn(panel).hasAttribute('aria-disabled')).toBe(false)
    expect(d.sent.filter(cmd=>cmd.kind!=='read')).toEqual([{kind:'pick',value:'go'}])
  })

  it('drops an older read that lands after a newer pick (no flash of the previous pick)',async()=>{
    const g=gated(makeView())
    const d=await mountDock(container,makeView(),{handler:g.handler})
    await click(d.trigger())
    const late=g.hold('read')
    await poll(T0+10_000)
    expect(d.sent.at(-1)).toEqual({kind:'read'})
    await click(olBtn(d.panel()!))
    expect(d.trigger().textContent).toContain('Ollama')
    await act(async()=>{late.resolve(makeView({pick:'auto'}));await tick()})
    expect(d.trigger().textContent).toContain('Ollama')
  })

  it('keeps the same nodes, open <details>, focus and the editor input through refreshes and polls',async()=>{
    const view=makeView({receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-1_000,input:5,output:2}]})
    const d=await mountDock(container,view)
    await click(d.trigger())
    const p=d.panel()!
    const body=p.querySelector('[data-sfl="body"]')!
    const go=goBtn(p)
    const receipts=p.querySelector<HTMLElement>('[data-sfl="receipts"]')!
    const topo=p.querySelector<HTMLDetailsElement>('[data-sfl="topology-details"]')!
    topo.open=true
    go.focus()

    // A refresh whose answer adds a full endpoint and an issue: no element swap under the user.
    d.setView(makeView({...view,endpoints:statusesOf(defaultPlan(),{'go-1':{inFlight:2,groupInFlight:2,state:'full'}})}))
    await click(refreshBtn(p))
    await poll(T0+10_000)
    expect(p.querySelector('[data-sfl="body"]')).toBe(body)
    expect(goBtn(p)).toBe(go)
    expect(p.querySelector('[data-sfl="receipts"]')).toBe(receipts)
    expect(visibleText(receipts)).toContain('Go 主接入')
    expect(p.querySelector('[data-sfl="topology-details"]')).toBe(topo)
    expect(topo.open).toBe(true)

    // Editor: a poll with an equal plan keeps the text being typed and its focus
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const alias=p.querySelector<HTMLInputElement>('input.sfl-cell-alias')!
    const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!
    act(()=>{alias.focus();setter.call(alias,'go-typing');alias.dispatchEvent(new Event('input',{bubbles:true}))})
    d.setView({...d.current(),endpointPlan:structuredClone(d.current().endpointPlan)})
    await poll(T0+20_000)
    const again=p.querySelector<HTMLInputElement>('input.sfl-cell-alias')!
    expect(again).toBe(alias)
    expect(again.value).toBe('go-typing')
    expect(document.activeElement).toBe(alias)
  })

  it('shows refresh failure once, keeps the old readings, and retries from the same button',async()=>{
    let fail=true
    const d=await mountDock(container,makeView(),{handler:async(cmd,cur)=>{
      if(cmd.kind==='refresh'&&fail)throw Object.assign(new Error('x'),{code:'gateway/cancelled'})
      return cur
    }})
    await click(d.trigger())
    const p=d.panel()!
    await click(refreshBtn(p))
    expect(status(p).textContent).toBe('刷新失败：操作已取消')
    expect(status(p).getAttribute('data-tone')).toBe('warn')
    expect(refreshBtn(p).getAttribute('aria-label')).toBe('重试')
    expect(visibleText(goCard(p))).toContain('85%')
    expect(p.querySelectorAll('[role="alert"]')).toHaveLength(0)
    // The follow-up local read succeeds and does not hide the failure
    expect(d.sent.at(-1)).toEqual({kind:'read'})
    expect(status(p).textContent).toBe('刷新失败：操作已取消')

    fail=false
    await click(refreshBtn(p))
    expect(d.sent.filter(c=>c.kind==='refresh')).toHaveLength(2)
    expect(status(p).textContent).toBe('自动更新 · '+clock(T0-5_000))
    expect(refreshBtn(p).getAttribute('aria-label')).toBe('刷新用量')
  })

  it('a pick failure stays visible after the follow-up read until the user tries again',async()=>{
    let fail=true
    const d=await mountDock(container,makeView(),{handler:async(cmd,cur)=>{
      if(cmd.kind==='pick'&&fail)throw new Error('busy')
      return cmd.kind==='pick'?{...cur,pick:cmd.value}:cur
    }})
    await click(d.trigger())
    await click(goBtn(d.panel()!))
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="pick-error"]')?.textContent).toBe('busy')
    expect(goBtn(p).getAttribute('aria-pressed')).toBe('false')
    fail=false
    await click(goBtn(p))
    expect(d.panel()).toBeNull()
    expect(d.trigger().textContent).toContain('Go')
  })
})

describe('0.2.3 · 异步不串会话',()=>{
  it('a late answer for session A never shows in session B, and B starts clean',async()=>{
    const lateA=deferred<LiveViewExt>()
    let firstA=true
    const chA=vi.fn(async(_cmd:LiveCommand)=>{if(firstA){firstA=false;return lateA.promise};return served(makeView({pick:'ollama'}))})
    const chB=vi.fn(async(_cmd:LiveCommand)=>served(makeView({pick:'go'})))
    const dir=fakeDirectory(true)
    const root=createRoot(container)
    cleanups.push(()=>act(()=>root.unmount()))
    await act(async()=>{root.render(<Dock id="A" channel={chA} directory={dir} readOnly={false}/>);await tick()})
    const trigger=()=>container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
    expect(trigger().textContent).toContain('读取中')

    await act(async()=>{root.render(<Dock id="B" channel={chB} directory={dir} readOnly={false}/>);await tick()})
    expect(trigger().textContent).toContain('Go')
    await act(async()=>{lateA.resolve(served(makeView({pick:'ollama'})));await tick()})
    expect(trigger().textContent).toContain('Go')
    expect(trigger().getAttribute('data-sfl-pick')).toBe('go')
    expect(chA).toHaveBeenCalledTimes(1)
  })
})

describe('0.2.3 · 剩余额度显示、单处过期提示与读屏一致',()=>{
  it('renders Go reported 0 / 1 / 100 % used as 100% / 99% / 0% left with full / nearly full / empty cells',async()=>{
    const d=await mountDock(container,makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'订阅额度不足',windows:[
      {key:'rolling',percent:0,resetsAt:iso(T0+3_600_000),status:'ok'},
      {key:'weekly',percent:1,resetsAt:iso(T0+86_400_000),status:'ok'},
      {key:'monthly',percent:100,resetsAt:iso(T0+86_400_000*10),status:'ok'},
    ]}}}))
    await click(d.trigger())
    const p=d.panel()!
    const go=goCard(p)
    const cells=[...go.querySelectorAll<HTMLElement>('.sfl-qcell')]
    expect(cells.map(c=>c.querySelector('b')?.textContent)).toEqual(['100%','99%','0%'])
    const bars=cells.map(c=>c.querySelector<HTMLElement>('.sfl-qbar')!)
    expect(bars.map(b=>b.style.getPropertyValue('--sfl-fill'))).toEqual(['100.0%','99.0%','0.0%'])
    expect(bars.map(b=>b.getAttribute('data-kind'))).toEqual(['ok','ok','out'])
    const sr=go.querySelector('.sfl-sr')?.textContent??''
    expect(sr).toContain('5 小时剩余 100%')
    expect(sr).toContain('本周剩余 99%')
    expect(sr).toContain('本月剩余 0%（额度用完）')
    expect(visibleText(go)).toContain('99%')
    expect(goBtn(p).getAttribute('aria-label')).toBe('OpenCode Go：额度用完')
    expect(go.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('out')
    expect(go.querySelector('[data-sfl-account]')?.getAttribute('data-sfl-left')).toBe('0')
    expect(visibleText(go)).not.toContain('本月已用')
  })

  it('reverses the 0.2.2 native finding: unused Go windows were empty bars next to a nearly full Ollama bar',async()=>{
    const d=await mountDock(container,makeView({meters:{
      go:{eligible:true,checkedAt:T0-5_000,windows:['rolling','weekly','monthly'].map((k,i)=>({key:k,percent:0,resetsAt:iso(T0+(i+1)*86_400_000),status:'ok'}))},
      ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:57.8,allowanceUsd:60},
    }}))
    await click(d.trigger())
    const fill=(card:Element)=>[...card.querySelectorAll<HTMLElement>('.sfl-qcell .sfl-qbar')]
      .map(b=>b.style.getPropertyValue('--sfl-fill'))
    expect(fill(goCard(d.panel()!))).toEqual(['100.0%','100.0%','100.0%'])
    expect(fill(olCard(d.panel()!))).toEqual(['96.3%'])
    expect(visibleText(olCard(d.panel()!))).toContain('$57.80 / $60')
    expect(olCard(d.panel()!).querySelector('[data-sfl="pool"]')?.textContent).toBe('余 96%')
  })

  it('renders Ollama remaining money and share with the same bar, colours and direction as Go',async()=>{
    const d=await mountDock(container,makeView({meters:{
      go:{eligible:true,checkedAt:T0-5_000,windows:[{key:'rolling',percent:30,resetsAt:iso(T0+3_600_000),status:'ok'}]},
      ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:42,allowanceUsd:60},
    }}))
    await click(d.trigger())
    const p=d.panel()!
    const go=goCard(p)
    const ol=olCard(p)
    const goBar=go.querySelector<HTMLElement>('.sfl-qcell .sfl-qbar')!
    const olBar=ol.querySelector<HTMLElement>('.sfl-qcell .sfl-qbar')!
    expect(visibleText(ol)).toContain('$42.00 / $60')
    expect(ol.querySelector('[data-sfl="pool"]')?.textContent).toBe('余 70%')
    expect([goBar.style.getPropertyValue('--sfl-fill'),olBar.style.getPropertyValue('--sfl-fill')]).toEqual(['70.0%','70.0%'])
    expect([goBar.getAttribute('data-kind'),olBar.getAttribute('data-kind')]).toEqual(['ok','ok'])
    expect([go.querySelector('[data-sfl-account]')?.getAttribute('data-sfl-left'),ol.querySelector('[data-sfl-account]')?.getAttribute('data-sfl-left')]).toEqual(['70','70'])
    expect(ol.getAttribute('aria-label')).toBe('Ollama Cloud 余 70%')
    expect(ol.querySelector('.sfl-sr')?.textContent).toContain('套餐剩余 $42.00 / $60.00，70%')
  })

  it('says "needs refresh" once: stale rows and route buttons, status line names both, no expiry callout',async()=>{
    const d=await mountDock(container,makeView({pick:'go',meters:{
      go:{eligible:true,checkedAt:T0-300_000,windows:[{key:'rolling',percent:37,resetsAt:iso(T0+3_600_000),status:'ok'}]},
      ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:12,allowanceUsd:20},
    }}))
    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="actionable-issue"]')).toBeNull()
    expect(status(p).textContent).toBe('Go、Ollama 待更新 · '+clock(T0-300_000)+' 的用量 · 稍后自动更新')
    const shown=visibleText(p)
    expect(shown.match(/待更新/g)?.length).toBeGreaterThanOrEqual(3)
    expect(shown).not.toContain('显示的是上次的用量')
    expect(p.querySelector('[data-sfl-route="auto"]')?.getAttribute('aria-label')).toBe('自动：待更新')
    for(const [name,line,btn] of [['OpenCode Go',goCard(p),goBtn(p)],['Ollama Cloud',olCard(p),olBtn(p)]] as const){
      const row=line.querySelector('[data-sfl-account]')!
      expect(row.getAttribute('data-kind')).toBe('stale')
      expect(row.querySelector('[data-sfl="account-word"]')?.textContent).toBe('待更新')
      expect(btn.getAttribute('aria-label')).toBe(name+'：待更新')
      expect(visibleText(line)).not.toMatch(/可用/)
    }
    // Kept numbers, grey bars, and the same word on the trigger, the route button and the row
    expect(visibleText(goCard(p))).toContain('63%')
    expect(goCard(p).querySelector('.sfl-qcell .sfl-qbar')?.getAttribute('data-kind')).toBe('stale')
    expect(goBtn(p).getAttribute('aria-label')).toBe('OpenCode Go：待更新')
    expect(d.trigger().getAttribute('aria-label')).toContain('下次用 OpenCode Go（待更新）')
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
  })

  it('shows the Host stale reading greyed with its time and the failed try; no history means no numbers',async()=>{
    const d=await mountDock(container,makeView({pick:'go',meters:{
      go:{eligible:false,stale:true,checkedAt:T0-60_000,lastAttemptAt:T0-4_000,reason:'额度查询超时',
        windows:[{key:'rolling',percent:37,resetsAt:iso(T0+3_600_000),status:'ok'}]} as never,
      ollama:{eligible:false,checkedAt:T0-4_000,reason:'额度查询超时'},
    }}))
    await click(d.trigger())
    const p=d.panel()!
    const go=goCard(p)
    expect(goBtn(p).getAttribute('data-sfl-meter-state')).toBe('unknown')
    const goRow=go.querySelector('[data-sfl-account]')!
    expect(goRow.getAttribute('data-kind')).toBe('stale')
    expect(goRow.getAttribute('data-sfl-left')).toBe('63')
    expect(go.querySelector('.sfl-qcell b')?.textContent).toBe('63%')
    expect(visibleText(go)).not.toMatch(/可用/)
    expect(d.trigger().getAttribute('aria-label')).toContain('（待更新）')

    const ol=olCard(p)
    expect(ol.querySelectorAll('.sfl-qcell')).toHaveLength(0)
    expect(ol.querySelector('.sfl-qmoney')).toBeNull()
    expect(ol.querySelectorAll('[role="progressbar"]')).toHaveLength(0)
    expect(ol.querySelector('[data-sfl-account]')?.getAttribute('data-sfl-left')).toBe('unknown')
    expect(visibleText(ol)).not.toMatch(/\$0\.00|0%/)
    expect(olBtn(p).getAttribute('aria-label')).toBe('Ollama Cloud：待更新')
    const olRow=ol.querySelector('[data-sfl-account]')!
    expect(olRow.getAttribute('data-kind')).toBe('unknown')
    expect(olRow.querySelector('[data-sfl="account-word"]')?.textContent).toBe('待更新 · 没读到用量，会自动再查')
    // The header line and the route button name say the same word; the time lives in the status line
    expect(status(p).textContent).toBe('Go、Ollama 待更新 · '+clock(T0-60_000)+' 的用量 · 稍后自动更新')
    expect(visibleText(p)).not.toContain('读取失败')
  })

  it('does not repeat "both routes blocked" in a callout or a line word; the route buttons and numbers say it',async()=>{
    const d=await mountDock(container,makeView({meters:{
      go:{eligible:false,checkedAt:T0-5_000,reason:'订阅额度不足',windows:[{key:'rolling',percent:100,resetsAt:iso(T0+3_600_000),status:'ok'}]},
      ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
    }}))
    expect(d.trigger().querySelector('.sfl-dot')).toBeNull()
    expect([...d.trigger().querySelectorAll('.sfl-cell')].map(c=>c.getAttribute('data-kind'))).toEqual(['out','out'])
    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl="actionable-issue"]')).toBeNull()
    expect(p.querySelector('[data-sfl-route="auto"]')?.getAttribute('aria-label')).toBe('自动：额度用完')
    expect(goBtn(p).getAttribute('aria-label')).toBe('OpenCode Go：额度用完')
    expect(olBtn(p).getAttribute('aria-label')).toBe('Ollama Cloud：额度用完')
    for(const card of [goCard(p),olCard(p)])expect(visibleText(card)).not.toMatch(/不足/)
    expect(visibleText(olCard(p))).toContain('$0.00 / $20')
    expect(olCard(p).querySelector('[data-sfl="pool"]')?.textContent).toContain('余 0%')
  })

  it('names concurrency as in-flight, never as quota left',async()=>{
    const d=await mountDock(container,makeView({
      endpoints:statusesOf(defaultPlan(),{'go-1':{inFlight:2,groupInFlight:2,state:'full'}}),
    }))
    await click(d.trigger())
    const p=d.panel()!
    const go=goCard(p)
    // 0.5.0 INV-11.3：账号行直显真实在跑/上限 2/2，仍与剩余额度百分比分开，绝不把并发当成余量。
    expect(go.querySelector('.sfl-flight')).toBeNull()
    expect(p.querySelector('[data-sfl-parent-cap="go"]')?.textContent).toContain('在跑 2/')
    expect(go.querySelector('[data-sfl-account]')?.getAttribute('data-kind')).toBe('cur')
    expect(go.querySelector('[data-sfl="account-word"]')?.textContent).toBe('已满')
    expectAccountActivity(go.querySelector('[data-sfl-account]')!,2,2)
    expect(visibleText(go)).toContain('85%')
    expect(visibleText(p)).not.toMatch(/剩余 [0-9]+ ?路|剩余并发/)
  })

  it('gives every route an accessible name with its status and a description with the same numbers as the line',async()=>{
    const d=await mountDock(container,makeView())
    expect(d.trigger().getAttribute('aria-label')).toContain('下次用 自动（2 条线路都可用）')
    await click(d.trigger())
    const p=d.panel()!
    const auto=p.querySelector<HTMLButtonElement>('[data-sfl-route="auto"]')!
    expect(auto.getAttribute('aria-label')).toBe('自动：2 条线路都可用')
    expect(goBtn(p).getAttribute('aria-label')).toBe('OpenCode Go：可用')
    const goDesc=goCard(p).querySelector('.sfl-sr')?.textContent??''
    for(const part of ['5 小时剩余 85%','本周剩余 70%','本月剩余 80%'])expect(goDesc).toContain(part)
    expect(status(p).textContent).toBe('自动更新 · '+clock(T0-5_000))
    expect(olCard(p).querySelector('.sfl-sr')?.textContent).toContain('套餐剩余 $18.50 / $20.00，92%')
    expect(status(p).hasAttribute('role')).toBe(false)
    expect(p.querySelector('[data-sfl="status-live"]')?.getAttribute('role')).toBe('status')
  })
})

describe('0.2.3 · 窄窗、低高度与弹层高度稳定',()=>{
  it('takes its height from the blocks that are always there, capped by the room: a shorter answer does not move the header, and no old height is kept',async()=>{
    setViewport(1282,823)
    // jsdom has no layout: every always-present block (data-sfl-base) is 24px high.
    let chip=new DOMRect(1100,780,120,28)
    vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement):DOMRect{
      return this.matches('[data-sfl="trigger"]')?chip:this.hasAttribute('data-sfl-base')?new DOMRect(0,0,440,24):new DOMRect()
    })
    // The popover places itself on the next frame.
    const resized=()=>act(async()=>{
      window.dispatchEvent(new Event('resize'))
      await new Promise<void>(r=>{window.requestAnimationFrame(()=>r())})
    })
    const d=await mountDock(container,makeView({
      receipts:[{route:'go',endpointId:'go-1',label:'Go 主接入',provider:'opencode-go',state:'ok',at:T0-2_000,input:802,output:16}],
    }))
    await click(d.trigger())
    const p=d.panel()!
    const canvas=()=>Number.parseFloat(p.style.getPropertyValue('--canvas'))
    expect(p.style.bottom).toBe('51px')
    expect(p.style.maxHeight).toBe('760px')
    const opened=canvas()
    expect(opened).toBeGreaterThan(64)
    expect(opened).toBeLessThanOrEqual(520)
    expect(p.style.minHeight).toBe('')
    const head=p.querySelector('.sfl-head'),btn=refreshBtn(p)

    // The next answer lists no request, so the page is shorter: same height, same header, same button.
    expect(p.querySelector('[data-sfl="receipt-row"]')).not.toBeNull()
    d.setView(makeView())
    await click(btn)
    await resized()
    expect(p.querySelector('[data-sfl="receipt-row"]')).toBeNull()
    expect(canvas()).toBe(opened)
    expect(p.style.minHeight).toBe('')
    expect(p.querySelector('.sfl-head')).toBe(head)
    expect(refreshBtn(p)).toBe(btn)

    // Never more than the room, and back to the same height once there is room again.
    setViewport(1282,300);chip=new DOMRect(1100,260,120,28)
    await resized()
    expect(p.style.maxHeight).toBe('240px')
    expect(canvas()).toBe(240)
    expect(p.style.minHeight).toBe('')
    setViewport(1282,823);chip=new DOMRect(1100,780,120,28)
    await resized()
    expect(canvas()).toBe(opened)

    // The wider editor is measured afresh, and leaves nothing behind.
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    expect(p.style.width).toBe('596px')
    expect(canvas()).toBeGreaterThan(64)
    expect(canvas()).toBeLessThanOrEqual(600)
    expect(p.style.minHeight).toBe('')
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    expect(p.style.width).toBe('468px')
    expect(canvas()).toBe(opened)
    expect(p.style.minHeight).toBe('')
  })

  it('short room keeps all three segment buttons and close on the first screen; a tall room shows full lines again',async()=>{
    setViewport(420,300)
    const vv=Object.assign(new EventTarget(),{offsetLeft:0,offsetTop:0,width:420,height:300})
    Object.defineProperty(window,'visualViewport',{configurable:true,value:vv})
    const d=await mountDock(container,makeView())
    vi.spyOn(d.trigger(),'getBoundingClientRect').mockReturnValue(new DOMRect(340,262,32,28))
    await click(d.trigger())
    const p=d.panel()!
    expect(p.getAttribute('data-sfl-narrow')).toBe('true')
    expect(p.getAttribute('data-sfl-short')).toBe('true')
    expect(Number.parseFloat(p.style.maxHeight)).toBeLessThan(380)
    expect(p.querySelectorAll('button[data-sfl-route]')).toHaveLength(3)
    const segs=[...p.querySelectorAll<HTMLButtonElement>('[data-sfl="pick-seg"] button[data-sfl-route]')]
    expect(segs.map(b=>b.getAttribute('data-sfl-route'))).toEqual(['auto','go','ollama'])
    expect(p.querySelector('.sfl-head [data-sfl="close"]')).not.toBeNull()
    // Two clicks still switch
    await click(goBtn(p))
    expect(d.sent.at(-1)).toEqual({kind:'pick',value:'go'})
    expect(d.panel()).toBeNull()

    // A tall room shows full lines again
    vv.height=720;setViewport(420,720)
    vi.spyOn(d.trigger(),'getBoundingClientRect').mockReturnValue(new DOMRect(340,680,32,28))
    await click(d.trigger())
    expect(d.panel()!.getAttribute('data-sfl-short')).toBe('false')
  })
})
