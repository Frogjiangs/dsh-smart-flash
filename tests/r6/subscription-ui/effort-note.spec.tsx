// @vitest-environment jsdom
/** 思考强度：面板的“正在用 / 上次”这一句写明这次请求的思考强度，降了档要说出来。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {sessionFacts} from './served.ts'
import {T0,cleanups,click,makeView,mountDock,setViewport} from './fixture.tsx'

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

const DOWN='思考：降到高（你选的是“最高”，这条线路最高只有“高”）'

describe('面板写明这次请求的思考强度',()=>{
  it('shows the note on the last-used sentence',async()=>{
    const d=await mountDock(container,makeView({
      receipts:[{route:'ollama',endpointId:'ollama-1',label:'Ollama',provider:'ollama-cloud',state:'ok',at:T0-2_000,input:802,output:16,effort:DOWN}],
    }))
    await click(d.trigger())
    expect(d.panel()!.querySelector('[data-sfl="last-used"]')?.textContent).toBe('上次回答 Ollama Cloud · Ollama 已完成 输入 802 · 输出 16 '+DOWN)
  })

  it('reads the note from the main receipt when the Host sends dispatch projections',()=>{
    const view=makeView({
      receipts:[
        {route:'go',endpointId:'go-1',label:'Go',provider:'opencode-go',state:'pending',at:T0,effort:'思考：最高'},
        {route:'ollama',endpointId:'ollama-1',label:'Ollama',provider:'ollama-cloud',state:'ok',at:T0-5_000,effort:DOWN},
      ],
    })
    const projected={...view,projection:{
      active:{route:'go',endpointId:'go-1',provider:'opencode-go',admittedAt:T0},
      lastReceipt:{route:'ollama',endpointId:'ollama-1',provider:'ollama-cloud',admittedAt:T0-5_000,state:'ok'},
    }} as unknown as Parameters<typeof sessionFacts>[0]
    const facts=sessionFacts(projected)
    expect(facts.inFlight?.effort).toBe('思考：最高')
    expect(facts.lastUsed?.effort).toBe(DOWN)
  })
})
