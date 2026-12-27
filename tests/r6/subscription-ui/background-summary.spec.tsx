// @vitest-environment jsdom
/** 管理页「后台选项」只统计可见的防睡眠和保温开关，不按当前运行状态计数。 */
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveKeepWarm} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,makeView,mountDock,setViewport,tick,visibleText} from './fixture.tsx'

type Dock=Awaited<ReturnType<typeof mountDock>>

const warm=(on:boolean,measured=true):LiveKeepWarm=>({
  on,measured,sessions:0,maxSessions:3,minContextTokens:8000,maxIdleMs:24*3_600_000,warms:0,
})

let container:HTMLDivElement

beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1024,800)
  container=document.createElement('div')
  document.body.append(container)
})

afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  vi.useRealTimers()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function openManagement(dock:Dock):Promise<HTMLElement>{
  if(!dock.panel())await click(dock.trigger())
  await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return dock.panel()!
}

const summaryOf=(panel:HTMLElement)=>panel.querySelector<HTMLButtonElement>('button[data-sfl="background-summary"]')

const switchOf=(panel:HTMLElement,key:'keep-warm'|'keep-awake-section')=>
  panel.querySelector<HTMLButtonElement>(`[data-sfl="${key}"] button[role="switch"]`)

function expectBackground(panel:HTMLElement,count:number|null,expected:{awake?:boolean;warm?:boolean}={}):void{
  const button=summaryOf(panel)
  if(count===null){
    expect(button).toBeNull()
    expect(panel.querySelector('[data-sfl="background-settings"]')).toBeNull()
  }else{
    expect(button,'管理页应显示「后台选项」按钮').not.toBeNull()
    expect(button!.closest('[hidden], [aria-hidden="true"], .sfl-sr')).toBeNull()
    expect(visibleText(button!)).toMatch(new RegExp(`已开\\s*${count}\\s*项`))
  }
  expect(panel.querySelectorAll('.sfl-awake-setting [role="switch"]')).toHaveLength(Object.keys(expected).length)
  for(const [key,on] of [['keep-awake-section',expected.awake],['keep-warm',expected.warm]] as const){
    const control=switchOf(panel,key)
    if(on===undefined){
      expect(control,key).toBeNull()
      continue
    }
    expect(control?.getAttribute('aria-checked'),key).toBe(String(on))
    expect(control!.closest('[hidden], [aria-hidden="true"], .sfl-sr'),key).toBeNull()
    expect(control!.disabled,key).toBe(false)
    expect(control!.getAttribute('aria-disabled'),key).not.toBe('true')
  }
}

