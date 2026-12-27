// @vitest-environment jsdom
/** 卡 Q3 · 面板 B「每线合计」：线路分段、每线合计、每号一行、全局栏官方开关和顶栏管理入口；全部默认展开、没有悬停。只用内存里的 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {expectAccountActivity} from './account-activity.ts'
import {T0,cleanups,click,goUsed as go,makeView,mountDock,ollamaLeft as ol,planWithOfficial,setViewport,statusesOf,view3,visibleText} from './fixture.tsx'

let host:HTMLElement
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

const open=async(v:LiveViewExt,handler?:Parameters<typeof mountDock>[2])=>{
  const d=await mountDock(host,v,handler)
  await click(d.trigger())
  return {d,p:d.panel()!}
}
const withOfficial=(on:boolean,over:Partial<LiveViewExt>={})=>{const p=planWithOfficial(on);return makeView({endpointPlan:p,endpoints:statusesOf(p),...over})}
const sw=(p:HTMLElement)=>p.querySelector<HTMLButtonElement>('[data-sfl="official-row"] [role="switch"]')!

describe('Q3 · 面板 B',()=>{
  it('同一账号并发和另一个账号同时在跑时，数字按账号分开，读屏不念成容量或智能体数',async()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)}, {},{
      'go-a1':{inFlight:2,groupInFlight:2,state:'full'},'ol-11':{inFlight:1,groupInFlight:1},
    })
    v.accounts=v.accounts!.map(a=>({...a,inFlight:a.group==='go-a'?2:a.group==='ol-1'?1:0}))
    const {p}=await open(v)
    const main=p.querySelector('[data-sfl-account="go-a"]')!
    const ol=p.querySelector('[data-sfl-account="ol-1"]')!
    expectAccountActivity(main,2,2)
    expectAccountActivity(ol,1,3)
    const idle=p.querySelector('[data-sfl-account="go-b"]')!
    expectAccountActivity(idle,0,2)
    expect(visibleText(idle)).toContain('在跑 0/2')
    expect(visibleText(idle)).not.toMatch(/在跑 0 条/)
    const details=p.querySelector('[data-sfl="topology-details"]')!
    expect(visibleText(details)).toMatch(/其他会话/)
    expect(visibleText(details)).toMatch(/智能体/)
  })

  it('低余量提示不掩盖活动，活动也不替换额度提醒',async()=>{
    const v=view3({a:go(90,24,4),b:go(36,20,12),c:go(8,45,29)}, {},{
      'go-a1':{inFlight:1,groupInFlight:1},
    })
    v.accounts=v.accounts!.map(a=>a.group==='go-a'?{...a,inFlight:1}:a)
    const {p}=await open(v)
    const row=p.querySelector('[data-sfl-account="go-a"]')!
    expect(visibleText(row)).toContain('快用完')
    expectAccountActivity(row,1,2)
  })

  it('限流与失效仍优先提示，活动只读一次，小条不预告别的下一号',async()=>{
    const at=T0+20*60_000
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},
      {nextAuto:{route:'go',group:'go-a',label:'主号',reason:'余量最多'}},{
        'go-b1':{inFlight:1,groupInFlight:1,state:'cooldown',checkState:'cooldown',retryAtMs:at},
        'go-c1':{inFlight:1,groupInFlight:1,state:'cooldown',checkState:'cooldown',retryAtMs:at,reason:'HTTP 401 INVALID_CREDENTIAL'},
      })
    v.accounts=v.accounts!.map(a=>a.group==='go-b'||a.group==='go-c'?{...a,inFlight:1}:a)
    const {d,p}=await open(v)
    for (const [id,issue,tone] of [['go-b','限流中','warn'],['go-c','密钥无效','bad']]){
      const row=p.querySelector('[data-sfl-account="'+id+'"]')!
      expect(visibleText(row)).toContain(issue)
      expectAccountActivity(row,1,2)
      expect(row.querySelector('[data-sfl="account-word"]')?.getAttribute('data-tone')).toBe(tone)
    }
    const speech=d.trigger().getAttribute('aria-label')!
    expect(speech.match(/在跑 1 条请求/g)).toHaveLength(2)
    expect(speech).not.toContain('下一个')
    expect(visibleText(p.querySelector('[data-sfl-account="go-c"]')!)).not.toContain('%')
  })

  it('点开就看到每条线合计和每个号，不折叠、没有悬停说明',async()=>{
    const {p}=await open(view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29),o1:ol(18.1,25),o2:ol(22,25)}))
    expect([...p.querySelectorAll('[data-sfl="pool"]')].map(e=>e.textContent)).toEqual(['余 65%','余 80%'])
    expect([...p.querySelectorAll<HTMLElement>('[data-sfl-account]')].map(e=>e.dataset.sflAccount)).toEqual(['go-a','go-b','go-c','ol-1','ol-2'])
    const b=p.querySelector('[data-sfl-account="go-b"]')!
    expect([...b.querySelectorAll('.sfl-qcell b')].map(e=>e.textContent)).toEqual(['64%','80%','88%'])
    expect(b.querySelector('.sfl-sr')!.textContent).toContain('备用：5 小时剩余 64%，本周剩余 80%，本月剩余 88%')
    expect(p.querySelector('[data-sfl-account="ol-1"] .sfl-qmoney')!.textContent).toBe('$18.10 / $25')
    expect(p.querySelector('[data-sfl="accounts-more"]')).toBeNull()
    expect(p.querySelector('details[data-sfl="receipts"]')).toBeNull()
    // 0.6.0：panel-foot 包住整个主页，顶栏刷新按钮的 title 是它的名字；这里只管额度行、全局栏、管理入口和分段。
    expect(p.querySelector('[data-sfl-line] [title], [data-sfl="global-controls"] [title], [data-sfl="endpoints"][title], .sfl-seg [title]')).toBeNull()
  })

  it('「线路」分段：方向键移动，点一下只发一次 pick',async()=>{
    const {d,p}=await open(makeView())
    const btns=[...p.querySelectorAll<HTMLButtonElement>('.sfl-seg button[data-sfl-route]')]
    expect(btns.map(b=>b.textContent!.replace(/自动.*/,'自动'))).toEqual(['自动','Go','Ollama'])
    expect(btns.map(b=>b.getAttribute('aria-pressed'))).toEqual(['true','false','false'])
    expect(btns[1]!.getAttribute('aria-label')).toBe('OpenCode Go：可用')
    btns[0]!.focus()
    btns[0]!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}))
    expect(document.activeElement).toBe(btns[1])
    await click(btns[1]!)
    expect(d.sent.filter(c=>c.kind==='pick')).toEqual([{kind:'pick',value:'go'}])
  })

  it('官方开关：一下只发一次 setOfficial、不带方案；再点能关',async()=>{
    const v=withOfficial(false)
    const {d,p}=await open(v)
    expect(sw(p).getAttribute('aria-checked')).toBe('false')
    expect(d.sent.some(c=>c.kind==='changePlan')).toBe(false)
    await click(sw(p))
    const on=d.sent.filter(c=>c.kind==='setOfficial')
    expect(on).toEqual([{kind:'setOfficial',on:true,provider:'deepseek'}])
    expect(sw(p).getAttribute('aria-checked')).toBe('true')
    await click(sw(p))
    const off=d.sent.filter(c=>c.kind==='setOfficial')
    expect(off).toHaveLength(2)
    expect(off[1]).toEqual({kind:'setOfficial',on:false})
    expect(sw(p).getAttribute('aria-checked')).toBe('false')
    expect(d.sent.some(c=>c.kind==='changePlan')).toBe(false)
  })

  it('保存失败：开关保持宿主的状态，旁边说原因；保存中再点不重复发',async()=>{
    let fail!:(e:Error)=>void
    const {d,p}=await open(withOfficial(true),{handler:(cmd,cur)=>cmd.kind==='setOfficial'?new Promise((_,rej)=>{fail=rej}):cur})
    await click(sw(p))
    await click(sw(p))
    expect(d.sent.filter(c=>c.kind==='setOfficial')).toHaveLength(1)
    expect(sw(p).getAttribute('aria-checked')).toBe('true')
    await act(async()=>{fail(new Error('写不进去'));await Promise.resolve()})
    expect(sw(p).getAttribute('aria-checked')).toBe('true')
    expect(p.querySelector('[data-sfl="official-error"]')!.getAttribute('role')).toBe('alert')
  })

  it('管理入口在固定底栏，返回后焦点回到它',async()=>{
    const {p}=await open(withOfficial(false))
    await click(p.querySelector<HTMLElement>('[data-sfl="panel-foot"] [data-sfl="endpoints"]')!)
    await click(p.querySelector<HTMLElement>('[data-sfl="back"]')!)
    expect((document.activeElement as HTMLElement).dataset.sfl).toBe('endpoints')
  })
})

