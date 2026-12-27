import { expect, it } from 'vitest'
import { settle } from '../clock.ts'
import { HOUR, open, type Answer } from './stop-check-rig.ts'

const FAIL: readonly (readonly [string, Answer])[] = [['429', 429], ['500', 500], ['402', 402], ['连不上', 'drop'], ['空答复', 'empty'], ['断在半路', 'half']]

it.each(['session-title', 'timeline-report'].flatMap(p => FAIL.map(([name, how]) => [p, name, how] as const)))('%s 碰上%s：只发一次，不换线补发，不付费', async (purpose, _name, how) => {
  const h = await open()
  h.up.answer = () => how
  const x = h.aux(purpose)
  await settle(() => h.posts.length < 1)
  if (how === 'half') x.stop.abort(Error('用户停止'))
  for (let i = 0; !x.done && i < 180; i++) await h.pass(1_000)
  await x.run
  h.up.answer = () => 'ok'
  await h.pass(6 * HOUR)
  expect([h.posts.length, h.paid(), await h.inFlight()]).toEqual([1, [], 0])
  await h.payable()
})

it.each(['compaction', 'auto-review'])('%s 所有订阅都报错：只在订阅里试，停止以后一笔不补，不付费', async purpose => {
  const h = await open()
  h.up.answer = p => p.who === 'go' || p.who === 'ollama' ? 500 : 'ok'
  const x = h.aux(purpose)
  await settle(() => h.posts.length < 1)
  await h.pass(20_000)
  const tried = h.posts.length
  expect(x.done, '这类要紧的辅助请求还在等订阅').toBe(false)
  x.stop.abort(Error('用户停止'))
  await settle(); await x.run
  h.up.answer = () => 'ok'
  await h.pass(6 * HOUR)
  console.log('[要紧辅助]', purpose, '停止前 20 秒内在订阅里试了', tried, '次', JSON.stringify(h.posts.map(p => p.who)))
  expect([h.posts.length, h.paid(), await h.inFlight()]).toEqual([tried, [], 0])
  await h.payable()
})

it('compaction 所有订阅一直报错、没人按停止：自己在两分钟左右收场，之后不再发，不付费', async () => {
  const h = await open()
  h.up.answer = p => p.who === 'go' || p.who === 'ollama' ? 500 : 'ok'
  const from = Date.now(), x = h.aux('compaction')
  await settle(() => h.posts.length < 1)
  for (let i = 0; !x.done && i < 1_200; i++) await h.pass(1_000)
  const sent = h.posts.length, tookS = Math.round((Date.now() - from) / 1_000)
  console.log('[压缩一直失败]', JSON.stringify({ sent, tookS, atS: h.posts.map(p => Math.round((p.at - from) / 1_000)) }))
  expect([x.done, tookS <= 180]).toEqual([true, true])
  h.up.answer = () => 'ok'
  await h.pass(6 * HOUR)
  expect([h.posts.length, h.paid(), await h.inFlight()]).toEqual([sent, [], 0])
  await h.payable()
})
