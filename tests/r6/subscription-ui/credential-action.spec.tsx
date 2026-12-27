// @vitest-environment jsdom
/** 多账号里只有一个账号 401：行和读屏都只明确说一次「密钥失效」，不再重复「已失效 · 密钥失效」，
 * 不露旧额度，别的账号仍可用；并给直接去 DSH 模型设置的操作（data-sfl="credential-settings"）。
 * 限流、供应商已删、余额不足都不算应修密钥。点设置入口不会保存、删号或选路。只用内存 LiveView。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {act} from 'react'
import type {LiveMeter} from '../../../subscription/contracts.ts'
import {
  T0,cleanups,click,defaultPlan,makeView,goUsed as go,mountDock,ollamaLeft as ol,setViewport,statusesOf,view3,visibleText,
} from './fixture.tsx'

const BAD_KEY='密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复'
const RATE_AT=T0+20*60_000
const DUE402='「Go」余额不足（402），已暂停 10 分钟'
type StatusOver=Parameters<typeof statusesOf>[1]

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let host:HTMLElement
beforeEach(()=>{
  vi.spyOn(Date,'now').mockReturnValue(T0)
  setViewport(1280)
  host=document.createElement('div')
  document.body.append(host)
})
afterEach(()=>{
  for(const fn of cleanups.splice(0))fn()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

async function open(v:ReturnType<typeof view3>){
  const d=await mountDock(host,v)
  await click(d.trigger())
  return {d,p:d.panel()!}
}
const rowOf=(p:HTMLElement,group:string)=>p.querySelector<HTMLElement>(`[data-sfl-account="${group}"]`)!
const rowSay=(row:HTMLElement)=>({
  word:row.querySelector<HTMLElement>('[data-sfl="account-word"]'),
  visible:visibleText(row),
  speech:row.querySelector('.sfl-sr')?.textContent??'',
})

function showBox(el:HTMLElement):void{
  el.getBoundingClientRect=()=>({width:120,height:32,top:10,left:10,right:130,bottom:42,x:10,y:10,toJSON:()=>({})} as DOMRect)
}

/** 最小假 DSH 外壳：账号菜单 → 设置 → 模型；同步出现，便于断言真的走了模型设置入口。 */
function fakeDshChrome(){
  const events:string[]=[]
  const launcher=document.createElement('button')
  launcher.type='button'
  launcher.setAttribute('aria-label','账号菜单')
  launcher.textContent='更多'
  showBox(launcher)
  launcher.addEventListener('click',()=>{
    events.push('launcher')
    const settings=document.createElement('button')
    settings.type='button'
    settings.setAttribute('role','menuitem')
    settings.textContent='设置'
    showBox(settings)
    settings.addEventListener('click',()=>{
      events.push('settings')
      const models=document.createElement('button')
      models.type='button'
      models.setAttribute('role','tab')
      models.textContent='模型'
      showBox(models)
      models.addEventListener('click',()=>{events.push('models')})
      document.body.append(models)
    })
    document.body.append(settings)
  })
  document.body.append(launcher)
  return {events}
}

