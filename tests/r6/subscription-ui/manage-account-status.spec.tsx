// @vitest-environment jsdom
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {
  T0,acct,cleanups,click,goUsed,makeView,mountDock,ollamaLeft,plan3,setViewport,statusesOf,visibleText,
} from './fixture.tsx'

const BAD_KEY='Key 无效（401）'

/** Host 保留了上次可信读数，但已标 stale 且当前 eligible=false。 */
const staleGo=(rolling:number,weekly:number,monthly:number):LiveMeter=>({
  ...goUsed(rolling,weekly,monthly),
  eligible:false,stale:true,checkedAt:T0-180_000,reason:'额度读数已过期，派工前会重新查询',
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
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function openManage(d:Awaited<ReturnType<typeof mountDock>>):Promise<HTMLElement>{
  if(!d.panel())await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  return d.panel()!
}

const compact=(s:string)=>s.replace(/\s+/g,'')
const lineOf=(p:HTMLElement,group:string):HTMLElement=>{
  const el=p.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"] .sfl-acct-line`)
  if(!el)throw new Error('missing account line '+group)
  return el
}
const statusOf=(line:HTMLElement):string=>(line.querySelector('[data-sfl="endpoint-status"]')?.textContent??'').trim()
const statusTag=(line:HTMLElement):HTMLElement|null=>line.querySelector<HTMLElement>('[data-sfl="endpoint-status"] .sfl-tag')
const remainEl=(line:HTMLElement):HTMLElement|null=>line.querySelector<HTMLElement>('[data-sfl="account-remain"]')
const remainOf=(line:HTMLElement):string=>compact(remainEl(line)?.textContent??'')
const summaryOf=(p:HTMLElement,route:string):string=>{
  const el=p.querySelector<HTMLElement>(`[data-sfl-parent="${route}"] [data-sfl="parent-summary"]`)
  if(!el)throw new Error('missing parent summary '+route)
  return compact(visibleText(el))
}

describe('管理页 · 账号状态、摘要和读数互相印证',()=>{
  it('端点 ready 但读数过期或本周用完：不能写可用/全部可用，旧数字保留且过期仍灰，在跑事实不被覆盖',async()=>{
    const p=plan3()
    const v=makeView({
      endpointPlan:p,
      endpoints:statusesOf(p,{'go-a1':{state:'ready',checkState:'ok',inFlight:1,groupInFlight:1}}),
      accounts:[
        acct('go','go-a','主号',goUsed(19,24,10),{inFlight:1}), // 5 小时/本周/本月余 81/76/90%，最紧本周 76%
        acct('go','go-b','备用',staleGo(36,20,10),{usable:false}), // 旧读数最紧 5 小时 64%
        acct('go','go-c','三号',goUsed(8,100,4),{usable:false}), // 本周真实用完，余 0%
        acct('ollama','ol-1','Ollama 1',ollamaLeft(14.4,20)),
        acct('ollama','ol-2','Ollama 2',ollamaLeft(17.6,20)),
      ],
    })
    const panel=await openManage(await mountDock(container,v))

    // 端点仍是 ready，但读数过期 → 行上就近可见待刷新，旧数字保留且是灰色，状态不能写可用。
    const stale=lineOf(panel,'go-b')
    expect(visibleText(stale)).toMatch(/待更新/)
    expect(statusOf(stale)).not.toMatch(/可用/)
    expect(statusTag(stale)?.getAttribute('data-tone')??'').not.toBe('ok')
    expect(remainOf(stale)).toBe('5小时余64%')
    expect(remainEl(stale)?.getAttribute('data-tone')).toBe('mute')

    // 本周 100% 已用是真实耗尽：不能写可用，零余量照实保留。
    const spent=lineOf(panel,'go-c')
    expect(visibleText(spent)).toMatch(/额度用完/)
    expect(statusOf(spent)).not.toMatch(/可用/)
    expect(statusTag(spent)?.getAttribute('data-tone')??'').not.toBe('ok')
    expect(remainOf(spent)).toBe('本周余0%')
    expect(remainEl(spent)?.getAttribute('data-tone')).toBe('warn')

    // 健康的在跑号不被兄弟号的问题覆盖。
    const main=lineOf(panel,'go-a')
    expect(compact(statusOf(main))).toMatch(/在跑1\/2/)
    expect(remainOf(main)).toBe('本周余76%')
    expect(remainEl(main)?.getAttribute('data-tone')).toBe('ok')
    expect(visibleText(main)).not.toMatch(/待更新|额度用完/)

    // 标题摘要必须和两行问题一致，且保留在跑 1/6。
    const goSummary=summaryOf(panel,'go')
    expect(goSummary).not.toContain('全部可用')
    expect(goSummary).toMatch(/待更新/)
    expect(goSummary).toMatch(/额度用完/)
    expect(goSummary).toMatch(/在跑1\/6/)
  })

  it('401 失效且带旧百分比的账号不显示旧比例，健康兄弟号和另一条线的在跑事实保留',async()=>{
    const p=plan3()
    const oldOllama:LiveMeter={
      ...ollamaLeft(17.6,20), // 旧读数 88%
      eligible:false,stale:true,checkedAt:T0-180_000,reason:'额度读数已过期，派工前会重新查询',
    }
    const v=makeView({
      endpointPlan:p,
      endpoints:statusesOf(p,{
        'go-a1':{state:'ready',checkState:'ok',inFlight:1,groupInFlight:1},
        'ol-21':{state:'cooldown',checkState:'fail',reason:BAD_KEY},
      }),
      accounts:[
        acct('go','go-a','主号',goUsed(19,24,10),{inFlight:1}),
        acct('go','go-b','备用',goUsed(10,20,10)),
        acct('go','go-c','三号',goUsed(8,45,29)),
        acct('ollama','ol-1','Ollama 1',ollamaLeft(14.4,20)),
        acct('ollama','ol-2','Ollama 2',oldOllama,{usable:false}),
      ],
    })
    const panel=await openManage(await mountDock(container,v))

    // 失效账号：状态写明失效；旧 88% 不能作为读数或可用比例出现。
    const bad=lineOf(panel,'ol-2')
    expect(visibleText(bad)).toMatch(/密钥无效|已删除/)
    expect(statusOf(bad)).not.toMatch(/可用/)
    expect(visibleText(bad)).not.toMatch(/88\s*%|套餐余/)
    expect(remainOf(bad)).not.toMatch(/[0-9%$¥]|套餐/)
    expect(remainEl(bad)?.getAttribute('data-tone')??'').not.toBe('ok')
    expect(compact(visibleText(panel.querySelector<HTMLElement>('[data-sfl-parent="ollama"]')!))).not.toMatch(/88%/)

    // 同线路健康兄弟号照常显示套餐余 72%，不被 401 连带。
    const ok=lineOf(panel,'ol-1')
    expect(statusOf(ok)).toContain('可用')
    expect(statusTag(ok)?.getAttribute('data-tone')).toBe('ok')
    expect(remainOf(ok)).toBe('套餐余72%')
    expect(remainEl(ok)?.getAttribute('data-tone')).toBe('ok')
    expect(visibleText(ok)).not.toMatch(/待更新|已删除|密钥无效/)
    const olSummary=summaryOf(panel,'ollama')
    expect(olSummary).not.toContain('全部可用')
    expect(olSummary).toMatch(/1个密钥无效/)

    // Go 线的在跑事实和健康读数不被 Ollama 的 401 覆盖。
    const main=lineOf(panel,'go-a')
    expect(compact(statusOf(main))).toMatch(/在跑1\/2/)
    expect(remainOf(main)).toBe('本周余76%')
    expect(remainEl(main)?.getAttribute('data-tone')).toBe('ok')
    const goSummary=summaryOf(panel,'go')
    expect(goSummary).toMatch(/在跑1\/6/)
    expect(goSummary).not.toMatch(/已删除|待更新|额度用完/)
  })

  it('单号且宿主没给 accounts：整条线读数过期时同样显示待刷新、旧数字灰、摘要不写全部可用',async()=>{
    const v=makeView({meters:{go:staleGo(36,20,10),ollama:ollamaLeft(14.4,20)}})
    expect(v.accounts).toBeUndefined()
    const panel=await openManage(await mountDock(container,v))

    const stale=lineOf(panel,'go-main')
    expect(visibleText(stale)).toMatch(/待更新/)
    expect(statusOf(stale)).not.toMatch(/可用/)
    expect(statusTag(stale)?.getAttribute('data-tone')??'').not.toBe('ok')
    expect(remainOf(stale)).toBe('5小时余64%')
    expect(remainEl(stale)?.getAttribute('data-tone')).toBe('mute')
    const goSummary=summaryOf(panel,'go')
    expect(goSummary).not.toContain('全部可用')
    expect(goSummary).toMatch(/待更新/)

    // 同页健康的单号线路不受影响。
    const ok=lineOf(panel,'ollama-main')
    expect(statusOf(ok)).toContain('可用')
    expect(statusTag(ok)?.getAttribute('data-tone')).toBe('ok')
    expect(remainOf(ok)).toBe('套餐余72%')
    expect(remainEl(ok)?.getAttribute('data-tone')).toBe('ok')
  })

  it('一个账号共用的两把密钥中仅一把失效时保留组余量，小于 1% 的有效读数不当作用完',async()=>{
    const p=plan3()
    const first=p.endpoints.find(e=>e.id==='ol-11')!
    const plan={...p,endpoints:[...p.endpoints,{...first,id:'ol-12',label:'同一账号的备用密钥',providerRef:'ollama-cloud-3'}]}
    const v=makeView({
      endpointPlan:plan,
      endpoints:statusesOf(plan,{'ol-11':{state:'cooldown',checkState:'fail',reason:BAD_KEY}}),
      accounts:[
        acct('go','go-a','主号',goUsed(99.5,24,10)),
        acct('ollama','ol-1','Ollama 1',ollamaLeft(14.4,20)),
        acct('ollama','ol-2','Ollama 2',ollamaLeft(10,20)),
      ],
    })
    const panel=await openManage(await mountDock(container,v))
    const mixed=lineOf(panel,'ol-1')
    expect(statusOf(mixed)).toBe('可用')
    expect(visibleText(mixed)).toContain('1 个密钥无效')
    expect(remainOf(mixed)).toBe('套餐余72%')
    const low=lineOf(panel,'go-a')
    expect(statusOf(low)).not.toContain('额度用完')
    expect(remainOf(low)).toBe('5小时余<1%')
  })
})
