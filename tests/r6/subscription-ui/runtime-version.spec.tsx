// @vitest-environment jsdom
/** 面板和服务装在同一个包里，更新后没重开 DSH 时会各是一版：面板只认自己这一版的数据，不是就只说一句请重开。
 * 版本一样时，管理页开头写版本号和本版变化。 */
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {UPDATED,asLiveView} from '../../../subscription/client-live.tsx'
import {RELEASE} from '../../../subscription/client-manage.tsx'
import {Dock,SettingsInfo,type SettingsHub} from '../../../subscription/client.tsx'
import {T0,cleanups,click,fakeDirectory,makeView,mountDock,poll,setViewport,tick} from './fixture.tsx'
import {served} from './served.ts'

const PANEL='0.4.37',OLDER='0.4.36',NEWER='0.4.38'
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
  vi.unstubAllGlobals()
})

async function openManagement(d:Awaited<ReturnType<typeof mountDock>>):Promise<HTMLElement>{
  if(!d.panel())await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

function expectInFirstContent(manage:HTMLElement,node:Element):void{
  const body=manage.querySelector<HTMLElement>('.sfl-body')
  expect(body).not.toBeNull()
  const first=body!.firstElementChild
  expect(first).not.toBeNull()
  expect(first!.contains(node)).toBe(true)
}

function expectNoReleaseNotes(panel:HTMLElement):void{
  expect(panel.textContent).not.toContain('本版变化')
  expect(panel.querySelectorAll('details.sfl-version')).toHaveLength(0)
}

describe('更新后没重开 DSH',()=>{
  beforeEach(()=>{vi.stubGlobal('__HB_VERSION__',PANEL)})
  const same=()=>served(makeView({runtimeVersion:PANEL}))
  /** 别的版本给的东西：样子面板可能完全不认得，一个字段都不能去读。 */
  const foreign:[string,unknown][]=[
    ['新面板配旧服务',{runtimeVersion:OLDER,lines:[{id:'go'}],pick:{route:'go'}}],
    ['旧面板配新服务',{runtimeVersion:NEWER,accounts:'v5'}],
    ['新面板配还不报版本的旧服务',{taskId:'sim-1',mode:'balanced'}],
    ['什么都没给',null],
  ]
  /** 和 client.tsx 一样，每份回答都先过 asLiveView。 */
  async function mount(answer:()=>unknown){
    const sent:string[]=[],root=createRoot(container)
    cleanups.push(()=>act(()=>root.unmount()))
    await act(async()=>{
      root.render(<Dock id="s-version" channel={async cmd=>{sent.push(cmd.kind);return asLiveView(answer())}} directory={fakeDirectory(true)} readOnly={false}/>)
      await tick()
    })
    return {sent,trigger:container.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!,
      panel:()=>document.body.querySelector<HTMLElement>('[data-sfl="panel"]')!}
  }
  const expectOnlyThat=(d:Awaited<ReturnType<typeof mount>>)=>{
    expect(d.panel().textContent).toBe(UPDATED)
    expect(d.panel().querySelector('button,input,[role="alert"]')).toBeNull()
    expect(d.trigger.textContent).toBe('请重开 DSH')
    expect(d.trigger.getAttribute('aria-label')).toBe('Flash 1214 订阅线路：'+UPDATED)
    // 不是出错：橙点，不是红点。
    expect(d.trigger.querySelector('[data-sfl="chip-dot"]')!.getAttribute('data-tone')).toBe('warn')
  }

  it('同一版：服务给什么就是什么，一个字段不动',()=>{
    const view=same()
    expect(asLiveView(view)).toBe(view)
  })

  it.each(foreign)('%s：小条和面板都只说请重开 DSH，不报错、不白屏，也不发命令',async(_name,answer)=>{
    const d=await mount(()=>answer)
    await click(d.trigger)
    expectOnlyThat(d)
    expect(new Set(d.sent)).toEqual(new Set(['read']))
    await click(d.trigger)
    expect(d.panel()).toBeNull()
  })

  it('面板正开着时服务换了版本：原来的内容整块收走，不留旧数；换成同一版后自己恢复',async()=>{
    let answer:unknown=same()
    const d=await mount(()=>answer)
    await click(d.trigger)
    expect(d.panel().querySelector('[data-sfl="pick-section"]')).not.toBeNull()
    answer={...same(),runtimeVersion:NEWER}
    await poll(T0+6_000)
    expectOnlyThat(d)
    answer=same()
    await poll(T0+12_000)
    expect(d.panel().querySelector('[data-sfl="pick-section"]')).not.toBeNull()
    expect(d.panel().textContent).not.toContain(UPDATED)
  })

  it('改选时才发现版本变了：不显示换成了，只说请重开 DSH',async()=>{
    let answer:unknown=same()
    const d=await mount(()=>answer)
    await click(d.trigger)
    answer={...same(),pick:'ollama',runtimeVersion:NEWER}
    await click(d.panel().querySelector<HTMLButtonElement>('button[data-sfl-route="ollama"]')!)
    expectOnlyThat(d)
  })

  it('DSH 设置里的那一块：打开、刷新、改选时发现，都只说那一句',async()=>{
    for(const at of ['read','refresh','pick'] as const){
      const dock={sessionId:'s-version',open:()=>{}}
      const hub:SettingsHub={currentDock:()=>dock,subscribe:()=>()=>{},registerDock:()=>()=>{},
        call:async(_id,cmd)=>asLiveView(cmd.kind===at?{runtimeVersion:OLDER}:same())}
      const host=document.createElement('div'),root=createRoot(host)
      container.append(host)
      cleanups.push(()=>act(()=>root.unmount()))
      await act(async()=>{root.render(<SettingsInfo hub={hub}/>);await tick()})
      const live=host.querySelector('[data-sfl="settings-live"]')!
      if(at!=='read')await click(live.querySelector<HTMLButtonElement>(at==='refresh'?'[data-sfl="settings-refresh"]':'[data-sfl-pick="go"]')!)
      expect(live.textContent,at).toBe(UPDATED)
      expect(live.querySelector('button'),at).toBeNull()
    }
  })
})

describe('Dock 管理页版本说明',()=>{
  it('只在点开管理页时出现；点击管理不写配置也不发单',async()=>{
    vi.stubGlobal('__HB_VERSION__','0.3.22')
    const d=await mountDock(container,makeView({runtimeVersion:'0.3.22'}))
    await click(d.trigger())
    const main=d.panel()!
    expect(main.querySelector('[data-sfl="runtime-version"]')).toBeNull()

    const before=d.sent.length
    await click(main.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const manage=d.panel()!
    const nodes=manage.querySelectorAll<HTMLElement>('[data-sfl="runtime-version"]')
    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.textContent).toBe('Smart Flash 0.3.22')
    expectInFirstContent(manage,nodes[0]!)
    expect(d.sent.slice(before)).toEqual([])
    expect(d.sent.every(c=>c.kind==='read')).toBe(true)

    await click(manage.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    expect(d.panel()!.querySelector('[data-sfl="runtime-version"]')).toBeNull()
    expect(d.sent.slice(before)).toEqual([])
  })

  it('双方都是本版时管理页顶部展示折叠的本版变化，展开有说明，折叠与返回不新增命令',async()=>{
    vi.stubGlobal('__HB_VERSION__',RELEASE.version)
    const d=await mountDock(container,makeView({runtimeVersion:RELEASE.version}))
    await click(d.trigger())
    const home=d.panel()!
    expect(home.querySelector('[data-sfl="runtime-version"]')).toBeNull()
    expect(home.querySelector('details.sfl-version')).toBeNull()
    expect(home.textContent).not.toContain('本版变化')

    const before=d.sent.length
    await click(home.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    const manage=d.panel()!
    const nodes=manage.querySelectorAll<HTMLElement>('[data-sfl="runtime-version"]')
    expect(nodes).toHaveLength(1)
    expect(manage.querySelectorAll('details.sfl-version')).toHaveLength(1)
    const details=()=>manage.querySelector<HTMLDetailsElement>('details.sfl-version')!
    expect(details().open).toBe(false)
    expectInFirstContent(manage,details())
    const span=manage.querySelector<HTMLElement>('details.sfl-version > summary > span[data-sfl="runtime-version"]')
    expect(span).not.toBeNull()
    expect(span).toBe(nodes[0])
    expect(span!.textContent).toBe('Smart Flash '+RELEASE.version)
    const summary=details().querySelector<HTMLElement>('summary')!
    expect(summary.parentElement).toBe(details())
    expect(summary.textContent).toContain('本版变化')

    await click(summary)
    expect(details().open).toBe(true)
    expect([...details().querySelectorAll('li')].map(li=>li.textContent)).toEqual(RELEASE.notes)

    await click(details().querySelector<HTMLElement>('summary')!)
    expect(details().open).toBe(false)
    expect(d.sent.slice(before)).toEqual([])
    expect(d.sent.every(c=>c.kind==='read')).toBe(true)

    await click(manage.querySelector<HTMLButtonElement>('[data-sfl="back"]')!)
    const back=d.panel()!
    expect(back.querySelector('[data-sfl="runtime-version"]')).toBeNull()
    expect(back.querySelector('details.sfl-version')).toBeNull()
    expect(back.textContent).not.toContain('本版变化')
    expect(d.sent.slice(before)).toEqual([])
    expect(d.sent.every(c=>c.kind==='read')).toBe(true)
  })

  it('双方一致但不是本版说明所写的版本，只显示版号',async()=>{
    vi.stubGlobal('__HB_VERSION__','0.3.22')
    const d=await mountDock(container,makeView({runtimeVersion:'0.3.22'}))
    const p=await openManagement(d)
    const nodes=p.querySelectorAll<HTMLElement>('[data-sfl="runtime-version"]')
    expect(nodes).toHaveLength(1)
    expect(nodes[0]!.textContent).toBe('Smart Flash 0.3.22')
    expectInFirstContent(p,nodes[0]!)
    expectNoReleaseNotes(p)
    expect(p.textContent).not.toContain('0.4.0')
  })
})
