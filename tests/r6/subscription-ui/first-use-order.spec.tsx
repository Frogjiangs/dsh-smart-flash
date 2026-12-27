// @vitest-environment jsdom
/** 0.3.19 · 首次使用顺序：用真实 Dock 挂载核对面板在不同状态下的引导顺序、同名原生入口与不自动写操作。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {ModelDirectory} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import {LIVE_MODEL,LIVE_PROVIDER,type LiveCommand,type LiveMeter} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,fakeDirectory,makeView,mountDock,planWithOfficial,setViewport,statusesOf,visibleText} from './fixture.tsx'

const MISSING={eligible:false,checkedAt:0,reason:'DSH 中没有这个供应商'} as LiveMeter
const MODEL_ENTRY='Flash 1214 · 智能订阅'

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

const writes=(sent:readonly LiveCommand[])=>sent.filter(c=>c.kind!=='read')
const freshView=()=>makeView({pick:'auto',meters:{go:MISSING,ollama:MISSING}})

/** 0.6.0：管理入口只有一处，在固定底栏，看得见的字和读屏念的一样。 */
function expectManageEntry(panel:HTMLElement):void {
  const manage=panel.querySelector<HTMLButtonElement>('[data-sfl="panel-foot"] [data-sfl="endpoints"]')
  expect(manage?.textContent).toBe('管理线路和账号')
  expect(manage?.getAttribute('aria-label')).toBe('管理线路和账号')
}
const ADD_ACCOUNT='添加一个订阅账号，填入 API 密钥'

function setupButton(panel:HTMLElement):HTMLButtonElement|undefined {
  return [...panel.querySelectorAll<HTMLButtonElement>('button')].find(b=>{
    const label=(visibleText(b)+' '+(b.getAttribute('aria-label')??'')+' '+(b.getAttribute('title')??'')).replace(/\s+/g,' ').trim()
    return /加账号/.test(label)&&!/刷新|关闭|管理线路/.test(label)
  })
}

const saveThenAuto=/保存后[^。\n]{0,24}(?:自动选路|就能|就可以|即可)|保存[^。\n]{0,16}自动选路|已保存[^。\n]{0,12}(?:自动|就能|即可)/
const officialOpenAdvice=/需要时[^。\n]{0,30}(?:打开|开启|启用)[^。\n]{0,16}官方|可在[^。\n]{0,28}(?:打开|开启|启用)[^。\n]{0,16}官方|(?<!自动)(?<!不会)(?<!不)(?:打开|开启|启用)「DeepSeek 官方余额」/
const addAccountPrompt=/(?:去|请|先|先到|到|需要|可在)[^。；\n]{0,24}(?:加账号|添加[^。；\n]{0,8}账号)|(?:加账号|添加[^。；\n]{0,8}账号)[^。；\n]{0,16}(?:设置\s*→\s*模型|打开|点)|还没加订阅账号/
const modelEntryHint=/模型[^。\n]{0,14}(?:菜单|按钮|图标)|输入栏[^。\n]{0,24}模型/
const selectModelInstruction=/(?<!已)(?:选|选择)[^。；\n]{0,24}Flash 1214 · 智能订阅/

function reselectInstruction(text:string):boolean {
  return /请选择模型/.test(text)
    || /(?:先|再|然后|请|需要|要|回到|重新|去|最后)[^。；\n]{0,40}(?:选|选择|点选)[^。；\n]{0,24}Flash 1214/.test(text)
    || /(?<!已)(?:选择|点选|重选)[^。；\n]{0,24}Flash 1214/.test(text)
    || /(?<!已)选[「『]?[^。；\n]{0,12}Flash 1214 · 智能订阅/.test(text)
}

function directoryWith(current:{provider:string;model:string}):ModelDirectory {
  const listeners=new Set<()=>void>()
  const snapshot={
    status:'ready' as const,pending:null,current,
    groups:[
      {id:LIVE_PROVIDER,name:'智能订阅',models:[{id:LIVE_MODEL,name:'Flash 1214'}]},
      {id:'deepseek',name:'DeepSeek',models:[{id:LIVE_MODEL,name:'Flash 1214'},{id:'deepseek-chat',name:'Chat'}]},
    ],
  }
  return {
    load:vi.fn(async()=>undefined),
    store:{getSnapshot:()=>snapshot as never,subscribe:(l:()=>void)=>{listeners.add(l);return ()=>{listeners.delete(l)}}},
  } as unknown as ModelDirectory
}

