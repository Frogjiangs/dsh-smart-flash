// @vitest-environment jsdom
/** 0.3.8 Claude 席黑盒：管理页把官方余额的提供商从 A 换成 B，马上返回面板，点全局控制里的「官方余额」开关。
 * 从前换了还要点「保存」，没保存就开会扣到 A 头上，所以那时拦着不让开。现在换了就存：开的就是 B，A 一次都不扣。 */
import {afterEach,expect,it} from 'vitest'
import {A,B,closeAll,get,onManage} from '../rig.tsx'

afterEach(closeAll)

it('管理页 A 换成 B，返回面板点全局官方开关：开的是 B，只扣 B',async()=>{
  const x=await onManage()
  await x.choose(B)
  expect(await x.stored()).toMatchObject({enabled:false,paidApproved:false,providerRef:B})
  expect(x.on()).toBe(false)
  expect((await x.send()).to).toEqual([])
  await x.press(get('[data-sfl="back"]'))
  await x.press(get('[data-sfl="panel-foot"] [data-sfl="official-row"] button[role="switch"]'))
  expect(document.querySelector('[data-sfl="official-error"]')).toBeNull()
  expect(await x.stored()).toMatchObject({enabled:true,paidApproved:true,providerRef:B})
  expect(x.on()).toBe(true)
  const {error,to}=await x.send()
  expect(error).toBeUndefined()
  expect(to).toEqual([B])
  expect(to).not.toContain(A)
})
