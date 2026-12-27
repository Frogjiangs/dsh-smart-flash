import {expect} from 'vitest'
import {visibleText} from './fixture.tsx'

/** 首页每个账号只显示一份并发数（非「在跑/已满」时带「在跑」，不再裸写「可用 0/2」），读屏只报实际在跑的请求。 */
export function expectAccountActivity(row:Element,inFlight:number,limit:number,prefix='') {
  const word=row.querySelector('[data-sfl="account-word"]')?.textContent??''
  const busyWord=/^(?:在跑|已满)/.test(word)
  const reading=`${inFlight}/${limit}`
  const expectedCap=busyWord?reading:`在跑 ${reading}`
  const caps=row.querySelectorAll('[data-sfl="account-cap"]')
  expect(caps).toHaveLength(1)
  expect(caps[0]!.textContent).toBe(expectedCap)
  expect(caps[0]!.closest('[hidden],.sfl-sr')).toBeNull()
  expect(caps[0]!.hasAttribute('title')).toBe(false)
  const text=visibleText(row)
  expect(text.replace(/\s+/g,'')).toContain((prefix||(busyWord?'':'在跑'))+reading)
  expect(text).not.toMatch(/在跑 \d+ 条/)
  const speech=row.querySelector('.sfl-sr')!.textContent??''
  expect(speech.match(/在跑 \d+ 条请求/g)??[]).toEqual(inFlight?[`在跑 ${inFlight} 条请求`]:[])
}