describe('多号单个凭据故障 · 模型设置入口',()=>{
  it('3 个 Go 号只有备用 401：只说一次密钥失效、藏旧数、别号可用；入口直达模型设置且不改账号或选路',async()=>{
    const {events}=fakeDshChrome()
    const {d,p}=await open(view3(
      {a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)},
      {},
      {'go-b1':{state:'cooldown',checkState:'fail',reason:BAD_KEY}},
    ))

    const row=rowOf(p,'go-b')
    expect(row.getAttribute('data-kind')).toBe('bad')
    const {word,visible,speech}=rowSay(row)
    expect(word).not.toBeNull()
    expect(word!.textContent).toContain('密钥无效')
    expect(word!.getAttribute('data-tone')).toBe('bad')
    expect(word!.textContent).not.toContain('已删除 · 密钥无效')
    expect(visible).toContain('密钥无效')
    expect(visible).not.toContain('已删除 · 密钥无效')
    expect(speech).toContain('密钥无效')
    expect(speech).not.toContain('已删除 · 密钥无效')
    expect(word!.textContent!.match(/密钥无效/g)??[]).toHaveLength(1)
    expect(speech.match(/密钥无效/g)??[]).toHaveLength(1)
    expect(p.textContent).not.toContain('已删除 · 密钥无效')

    const triggerSpeech=d.trigger().getAttribute('aria-label')??''
    expect(triggerSpeech).toContain('密钥无效')
    expect(triggerSpeech).not.toContain('已删除 · 密钥无效')

    // 旧额度不再出现在可见行或读屏句里。
    expect(visible).not.toContain('%')
    expect(speech).not.toContain('%')

    // 同线另外两个号仍可用，不被这次 401 连带。
    for(const [id,percent] of [['go-a','81%'],['go-c','92%']] as const){
      const ok=rowOf(p,id)
      expect(ok.getAttribute('data-kind')).toBe('ok')
      expect(visibleText(ok)).toContain(percent)
      const okWord=ok.querySelector<HTMLElement>('[data-sfl="account-word"]')!
      expect(okWord.textContent).toBe('可用')
      expect(okWord.getAttribute('data-tone')).toBe('ok')
    }

    const actions=p.querySelectorAll<HTMLElement>('[data-sfl="credential-settings"]')
    expect(actions).toHaveLength(1)
    const action=actions[0]!
    expect(action.getAttribute('aria-label')).toContain('备用')
    expect(action.getAttribute('aria-disabled')).toBeNull()
    expect(action.getAttribute('disabled')).toBeNull()
    expect((action.textContent??'')+' '+(action.getAttribute('aria-label')??'')).toMatch(/模型|设置/)

    const before=d.current()
    await click(action)
    expect(events).toEqual(['launcher','settings','models'])
    expect(d.sent.filter(c=>c.kind==='changePlan'||c.kind==='pick')).toEqual([])
    expect(d.current().pick).toBe(before.pick)
    expect(d.current().endpointPlan).toEqual(before.endpointPlan)
  })

  it('Ollama 多号只有二号 401：不露旧金额，另一号仍可用；同样只有一个设置入口',async()=>{
    const {p}=await open(view3(
      {a:go(19,24,4),b:go(36,20,12),c:go(8,45,29),o1:ol(18.1,25),o2:ol(12.5,25)},
      {},
      {'ol-21':{state:'cooldown',checkState:'fail',reason:'HTTP_401'}},
    ))

    const row=rowOf(p,'ol-2')
    const {word,visible,speech}=rowSay(row)
    expect(row.getAttribute('data-kind')).toBe('bad')
    expect(word?.textContent).toContain('密钥无效')
    expect(word?.textContent).not.toContain('已删除 · 密钥无效')
    expect(visible).toContain('密钥无效')
    expect(visible).not.toContain('已删除 · 密钥无效')
    expect(speech).toContain('密钥无效')
    expect(speech).not.toContain('已删除 · 密钥无效')
    for(const text of [visible,speech]){
      expect(text).not.toMatch(/[$%]/)
      expect(text).not.toContain('12.50')
    }

    const ok=rowOf(p,'ol-1')
    expect(ok.getAttribute('data-kind')).toBe('ok')
    expect(visibleText(ok)).toContain('$18.10 / $25')
    expect(p.querySelectorAll('[data-sfl="credential-settings"]')).toHaveLength(1)
  })

  const nonCredential:[string,LiveMeter,StatusOver,RegExp][]=[
    ['限流',go(36,20,12),{'go-b1':{state:'cooldown',checkState:'cooldown',retryAtMs:RATE_AT,reason:'HTTP_429'}},/限流中/],
    ['失效供应商',{...go(36,20,12),eligible:false,reason:'PROVIDER_REMOVED'},{
      'go-b1':{state:'cooldown',checkState:'fail',reason:'PROVIDER_REMOVED'},
    },/已删除/],
    ['余额不足',{...go(36,20,12),eligible:false,reason:DUE402},{
      'go-b1':{state:'cooldown',checkState:'fail',reason:DUE402},
    },/余额不足/],
  ]
  it.each(nonCredential)('%s：不把账号说成应修密钥，也不给模型设置入口',async(_name,meter,status,expectedWord)=>{
    const {d,p}=await open(view3(
      {a:go(19,24,4),b:meter,c:go(8,45,29)},
      {},
      status,
    ))

    const row=rowOf(p,'go-b')
    const {word,visible,speech}=rowSay(row)
    expect(word?.textContent).toMatch(expectedWord)
    expect(visible).toMatch(expectedWord)
    expect(speech).toMatch(expectedWord)
    for(const text of [word?.textContent??'',visible,speech,p.textContent??'',d.trigger().getAttribute('aria-label')??'']){
      expect(text).not.toContain('密钥无效')
      expect(text).not.toContain('已删除 · 密钥无效')
    }
    expect(p.querySelectorAll('[data-sfl="credential-settings"]')).toHaveLength(0)

    // 别的号不受影响，仍可用。
    for(const id of ['go-a','go-c']){
      expect(rowOf(p,id).getAttribute('data-kind')).toBe('ok')
    }
  })
})

