// @vitest-environment jsdom
/** 0.3.8 DeepSeek 席补题：换成 B 又反悔换回 A，再点开。从前是「撤销」草稿；现在换一次存一次，换回去也是存。
 * 换来换去的时候一直关着、不扣钱；点开的是最后选的 A，B 一次都不扣。 */
import {afterEach,expect,it} from 'vitest'
import {A,B,closeAll,onManage} from '../rig.tsx'

afterEach(closeAll)

it('换成 B 又换回 A，再点开：只扣 A',async()=>{
  const x=await onManage()
  for(const to of [B,A]){
    const value=[...x.picker().options].some(o=>o.value===to)?to:''
    await x.choose(value)
    expect((await x.stored()).providerRef??A).toBe(to)
    expect(x.sw().getAttribute('aria-checked')).toBe('false')
    expect(x.on()).toBe(false)
    expect((await x.send()).to).toEqual([])
  }
  await x.press(x.sw())
  expect(await x.stored()).toMatchObject({enabled:true,paidApproved:true})
  const {error,to}=await x.send()
  expect(error).toBeUndefined()
  expect(to).toEqual([A])
})
