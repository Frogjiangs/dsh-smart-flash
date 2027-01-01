// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {connectHostUi,accountInjections} from '../../../../subscription/client/host-bridges.ts'
import {getLocale,resetLocaleForTests,setLocale,type UiLocale} from '../../../../subscription/client-i18n.ts'
import {openDshModelSettings} from '../../../../subscription/client-open-settings.ts'
import {PendingDock} from '../../../../subscription/client-pending.tsx'
import {SettingsInfo} from '../../../../subscription/client-settings.tsx'
import {fakeDirectory} from '../../subscription-ui/fixture.tsx'

;(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true
let el:HTMLDivElement,root:Root
let cleanup:(()=>void)|undefined
beforeEach(()=>{
  el=document.createElement('div')
  document.body.append(el)
  root=createRoot(el)
})
afterEach(()=>{
  act(()=>root.unmount())
  cleanup?.()
  cleanup=undefined
  document.body.replaceChildren()
  resetLocaleForTests()
  vi.useRealTimers()
})

it('follows live host locale until manually pinned and unsubscribes on teardown',async()=>{
  let current:UiLocale='en',notify:((lang:UiLocale)=>void)|undefined
  const change=(lang:UiLocale)=>act(()=>{current=lang;notify?.(lang)})
  const dispose=vi.fn(),unsubscribe=vi.fn(()=>{notify=undefined})
  const createHostLocaleBridge=vi.fn(()=>({
    getLocale:()=>current,
    subscribe:(cb:(lang:UiLocale)=>void)=>{notify=cb;return unsubscribe},dispose,
  }))
  await act(async()=>{
    cleanup=connectHostUi({} as never,document,Promise.resolve({createHostLocaleBridge}),Promise.resolve(undefined))
    root.render(<SettingsInfo/>)
  })
  expect(el.textContent).toContain('Subscription Routes')
  change('zh')
  expect(el.textContent).toContain('订阅线路')
  act(()=>el.querySelector<HTMLButtonElement>('[data-sfl="locale-en"]')!.click())
  change('en');change('zh')
  expect(getLocale()).toBe('en')
  expect(localStorage.getItem('smart-flash.locale')).toBe('en')
  act(()=>el.querySelector<HTMLButtonElement>('[data-sfl="locale-auto"]')!.click())
  expect(getLocale()).toBe('zh')
  change('en')
  expect(getLocale()).toBe('en')
  act(()=>cleanup?.())
  cleanup=undefined
  expect(dispose).toHaveBeenCalledOnce()
  expect(unsubscribe).toHaveBeenCalledOnce()
})
it.each(['query','env'])('shows the active %s override after clearing the manual preference',async source=>{
  const url=location.href
  if(source==='query')history.replaceState(null,'','?sfl_lang=en')
  else vi.stubEnv('SMART_FLASH_LOCALE','en')
  try{
    const createHostLocaleBridge=()=>({getLocale:()=>'zh' as const,subscribe:()=>()=>{},dispose(){}})
    await act(async()=>{
      cleanup=connectHostUi({} as never,document,Promise.resolve({createHostLocaleBridge}),Promise.resolve(undefined))
      root.render(<SettingsInfo/>)
    })
    act(()=>setLocale('zh'))
    act(()=>el.querySelector<HTMLButtonElement>('[data-sfl="locale-auto"]')!.click())
    expect(getLocale()).toBe('en')
    expect(el.querySelector('[data-sfl="locale-auto"]')?.getAttribute('aria-pressed')).toBe('false')
    expect(el.querySelector('[data-sfl="locale-en"]')?.getAttribute('aria-pressed')).toBe('true')
  }finally{history.replaceState(null,'',url);vi.unstubAllEnvs()}
})
it('does not install delayed modules after the host effect ends',async()=>{
  const createHostLocaleBridge=vi.fn()
  const stop=connectHostUi({} as never,document,Promise.resolve({createHostLocaleBridge}),Promise.resolve(undefined))
  stop()
  await Promise.resolve()
  expect(createHostLocaleBridge).not.toHaveBeenCalled()
})
it('prefers native navigation and preserves the 0.3 DOM and abort paths',async()=>{
  const dialog=document.body.appendChild(document.createElement('div'))
  dialog.setAttribute('role','dialog')
  const page=document.createElement('button')
  page.textContent='Models'
  page.getBoundingClientRect=()=>({width:120,height:26} as DOMRect)
  const click=vi.fn()
  page.onclick=click
  dialog.append(page)
  const open=vi.fn(async(_target:{section:string})=>true)
  const createSettingsNavOpener=()=>async({section,fallback}:{section:string;fallback:()=>Promise<boolean>})=>
    await open({section})||fallback()
  cleanup=connectHostUi({} as never,document,Promise.resolve(undefined),Promise.resolve({createSettingsNavOpener}))
  await Promise.resolve()
  expect(await openDshModelSettings(document)).toBe(true)
  expect(open).toHaveBeenCalledWith({section:'models'})
  expect(click).not.toHaveBeenCalled()
  open.mockResolvedValueOnce(false)
  expect(await openDshModelSettings(document)).toBe(true)
  expect(click).toHaveBeenCalledOnce()
  cleanup();cleanup=undefined
  expect(await openDshModelSettings(document)).toBe(true)
  expect(await openDshModelSettings(document,{signal:AbortSignal.abort()})).toBe(false)
  expect(click).toHaveBeenCalledTimes(2)
})
it('selects Cordis service keys supported by this installation',()=>{
  expect(accountInjections({get:()=>undefined} as never)).toContain('remote.settings')
  expect(accountInjections({get:()=>({})} as never)).toContain('remote:settings')
})
it.each([true,false])('advertises queue resume only on capable, authorized sessions (%s)',async resumeQueue=>{
  vi.useFakeTimers()
  const access=vi.fn(()=>true)
  const useSession=(read:(s:unknown)=>unknown)=>read({running:false})
  const useProjection=(_name:string,read:(s:unknown)=>unknown)=>read({
    'next-turn':[{role:'user',source:{kind:'user',rpcId:'queued'}}],
  })
  const connection={getSnapshot:()=>'connected',subscribe:()=>()=>{}}
  await act(async()=>root.render(<PendingDock id="session" readOnly={false} directory={fakeDirectory()}
    resumeQueue={resumeQueue} useAccess={access} connection={connection as never}
    useSession={useSession as never} useProjection={useProjection as never}/>))
  await act(async()=>{await vi.advanceTimersByTimeAsync(850)})
  expect(el.textContent).toContain(resumeQueue?'继续发送':'新开一个对话')
  if(resumeQueue)expect(access).toHaveBeenCalledWith('session/resumeQueue')
  else expect(access).not.toHaveBeenCalledWith('session/resumeQueue')
  act(()=>setLocale('en'))
  expect(el.textContent).toContain(resumeQueue?'press Send to resume':'Start a new chat')
})