describe('0.3.19 · 首次使用顺序与模型入口',()=>{
  it('无配置且未选模型：从上到下先贴 Key 加账号、再选全名模型，且不自动选路或开官方',async()=>{
    const d=await mountDock(container,freshView(),{directory:fakeDirectory(false)})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('false')
    await click(d.trigger())
    const panel=d.panel()!
    const text=visibleText(panel)

    expect(text).toContain(MODEL_ENTRY)
    expectManageEntry(panel)
    expect(text).toContain('官方')

    const iKey=text.indexOf(ADD_ACCOUNT)
    const iModel=text.indexOf(MODEL_ENTRY)
    expect(iKey).toBeGreaterThanOrEqual(0)
    expect(iModel).toBeGreaterThan(iKey)
    expect(text.slice(iKey,iModel)).toContain('加账号')

    expect(text).not.toMatch(saveThenAuto)
    expect(text).not.toMatch(officialOpenAdvice)

    const btn=setupButton(panel)
    expect(btn).toBeDefined()
    expect(writes(d.sent)).toEqual([])

    await click(btn!)
    const after=visibleText(panel)
    expect(after).toMatch(/更多[^。\n]{0,20}设置[^。\n]{0,10}模型|手动|左下角/)
    expect(after).toMatch(/刷新用量|重试/)
    expect(writes(d.sent)).toEqual([])
  })

  it('无配置但已选模型：只引导补来源，不再要求重选模型',async()=>{
    const d=await mountDock(container,freshView(),{directory:fakeDirectory(true)})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('true')
    await click(d.trigger())
    const text=visibleText(d.panel()!)

    expect(text).toContain(ADD_ACCOUNT)
    expect(text).toMatch(/账号|来源/)
    expect(reselectInstruction(text),'已选模型时不应再指示选择模型').toBe(false)
    expect(text).not.toMatch(saveThenAuto)
    expect(text).not.toMatch(officialOpenAdvice)
    expect(writes(d.sent)).toEqual([])
  })

  it('已有来源但未选模型：不提示加账号，保留同名原生模型入口提示',async()=>{
    const d=await mountDock(container,makeView(),{directory:fakeDirectory(false)})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('false')
    await click(d.trigger())
    const text=visibleText(d.panel()!)

    expect(text).not.toMatch(addAccountPrompt)
    expect(text).toContain(MODEL_ENTRY)
    expect(text).toMatch(modelEntryHint)
    expect(text).toMatch(selectModelInstruction)
    expect(writes(d.sent)).toEqual([])
  })

  it('已有来源且已选模型：不提示加账号也不要求重选',async()=>{
    const d=await mountDock(container,makeView(),{directory:fakeDirectory(true)})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('true')
    await click(d.trigger())
    const text=visibleText(d.panel()!)

    expect(text).not.toMatch(addAccountPrompt)
    expect(reselectInstruction(text),'已选模型时不应再指示选择模型').toBe(false)
    expectManageEntry(d.panel()!)
    expect(writes(d.sent)).toEqual([])
  })

  it('同名普通模型（其他供应商）不会被当成已选插件入口',async()=>{
    const d=await mountDock(container,makeView(),{directory:directoryWith({provider:'deepseek',model:LIVE_MODEL})})
    expect(d.trigger().getAttribute('data-sfl-selected')).toBe('false')
    await click(d.trigger())
    const text=visibleText(d.panel()!)

    expect(text).not.toMatch(addAccountPrompt)
    expect(text).toContain(MODEL_ENTRY)
    expect(text).toMatch(selectModelInstruction)
    expect(writes(d.sent)).toEqual([])
  })

  it('已有用户已开启官方余额时，不把开关写成一定关闭',async()=>{
    const plan=planWithOfficial(true)
    const d=await mountDock(container,makeView({endpointPlan:plan,endpoints:statusesOf(plan),pick:'auto'}),{directory:fakeDirectory(true)})
    await click(d.trigger())
    const text=visibleText(d.panel()!)
    expect(text).not.toContain('默认关闭')
    expect(writes(d.sent)).toEqual([])
  })
})
