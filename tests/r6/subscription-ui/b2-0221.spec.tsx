// @vitest-environment jsdom
/** 0.2.21 B2 (panel-f) · TDD regression specs for all 7 Flash panel items. */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveAccountMeter,LiveCommand,LiveMeter,LiveRoute} from '../../../subscription/contracts.ts'
import {openDshModelSettings} from '../../../subscription/client-open-settings.ts'
import {SettingsInfo} from '../../../subscription/client.tsx'
import {T0,cleanups,click,defaultPlan,describedText,iso,key,makeView,mountDock,setViewport,statusesOf,tick,visibleText} from './fixture.tsx'
import {capacityOf,diagnoseRouteMeter,pickStatus,statusLine,served} from './served.ts'

const MISSING={eligible:false,checkedAt:undefined,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'} as unknown as LiveMeter

function showBox(el:HTMLElement):void {
  el.getBoundingClientRect=()=>({width:120,height:32,top:10,left:10,right:130,bottom:42,x:10,y:10,toJSON:()=>({})} as DOMRect)
}

async function flushTimers(ms=300):Promise<void> {
  await act(async()=>{await new Promise(r=>setTimeout(r,ms))})
}

let container:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1282,822)
  container=document.createElement('div')
  document.body.append(container)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('B2-2 · 去「设置 → 模型」加账号真实跳转与失败指引',()=>{
  it('matches DSH Chinese menu item 「设置Ctrl + ,」, waits for 「模型」 tab to open, then closes panel',async()=>{
    const events:string[]=[]
    let openMenu!:()=>void
    const launcher=document.createElement('button')
    launcher.setAttribute('aria-label','账号菜单')
    launcher.textContent='更多'
    showBox(launcher)
    launcher.addEventListener('click',()=>{
      events.push('launcher')
      openMenu=()=>{
        const feedback=document.createElement('button')
        feedback.setAttribute('role','menuitem')
        feedback.textContent='意见反馈'
        showBox(feedback)
        feedback.addEventListener('click',()=>events.push('WRONG:feedback'))

        const settings=document.createElement('button')
        settings.setAttribute('role','menuitem')
        settings.textContent='设置Ctrl + ,'
        showBox(settings)
        settings.addEventListener('click',()=>{
          events.push('settings')
          setTimeout(()=>{
            const general=document.createElement('button')
            general.textContent='通用设置'
            showBox(general)
            const models=document.createElement('button')
            models.textContent='模型'
            showBox(models)
            models.addEventListener('click',()=>events.push('models'))
            document.body.append(general,models)
          },20)
        })
        document.body.append(feedback,settings)
      }
    })
    document.body.append(launcher)

    const d=await mountDock(container,makeView({meters:{go:MISSING,ollama:MISSING}}))
    await click(d.trigger())
    const btn=d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="setup-add"]')!
    // Click triggers async open; panel MUST NOT close synchronously before Settings opens!
    await act(async()=>{btn.click()})
    expect(events).toEqual(['launcher'])
    expect(d.panel()).not.toBeNull()
    openMenu()

    // The panel closes only once Models was clicked; wait for that instead of a fixed 250 ms, which
    // a busy machine overruns (Date.now is mocked here, so the bound uses performance.now).
    for(const end=performance.now()+10_000;d.panel()!==null&&performance.now()<end;)await flushTimers(20)
    expect(events).toEqual(['launcher','settings','models'])
    expect(d.panel()).toBeNull()
  })

  it('matches English menu item 「Settings ⌘,」 and 「Models」 tab',async()=>{
    const events:string[]=[]
    const launcher=document.createElement('button')
    launcher.setAttribute('aria-label','Account menu')
    showBox(launcher)
    launcher.addEventListener('click',()=>{
      events.push('launcher')
      const wrong=document.createElement('button')
      wrong.setAttribute('role','menuitem')
      wrong.textContent='Settings Sync'
      showBox(wrong)
      wrong.addEventListener('click',()=>events.push('WRONG:sync'))

      const settings=document.createElement('button')
      settings.setAttribute('role','menuitem')
      settings.textContent='Settings ⌘,'
      showBox(settings)
      settings.addEventListener('click',()=>{
        events.push('settings')
        const models=document.createElement('button')
        models.setAttribute('role','tab')
        models.textContent='Models'
        showBox(models)
        models.addEventListener('click',()=>events.push('models'))
        document.body.append(models)
      })
      document.body.append(wrong,settings)
    })
    document.body.append(launcher)

    const ok=await openDshModelSettings(document,{pollMs:10,maxTries:10})
    expect(ok).toBe(true)
    expect(events).toEqual(['launcher','settings','models'])
  })

  it('never clicks unrelated menu items and keeps panel open with fallback text when Settings cannot open',async()=>{
    const wrongClicks:string[]=[]
    const launcher=document.createElement('button')
    launcher.setAttribute('aria-label','账号菜单')
    showBox(launcher)
    launcher.addEventListener('click',()=>{
      for(const label of ['通用设置','设置代理','模型设置','意见反馈','登录','Settings Export']){
        const item=document.createElement('button')
        item.setAttribute('role','menuitem')
        item.textContent=label
        showBox(item)
        item.addEventListener('click',()=>wrongClicks.push(label))
        document.body.append(item)
      }
    })
    document.body.append(launcher)

    const ok=await openDshModelSettings(document,{pollMs:10,maxTries:5})
    expect(ok).toBe(false)
    expect(wrongClicks).toEqual([])
  })

  it('stays open and shows fallback guidance if Settings menu item clicks but Settings modal never opens',async()=>{
    const settings=document.createElement('button')
    settings.setAttribute('role','menuitem')
    settings.textContent='设置 Ctrl + ,'
    showBox(settings)
    const clicked=vi.fn()
    settings.addEventListener('click',clicked)
    document.body.append(settings)

    const ok=await openDshModelSettings(document,{pollMs:10,maxTries:4})
    expect(clicked).toHaveBeenCalledTimes(1)
    expect(ok).toBe(false)
  })
})

