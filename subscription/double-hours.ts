/** 服务商在哪几个钟点按两倍扣额度：峰时表统一声明于 `profiles/builtin.ts`，新任务先去谁（choose.ts 的 rank）问它。
 *
 * 世界时，周一到周五，含头不含尾；周末全天平价。服务商改了钟点，只改 `profiles/builtin.ts`。 */
import { peakHoursFor } from './profiles/builtin.ts'

/** 这家此刻按不按两倍扣。没在表里的都不翻倍；`model`：Flash 1214 以外的模型，不是 DeepSeek 的不翻倍。 */
export function doubleNow(route: string, now: number, model = 'deepseek'): boolean {
  const ranges = peakHoursFor(route)
  if (!ranges || !model.toLowerCase().includes('deepseek')) return false
  const d = new Date(now), day = d.getUTCDay(), hour = d.getUTCHours()
  return day > 0 && day < 6 && ranges.some(([from, to]) => hour >= from && hour < to)
}
