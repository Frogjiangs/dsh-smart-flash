// @vitest-environment jsdom
/** 0.4.32 · 同一个账号的本月余量，在主面板、管理页账号行、「平时怎么分」三处是同一个数、同一种写法；
 * 失效和余额不足的号三处都不留旧数，读数过期的号三处都留灰色旧数。默认分法的说明对得上面板给的理由。 */
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {LiveMeter,ShareMode} from '../../../subscription/contracts.ts'
import type {LiveViewExt} from '../../../subscription/client-live.tsx'
import {T0,acct,cleanups,click,iso,makeView,mountDock,ollamaLeft,plan3,setViewport,statusesOf,visibleText} from './fixture.tsx'

/** 只有「本月」一个周期：管理页账号行写的是最紧的周期，这样它写的就是本月。 */
const month=(percent:number|undefined,over:Partial<LiveMeter>={}):LiveMeter=>({
  eligible:(percent??0)<100,checkedAt:T0-5_000,
  windows:[{key:'monthly',...percent===undefined?{}:{percent},resetsAt:iso(T0+10*86_400_000),status:'ok'}],...over,
})
const OLD:Partial<LiveMeter>={eligible:false,stale:true,checkedAt:T0-180_000,reason:'额度读数已过期，派工前会重新查询'}

function view(go:LiveMeter|undefined,ollama:LiveMeter|undefined,mode:ShareMode='balance',status:Parameters<typeof statusesOf>[1]={}):LiveViewExt {
  const p=plan3()
  const one=(route:'go'|'ollama',group:string,label:string,meter:LiveMeter|undefined)=>{
    const {meter:_,...rest}=acct(route,group,label,month(0))
    return {...rest,...meter?{meter}:{}}
  }
  return makeView({endpointPlan:p,endpoints:statusesOf(p,status),
    accounts:[one('go','go-a','主号',go),one('go','go-b','备用',month(10)),one('go','go-c','三号',month(20)),
      one('ollama','ol-1','Ollama 1',ollama),one('ollama','ol-2','Ollama 2',ollamaLeft(10,20))],
    sharePolicy:{mode,weights:{},order:[],counts:{}}})
}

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

/** 一个账号在三处的原文，以及分法区那个元素。 */
async function threePlaces(v:LiveViewExt,group:string) {
  const d=await mountDock(container,v)
  await click(d.trigger())
  const row=d.panel()!.querySelector<HTMLElement>(`[data-sfl-account="${group}"]`)!
  const panel=group.startsWith('go')?row.querySelector('[data-sfl-window="monthly"]')?.textContent??''
    :row.querySelector('.sfl-sr')!.textContent!
  const panelKind=row.getAttribute('data-kind')
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  const p=d.panel()!
  const manage=p.querySelector<HTMLElement>(`[data-sfl-group-edit="${group}"] [data-sfl="account-remain"]`)!
  const shareEl=p.querySelector<HTMLElement>(['account','ratio-row','order-row'].map(x=>`[data-sfl-share-${x}="${group}"] [data-sfl="share-used"]`).join(','))!
  const out={panel,panelKind,manage:manage.textContent!,manageTone:manage.getAttribute('data-tone'),share:shareEl.textContent!,shareEl,section:visibleText(p.querySelector('[data-sfl="share-policy"]')!)}
  d.unmount()
  return out
}
const percent=(s:string):string|undefined=>/<?\d+(?:\.\d+)?%/.exec(s)?.[0]

describe('本月余量三处同一个数',()=>{
  for(const [used,left] of [[40,'60%'],[39.4,'60%'],[12.5,'87%'],[0,'100%'],[0.4,'99%'],[99.6,'<1%'],[100,'0%']] as const){
    it(`已用 ${used}% → 三处都是 ${left}`,async()=>{
      for(const mode of ['balance','ratio','order'] as const){
        const go=await threePlaces(view(month(used),ollamaLeft(100-used,100),mode),'go-a')
        expect([percent(go.panel),percent(go.manage),percent(go.share)],mode).toEqual([left,left,left])
        expect(go.manage).toBe('本月余 '+left)
        expect(go.share).toBe('本月余 '+left)
        const ol=await threePlaces(view(month(used),ollamaLeft(100-used,100),mode),'ol-1')
        expect([percent(ol.panel),percent(ol.manage),percent(ol.share)],mode).toEqual([left,left,left])
        expect(ol.share).toBe('本月余 '+left)
        expect(go.section).not.toContain('已用')
      }
    })
  }

  it('缺数据：没有读数、周期没给百分比、只有金额没有总额时，三处都不写百分比',async()=>{
    for(const [group,v] of [
      ['go-a',view(undefined,undefined)],['ol-1',view(undefined,undefined)],['go-a',view(month(undefined),undefined)],
      ['ol-1',view(undefined,{eligible:true,checkedAt:T0-5_000,includedUsd:18.5})],
    ] as const){
      const s=await threePlaces(v,group)
      expect([percent(s.panel),percent(s.manage),percent(s.share)]).toEqual([undefined,undefined,undefined])
      expect(s.share).toBe('没有本月余量')
    }
  })
})

describe('读数不能当真时，分法区跟另外两处一致',()=>{
  it('密钥失效、余额不足：三处都不留旧数，分法区写原因',async()=>{
    for(const mode of ['balance','ratio','order'] as const){
      const bad=await threePlaces(view(month(40,OLD),undefined,mode,{'go-a1':{state:'cooldown',checkState:'fail',reason:'Key 无效（401）'}}),'go-a')
      expect([percent(bad.panel),percent(bad.manage),percent(bad.share)]).toEqual([undefined,undefined,undefined])
      expect(bad.share).toBe('密钥无效')
      const owed=await threePlaces(view(undefined,{...ollamaLeft(12,20),eligible:false,reason:'PAYMENT_REQUIRED'},mode),'ol-1')
      expect([percent(owed.panel),percent(owed.manage),percent(owed.share)]).toEqual([undefined,undefined,undefined])
      expect(owed.share).toBe('余额不足')
    }
  })

  it('读数过期：三处都留同一个旧数并变灰，分法区写明待刷新',async()=>{
    for(const mode of ['balance','ratio','order'] as const){
      const s=await threePlaces(view(month(39.4,OLD),undefined,mode),'go-a')
      expect([percent(s.panel),percent(s.manage),percent(s.share)]).toEqual(['60%','60%','60%'])
      expect([s.panelKind,s.manageTone,s.shareEl.classList.contains('sfl-mute')]).toEqual(['stale','mute',true])
      expect(s.share).toBe('本月余 60% · 待更新')
    }
  })
})

it('默认分法说明余额、重置、轮换、快慢和避峰，不指定优先厂商',async()=>{
  const d=await mountDock(container,view(month(40),ollamaLeft(10,20)))
  await click(d.trigger())
  await click(d.panel()!.querySelector<HTMLButtonElement>('[data-sfl="endpoints"]')!)
  const desc=d.panel()!.querySelector('[data-sfl-share-mode="balance"] [data-sfl="share-mode-desc"]')!.textContent!
  expect(desc).toBe('优先剩余多、快重置的账号，差不多的轮着用。新对话先用答得快的，新任务避开峰时双倍扣费。')
})