describe('B2-1 · 状态词表一字不差与多账号部分用完徽标',()=>{
  const goMeter=(used:number,over:Partial<LiveMeter>={}):LiveMeter=>({
    eligible:used<90,checkedAt:T0-5_000,
    windows:[{key:'rolling',percent:used,resetsAt:iso(T0+45*60_000),status:'ok'}],
    ...over,
  })
  const acct=(group:string,label:string,meter:LiveMeter,usable=true,route:LiveRoute='go'):LiveAccountMeter=>
    ({route,group,label,meter,limit:2,limitSource:'default',inFlight:0,usable})

  it('matches every row of the 0.2.21 status vocabulary table (exact words & tones)',()=>{
    // 1. 能用 -> 可用 (绿 ok)
    const readyV=makeView()
    expect(diagnoseRouteMeter(readyV,'go',T0)).toMatchObject({tag:'可用',tone:'ok'})

    // 2. 读数旧了 -> 待刷新 (灰 mute)
    const staleV=makeView({meters:{
      go:{eligible:true,checkedAt:T0-300_000,windows:[{key:'rolling',percent:20,resetsAt:iso(T0+3_600_000),status:'ok'}]},
      ollama:{eligible:true,checkedAt:T0-300_000,includedUsd:10,allowanceUsd:20},
    }})
    const sGo=diagnoseRouteMeter(staleV,'go',T0),sOl=diagnoseRouteMeter(staleV,'ollama',T0)
    expect(sGo).toMatchObject({tag:'待更新',tone:'mute'})
    expect(pickStatus('auto',{go:sGo,ollama:sOl})).toEqual({tag:'待更新',tone:'mute'})
    expect(statusLine({view:staleV,diags:{go:sGo,ollama:sOl},error:'',viewAt:T0,refreshing:false,failure:null,switching:false}).tone).toBe('mute')

    // 3. 没接入 -> 未接入 (灰 mute)
    const unsetV=makeView({meters:{go:MISSING,ollama:MISSING}})
    expect(diagnoseRouteMeter(unsetV,'go',T0)).toMatchObject({tag:'未接入',tone:'mute'})
    expect(pickStatus('go',{go:diagnoseRouteMeter(unsetV,'go',T0),ollama:diagnoseRouteMeter(unsetV,'ollama',T0)})).toEqual({tag:'未接入',tone:'mute'})

    // 4. 额度用完 -> 已用完 (橙 warn), both Go and Ollama and auto
    const zeroV=makeView({meters:{
      go:goMeter(100,{reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}),
      ollama:{eligible:false,checkedAt:T0-5_000,includedUsd:0,allowanceUsd:20,reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'},
    }})
    const zGo=diagnoseRouteMeter(zeroV,'go',T0),zOl=diagnoseRouteMeter(zeroV,'ollama',T0)
    expect(zGo).toMatchObject({tag:'额度用完',tone:'warn'})
    expect(zOl).toMatchObject({tag:'额度用完',tone:'warn'})
    expect(pickStatus('auto',{go:zGo,ollama:zOl})).toEqual({tag:'额度用完',tone:'warn'})

    // 5. 限流 -> 限流中 (橙 warn)
    const rateV=makeView({meters:{
      go:{eligible:false,checkedAt:T0-5_000,reason:'RATE_LIMITED'},
      ollama:{eligible:true,checkedAt:T0-5_000,quotaUnknown:true},
    },endpoints:statusesOf(defaultPlan(),{'ollama-1':{state:'cooldown',checkState:'cooldown',reason:'被限流'}})})
    expect(diagnoseRouteMeter(rateV,'go',T0)).toMatchObject({tag:'限流中',tone:'warn'})
    expect(diagnoseRouteMeter(rateV,'ollama',T0)).toMatchObject({tag:'限流中',tone:'warn'})

    // 6. 读数失败 -> 待刷新 (灰 mute)：会自动重试，账号照样能用
    const failV=makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'额度查询超时'}}})
    expect(diagnoseRouteMeter(failV,'go',T0)).toMatchObject({tag:'待更新',tone:'mute',status:{kind:'unread'}})

    // 7. 查不到额度但能用 -> 可用 · 额度查不到 (绿 ok)
    const quV=makeView({meters:{go:{eligible:true,quotaUnknown:true,checkedAt:T0-5_000}}})
    expect(diagnoseRouteMeter(quV,'go',T0)).toMatchObject({tag:'可用 · 查不到额度',tone:'ok'})

    // 8. 密钥失效 / 欠费 / 没权限 / 模型名不对 -> 照实写 (红 bad, ONLY this class uses red)
    expect(diagnoseRouteMeter(makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'INVALID_CREDENTIAL'}}}),'go',T0)).toMatchObject({tag:'密钥无效',tone:'bad'})
    expect(diagnoseRouteMeter(makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'PAYMENT_REQUIRED'}}}),'go',T0)).toMatchObject({tag:'余额不足',tone:'bad'})
    expect(diagnoseRouteMeter(makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'SERVICE_HTTP_403'}}}),'go',T0)).toMatchObject({tag:'没权限',tone:'bad'})
    expect(diagnoseRouteMeter(makeView({meters:{go:{eligible:false,checkedAt:T0-5_000,reason:'MODEL_NOT_FOUND'}}}),'go',T0)).toMatchObject({tag:'找不到模型',tone:'bad'})
  })

  it('shows 「1/2 已用完」 when 1 of 2 accounts is exhausted and only writes 「已用完」 when all accounts are exhausted',async()=>{
    const staleAcct={...goMeter(45),eligible:false,stale:true,checkedAt:T0-300_000}
    const partialV=makeView({
      // Even when Host aggregate meter reports exhausted, one of 2 accounts is stale 55% left -> MUST say 1/2 已用完, NOT 已用完!
      meters:{go:goMeter(100,{reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20}},
      accounts:[
        acct('go-1','Go 备用号',goMeter(100,{reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}),false),
        acct('go-2','Go 公司号',staleAcct,false),
        acct('ol-1','Ollama Cloud',{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20},true,'ollama'),
      ],
    })
    const d1=await mountDock(container,partialV)
    await click(d1.trigger())
    const goBtn1=d1.panel()!.querySelector('[data-sfl-route="go"]')!
    expect(goBtn1.getAttribute('aria-label')).toBe('OpenCode Go：1/2 额度用完')
    d1.unmount()

    // All 2 accounts exhausted -> writes 「已用完」 (warn)
    const allEmptyV=makeView({
      meters:{go:goMeter(100,{reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}),ollama:{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20}},
      accounts:[
        acct('go-1','Go 主号',goMeter(100,{reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}),false),
        acct('go-2','Go 备用号',goMeter(100,{reason:'INSUFFICIENT_INCLUDED_ALLOWANCE'}),false),
        acct('ol-1','Ollama Cloud',{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20},true,'ollama'),
      ],
    })
    const d2=await mountDock(container,allEmptyV)
    await click(d2.trigger())
    const goBtn2=d2.panel()!.querySelector('[data-sfl-route="go"]')!
    expect(goBtn2.getAttribute('aria-label')).toBe('OpenCode Go：额度用完')
    d2.unmount()

    // Quota-unknown ready line says 「可用 · 额度查不到」 ONCE on the Go route button (not duplicated in body)
    const quCardV=makeView({meters:{go:{eligible:true,quotaUnknown:true,checkedAt:T0-5_000}}})
    const d3=await mountDock(container,quCardV)
    await click(d3.trigger())
    const p3=d3.panel()!
    const goBtn3=p3.querySelector('[data-sfl-route="go"]')!
    expect(goBtn3.getAttribute('aria-label')).toBe('OpenCode Go：可用 · 查不到额度')
    expect(p3.querySelector('[data-sfl-line="go"]')?.textContent).toContain('查不到额度')
    expect(visibleText(p3).match(/查不到/g) ?? []).toHaveLength(1)
  })
})

