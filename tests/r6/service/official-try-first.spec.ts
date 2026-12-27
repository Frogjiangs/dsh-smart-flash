/** 官方开着、订阅全用不了时，面板说的“下一条怎么走”，对照他再发一句真的先去了哪。
 * 真实插件入口、本地假上游、模拟时钟；面板那句由面板自己的 activePickIssue 读同一份回应得出。 */
import { afterEach, expect, it } from 'vitest'
import { activePickIssue, asLiveView, capacityOf, diagnoseRouteMeter, routesOf } from '../../../subscription/client-live.tsx'
import { world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })

const TRY = '下一条可能用官方余额扣费', PAY = '下一条会用官方余额，会扣费'
async function said(w: World) {
  const v = asLiveView(JSON.parse(JSON.stringify(await w.panel('me'))))!, now = Date.now()
  return activePickIssue(v, Object.fromEntries(routesOf(v).map(r => [r, diagnoseRouteMeter(v, r, now)])), capacityOf(v), now)
}
/** me 在每条订阅上都被这样拒绝过一遍，那一句最后由官方答完。 */
async function refused(...how: [status: number, quota?: boolean][]) {
  w = await world({ lines: how.length > 1 ? { go: 1, ol: 1, pay: 1 } : { go: 1, pay: 1 } })
  await w.settle('me', 'go')
  await w.say('me')
  for (const [status, quota] of how) await w.last('me').refuse(status, quota ? { quota } : {})
  expect(w.last('me').line).toBe('pay')
  await w.last('me').ok()
  w.zero()
  return w
}

it.each([
  ['密钥无效', [[401]], TRY], ['没权限', [[403]], TRY], ['找不到模型', [[404]], TRY], ['两个都停住', [[401], [403]], TRY],
  ['额度用完', [[429, true]], PAY], ['欠费', [[402]], PAY], ['一个密钥无效，一个额度用完', [[401], [429, true]], PAY],
] as [string, [number, boolean?][], string][])('%s', async (_name, how, summary) => {
  const w = await refused(...how), issue = await said(w)
  expect(issue).toMatchObject({ kind: 'payg-fallback', summary })
  expect(issue!.next.startsWith('订阅有空位会先试一次；没空位，或者还是不行，才扣费。')).toBe(summary === TRY)
  await w.say('me')
  expect(w.last('me').paid, '说有空位先试订阅就真的先试，说会扣费就真的直接扣').toBe(summary === PAY)
  await w.last('me').ok()
  if (summary === TRY) expect(await said(w), '试成了，这句就收起来').toBeUndefined()
})

it('账号关掉了：没有订阅可试，照旧说会扣费', async () => {
  w = await world({ lines: { go: 1, pay: 1 } })
  await w.settle('me', 'go')
  await w.edit(rows => { rows.get('go')!.enabled = false })
  w.zero()
  expect(await said(w)).toMatchObject({ summary: PAY, next: expect.stringMatching(/^没有开着的订阅账号。/) })
  await w.say('me')
  expect(w.last('me').paid).toBe(true)
})

it('刚填的密钥就是错的，只有读用量时碰过壁：发出去也是先到订阅', async () => {
  w = await world({ lines: { go: 1, pay: 1 } })
  w.talk('me')
  w.readings.go.status = 401
  await w.rpc({ kind: 'refresh' }, 'me')
  expect(await said(w)).toMatchObject({ summary: TRY })
  await w.say('me')
  expect(w.log()).toEqual([expect.stringMatching(/^me→go@/)])
})
