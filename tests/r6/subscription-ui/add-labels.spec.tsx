// @vitest-environment jsdom
/**
 * 0.4.3 · 管理页「＋ 加账号」读屏名称回归（drop-in: tests/r6/subscription-ui/add-labels.spec.tsx）
 * aria-label 包含「加账号」和各自完整线路标题、读屏可区分；可见文字仍是「＋ 加账号」；
 * 官方余额没有这类入口；只用内存夹具，不发送写命令。
 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {T0,cleanups,click,makeView,mountDock,planWithOfficial,setViewport,visibleText} from './fixture.tsx'

const TITLES={go:'OpenCode Go',ollama:'Ollama Cloud'} as const
const OFFICIAL='DeepSeek 官方余额'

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
  vi.restoreAllMocks()
})

function checkAddButtons(root:ParentNode):void{
  const labels:string[]=[]
  for(const [route,title] of Object.entries(TITLES)){
    const section=root.querySelector<HTMLElement>(`[data-sfl-parent="${route}"]`)
    expect(section,route).not.toBeNull()
    expect(section!.querySelector('header [role="heading"]')?.textContent?.trim(),route).toBe(title)
    const button=section!.querySelector<HTMLButtonElement>('header [data-sfl="add-account"]')
    expect(button,route).not.toBeNull()
    const label=button!.getAttribute('aria-label')??''
    expect(label,route).toContain('加账号')
    expect(label,route).toContain(title)
    expect(visibleText(button!),route).toBe('＋ 加账号')
    labels.push(label)
  }
  expect(labels[0]).not.toContain(TITLES.ollama)
  expect(labels[1]).not.toContain(TITLES.go)
  expect(new Set(labels).size).toBe(labels.length)

  const official=root.querySelector<HTMLElement>('[data-sfl-parent="deepseek-api"]')
  expect(official).not.toBeNull()
  expect(official!.querySelector('header [role="heading"]')?.textContent?.trim()).toBe(OFFICIAL)
  expect(official!.querySelector('[data-sfl="add-account"]')).toBeNull()
}

describe('0.4.3 · 管理页「＋ 加账号」按钮的读屏名称',()=>{
  it('按钮 aria-label 含加账号及各自完整线路标题，官方余额无入口，不发写命令',async()=>{
    const d=await mountDock(container,makeView({endpointPlan:planWithOfficial(false)}))
    await click(d.trigger())
    await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    checkAddButtons(d.panel()!)
    expect(d.sent.filter(cmd=>cmd.kind!=='read'&&cmd.kind!=='refresh')).toEqual([])
  })
})
