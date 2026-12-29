/** 两只共用的钟：给假时钟的题用的走法，给真时钟的题用的秒表（stopwatch.ts）。
 *
 * 假时钟只有这一种走法：走到下一个定时器，停下来等真的读写文件做完，再走下一个。
 * 不等的话，电脑一忙，等文件的几十毫秒会被当成过了几分钟：恢复时间写晚，看门狗先响。
 * vitest.config.ts 给每份题先载入它，`vi.advanceTimersByTimeAsync` 就按这个走；台子自己推时钟的用 `until`。 */
import { afterEach, vi } from 'vitest'
import { beats, stopwatch } from './stopwatch.ts'

type Fake = { setTimeout(run: () => void, ms: number): unknown; clearTimeout(timer: unknown): void; next(): unknown }
// 在题目换上假时钟之前就拿住真的。
const immediate = globalThis.setImmediate, real = process.hrtime.bigint.bind(process.hrtime)
const still = globalThis.clearInterval, later = globalThis.setTimeout
const byTime = vi.advanceTimersByTimeAsync.bind(vi)
/** 装着的假时钟；题目可能只换了其中几样。 */
const fake = () => [setTimeout, setInterval, Date].map(f => (f as unknown as { clock?: Fake }).clock).find(c => c !== undefined)
/** 正在读写的文件。Node 把读写叫 FSReq…，关文件叫 CloseReq。 */
const onDisk = () => process.getActiveResourcesInfo().some(r => r.startsWith('FSReq') || r === 'CloseReq')

/** 假时钟不动，等真的读写做完、排着的回调跑完。`busy`：台子自己知道还在路上的事（比如本机请求），有它就多等两轮。 */
export async function settle(busy?: () => boolean): Promise<void> {
  const from = real(), enough = busy ? 3 : 1
  for (let quiet = 0; quiet < enough;) {
    await new Promise<void>(resolve => { immediate(resolve) })
    quiet = onDisk() || busy?.() ? 0 : quiet + 1
    if (quiet === 0 && real() - from > 20_000_000_000n) throw Error(`真的过了 20 秒还没做完：${process.getActiveResourcesInfo().join(' ')}`)
  }
}

/** 一个定时器一个定时器地走，直到 `done`，最多走 `max` 毫秒；`each` 每走一个叫一次。回答做到没有。 */
export async function until(done: () => boolean, max: number, o: { busy?: () => boolean; each?: () => void } = {}): Promise<boolean> {
  const clock = fake()
  if (!clock) throw Error('要先 vi.useFakeTimers')
  let over = false
  const end = clock.setTimeout(() => { over = true }, max)
  await settle(o.busy)
  // 看路标和触发在同一拍里：台子的回调里可能还有人在推同一个时钟，隔一拍就会替他多走一个。
  while (!done() && !over) { clock.next(); await settle(o.busy); o.each?.() }
  clock.clearTimeout(end)
  return done()
}

vi.advanceTimersByTimeAsync = async ms => {
  if (fake()) {
    if (ms > 0) await until(() => false, ms)
    // 正好在这一刻到点、排在路标后面的；ms === 0 时无需再设路标定时器，直接执行当前时刻到期回调。
    await byTime(0)
  } else {
    await byTime(ms)
  }
  await settle()
  return vi
}

afterEach(() => { for (const b of beats) still(b); beats.clear() })
export { stopwatch }

/** 等一件事发生。没写限时的最多等 20 秒，写了的照写的算；算的都是产品自己花的时间，电脑忙得轮不到我们的那一段不算。
 * vitest 自己的 `vi.waitFor` 只等墙上的 1 秒，发版的机器一卡就红。装着假时钟时还用它自己的走法，只是等得久一点。 */
const byWall = vi.waitFor
vi.waitFor = async (check, options) => {
  const { timeout = 20_000, interval = 50 } = typeof options === 'number' ? { timeout: options } : options ?? {}
  if (vi.isFakeTimers()) return byWall(check, { timeout, interval })
  const took = stopwatch()
  for (;;) {
    try {
      const value = await check()
      if (took() > timeout) throw new Error('Timed out in waitFor.')
      return value
    } catch (error) { if (took() > timeout) throw error }
    await new Promise<void>(resolve => { later(resolve, interval) })
  }
}

/** 等到 `done`，最多等产品自己的 `ms` 毫秒；回答它花了多少。没等到时比 `ms` 大。 */
export async function within(ms: number, done: () => boolean): Promise<number> {
  const took = stopwatch()
  while (!done() && took() <= ms) await new Promise<void>(resolve => { later(resolve, 5) })
  return took()
}
