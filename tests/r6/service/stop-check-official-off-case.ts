import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect } from 'vitest'
import { settle } from '../clock.ts'
import { followup } from './host-fixture.ts'
import { HOUR, LONG, MIN, open } from './stop-check-rig.ts'

/** 官方正在答的时候关掉官方，但写盘被锁。真的等锁要二三十秒，两种走法各占一份题，好并行。 */
export async function officialOff(how: '还是存不上就再点，存上后重开' | '不重试，直接重开') {
  const h = await open()
  await h.only({})
  h.up.answer = () => 'hold'
  const busy = followup(await h.agent('main'), LONG)
  await settle(() => h.posts.length < 1)
  expect(h.paid()).toEqual(['official'])
  const lock = new DatabaseSync(join(h.home, 'state', 'smart-flash-subscriptions', 'endpoints.sqlite'))
  lock.exec('BEGIN IMMEDIATE')
  const official = (v: Awaited<ReturnType<typeof h.rpc>>) => v.endpoints.find(e => e.route === 'deepseek-api')?.enabled
  const off = await h.rpc({ kind: 'setOfficial', on: false })
  expect([official(off), off.message]).toEqual([false, expect.stringContaining('没存上')])
  console.log('[关官方没存上]', off.message)
  // 已经发出的那一笔照常收尾，不重发。
  for (const go of h.late) go()
  h.up.answer = () => 'ok'
  await settle(); await busy
  const trySend = async (id: string) => {
    const a = await h.agent(id), run = followup(a, '关掉以后再说一句')
    const x = h.aux('session-title')
    await h.pass(5 * MIN)
    a.cancel({ kind: 'user' }, { keepInbox: true }); await run
    x.stop.abort(Error('用户停止')); await settle(); await x.run
  }
  await trySend('later-1')
  if (how !== '不重试，直接重开') {
    expect(official(await h.rpc({ kind: 'setOfficial', on: false }))).toBe(false)
    await trySend('later-2')
    lock.exec('ROLLBACK')
    const saved = await h.rpc({ kind: 'setOfficial', on: false })
    expect([official(saved), saved.message ?? '']).toEqual([false, expect.not.stringContaining('没存上')])
  }
  // 重开时官方必须还是关的，不能照 ready() 等它就绪。
  await h.restart(() => { if (lock.isTransaction) lock.exec('ROLLBACK'); lock.close() })
  expect(official(await h.rpc())).toBe(false)
  await trySend('later-3')
  await h.pass(HOUR)
  expect(h.posts.map(p => p.who)).toEqual(['official'])
  await h.rpc({ kind: 'setOfficial', on: true })
  await h.payable()
}
