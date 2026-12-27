// @vitest-environment jsdom
/** 映射表合同：界面改了而映射表没跟上，这里几秒内就红，不用等半小时的真窗。数据只用内存里的 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import {createRoot} from 'react-dom/client'
import {readFileSync,readdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {T0,cleanups,click,goUsed as go,makeView,mountDock,planWithOfficial,setViewport,statusesOf,tick,view3} from '../subscription-ui/fixture.tsx'
import {AccountCardButton} from '../../../subscription/client-accounts.tsx'
import {GONE,UI,at} from './map.mjs'
import {readChip,readManage,readPanel} from './readers.mjs'
import {UiError,createUi} from './actions.mjs'

let host:HTMLElement
beforeEach(()=>{vi.spyOn(Date,'now').mockReturnValue(T0);setViewport(1280);host=document.createElement('div');document.body.append(host)})
afterEach(()=>{act(()=>{for(const c of cleanups.splice(0))c()});document.body.replaceChildren();vi.restoreAllMocks()})

const ok=(over={})=>view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},over)
const out=()=>view3({a:go(100,24,4,{eligible:false}),b:go(100,20,12,{eligible:false}),c:go(100,45,29,{eligible:false})},
  {projection:{waiting:{reason:'quota_reset',route:'go',since:T0-5_000,until:T0+20*60_000}} as never})

/** 假的 CDP 页面：表达式在 jsdom 里跑；每个元素排一行，鼠标抬起时点那一行的元素。 */
function fakePage() {
  let all:Element[]=[]
  vi.spyOn(Element.prototype,'getBoundingClientRect').mockImplementation(function(this:Element){all=[...document.querySelectorAll('*')];return new DOMRect(0,all.indexOf(this)*10,10,10)})
  Object.assign(Element.prototype,{scrollIntoView(){}});Object.assign(document,{elementFromPoint:(_x:number,y:number)=>all[Math.floor(y/10)]??null})
  return {
    eval:async(code:string)=>(0,eval)(code),
    send:async(_m:string,p:{type:string;y:number})=>{if(p.type==='mouseReleased')await act(async()=>{(all[Math.floor(p.y/10)] as HTMLElement).click();await tick()})},
  }
}

