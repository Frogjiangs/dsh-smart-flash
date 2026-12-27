// @vitest-environment jsdom
/** 0.3.0 cap lift · the panel: no cap of its own on accounts, keys or numbers (it used to stop at 24 accounts, 64 keys,
 * 64 per account and a total of 12, and took at most two digits in a key's box). Only the technical bound (10000) is
 * refused, with words that name no small number. Red before the lift, green after. */
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import {LIMIT_GUARD,validateEndpoints,type EndpointConfig,type EndpointPlan,type PoolGroup} from '../../../src/endpoints.ts'
import {wholeOf} from '../../../subscription/client-providers.ts'
import {changePlan} from '../../../subscription/plan-change.ts'
import {ConcurrencyControl} from '../../../subscription/client-channels.tsx'
import type {LimitMode} from '../../../subscription/client-live.tsx'
import {makeView} from './fixture.tsx'
import {served} from './served.ts'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true

let host:HTMLDivElement
let root:Root
beforeEach(()=>{
  host=document.createElement('div')
  document.body.append(host)
  root=createRoot(host)
})
afterEach(()=>{
  act(()=>root.unmount())
  host.remove()
  document.body.replaceChildren()
})
function setVal(el:HTMLInputElement,value:string):void {
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!
  act(()=>{setter.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))})
}
const press=(el:HTMLElement)=>act(()=>{el.click()})

/** `accounts` Go accounts, the first 20 with 3 keys and the rest with 2, each key at `limit`; Ollama and the legacy row. */
function stacked(accounts:number,limit=2):EndpointPlan {
  const groups:PoolGroup[]=[],endpoints:EndpointConfig[]=[]
  for(let a=1;a<=accounts;a++){
    groups.push({id:`go-a${a}`,route:'go',label:`Go ${a}`,limit})
    for(let k=1;k<=(a<=20?3:2);k++)endpoints.push({id:`go-a${a}-k${k}`,label:`Go ${a}-${k}`,route:'go',group:`go-a${a}`,limit,enabled:true,providerRef:`opencode-go-a${a}-k${k}`})
  }
  groups.push({id:'ollama-main',route:'ollama',label:'Ollama',limit:3},{id:'official-main',route:'official',label:'legacy',limit:1})
  endpoints.push({id:'ollama-1',label:'Ollama',route:'ollama',group:'ollama-main',limit:3,enabled:true,providerRef:'ollama-cloud'},
    {id:'official-1',label:'legacy',route:'official',group:'official-main',limit:1,enabled:false})
  return {revision:1,groups,endpoints}
}

describe('管理线路和账号 · 30 accounts / 80 keys and numbers past 64 go through the editor',()=>{
  it('the editor\'s bounds are the Host\'s technical bound',()=>{
    expect([0,1,100,LIMIT_GUARD,LIMIT_GUARD+1].map(n=>wholeOf(String(n)))).toEqual([NaN,1,100,LIMIT_GUARD,NaN])
  })

  it('30 accounts / 80 keys at 100 each, one cell changed: the Host takes it, all there',()=>{
    const plan=stacked(30,100)
    const back=validateEndpoints(changePlan(plan,{group:'go-a30',set:{label:'改个名字'}}))
    expect(back.groups.filter(g=>g.route==='go')).toHaveLength(30)
    expect(back.endpoints.filter(e=>e.route==='go')).toHaveLength(80)
    expect(new Set(back.endpoints.filter(e=>e.route==='go').map(e=>e.limit))).toEqual(new Set([100]))
    expect(back.groups.find(g=>g.id==='go-a1')?.limit).toBe(100)
  })
})

describe('并发上限 · 固定 N 路 and 总并行路数上限 take any positive number',()=>{
  const view=served(makeView({endpointPlan:stacked(5),meters:{}}))
  function mount(){
    const modes:[string,LimitMode,number|undefined][]=[],totals:(number|null)[]=[]
    act(()=>{
      root.render(<ConcurrencyControl view={view}
        groups={[{id:'go-a1',route:'go',label:'Go 1',limit:2,limitSource:'default',limitMode:'auto',inFlight:0}]}
        channels={view.channels} busy={false}
        onSetLimitMode={(gid,mode,lim)=>{modes.push([gid,mode,lim])}} onSetTotalLimit={n=>{totals.push(n)}}/>)
    })
    return {modes,totals}
  }

  it('固定 100 is sent as 100 (64 used to be the most); 0 and past the bound are refused in words with no small number',()=>{
    const {modes}=mount()
    const det=host.querySelector<HTMLDetailsElement>('[data-sfl-group-limit="go-a1"]')!
    det.open=true
    const input=det.querySelector<HTMLInputElement>('[data-sfl="fixed-limit-input"]')!
    expect(input.maxLength).toBeGreaterThanOrEqual(5)
    for(const bad of ['0','10001','1.5']){
      setVal(input,bad)
      press(det.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
      const err=det.querySelector('[data-sfl="fixed-limit-error"]')
      expect(err?.textContent,bad).toBe('请填写正整数。')
      expect(err?.textContent,bad).not.toMatch(/64|12/)
    }
    expect(modes).toEqual([])
    setVal(input,'100')
    press(det.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    setVal(input,'１２８')
    press(det.querySelector<HTMLButtonElement>('[data-sfl="mode-fixed"]')!)
    expect(modes).toEqual([['go-a1','fixed',100],['go-a1','fixed',128]])
  })

  it('总并行路数上限 50 is sent as 50 (12 used to be the most); 0 and past the bound are refused',()=>{
    const {totals}=mount()
    const box=host.querySelector<HTMLElement>('[data-sfl="total-limit-control"]')!
    const input=box.querySelector<HTMLInputElement>('[data-sfl="total-limit-input"]')!
    expect(input.maxLength).toBeGreaterThanOrEqual(5)
    for(const bad of ['0','10001']){
      setVal(input,bad)
      press(box.querySelector<HTMLButtonElement>('[data-sfl="total-limit-apply"]')!)
      expect(box.querySelector('[data-sfl="total-limit-error"]')?.textContent,bad).toBe('请填写正整数，或点「自动」。')
    }
    expect(totals).toEqual([])
    setVal(input,'50')
    press(box.querySelector<HTMLButtonElement>('[data-sfl="total-limit-apply"]')!)
    expect(totals).toEqual([50])
  })
})
