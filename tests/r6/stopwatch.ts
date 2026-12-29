/** 真的秒表，只量产品自己花的时间：电脑忙得轮不到我们的那一段不算。vitest 和 node:test 两边的题都能用，所以这里不 import vitest。 */
// 在题目换上假时钟之前就拿住真的。
const every = globalThis.setInterval, wall = performance.now.bind(performance)
/** 还在走的表。clock.ts 在每题之后停掉它们。 */
export const beats = new Set<ReturnType<typeof setInterval>>()

/** 返回的函数随时可读，单位毫秒。
 * 每 10 毫秒一拍（Windows 上约 16）；拍子来晚了，说明这段时间没轮到我们，只算 10 毫秒；这个线程真用掉的处理器时间另外加上。
 * 不会比墙上的钟多。产品真的干等或真的在算，照样量得到。量不到的只有一样：同步读写卡在磁盘上，它和没轮到我们分不开。 */
export function stopwatch(): () => number {
  const from = wall(), cpu = process.threadCpuUsage()
  let last = from, waited = 0
  const beat = () => { const t = wall(), gap = t - last; waited += gap > 20 ? 10 : gap; last = t }
  const timer = every(beat, 10)
  timer.unref()
  beats.add(timer)
  return () => {
    beat()
    const { user, system } = process.threadCpuUsage(cpu)
    return Math.min(last - from, waited + (user + system) / 1_000)
  }
}