describe('管理页后台选项计数',()=>{
  it.each(['首页','管理页'])('%s 关保温没存上，刷新和换页后仍能直接重试，全程不打开',async page=>{
    vi.useFakeTimers({toFake:['setInterval','clearInterval']})
    const warning='缓存保温已关闭，但设置没存上。重启 DSH 后可能重新开启。'
    let writable=false
    const dock=await mountDock(container,makeView({keepWarm:warm(true)}),{handler(cmd,current){
      if(cmd.kind==='setKeepWarm')return writable?makeView({keepWarm:warm(cmd.on)})
        :makeView({keepWarm:{...warm(cmd.on),offUnsaved:warning},message:warning})
      const {message,...snapshot}=current
      return snapshot
    }})
    await click(dock.trigger())
    const panel=dock.panel()!
    if(page==='管理页')await openManagement(dock)
    const control=()=>panel.querySelector<HTMLButtonElement>('[data-sfl="keep-warm-quick"] [role="switch"]')??switchOf(panel,'keep-warm')!
    const retry=()=>{
      expect(control().getAttribute('aria-checked')).toBe('false')
      const alert=panel.querySelector<HTMLElement>('[role="alert"][data-sfl="keep-warm-unsaved"]')
      expect(alert,'面板应常驻关闭未保存的警告').not.toBeNull()
      expect(alert!.textContent).toContain(warning)
      expect(alert!.closest('[hidden],.sfl-sr,[data-sfl="body"]')).toBeNull()
      return alert!.querySelector<HTMLButtonElement>('button')!
    }
    await click(control())
    expect.soft(visibleText(panel).split(warning)).toHaveLength(2)
    const start=dock.sent.length
    await act(async()=>{vi.advanceTimersByTime(6_000);await tick()})
    expect(dock.sent.slice(start)).toContainEqual({kind:'read'})
    expect(retry().textContent).toContain('重试保存')
    await click(retry())
    if(page==='首页')await openManagement(dock)
    else await click(panel.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    writable=true
    await click(retry())
    expect(visibleText(panel)).not.toContain(warning)
    expect(control().getAttribute('aria-checked')).toBe('false')
    expect(dock.sent.filter(c=>c.kind==='setKeepWarm')).toEqual(Array(3).fill({kind:'setKeepWarm',on:false}))
  })

  it.each([true,false])('开关为 %s 时能核对本次启动保温用量，缺失读数不算作零',async on=>{
    const keepWarm={...warm(on),warms:3,usage:{samples:2,cacheSamples:1,input:12000,cacheRead:10000,output:2}}
    const panel=await openManagement(await mountDock(container,makeView({keepWarm})))
    expectBackground(panel,on?1:0,{warm:on})
    await click(summaryOf(panel)!)
    const note=panel.querySelector('[data-sfl="keep-warm-note"]')!.textContent!
    expect(note).toContain('本次启动')
    expect(note).toContain('2 次有用量')
    expect(note).toContain('输入 12,000')
    expect(note).toContain('1 次报告缓存读取 10,000')
    expect(note).toContain('输出 2')
    expect(note).not.toContain('节省')
    if(!on)expect(note).toContain('已关闭')
  })

  it.each<[string,boolean,number]>([
    ['休眠开关开启',true,1],
    ['休眠开关关闭',false,0],
  ])('%s：按实际开启数显示',async (_name,awake,count)=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled:awake,state:awake?'active':'idle'},
    }))
    expectBackground(await openManagement(dock),count,{awake})
  })

  const noVisible:[string,ReturnType<typeof makeView>][]=[
    ['旧宿主没有后台开关',makeView()],
    ['仅残留已开启的自动继续',makeView({goalResume:{on:true}})],
    ['仅残留已关闭的自动继续',makeView({goalResume:{on:false}})],
    ['只有 unsupported 的休眠开关',makeView({keepAwake:{enabled:true,state:'unsupported'}})],
  ]

  it.each(noVisible)('%s：不显示后台选项汇总',async (_name,view)=>{
    const dock=await mountDock(container,view)
    expectBackground(await openManagement(dock),null)
  })

  const batteryCases:[string,boolean,number][]=[
    ['开启',true,1],
    ['关闭',false,0],
  ]

  it.each(batteryCases)('电池状态下休眠开关为%s时按 enabled 计数',async (_name,enabled,count)=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled,state:'battery'},
    }))
    expectBackground(await openManagement(dock),count,{awake:enabled})
  })

  it.each<[string,boolean,boolean,number]>([
    ['全开',true,true,2],
    ['全关',false,false,0],
    ['仅防睡眠开',true,false,1],
    ['仅保温开',false,true,1],
  ])('%s：汇总和两个开关一致',async (_name,awake,on,count)=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled:awake,state:awake?'active':'idle'},keepWarm:warm(on),
    }))
    expectBackground(await openManagement(dock),count,{awake,warm:on})
  })

  it('旧自动继续仍开着，两个现有开关都关时显示已开 0 项',async()=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled:false,state:'idle'},keepWarm:warm(false),goalResume:{on:true},
    }))
    expectBackground(await openManagement(dock),0,{awake:false,warm:false})
  })

  it('防睡眠不受支持时只显示和统计保温',async()=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled:true,state:'unsupported'},keepWarm:warm(true),
    }))
    expectBackground(await openManagement(dock),1,{warm:true})
  })

  it.each([true,false])('保温未实测时按开关 %s 计数，并说明当前不发请求',async on=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled:false,state:'idle'},keepWarm:warm(on,false),
    }))
    const panel=await openManagement(dock)
    expectBackground(panel,on?1:0,{awake:false,warm:on})
    const note=panel.querySelector('[data-sfl="keep-warm-note"]')!.textContent!
    expect(note).toContain(on?'还没测出':'已关闭')
    expect(note).toContain('不发任何保温请求')
  })

  it('刷新后更换开启项、关闭保温、移除字段时，不沿用上次的开关和计数',async()=>{
    const dock=await mountDock(container,makeView({keepAwake:{enabled:true,state:'idle'}}))
    const refresh=async(view:ReturnType<typeof makeView>)=>{
      await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
      dock.setView(view)
      const start=dock.sent.length
      await click(dock.panel()!.querySelector<HTMLButtonElement>('[data-sfl="refresh"]')!)
      expect(dock.sent.slice(start)).toContainEqual({kind:'refresh'})
      return openManagement(dock)
    }
    expectBackground(await openManagement(dock),1,{awake:true})
    expectBackground(await refresh(makeView({
      keepAwake:{enabled:false,state:'idle'},keepWarm:warm(true),
    })),1,{awake:false,warm:true})
    expectBackground(await refresh(makeView({keepWarm:warm(false)})),0,{warm:false})
    expectBackground(await refresh(makeView({goalResume:{on:true}})),null)
  })

  it('点汇总只定位，每次切换只发一条对应命令，回包后汇总随之更新',async()=>{
    const dock=await mountDock(container,makeView({
      keepAwake:{enabled:true,state:'idle'},keepWarm:warm(false),goalResume:{on:true},
    }),{handler(cmd,current){
      if(cmd.kind==='setKeepWarm')return {...current,keepWarm:warm(cmd.on)}
      if(cmd.kind==='setKeepAwake')return {...current,keepAwake:{enabled:cmd.enabled,state:'idle'}}
      return current
    }})
    const panel=await openManagement(dock)
    const start=dock.sent.length
    await click(summaryOf(panel)!)
    expect(document.activeElement).toBe(panel.querySelector('[data-sfl="background-settings"]'))
    expect(dock.sent.slice(start)).toEqual([])
    expectBackground(panel,1,{awake:true,warm:false})

    await click(switchOf(panel,'keep-warm')!)
    expectBackground(panel,2,{awake:true,warm:true})
    await click(switchOf(panel,'keep-awake-section')!)
    expectBackground(panel,1,{awake:false,warm:true})
    await click(switchOf(panel,'keep-warm')!)
    expectBackground(panel,0,{awake:false,warm:false})
    await click(switchOf(panel,'keep-awake-section')!)
    expectBackground(panel,1,{awake:true,warm:false})
    expect(dock.sent.slice(start)).toEqual([
      {kind:'setKeepWarm',on:true},
      {kind:'setKeepAwake',enabled:false},
      {kind:'setKeepWarm',on:false},
      {kind:'setKeepAwake',enabled:true},
    ])
  })
})