it('0.4.14 · 隐藏失效账号旧余量，读屏保留原因，健康读数和真实零值不变',async()=>{
  const status:Parameters<typeof statusesOf>[1]={
    'go-b1':{state:'cooldown',checkState:'cooldown',retryAtMs:T0+600_000,reason:'HTTP 401 INVALID_CREDENTIAL'},
    'ol-21':{state:'cooldown',checkState:'fail',reason:'HTTP_401'},
  }
  const {p}=await open(view3(
    {a:go(19,24,4),b:go(36,20,12),c:go(100,45,29),o1:ol(18.1,25),o2:ol(12.5,25)},
    {},
    status,
  ))
  const row=(g:string)=>p.querySelector<HTMLElement>(`[data-sfl-account="${g}"]`)!
  const seen=(g:string)=>{
    const el=row(g)
    return [visibleText(el),el.querySelector('.sfl-sr')!.textContent??''] as const
  }
  const failed=(g:string,name:string,old:RegExp)=>{
    for(const t of seen(g)){
      expect(t).toContain(name)
      expect(t).toContain('密钥无效')
      expect(t.match(/密钥无效/g)).toHaveLength(1)
      expect(t).not.toMatch(old)
    }
  }
  failed('go-b','备用',/%/)
  failed('ol-2','Ollama 2',/[$%]/)
  const [gaV,gaS]=seen('go-a')
  expect(gaV).toContain('81%');expect(gaS).toContain('5 小时剩余 81%')
  const [o1V,o1S]=seen('ol-1')
  expect(o1V).toContain('$18.10 / $25');expect(o1S).toContain('Ollama 1：');expect(o1S).toMatch(/18\.10|72%/)
  const [gcV,gcS]=seen('go-c')
  expect(gcV).toContain('0%');expect(gcS).toContain('5 小时剩余 0%')
})
