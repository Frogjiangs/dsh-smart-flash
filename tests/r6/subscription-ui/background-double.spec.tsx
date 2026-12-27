// @vitest-environment jsdom
// Chromium measures the actual overlap. This fixture replays the delivered events at
// its coordinates, including a count reset when the second target is a different node.
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import {T0,cleanups,click,makeView,mountDock,setViewport,tick} from './fixture.tsx'

let root:HTMLDivElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(640,400)
  root=document.createElement('div')
  document.body.append(root)
})
afterEach(()=>{
  for(const cleanup of cleanups.splice(0))cleanup()
  root.remove()
  vi.restoreAllMocks()
})

function press(el:HTMLElement,x:number,detail:number,time:number,release=time){
  const events=detail===0?['click']:['mousedown','mouseup','click']
  for(const type of events){
    const event=new MouseEvent(type,{bubbles:true,cancelable:true,clientX:x,clientY:127,detail})
    Object.defineProperty(event,'timeStamp',{value:type==='mousedown'?time:release})
    const accepted=el.dispatchEvent(event)
    if(type==='mousedown'&&accepted)el.focus()
  }
}
async function jump(setup=false){
  const missing={eligible:false,reason:'DSH 中没有这个供应商',checkedAt:0}
  const view=makeView({keepAwake:{enabled:true,state:'idle'},...setup?{meters:{go:missing,ollama:missing}}:{}})
  const d=await mountDock(root,view,{handler:(cmd,cur)=>cmd.kind==='setKeepAwake'
    ?{...cur,keepAwake:{enabled:cmd.enabled,state:'idle'}}:cur})
  await click(d.trigger())
  const panel=d.panel()!
  const button=(key:string)=>panel.querySelector<HTMLButtonElement>('[data-sfl="'+key+'"]')!
  if(!setup)await click(button('endpoints'))
  const start=d.sent.length
  await act(async()=>{press(button(setup?'setup-background':'background-summary'),580,1,1000);await tick()})
  expect(document.activeElement).toBe(button('background-settings'))
  const sw=panel.querySelector<HTMLButtonElement>('[data-sfl="keep-awake-section"] [role="switch"]')!
  return {sw,sinceJump:()=>d.sent.slice(start)}
}

describe('后台选项的原地连点',()=>{
  it('第二下按在窗口内，松手跨过半秒仍不写设置，之后能主动点击',async()=>{
    const {sw,sinceJump}=await jump()
    await act(async()=>{press(sw,580,2,1460,1550);await tick()})
    expect(sinceJump()).toEqual([])
    await act(async()=>{press(sw,580,1,1800);await tick()})
    expect(sinceJump()).toEqual([{kind:'setKeepAwake',enabled:false}])
  })
  it.each([[false,2],[false,1],[true,2],[true,1]] as const)('首次引导=%s，第二击计数=%s 不误切防睡',async(setup,n)=>{
    const {sw,sinceJump}=await jump(setup)
    await act(async()=>{press(sw,580,n,1116);await tick()})
    expect(sinceJump()).toEqual([])
    expect(sw.getAttribute('aria-checked')).toBe('true')
  })
  it.each([
    ['换位置',480,1,1116],['键盘或读屏',580,0,1116],['稍后主动点击',580,1,1700],
  ] as const)('%s只生效一次',async(_,x,n,at)=>{
    const {sw,sinceJump}=await jump()
    await act(async()=>{press(sw,x,n,at);await tick()})
    expect(sinceJump()).toEqual([{kind:'setKeepAwake',enabled:false}])
    expect(sw.getAttribute('aria-checked')).toBe('false')
  })
})
