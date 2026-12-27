// @vitest-environment jsdom
/** 0.2.25 「平时怎么分」 UI tests (red -> green):
 * - Top-of-management-page 3-way selector (按本月余额平分 / 按我定的比例 / 按顺序), immediate commit, keyboard support
 * - Ratio sliders (0..100 step 10, default 50, converted %, 0=fallback, all-0=equal, keyboard adjustable)
 * - Order list (accessible 上移/下移 buttons, PAYG/official excluded)
 * - Main panel 「自动」 button's spoken nextAuto sentence + each account row's own window/money numbers */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {EndpointPlan} from '../../../src/endpoints.ts'
import type {LiveAccountMeter,LiveCommand,LiveMeter,LiveSharePolicy} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,describedText,iso,key,makeView,mountDock,setViewport,statusesOf,tick,visibleText} from './fixture.tsx'

function threeSubAndPaygPlan():EndpointPlan {
  return {
    revision:3,
    groups:[
      {id:'go-main',route:'go',label:'Go 主号',limit:2},
      {id:'go-sub',route:'go',label:'Go 备用号',limit:2},
      {id:'ollama-main',route:'ollama',label:'Ollama Cloud',limit:3},
      {id:'deepseek-main',route:'deepseek-api',label:'DeepSeek 按量',limit:2},
      {id:'official-main',route:'official',label:'官方占位',limit:1},
    ],
    endpoints:[
      {id:'go-1',label:'Go 主号',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go'},
      {id:'go-2',label:'Go 备用号',route:'go',group:'go-sub',limit:2,enabled:true,providerRef:'opencode-go-2'},
      {id:'ollama-1',label:'Ollama Cloud',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
      {id:'ds-1',label:'DeepSeek 按量',route:'deepseek-api',group:'deepseek-main',limit:2,enabled:true,paidApproved:true,providerRef:'deepseek'},
      {id:'official-1',label:'官方占位',route:'official',group:'official-main',limit:1,enabled:false},
    ],
  }
}

const goMeter=(rolling:number,monthly:number):LiveMeter=>({
  eligible:true,checkedAt:T0-5_000,
  windows:[
    {key:'rolling',percent:rolling,resetsAt:iso(T0+3*3_600_000),status:'ok'},
    {key:'weekly',percent:10,resetsAt:iso(T0+5*86_400_000),status:'ok'},
    {key:'monthly',percent:monthly,resetsAt:iso(T0+15*86_400_000),status:'ok'},
  ],
})

const ollamaMeter=(includedUsd:number,allowanceUsd=60):LiveMeter=>({
  eligible:true,checkedAt:T0-5_000,includedUsd,allowanceUsd,
})

function shareView(over:Partial<LiveViewExt>={}):LiveViewExt {
  const endpointPlan=threeSubAndPaygPlan()
  const accounts:LiveAccountMeter[]=[
    {route:'go',group:'go-main',label:'Go 主号',meter:goMeter(12,4),limit:2,limitSource:'default',inFlight:0,usable:true},
    {route:'go',group:'go-sub',label:'Go 备用号',meter:goMeter(8,4),limit:2,limitSource:'default',inFlight:0,usable:true,autoNext:true},
    {route:'ollama',group:'ollama-main',label:'Ollama Cloud',meter:ollamaMeter(52.5,60),limit:3,limitSource:'official',inFlight:0,usable:true},
    {route:'deepseek-api',group:'deepseek-main',label:'DeepSeek 按量',meter:{eligible:true,checkedAt:T0-5_000,quotaUnknown:true},limit:2,limitSource:'default',inFlight:0,usable:true},
  ]
  return makeView({
    endpointPlan,
    endpoints:statusesOf(endpointPlan),
    channels:[
      {id:'go',name:'OpenCode Go',shortName:'Go',billing:'subscription',quota:'opencode-go',enabled:true,autoEnrolled:true,limit:4,limitSource:'default'},
      {id:'ollama',name:'Ollama Cloud',shortName:'Ollama',billing:'subscription',quota:'ollama',enabled:true,autoEnrolled:true,limit:3,limitSource:'official'},
      {id:'deepseek-api',name:'DeepSeek 按量',shortName:'DeepSeek',billing:'payg',quota:'none',enabled:true,autoEnrolled:false,paidApproved:true,limit:2,limitSource:'default'},
    ],
    meters:{
      go:accounts[1]!.meter!,
      ollama:accounts[2]!.meter!,
      'deepseek-api':accounts[3]!.meter!,
    },
    accounts,
    sharePolicy:{mode:'balance',weights:{},order:[],counts:{}},
    nextAuto:{route:'go',group:'go-sub',label:'Go 备用号',reason:'本月还剩 96%，剩得最多'},
    speedNote:'Ollama 更快（1.1 秒，Go 2.6 秒开始回答）',
    ...over,
  })
}

async function openManage(d:Awaited<ReturnType<typeof mountDock>>) {
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

function setRangeValue(input:HTMLInputElement,val:number):void {
  const desc=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')
  desc?.set?.call(input,String(val))
  input.dispatchEvent(new Event('input',{bubbles:true}))
  input.dispatchEvent(new Event('change',{bubbles:true}))
}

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

describe('0.2.25 · 管理页「平时怎么分」设置',()=>{
  it('places 「平时怎么分」 between the total limit and the account list in 「管理线路和账号」 with 3 concise mode descriptions and commits mode switches immediately',async()=>{
    const cmds:LiveCommand[]=[]
    const d=await mountDock(container,shareView(),{
      handler:(cmd,cur)=>{
        cmds.push(cmd)
        if(cmd.kind==='setSharePolicy'){
          const next:LiveSharePolicy={
            mode:cmd.policy.mode,
            weights:cmd.policy.weights??cur.sharePolicy?.weights??{},
            order:cmd.policy.order??cur.sharePolicy?.order??[],
            counts:cur.sharePolicy?.counts??{},
          }
          return {...cur,sharePolicy:next}
        }
        return cur
      },
    })
    const p=await openManage(d)

    // 0.6.0 三合一管理页：从上到下「总上限 → 平时怎么分 → 账号列表 → 后台选项」（原 0.3.2 卡 E 是账号列表在前）。
    const sec=p.querySelector<HTMLElement>('[data-sfl="share-policy"]')!
    const parts=[...sec.parentElement!.children].map(e=>e.getAttribute('data-sfl'))
    const at=parts.indexOf('share-policy')
    expect(parts.slice(at-1,at+2)).toEqual(['manage-total-limit','share-policy','endpoint-editor'])
    const bg=parts.indexOf('background-settings')
    if(bg>=0)expect(bg).toBeGreaterThan(at+1)
    expect(visibleText(sec)).toContain('平时怎么分')

    const group=sec.querySelector<HTMLElement>('[role="radiogroup"]')!
    expect(group).not.toBeNull()
    const radios=[...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    expect(radios).toHaveLength(3)
    expect(radios.map(r=>r.getAttribute('data-sfl-share-mode'))).toEqual(['balance','ratio','order'])
    expect(radios[0]!.getAttribute('aria-checked')).toBe('true')

    // Each mode has a short one-sentence description.
    for(const r of radios){
      const desc=r.querySelector('[data-sfl="share-mode-desc"]')?.textContent?.trim()??''
      expect(desc.length).toBeGreaterThan(8)
      expect(desc.length).toBeLessThan(65)
    }

    // Balance mode shows what is left this month for subscription accounts only (excludes PAYG & official).
    expect(visibleText(sec)).toContain('本月余 96%')
    expect(visibleText(sec)).toContain('本月余 87%')
    expect(visibleText(sec)).not.toContain('DeepSeek 按量')
    expect(visibleText(sec)).not.toContain('官方占位')

    // Click 「按我定的比例」 -> immediately sends setSharePolicy.
    await click(radios[1]!)
    expect(cmds).toContainEqual({kind:'setSharePolicy',policy:{mode:'ratio',weights:{'go-main':50,'go-sub':50,'ollama-main':50},order:['go-main','go-sub','ollama-main']}})
    expect(radios[1]!.getAttribute('aria-checked')).toBe('true')

    // ArrowDown on radiogroup switches to 「按顺序」 and moves focus.
    await act(async()=>{
      radios[1]!.focus()
      key(radios[1]!,'ArrowDown')
      await tick()
    })
    expect(document.activeElement).toBe(radios[2])
    expect(radios[2]!.getAttribute('aria-checked')).toBe('true')
    expect(cmds.at(-1)).toMatchObject({kind:'setSharePolicy',policy:{mode:'order'}})
  })

  it('ratio mode renders 0..100 step-10 sliders (default 50), shows converted %, handles 0 & all-0, supports keyboard, and excludes PAYG/official',async()=>{
    const cmds:LiveCommand[]=[]
    const d=await mountDock(container,shareView({
      sharePolicy:{mode:'ratio',weights:{'go-main':50,'go-sub':50,'ollama-main':50},order:[],counts:{}},
    }),{
      handler:(cmd,cur)=>{
        cmds.push(cmd)
        if(cmd.kind==='setSharePolicy'){
          return {...cur,sharePolicy:{mode:cmd.policy.mode,weights:cmd.policy.weights??{},order:cmd.policy.order??[],counts:{}}}
        }
        return cur
      },
    })
    const p=await openManage(d)
    const sec=p.querySelector<HTMLElement>('[data-sfl="share-policy"]')!
    const sliders=[...sec.querySelectorAll<HTMLInputElement>('input[type="range"]')]
    expect(sliders).toHaveLength(3) // 2 Go + 1 Ollama; NO PAYG, NO official!
    for(const s of sliders){
      expect(s.min).toBe('0')
      expect(s.max).toBe('100')
      expect(s.step).toBe('10')
      expect(s.value).toBe('50')
      expect(s.getAttribute('aria-label')).toBeTruthy()
    }
    expect(visibleText(sec)).toContain('约 33%')
    expect(visibleText(sec)).toContain('本月余 87%')

    // Adjust Go 主号 slider from 50 -> 80 (ratio 80:50:50 -> 约 44%, 28%, 28%).
    await act(async()=>{
      setRangeValue(sliders[0]!,80)
      await tick()
    })
    expect(cmds.at(-1)).toMatchObject({kind:'setSharePolicy',policy:{mode:'ratio',weights:{'go-main':80,'go-sub':50,'ollama-main':50}}})
    expect(visibleText(sec)).toContain('约 44%')

    // Keyboard ArrowRight on Go 备用号 slider steps 50 -> 60: 0.6.0 previews while the key is down, saves once on release.
    const policies=()=>cmds.filter(c=>c.kind==='setSharePolicy').length,sentBefore=policies()
    await act(async()=>{
      sliders[1]!.focus()
      key(sliders[1]!,'ArrowRight')
      await tick()
    })
    expect(policies()).toBe(sentBefore)
    await act(async()=>{
      sliders[1]!.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true,cancelable:true}))
      await tick()
    })
    expect(policies()).toBe(sentBefore+1)
    expect(cmds.at(-1)).toMatchObject({kind:'setSharePolicy',policy:{mode:'ratio',weights:{'go-main':80,'go-sub':60,'ollama-main':50}}})

    // Set Ollama slider to 0 -> shows 「平时不用」 (fallback only).
    await act(async()=>{
      setRangeValue(sliders[2]!,0)
      await tick()
    })
    expect(visibleText(sec)).toContain('平时不用')

    // Set all sliders to 0 -> shows equal-split note.
    await act(async()=>{
      setRangeValue(sliders[0]!,0)
      await tick()
    })
    await act(async()=>{
      setRangeValue(sliders[1]!,0)
      await tick()
    })
    expect(visibleText(sec)).toContain('平分')
  })

  it('order mode renders accessible 上移/下移 buttons, excludes PAYG/official, reorders immediately, and keeps focus',async()=>{
    const cmds:LiveCommand[]=[]
    const d=await mountDock(container,shareView({
      sharePolicy:{mode:'order',weights:{},order:['go-main','go-sub','ollama-main'],counts:{}},
    }),{
      handler:(cmd,cur)=>{
        cmds.push(cmd)
        if(cmd.kind==='setSharePolicy'){
          return {...cur,sharePolicy:{mode:cmd.policy.mode,weights:cmd.policy.weights??{},order:cmd.policy.order??[],counts:{}}}
        }
        return cur
      },
    })
    const p=await openManage(d)
    const sec=p.querySelector<HTMLElement>('[data-sfl="share-policy"]')!
    const rows=()=>[...sec.querySelectorAll<HTMLElement>('[data-sfl-share-order-row]')]
    expect(rows().map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['go-main','go-sub','ollama-main'])

    // Every move button has an accessible name; first 上移 and last 下移 use aria-disabled (never native disabled).
    const firstUp=rows()[0]!.querySelector<HTMLButtonElement>('[data-sfl="share-move-up"]')!
    const lastDown=rows()[2]!.querySelector<HTMLButtonElement>('[data-sfl="share-move-down"]')!
    expect(firstUp.getAttribute('aria-label')).toContain('Go 主号')
    expect(firstUp.getAttribute('aria-disabled')).toBe('true')
    expect(firstUp.disabled).toBe(false)
    expect(lastDown.getAttribute('aria-label')).toContain('Ollama Cloud')
    expect(lastDown.getAttribute('aria-disabled')).toBe('true')

    // Move Ollama Cloud up -> ['go-main', 'ollama-main', 'go-sub'].
    const olUp=rows()[2]!.querySelector<HTMLButtonElement>('[data-sfl="share-move-up"]')!
    olUp.focus()
    await click(olUp)
    expect(cmds.at(-1)).toMatchObject({kind:'setSharePolicy',policy:{mode:'order',order:['go-main','ollama-main','go-sub']}})
    expect(rows().map(r=>r.getAttribute('data-sfl-share-order-row'))).toEqual(['go-main','ollama-main','go-sub'])
    // Focus stays inside the share section (never dropped to body).
    expect(sec.contains(document.activeElement)).toBe(true)
  })
})

describe('0.2.25 · 主面板透明度（下一个新对话 + 每账号读数）与旧版兼容',()=>{
  it('shows the nextAuto sentence in the 「自动」 button\'s spoken description without old 「优先走更快的线路」 or speed-skip, and shows each account row\'s own numbers',async()=>{
    const d=await mountDock(container,shareView())
    await click(d.trigger())
    const p=d.panel()!

    const autoBtn=p.querySelector('[data-sfl-route="auto"]')!
    expect(describedText(autoBtn)).toContain('新对话先用 Go 备用号：本月还剩 96%，可用账号中最高')
    expect(autoBtn.querySelector('[data-sfl="auto-policy"]')).toBeNull()
    expect(autoBtn.querySelector('[data-sfl="speed-skip"]')).toBeNull()
    expect(visibleText(p)).not.toContain('优先走更快的线路')

    // Multi-account Go rows each show their monthly window left (96% = 100% - 4% used).
    const goMainRow=p.querySelector('[data-sfl-account="go-main"]')!
    const goSubRow=p.querySelector('[data-sfl-account="go-sub"]')!
    expect([...goMainRow.querySelectorAll('.sfl-qcell b')].map(b=>b.textContent)).toEqual(['88%','90%','96%'])
    expect([...goSubRow.querySelectorAll('.sfl-qcell b')].map(b=>b.textContent)).toEqual(['92%','90%','96%'])

    // Ollama row shows the money amount left and its share.
    const olRow=p.querySelector('[data-sfl-account="ollama-main"]')!
    expect(olRow.querySelector('.sfl-qmoney')!.textContent).toBe('$52.50 / $60')
    expect(p.querySelector('[data-sfl-line="ollama"] [data-sfl="pool"]')!.textContent).toBe('余 87%')
  })
})