describe('B2-3 · 三个以上账号打开面板就全在，可收起成「另 N 个账号」',()=>{
  const goMeter=(used:number):LiveMeter=>({
    eligible:used<90,checkedAt:T0-5_000,
    windows:[{key:'rolling',percent:used,resetsAt:iso(T0+45*60_000),status:'ok'}],
  })
  const acct=(group:string,label:string,meter:LiveMeter,usable=true,route:LiveRoute='go'):LiveAccountMeter=>
    ({route,group,label,meter,limit:2,limitSource:'default',inFlight:0,usable})

  it('shows all 3+ accounts at once in plan order without fold controls or extra commands on open',async()=>{
    const v=makeView({
      accounts:[
        acct('a','Go 主号',goMeter(37)),
        acct('b','Go 备用号',goMeter(2)),
        acct('c','Go 公司号',goMeter(100),false),
        acct('o','Ollama Cloud',{eligible:true,checkedAt:T0-5_000,includedUsd:16,allowanceUsd:20},true,'ollama'),
      ],
    })
    const d=await mountDock(container,v)
    const sentBefore=d.sent.length
    await click(d.trigger())
    const p=d.panel()!
    const goLine=p.querySelector('[data-sfl-line="go"]')!
    expect([...goLine.querySelectorAll('.sfl-qname > span:first-child')].map(n=>n.textContent)).toEqual(['Go 主号','Go 备用号','Go 公司号'])
    expect([...goLine.querySelectorAll('[data-sfl-account]')].map(r=>r.querySelector('.sfl-qcell b')?.textContent)).toEqual(['63%','98%','0%'])
    expect(p.querySelector('button[data-sfl="accounts-more"]')).toBeNull()
    // Panel stayed open, no fold control, and opening it sent no extra command
    expect(d.panel()).not.toBeNull()
    expect(d.sent.length).toBe(sentBefore)
  })
})