describe('模型设置入口的边界',()=>{
  function failure(){
    return view3({a:go(19,24,4),b:go(36,20,12),c:go(8,45,29)}, {},
      {'go-b1':{state:'cooldown',checkState:'fail',reason:BAD_KEY}})
  }
  it('没有宿主入口时让焦点留在失效行，手动提示只在这行出现',async()=>{
    setViewport(360)
    const {d,p}=await open(failure())
    const el=rowOf(p,'go-b')
    const button=el.querySelector<HTMLButtonElement>('[data-sfl="credential-settings"]')!
    button.focus()
    await click(button)
    expect(document.activeElement).toBe(button)
    const help=el.querySelector<HTMLElement>('[role="status"]')!
    expect(help.textContent).toContain('设置 → 模型')
    expect(button.getAttribute('aria-describedby')).toBe(help.id)
    expect(p.querySelector('[data-sfl="setup-fallback"]')).toBeNull()
    expect(d.sent.filter(x=>x.kind!=='read'&&x.kind!=='refresh')).toEqual([])
  })

  it('收起面板后停止未完成的跳转，快速连点只打开一次菜单',async()=>{
    const {d,p}=await open(failure())
    const launcher=document.createElement('button')
    launcher.setAttribute('aria-label','账号菜单')
    showBox(launcher)
    const visit=vi.fn()
    launcher.addEventListener('click',visit)
    document.body.append(launcher)
    const button=p.querySelector<HTMLButtonElement>('[data-sfl="credential-settings"]')!
    await act(async()=>{button.click();button.click()})
    expect(visit).toHaveBeenCalledTimes(1)
    expect(button.getAttribute('aria-busy')).toBe('true')
    await click(p.querySelector<HTMLButtonElement>('[data-sfl="close"]')!)
    expect(d.panel()).toBeNull()
    const settings=document.createElement('button')
    showBox(settings)
    settings.textContent='设置'
    settings.setAttribute('role','menuitem')
    settings.addEventListener('click',visit)
    document.body.append(settings)
    await act(async()=>{await new Promise(r=>setTimeout(r,110))})
    expect(visit).toHaveBeenCalledTimes(1)
  })

  it('只有一个失效号且主提示已经能去设置时不重复入口',async()=>{
    const plan=defaultPlan()
    const v=makeView({pick:'go',endpointPlan:plan,
      endpoints:statusesOf(plan,{'go-1':{state:'cooldown',checkState:'fail',reason:BAD_KEY}}),
      meters:{go:{eligible:false,checkedAt:T0,reason:BAD_KEY},ollama:ol(18.1,25)}})
    const {p}=await open(v)
    expect(p.querySelector('[data-sfl="issue-settings"]')).not.toBeNull()
    expect(p.querySelector('[data-sfl="credential-settings"]')).toBeNull()
  })
})
