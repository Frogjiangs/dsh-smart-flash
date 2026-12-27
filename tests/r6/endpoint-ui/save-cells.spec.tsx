// @vitest-environment jsdom
/** 一格存到哪一步了（subscription/client-cells.tsx useSaves）：服务一直不回话、晚回话、同一格连着改、翻走再回来。 */
import {act} from 'react'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {ANSWER_MS,SAID_MS} from '../../../subscription/client-cells.tsx'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {changedIn,cleanups,click as dockClick,defaultPlan,makeView,mountDock,setViewport,statusesOf,tick} from '../subscription-ui/fixture.tsx'
import {$,account,cell,fieldOf,mountEditor,put,settle} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren();vi.useRealTimers()})

const NAME='g:go-main:label'
const said=(what:'saved'|'not-saved')=>fieldOf(cell(NAME)).querySelector(`[data-sfl="${what}"]`)
const later=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
/** 每条命令都等着，由题目来答。 */
function held() {
  const waiting:{yes:()=>void;no:(e:Error)=>void}[]=[]
  return {
    answer:()=>new Promise<void>((yes,no)=>{waiting.push({yes,no})}),
    async reply(why?:string){const next=waiting.shift()!;if(why===undefined)next.yes();else next.no(Error(why));await settle()},
  }
}

describe('服务迟迟不回话',()=>{
  it('等着的时候照要存的显示；十秒没回话先当没存上，变回原来的；后来又回了，以它说的为准',async()=>{
    vi.useFakeTimers()
    const plan=defaultPlan(),old=plan.groups.find(g=>g.id==='go-main')!.label,h=held()
    const page=mountEditor(plan,{answer:h.answer})
    await put(NAME,'新名字')
    expect(cell(NAME).value).toBe('新名字')
    await later(ANSWER_MS-1)
    expect(said('not-saved')).toBeNull()
    await later(1)
    expect(said('not-saved')!.textContent).toBe('没存上，原来的没变。服务没回话。 再存一次「新名字」')
    expect(cell(NAME).value).toBe(old)
    await h.reply()
    expect(said('not-saved')).toBeNull()
    expect(said('saved')!.textContent).toBe('已保存')
    expect($('[role="status"]').textContent).toBe('已保存')
    expect(cell(NAME).value).toBe('新名字')
    await later(SAID_MS)
    expect(said('saved')).toBeNull()
    expect($('[role="status"]').textContent).toBe('')
    expect(page.sent).toHaveLength(1)
  })
})

describe('同一格连着改',()=>{
  it('前一次有了回音才发后一次；一直显示最后改的，最后存着的也是它',async()=>{
    const h=held(),page=mountEditor(defaultPlan(),{answer:h.answer})
    await put(NAME,'第一次')
    await put(NAME,'第二次')
    const names=()=>page.sent.map(c=>c.kind==='changePlan'&&'group' in c.change&&'label' in c.change.set?c.change.set.label:'别的')
    expect(names()).toEqual(['第一次'])
    await h.reply()
    expect(names()).toEqual(['第一次','第二次'])
    expect(cell(NAME).value).toBe('第二次')
    expect(said('saved')).toBeNull()
    await h.reply()
    expect(said('saved')).not.toBeNull()
    expect(page.plan().groups.find(g=>g.id==='go-main')!.label).toBe('第二次')
  })

  it.each([['名字',NAME,'新名字'],['上限','g:go-main:limit','1'],['重置日','g:go-main:monthlyResetDay','9'],['密钥名','e:go-2:label','新密钥名']] as const)(
    '%s改了，还没回话就又改回原来的：也算改，两次都存，最后是原来的',async(_,key,other)=>{
      const plan=defaultPlan(),h=held()
      const page=mountEditor(key.startsWith('e:')?{...plan,endpoints:[...plan.endpoints,
        {id:'go-2',label:'密钥 2',route:'go',group:'go-main',limit:2,enabled:true,providerRef:'opencode-go-2'}]}:plan,{answer:h.answer})
      const [kind,id,field]=key.split(':') as ['g'|'e',string,'label'|'limit'|'monthlyResetDay'],old=cell(key).value
      const stored=()=>String((page.plan()[kind==='g'?'groups':'endpoints'].find(x=>x.id===id) as {[k in typeof field]?:unknown})[field]??'')
      await put(key,other)
      await put(key,old)
      expect(cell(key).value).toBe(old)
      await h.reply()
      expect(page.sent).toHaveLength(2)
      expect(stored()).toBe(other)
      expect(cell(key).value).toBe(old)
      await h.reply()
      expect(stored()).toBe(old)
      expect(cell(key).value).toBe(old)
      // 回话都到了，再改回去和没改一样，不发。
      await put(key,old+' ')
      expect(page.sent).toHaveLength(2)
    })

  it('前一次没存上也不挡后一次，不会替它喊没存上',async()=>{
    const h=held(),page=mountEditor(defaultPlan(),{answer:h.answer})
    await put(NAME,'第一次')
    await put(NAME,'第二次')
    await h.reply('断了')
    expect(said('not-saved')).toBeNull()
    expect(cell(NAME).value).toBe('第二次')
    await h.reply()
    expect(page.plan().groups.find(g=>g.id==='go-main')!.label).toBe('第二次')
  })
})

describe('翻走再回来',()=>{
  it('看过的「没存上」不再说；还在路上的，回来接着说结果',async()=>{
    setViewport(1280)
    const box=document.createElement('div')
    document.body.append(box)
    const h=held()
    const d=await mountDock(box,makeView(),{handler:async(cmd,now)=>{
      if(cmd.kind!=='changePlan')return now
      await h.answer()
      const endpointPlan=changedIn(now.endpointPlan,cmd)
      return {...now,endpointPlan,endpoints:statusesOf(endpointPlan)} as LiveViewExt
    }})
    const manage=async()=>{
      await dockClick(d.panel()!.querySelector<HTMLElement>('[data-sfl="endpoints"]')!)
      await dockClick($('[data-sfl="account-open"]',account('go-main')))
    }
    const back=()=>dockClick(d.panel()!.querySelector<HTMLElement>('[data-sfl="back"]')!)
    await dockClick(d.trigger())
    await manage()
    const old=cell(NAME).value
    await put(NAME,'断了的')
    await h.reply('连接断了')
    await act(tick)
    expect(said('not-saved')!.textContent).toBe('没存上，原来的没变。连接断了 再存一次「断了的」')
    await back()
    await manage()
    expect(said('not-saved')).toBeNull()
    expect(cell(NAME).value).toBe(old)

    await put(NAME,'路上的')
    await back()
    await manage()
    expect(cell(NAME).value).toBe('路上的')
    await h.reply('连接断了')
    await act(tick)
    expect(said('not-saved')!.textContent).toBe('没存上，原来的没变。连接断了 再存一次「路上的」')
    expect(cell(NAME).value).toBe(old)
  })
})
