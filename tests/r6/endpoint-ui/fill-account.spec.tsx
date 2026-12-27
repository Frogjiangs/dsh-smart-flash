// @vitest-environment jsdom
/** 「管理线路和账号」：宿主标出缺模型资料、又认不出是 Smart Flash 加的账号时，那一行说一句并给「补齐」按钮。 */
import {afterEach,describe,expect,it} from 'vitest'
import {defaultEndpoints,type EndpointPlan} from '../../../src/endpoints.ts'
import {cleanups} from '../subscription-ui/fixture.tsx'
import {$,click,mountEditor} from './editor-rig.tsx'

afterEach(()=>{for(const fn of cleanups.splice(0))fn();document.body.replaceChildren()})

function plan():EndpointPlan {
  const base=defaultEndpoints()
  const go=base.endpoints.find(e=>e.route==='go')!
  return {...base,revision:3,endpoints:[...base.endpoints,{...go,id:'go-2',label:'我的 Go',providerRef:'my-go'}]}
}

describe('补齐按钮',()=>{
  it('shows the sentence and button only on the marked account, and sends its provider id',async()=>{
    const filled:string[]=[]
    const {host,sent}=mountEditor(plan(),{onFill:id=>{filled.push(id)},
      providers:[{id:'opencode-go',name:'OpenCode Go',route:'go'},{id:'my-go',name:'我的 Go',route:'go',fill:true},{id:'ollama-cloud',name:'Ollama Cloud',route:'ollama'}]})
    const notes=[...host.querySelectorAll('[data-sfl="fill-account"]')]
    expect(notes).toHaveLength(1)
    expect(notes[0]!.closest('[data-sfl-endpoint]')?.getAttribute('data-sfl-endpoint')).toBe('go-2')
    expect(notes[0]!.textContent).toContain('这个账号缺少模型资料，选的思考强度还用不上。')
    await click($('[data-sfl="fill-account-btn"]'))
    expect(filled).toEqual(['my-go'])
    expect(sent).toEqual([])
  })
})