describe('映射表合同',()=>{
  it('表里每一行的新写法，产品源码里都有',()=>{
    const dir=resolve(process.cwd(),'subscription'),src=readdirSync(dir).filter(f=>/^client.*\.tsx$/.test(f)).map(f=>readFileSync(resolve(dir,f),'utf8')).join('\n')
    // 0.6.0 恢复全会话缓存保温（keepWarm / keepWarmNote 回归必填映射）；仅仍删除的 goalResume / goalResumeNote 校验从源码清零。
    const removed=new Set(['goalResume','goalResumeNote'])
    const gone=Object.entries(UI).filter(([key,sel])=>!removed.has(key)&&!sel.split(',').some(one=>[...one.matchAll(/data-sfl[a-z-]*(?:="([^"]+)")?|\.(sfl-[a-z-]+)/g)]
      .every(m=>m[2]?src.includes(m[2]):m[1]?src.includes(m[0])||src.includes(`'data-sfl':'${m[1]}'`):src.includes(m[0]+'='))))
    expect(gone).toEqual([])
    const retired=[...Object.values(GONE),...Object.entries(UI).filter(([key])=>removed.has(key)).map(([,sel])=>sel),'[data-sfl="goal-resume"]']
    for(const sel of retired)for(const m of sel.matchAll(/data-sfl="[^"]+"/g))expect(src).not.toContain(m[0])
    expect(at(UI.route,'go')).toBe('button[data-sfl-route="go"]')
    expect(()=>at(UI.chipWord,'x')).toThrow()
  })
  it('小条：空闲、等额度、走官方，读出来的是意思不是样式',async()=>{
    const a=await mountDock(host,ok({nextAuto:{route:'go',group:'go-a',label:'主号',reason:'剩得最多'}}))
    expect(readChip(document,UI)).toMatchObject({selected:true,pick:'auto',waiting:null,official:false,dot:null,
      cells:[{account:'go-a',kind:'cur'},{account:'go-b',kind:'ok'},{account:'go-c',kind:'ok'},{account:'ol-1',kind:'ok'},{account:'ol-2',kind:'ok'}]})
    a.unmount()
    const b=await mountDock(host,out())
    const w=readChip(document,UI)!
    expect(w).toMatchObject({waiting:'quota_reset',word:{tone:'warn'},dot:null});expect(w.waitUntil).toMatch(/^\d{2}:\d{2}$/)
    expect(w.cells.slice(0,3).every((c:{kind:string|null})=>c.kind==='out')).toBe(true)
    b.unmount()
    const p=planWithOfficial(true)
    await mountDock(host,makeView({endpointPlan:p,endpoints:statusesOf(p),receipts:[{route:'deepseek-api',endpointId:'deepseek-api-1',label:'DeepSeek 官方余额',provider:'deepseek',state:'running',at:T0-1_000}]}))
    expect(readChip(document,UI)).toMatchObject({inFlight:'deepseek-api',official:true,officialText:'官方'})
  })
  it('新标识都在',async()=>{
    const wait=await mountDock(host,out())
    expect(document.querySelectorAll('[data-sfl="chip-word"]').length).toBe(1)
    wait.unmount()
    const missing={eligible:false,checkedAt:undefined,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'} as never
    const unset=await mountDock(host,makeView({meters:{go:missing,ollama:missing}}))
    expect(document.querySelectorAll('[data-sfl="chip-text"]').length).toBe(1)
    unset.unmount()
    const down=await mountDock(host,makeView(),{handler:async()=>{throw Object.assign(new Error('not mounted'),{code:'SMART_FLASH_SUBSCRIPTION_UNAVAILABLE'})}})
    expect(document.querySelectorAll('[data-sfl="chip-dot"]').length).toBe(1)
    down.unmount()
    await mountDock(host,ok())
    await createUi(fakePage(),{sleep:()=>act(tick)}).openPanel()
    for(const sel of ['[data-sfl-column]','[data-sfl-window]','[data-sfl="money"]'])expect(document.querySelectorAll(sel).length,sel).toBeGreaterThan(0)
  })
  it('补上的映射行都在渲染里：该有的各只有一个，已删的一个都没有',async()=>{
    const one=(name:string,sel:string,root:ParentNode=document)=>{
      expect(sel,name).toBeTypeOf('string')
      expect(root.querySelectorAll(sel).length,name).toBe(1)
    }
    // 小条折叠与格子属性：外层容器窄到需要折叠
    const originalGcs=window.getComputedStyle.bind(window)
    const gcs=vi.spyOn(window,'getComputedStyle').mockImplementation(((el:Element)=>el===host
      ? {containerType:'inline-size',paddingLeft:'0px',paddingRight:'0px',columnGap:'10px'} as CSSStyleDeclaration
      : originalGcs(el)) as typeof window.getComputedStyle)
    const rect=vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
      const width=this===host?20:200
      return {width,height:28,top:0,left:0,right:width,bottom:28,x:0,y:0,toJSON(){}} as DOMRect
    })
    const win=window as unknown as {ResizeObserver?:unknown}
    const originalRO=win.ResizeObserver
    win.ResizeObserver=class{observe(){}disconnect(){}}
    try{
      const folded=await mountDock(host,ok())
      await act(async()=>{await tick()})
      expect(folded.trigger().getAttribute('data-sfl-fold')).toBe('true')
      one('chipFold',UI.chipFold)
      one('chipCells',UI.chipCells)
      folded.unmount()
    }finally{
      if(originalRO===undefined)delete win.ResizeObserver
      else win.ResizeObserver=originalRO
      rect.mockRestore()
      gcs.mockRestore()
    }
    // 提示条自带 data-tone
    const dIssue=await mountDock(host,makeView({pick:'auto',meters:{
      go:{eligible:false,checkedAt:T0-5_000,reason:'凭据无效或无权查询额度'},
      ollama:{eligible:false,checkedAt:T0-5_000,reason:'DSH 中没有这个供应商'},
    }}))
    await click(dIssue.trigger())
    one('issueTone',UI.issueTone)
    expect(document.querySelector(UI.issueTone)?.getAttribute('data-tone')).toBeTruthy()
    dIssue.unmount()
    // 加账号卡片按 provider 区分
    const cardHost=document.createElement('div');document.body.append(cardHost)
    const cardRoot=createRoot(cardHost)
    await act(async()=>{cardRoot.render(<AccountCardButton provider={{provider:'opencode-go'}} configured/>)})
    one('accountProvider',UI.accountProvider)
    expect(document.querySelectorAll(at(UI.accountProvider,'opencode-go')).length).toBe(1)
    act(()=>{cardRoot.unmount()});cardHost.remove()
    // 管理页：高级并发 summary、官方 section 内的开关；旧的 discovered-hint / 保温行标签已删
    const plan=planWithOfficial(true)
    const vManage=makeView({
      endpointPlan:plan,endpoints:statusesOf(plan),
      groups:[
        {id:'go-main',route:'go',label:'Go 主组',limit:2,limitSource:'default',limitMode:'auto',inFlight:0},
        {id:'ollama-main',route:'ollama',label:'Ollama 主组',limit:3,limitSource:'default',limitMode:'auto',inFlight:0},
        {id:'deepseek-api-main',route:'deepseek-api',label:'默认账号',limit:4,limitSource:'default',limitMode:'auto',inFlight:0},
      ],
      compaction:{preset:'balanced',declaredWindow:512_000,lineWindow:512_000,triggerTokens:190_464},
      discovered:[{providerId:'glm-sub',name:'GLM 订阅',route:'glm-sub',billing:'subscription',quota:'none',status:'excluded',
        reason:'没有配置 Flash 1214 模型',limit:2,limitSource:'default',bound:false,enabled:false} as never],
    })
    const dManage=await mountDock(host,vManage)
    await click(dManage.trigger())
    await click(dManage.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
    one('advancedSummary',UI.advancedSummary)
    const officialSec=document.querySelector(at(UI.section,'deepseek-api'))
    expect(officialSec,'deepseek-api section').not.toBeNull()
    one('switch',UI.switch,officialSec!)
    expect(document.querySelectorAll('.sfl-awake-row').length).toBeGreaterThan(0)
    for(const [name,sel] of [['discoveredHint',GONE.discoveredHint],['awakeRowTag',GONE.awakeRowTag]] as const){
      expect(sel,name).toBeTypeOf('string')
      expect(document.querySelectorAll(sel).length,name).toBe(0)
    }
    dManage.unmount()
  })
  it('还没接入：小条没有格子，面板没有空条，只有一个主按钮',async()=>{
    const missing={eligible:false,checkedAt:undefined,lastAttemptAt:T0-4_000,reason:'DSH 中没有这个供应商'} as never
    await mountDock(host,makeView({meters:{go:missing,ollama:missing}}))
    expect(readChip(document,UI)).toMatchObject({cells:[],dot:null,official:false})
    await createUi(fakePage(),{sleep:()=>act(tick)}).openPanel()
    expect(readPanel(document,UI)).toMatchObject({status:'还没加订阅账号',lines:[],setup:{empty:true},primaryButtons:1})
  })
  it('动作：开面板、选线路、进管理页、回来、关掉；每一步都确认生效',async()=>{
    const d=await mountDock(host,ok()),ui=createUi(fakePage(),{sleep:()=>act(tick)})
    const main=await ui.openPanel()
    expect(main.lines.map((l:{line:string})=>l.line)).toEqual(['go','ollama'])
    expect(main.lines[0]).toMatchObject({columns:expect.arrayContaining(['本月']),accounts:[{account:'go-a'},{account:'go-b'},{account:'go-c'}]})
    expect(main.lines[0].accounts[0].windows).toEqual(['81%','76%','96%'])
    await ui.pickRoute('ollama');expect((await ui.readChip()).pick).toBe('ollama')
    expect(d.sent.filter(c=>c.kind==='pick')).toHaveLength(1)
    expect(await ui.openManage()).toMatchObject({notSaved:[]})
    expect(readManage(document,UI)).not.toBeNull()
    await ui.backToMain();await ui.closePanel()
    expect(readPanel(document,UI)).toBeNull()
  })
  it('官方开关：拨开、拨回，读数跟着变；只发一次',async()=>{
    const p=planWithOfficial(false),d=await mountDock(host,makeView({endpointPlan:p,endpoints:statusesOf(p)})),ui=createUi(fakePage(),{sleep:()=>act(tick)})
    expect((await ui.openPanel()).official).toMatchObject({on:false})
    expect(await ui.setOfficial(true)).toMatchObject({on:true,error:null})
    expect(d.sent.filter(c=>c.kind!=='read')).toHaveLength(1)
    expect(await ui.setOfficial(false)).toMatchObject({on:false})
  })
  it('找不到就说清是哪一个，不悄悄过',async()=>{
    await mountDock(host,ok())
    const ui=createUi(fakePage(),{sleep:()=>act(tick)})
    await expect(ui.pickRoute('no-such')).rejects.toThrow(/选线路：面板上没有 no-such/)
    await expect(ui.pickRoute('no-such')).rejects.toBeInstanceOf(UiError)
  })
})
