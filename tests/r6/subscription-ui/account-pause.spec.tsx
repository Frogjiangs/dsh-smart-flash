// @vitest-environment jsdom
/** Real upstream 401 key refusal arrives as state='cooldown', checkState='fail' with no retryAtMs.
 * The account row must say 密钥失效 (never 待刷新 or a made-up recovery time) even when an old, missing or
 * just-expired quota reading is around; a healthy sibling account stays usable, and fixing the key clears it. */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {T0,cleanups,click,goUsed,iso,mountDock,poll,setViewport,statusesOf,view3,visibleText} from './fixture.tsx'
import {accountsOf} from './served.ts'

const BAD_KEY='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
const badStatus:Parameters<typeof statusesOf>[1]={'go-a1':{state:'cooldown',checkState:'fail',reason:BAD_KEY}}
const healthy=(used=37)=>goUsed(used,15,5)
const maskedView=(meter:LiveMeter)=>view3({a:meter,b:healthy(),c:healthy(20)}, {}, badStatus)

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

describe('account pause · invalid Key has no timer and is not hidden by quota readings',()=>{
  const masks:[string,LiveMeter][]=[
    ['旧读数',{...goUsed(15,30,20),checkedAt:T0-180_000,eligible:false,stale:true,reason:'额度读数已过期，派工前会重新查询'}],
    ['缺读数',{eligible:false,checkedAt:T0-4_000}],
    ['刚过期',{...goUsed(37,15,5),eligible:false,windows:[
      {key:'rolling',percent:37,resetsAt:iso(T0-1),status:'ok'},
      {key:'weekly',percent:15,resetsAt:iso(T0+86_400_000),status:'ok'},
    ]}],
  ]

  it.each(masks)('%s：账号行明确密钥失效、无虚构恢复时间，同线路健康号仍可用',async(_name,meter)=>{
    const v=maskedView(meter)
    const accts=accountsOf(v,'go',T0)
    const bad=accts.find(a=>a.group==='go-a')!
    expect(bad.diag).toMatchObject({tag:'密钥无效',tone:'bad'})
    expect(bad.diag.status).toEqual({kind:'key'})
    const ok=accts.find(a=>a.group==='go-b')!
    expect(ok.diag.status).toEqual({kind:'ok'})
    expect(ok.diag.state).toBe('ready')

    const d=await mountDock(container,v)
    await click(d.trigger())
    const p=d.panel()!
    const row=p.querySelector<HTMLElement>('[data-sfl-account="go-a"]')!
    expect(row.getAttribute('data-kind')).toBe('bad')
    const word=row.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(word.textContent).toBe('密钥无效')
    expect(word.getAttribute('data-tone')).toBe('bad')
    expect(visibleText(row)).not.toMatch(/待更新|恢复|约 \d\d:\d\d|冷却/)
    expect(p.querySelector('[data-sfl-route="go"]')!.getAttribute('aria-label')).toBe('OpenCode Go：1/3 密钥无效')

    // The healthy account on the same route stays visible and usable.
    const okRow=p.querySelector<HTMLElement>('[data-sfl-account="go-b"]')!
    expect(okRow.getAttribute('data-kind')).toBe('ok')
    const okWord=okRow.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(okWord.textContent).toBe('可用')
    expect(okWord.getAttribute('data-tone')).toBe('ok')
    expect(okRow.textContent).toContain('63%')
  })

  it('clears the hint and restores the account once the Key is fixed',async()=>{
    const d=await mountDock(container,maskedView(goUsed(37,15,5)))
    await click(d.trigger())
    const p=d.panel()!
    expect(p.querySelector('[data-sfl-account="go-a"] [data-sfl="account-word"]')?.textContent).toBe('密钥无效')

    d.setView(view3({a:healthy(),b:healthy(20),c:healthy(10)}, {}, {'go-a1':{state:'ready',checkState:'ok'}}))
    await poll(T0+10_000)
    const row=d.panel()!.querySelector<HTMLElement>('[data-sfl-account="go-a"]')!
    expect(row.getAttribute('data-kind')).toBe('ok')
    const okWord=row.querySelector<HTMLElement>('[data-sfl="account-word"]')!
    expect(okWord.textContent).toBe('可用')
    expect(okWord.getAttribute('data-tone')).toBe('ok')
    expect(visibleText(d.panel()!)).not.toContain('密钥无效')
    expect(d.trigger().getAttribute('aria-label')).not.toContain('密钥无效')
  })
})