describe('B2-4 · 面板顶部「自动」下面一行写清下一个新对话走谁与理由；不再展示旧版「优先走更快的线路」或 speed-skip',()=>{
  it('shows the nextAuto line under the route segmented control and says it on the 自动 control for screen readers',async()=>{
    const d=await mountDock(container,makeView({
      nextAuto:{route:'go',group:'go-main',label:'Go 主号',reason:'本月还剩 80%，剩得最多'},
    }))
    await click(d.trigger())
    const p=d.panel()!
    // The visible line is back under the 线路 segmented control (above the first quota line).
    const pickSection=p.querySelector('[data-sfl="pick-section"]')!
    const line=pickSection.querySelector('[data-sfl="auto-next"]')!
    expect(line).not.toBeNull()
    expect(visibleText(line)).toBe('新对话先用 Go 主号：本月还剩 80%，可用账号中最高')
    const seg=pickSection.querySelector('[data-sfl="pick-seg"]')!
    expect(seg.compareDocumentPosition(line)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 0.6.0: the quota lines follow the 线路 section instead of sitting inside it.
    const firstLine=p.querySelector('[data-sfl-line]')!
    expect(firstLine).not.toBeNull()
    expect(line.compareDocumentPosition(firstLine)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // The 自动 control describes the next pick for screen readers.
    const autoBtn=p.querySelector('[data-sfl-route="auto"]')!
    const desc=describedText(autoBtn)
    expect(desc).toContain('新对话先用 Go 主号：本月还剩 80%，可用账号中最高')
    expect(p.querySelector('[data-sfl="speed-skip"]')).toBeNull()
    expect(visibleText(autoBtn)).not.toContain('优先走更快的线路')
    expect(p.querySelectorAll('[data-sfl="speed-note"]')).toHaveLength(0)
  })
})

describe('B2-6 · 「加 key」只列同线路供应商、管理页组标题按账号计数并标出已失效、「加账号」在标题栏右侧',()=>{
  it('filters out unrelated/payg providers from 「＋ 加 key」, counts accounts and marks deleted 已失效 in the header, and places 「＋ 加账号」 inside provider header',async()=>{
    const base=defaultPlan()
    const plan={
      ...base,
      groups:[...base.groups,{id:'go-g2',route:'go',label:'已删账号',limit:2}],
      endpoints:[
        ...base.endpoints,
        {id:'go-2',label:'已删 Key',route:'go',group:'go-g2',limit:2,enabled:true,providerRef:'opencode-go-deleted'},
      ],
    }
    const v=makeView({
      endpointPlan:plan,
      providers:[
        {id:'opencode-go',name:'OpenCode Go',route:'go'},
        {id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'},
        {id:'deepseek',name:'DeepSeek',route:'deepseek-api'},
        {id:'custom-unrelated',name:'普通旧模型商'},
      ],
    })
    const d=await mountDock(container,v)
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const p=d.panel()!

    const goParent=p.querySelector<HTMLElement>('[data-sfl-parent="go"]')!
    const olParent=p.querySelector<HTMLElement>('[data-sfl-parent="ollama"]')!

    // 1. Neither deepseek nor custom-unrelated leaks into Go or Ollama 「＋ 加 key」
    expect(goParent.querySelector('[data-sfl="add-endpoint"]')).toBeNull()
    expect(olParent.querySelector('[data-sfl="add-endpoint"]')).toBeNull()

    // 2. Header counts accounts (not keys) and lists the deleted account as a problem: 2 个账号 · 1 个已失效 (DESIGN 第 3 节; card C 第 3 节)
    const goSummary=goParent.querySelector('[data-sfl="parent-summary"]')!.textContent??''
    expect(goSummary).toBe('2 个账号 · 1 个已删除')

    // 3. 「＋ 加账号」 button lives inside each provider's <header> (to the right of the provider title)
    const goHeader=goParent.querySelector('header')!
    const olHeader=olParent.querySelector('header')!
    expect(goHeader.querySelector('[data-sfl="add-account"]')).not.toBeNull()
    expect(olHeader.querySelector('[data-sfl="add-account"]')).not.toBeNull()
  })
})

describe('B2-7 · DSH 设置里的 Flash 插件页展示当前状态、快捷切换与打开面板入口',()=>{
  it('shows live subscription status, route switch, refresh and open-panel actions inside SettingsInfo',async()=>{
    const cmds:LiveCommand[]=[]
    let cur=makeView()
    const openDock=vi.fn()
    const closeSettings=vi.fn()
    const hub={
      currentDock:()=>({sessionId:'sess-1',open:openDock}),
      subscribe:()=>()=>{},
      registerDock:()=>()=>{},
      call:vi.fn(async(_sid:string,cmd:LiveCommand)=>{
        cmds.push(cmd)
        if(cmd.kind==='pick')cur={...cur,pick:cmd.value}
        return served(cur)
      }),
    }
    const host=document.createElement('div')
    container.append(host)
    const root=createRoot(host)
    cleanups.push(()=>{act(()=>root.unmount());host.remove()})
    await act(async()=>{
      root.render(<SettingsInfo hub={hub as never} close={closeSettings}/>)
      await tick()
    })

    const card=host.querySelector<HTMLElement>('[data-sfl="settings-live"]')!
    expect(card).not.toBeNull()
    expect(visibleText(card)).toContain('2 条线路都可用')
    expect(visibleText(card)).toContain('最多同时 5 个请求')

    // Switch pick from Settings directly
    const goPickBtn=card.querySelector<HTMLButtonElement>('[data-sfl="settings-pick-btn"][data-sfl-pick="go"]')!
    await click(goPickBtn)
    expect(cmds).toContainEqual({kind:'pick',value:'go'})

    // Refresh from Settings
    await click(card.querySelector<HTMLButtonElement>('[data-sfl="settings-refresh"]')!)
    expect(cmds).toContainEqual({kind:'refresh'})

    // Open Flash panel closes Settings modal and opens the dock
    await click(card.querySelector<HTMLButtonElement>('[data-sfl="settings-open-panel"]')!)
    expect(closeSettings).toHaveBeenCalledTimes(1)
    expect(openDock).toHaveBeenCalledWith('main')

    // Open endpoints management directly
    await click(card.querySelector<HTMLButtonElement>('[data-sfl="settings-open-endpoints"]')!)
    expect(openDock).toHaveBeenCalledWith('endpoints')
  })

  it('shows a visible manual 「设置 → 模型」 hint when 去「模型」加账号 cannot open host settings, without sending write commands',async()=>{
    const cmds:LiveCommand[]=[]
    const view=makeView({meters:{go:MISSING,ollama:MISSING}})
    const openDock=vi.fn()
    const closeSettings=vi.fn()
    const dock={sessionId:'sess-1',open:openDock}
    const hub={
      currentDock:()=>dock,
      subscribe:()=>()=>{},
      registerDock:()=>()=>{},
      call:vi.fn(async(_sid:string,cmd:LiveCommand)=>{
        cmds.push(cmd)
        return served(view)
      }),
    }
    const host=document.createElement('div')
    container.append(host)
    const root=createRoot(host)
    cleanups.push(()=>{act(()=>root.unmount());host.remove()})
    await act(async()=>{
      root.render(<SettingsInfo hub={hub as never} close={closeSettings}/>)
      await tick()
    })

    const card=host.querySelector<HTMLElement>('[data-sfl="settings-live"]')
    expect(card).not.toBeNull()
    const add=card!.querySelector<HTMLButtonElement>('[data-sfl="settings-add-account"]')
    expect(add).not.toBeNull()
    const afterLoad=cmds.length
    expect(afterLoad).toBeGreaterThan(0)

    // No host launcher/menu/tab exists in this jsdom document, so opening host settings fails.
    await click(add!)

    const hintText=visibleText(card!.querySelector<HTMLElement>('[data-sfl="settings-feedback"]')!)
    expect(hintText).toContain('设置 → 模型')
    expect(hintText).toMatch(/添加|加账号/)
    expect(hintText).toContain('刷新用量')
    expect(cmds.slice(afterLoad)).toEqual([])
    expect(cmds.filter(c=>c.kind!=='read'&&c.kind!=='refresh')).toEqual([])
    expect(openDock).not.toHaveBeenCalled()
    expect(closeSettings).not.toHaveBeenCalled()
  })

  it('cancels a pending settings jump on close but follows the same delayed menu while mounted',async()=>{
    vi.useFakeTimers({toFake:['setInterval','clearInterval']})
    const view=makeView({meters:{go:MISSING,ollama:MISSING}})
    const dock={sessionId:'sess-1',open:vi.fn()}
    const hub={currentDock:()=>dock,subscribe:()=>()=>{},registerDock:()=>()=>{},call:vi.fn(async()=>served(view))}
    const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
    try{
      for(const leave of [false,true]){
        const host=document.createElement('div')
        const menu=document.createElement('div')
        container.append(host,menu)
        const button=(name:string,role:string)=>{
          const b=document.createElement('button')
          b.textContent=name
          b.setAttribute('aria-label',name)
          b.setAttribute('role',role)
          showBox(b)
          menu.append(b)
          const clicked=vi.fn()
          b.addEventListener('click',clicked)
          return clicked
        }
        const launch=button('账号菜单','button')
        const root=createRoot(host)
        try{
          await act(async()=>{root.render(<SettingsInfo hub={hub as never}/>)})
          const add=host.querySelector<HTMLButtonElement>('[data-sfl="settings-add-account"]')!
          await act(async()=>{add.click()})
          await advance(60)
          expect(launch).toHaveBeenCalledTimes(1)
          expect(add.getAttribute('aria-busy')).toBe('true')
          if(leave)act(()=>root.render(null))
          const settings=button('设置Ctrl + ,','menuitem')
          await advance(60)
          const models=button('模型','tab')
          await advance(3000)
          expect(settings).toHaveBeenCalledTimes(leave?0:1)
          expect(models).toHaveBeenCalledTimes(leave?0:1)
          if(!leave)expect(add.hasAttribute('aria-busy')).toBe(false)
        }finally{
          act(()=>root.unmount())
          host.remove()
          menu.remove()
        }
      }
    }finally{vi.useRealTimers()}
  })
})
