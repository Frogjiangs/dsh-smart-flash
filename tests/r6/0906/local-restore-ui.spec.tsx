// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { UpdatePanel } from '../../../subscription/client-updates.tsx'
import { Dock } from '../../../subscription/client.tsx'
import { fakeDirectory, makeView, tick } from '../subscription-ui/fixture.tsx'
import { served } from '../subscription-ui/served.ts'
import { asLiveView } from '../../../subscription/client-live.tsx'
import type { UpdateAction, UpdateView } from '../../../subscription/update-contract.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const recovery = { folder: 'abcde0123456', version: '0.9.5' }
const oldFile = 'state/smart-flash-subscriptions/recovery/abcde0123456/dsh-smart-flash-0.9.5.tgz'
const state: UpdateView = { mode: 'off', notice: 'repair', canRepair: true, recovery }
let el: HTMLDivElement, root: Root
const send = vi.fn<(action: UpdateAction) => Promise<unknown>>()
const refresh = vi.fn()
const repair = () => el.querySelector<HTMLButtonElement>('[data-sfl="repair-update"]')
const show = (data: UpdateView, manage=false) => act(() => {
  root.render(<UpdatePanel state={data} manage={manage} send={send} refresh={refresh}/>)
})
beforeEach(() => {
  send.mockReset().mockResolvedValue({ok:true})
  refresh.mockReset()
  el = document.createElement('div')
  document.body.append(el)
  root = createRoot(el)
})
afterEach(() => {
  act(() => root.unmount())
  el.remove()
  resetLocaleForTests()
})

for (const lang of ['zh','en'] as const) {
  it('offers the exact verified version, only clicks to restore and does not turn updates back on (' + lang + ')', async () => {
    setLocale(lang)
    show(state)
    expect(repair()?.textContent).toContain(recovery.version)
    expect(el.textContent).toContain(oldFile)
    expect(el.textContent).toMatch(lang==='zh'?/即使.*关闭.*更新/:/even (with|if).*updates.*off/i)
    expect(el.textContent).not.toMatch(/卸载|uninstall/i)
    expect(el.querySelector('a,[data-sfl="update-now"]')).toBeNull()
    expect(send).not.toHaveBeenCalled()
    let done!:()=>void
    send.mockImplementationOnce(() => new Promise<void>(r => {done=r}))
    act(() => repair()!.click())
    expect(repair()!.disabled).toBe(true)
    act(() => repair()!.click())
    expect(send.mock.calls).toEqual([[{kind:'repairUpdate',version:recovery.version}]])
    await act(async()=>done())
    expect(refresh).toHaveBeenCalledOnce()
    show({...state,notice:'installing'},true)
    expect(repair()).toBeNull()
    expect(el.textContent).toMatch(lang==='zh'?/正在修复.*0\.9\.5/:/repairing.*0\.9\.5/i)
    expect(el.textContent).not.toMatch(/正在更新|updating\./i)
    expect(el.querySelectorAll('[role="switch"]:not([disabled])')).toHaveLength(0)
  })
  it('shows a completed local repair after the UI reloads with updates disabled ('+lang+')', () => {
    setLocale(lang)
    show({ mode: 'off', notice: 'restored', repairedVersion: recovery.version })
    expect(el.textContent).toMatch(lang==='zh'?/安装记录已修复.*0\.9\.5/:/record repaired.*0\.9\.5/i)
    expect(el.textContent).not.toMatch(/更新失败|update failed/i)
    expect(el.querySelector('a,button')).toBeNull()
    expect(send).not.toHaveBeenCalled()
    show(state)
    expect(el.textContent).toMatch(lang==='zh'?/面板.*重新打开/:/reopen.*panel/i)
    show({...state,repairProblem:'busy'})
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(lang==='zh'?/上次|刚才/:/was busy|last attempt/i)
  })
  it('distinguishes a dropped repair reply from a later failure to save settings ('+lang+')', async () => {
    setLocale(lang)
    const done = { mode: 'off', notice: 'restored', repairedVersion: recovery.version } as const
    show(state, true)
    send.mockRejectedValueOnce(Error('lost reply'))
    await act(async () => { repair()!.click() })
    expect(el.querySelector('[role="alert"]')).not.toBeNull()
    show(done, true)
    expect(el.querySelector('[role="alert"]')).toBeNull()
    send.mockRejectedValueOnce(Error('save failed'))
    await act(async () => { el.querySelector<HTMLButtonElement>('[data-sfl="update-check"] [role="switch"]')!.click() })
    expect(send).toHaveBeenLastCalledWith({kind:'updateMode',mode:'notify'})
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(lang==='zh'?/失败/:/could not save/i)
  })
  it('signals the repair only on the owner control and clears it once read without sending a command ('+lang+')', async () => {
    setLocale(lang)
    const directory=fakeDirectory(true)
    const mount = async (id: string, updates: UpdateView, owner=true) => {
      const channel=async()=>asLiveView(served(makeView({updates})))
      await act(async () => {
        root.render(<Dock id={id} directory={directory} channel={channel} readOnly={false} {...owner?{update:send}:{}}/>)
        await tick()
      })
      return el.querySelector<HTMLButtonElement>('[data-sfl="trigger"]')!
    }
    const bad=await mount('warning',state)
    expect(bad.getAttribute('aria-label')).toMatch(lang==='zh'?/待修复/:/repair needed/i)
    expect(bad.querySelector('[data-sfl="repair-signal"]')).not.toBeNull()
    const off=await mount('fixed',{mode:'off',notice:'restored',repairedVersion:recovery.version})
    expect(off.title).toMatch(lang==='zh'?/已修复/:/repaired/i)
    await act(async () => { off.click(); await tick() })
    expect(document.querySelector('[data-sfl="updates"]')?.textContent).toContain(recovery.version)
    await act(async () => { off.click(); await tick() })
    expect(off.querySelector('[data-sfl="repair-signal"]')).toBeNull()
    expect((await mount('guest',state,false)).querySelector('[data-sfl="repair-signal"]')).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
  it('explains all refusals and keeps an offline route when a verified click cannot be offered ('+lang+')', () => {
    setLocale(lang)
    for (const [repairProblem, words] of [
      ['busy',/再次点击|click again/i],['occupied',/终端|terminal/i],
      ['backup',/无法核对|could not verify/i],['failed',/未能修复|could not repair/i],
    ] as const) {
      show({...state,repairProblem,canRepair:repairProblem!=='backup'},true)
      expect(el.querySelector('[data-sfl="repair-problem"]')?.textContent).toMatch(words)
      expect(Boolean(repair())).toBe(repairProblem!=='backup')
      if(lang==='en')expect(el.textContent).not.toMatch(/[\u3400-\u9fff]/)
    }
    for(const recovery of [state.recovery,undefined]){
      show({...state,canRepair:false,recovery})
      expect(repair()).toBeNull()
      expect(el.textContent).toMatch(/卸载|uninstall/i)
      expect(el.textContent?.includes(oldFile)).toBe(!!recovery)
    }
    show({...state,recovery:undefined})
    expect(repair()).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
}

it('states that the local status needs rechecking after a stale command, without resubmitting',async()=>{
  setLocale('en')
  send.mockRejectedValueOnce(Error('INVALID_UPDATE_COMMAND'))
  show(state)
  await act(async()=>repair()!.click())
  expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/reopen|check again/i)
  expect(send).toHaveBeenCalledOnce()
  expect(el.textContent).not.toContain('INVALID_UPDATE_COMMAND')
})
