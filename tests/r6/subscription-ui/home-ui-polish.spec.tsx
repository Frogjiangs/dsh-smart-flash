// @vitest-environment jsdom
/** 0.6.6 首页三处打磨回归：对称滚动留白不跳位、速度列无单路时不空占、分流入口弹性换行不挤断文字。 */
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {act} from 'react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveGroupSpeed,LiveGroupStatus} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,cleanups,click,goUsed as go,makeView,mountDock,setViewport,view3} from './fixture.tsx'

const css=readFileSync(resolve(process.cwd(),'subscription/client.css'),'utf8').replace(/\/\*[\s\S]*?\*\//g,'')

let host:HTMLElement
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

const speed=(tokPerSec?:number):LiveGroupSpeed=>
  ({ttftMs:800,estMs:8_000,samples:9,updatedAt:T0-5_000,ready:true,quality:'ok',...tokPerSec===undefined?{}:{tokPerSec}})
const group=(id:string,over:Partial<LiveGroupStatus>):LiveGroupStatus=>
  ({id,route:'go',label:id,limit:2,limitSource:'default',limitMode:'auto',inFlight:0,...over})

async function open(v:LiveViewExt) {
  const d=await mountDock(host,v)
  await click(d.trigger())
  return {d,p:d.panel()!}
}

describe('0.6.6 首页打磨 · 滚动区左右对称留白与零水平跳动',()=>{
  it('.sfl-body 使用双边稳定滚动槽、固定纵向滚动条与对称内边距，避免右宽左窄与滚动跳位',()=>{
    const rule=/(?:^|\n)\.sfl-body\{([^}]*)\}/.exec(css)?.[1]
    expect(rule).toBeDefined()
    expect(rule).toContain('overflow:auto scroll')
    expect(rule).toContain('scrollbar-gutter:stable both-edges')
    expect(rule).toMatch(/padding:var\(--py\) 8px(?=[;}]|$)/)
    expect(css).toContain('.sfl-body::-webkit-scrollbar{width:6px;height:6px}')
    expect(css).toContain('.sfl-body::-webkit-scrollbar-track{background:transparent}')
    expect(css).toContain('.sfl-body::-webkit-scrollbar-thumb{border-radius:999px;background:color-mix(in srgb,var(--m) 75%,transparent)}')
  })
})

describe('0.6.6 首页打磨 · 速度列按实际读数收起空列',()=>{
  it('整张卡片只有首字延迟、没有单路速度时，收起第二列空位让首字右对齐，且保留两个子节点',async()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{revision:7,groups:[
      group('go-a',{speed:speed()}),
      group('go-b',{speed:speed()}),
    ]})
    const {p}=await open(v)
    const el=p.querySelector<HTMLElement>('[data-sfl-account="go-a"] [data-sfl="account-speed"]')!
    expect(el.style.gridTemplateColumns).toBe('4.6em 0')
    expect(Number.parseFloat(el.style.columnGap)).toBe(0)
    expect([...el.children].map(c=>c.textContent)).toEqual(['首字 0.8s',''])
  })

  it('卡片里有任一账号带单路速度时，保留双列 4.6em 6.6em 让各行竖着对齐',async()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{revision:7,groups:[
      group('go-a',{speed:speed()}),
      group('go-b',{speed:speed(68)}),
    ]})
    const {p}=await open(v)
    const a=p.querySelector<HTMLElement>('[data-sfl-account="go-a"] [data-sfl="account-speed"]')!
    const b=p.querySelector<HTMLElement>('[data-sfl-account="go-b"] [data-sfl="account-speed"]')!
    expect(a.style.gridTemplateColumns).toBe('4.6em 6.6em')
    expect(b.style.gridTemplateColumns).toBe('4.6em 6.6em')
    expect(a.style.columnGap).toBe('6px')
  })

  it('只有缓存读数、没有速度读数时不画空速度占位，低命中徽章也不左拉负边距',async()=>{
    const v=view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},{revision:7,groups:[
      group('go-a',{cache:{hitPct:0,samples:10,bleed:true}}),
    ]})
    const {p}=await open(v)
    const row=p.querySelector<HTMLElement>('[data-sfl-account="go-a"]')!
    expect(row.querySelector('[data-sfl="account-speed"]')).toBeNull()
    const cache=row.querySelector<HTMLElement>('[data-sfl="account-cache"]')!
    expect(cache.style.marginRight).toBe('')
  })
})

describe('0.6.6 首页打磨 · 分流入口弹性换行不挤断文字',()=>{
  it('ShareMode 不再使用内联 float:right，与状态说明同处 .sfl-route-meta 弹性容器',async()=>{
    const {p}=await open(makeView({nextAuto:{route:'go',group:'go-main',label:'Go 备用号',reason:'本月还剩 96%，剩得最多'}}))
    const meta=p.querySelector<HTMLElement>('.sfl-route-meta')!
    const share=meta.querySelector<HTMLElement>('[data-sfl="share-mode"]')!
    const next=meta.querySelector<HTMLElement>('[data-sfl="auto-next"]')!
    expect(meta).not.toBeNull()
    expect(share.style.float).toBe('')
    expect(next.compareDocumentPosition(share)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const rule=/(?:^|\n)\.sfl-route-meta\{([^}]*)\}/.exec(css)?.[1]
    expect(rule).toContain('display:flex')
    expect(rule).toContain('flex-wrap:wrap')
    expect(css).toContain('.sfl-route-head{flex:1 0 100%;display:grid;gap:6px}')
    expect(next.previousElementSibling?.querySelector('[data-sfl="pick-seg"]')).not.toBeNull()
  })
})
