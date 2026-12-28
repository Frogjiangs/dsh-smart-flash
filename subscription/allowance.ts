/** 一份余量读数说的是什么：本月还剩几成、几天后重置、平均每天能用多少，五小时和一周那两格紧不紧。只算数，不决定用谁（那在 choose.ts）。 */
import type { LiveMeter } from './contracts.ts'

const DAY_MS = 86_400_000
export const dayOf = (y: number, m: number, day: number): number => Date.UTC(y, m, Math.min(day, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()))
export function cycleOfDay(day: number, now: number): { start: number; resetAt: number } | undefined {
  if (!(Number.isInteger(day) && day >= 1 && day <= 31) || !Number.isFinite(now)) return undefined
  const d = new Date(now), y = d.getUTCFullYear(), m = d.getUTCMonth(), here = dayOf(y, m, day)
  return here > now ? { start: dayOf(y, m - 1, day), resetAt: here } : { start: here, resetAt: dayOf(y, m + 1, day) }
}
export function monthlyAllowanceOf(meter: LiveMeter | undefined, now: number, resetDay?: number):
  { remainPct: number; daysLeft: number; dailyRate: number } | undefined {
  if (!meter || meter.quotaUnknown === true) return undefined
  const month = meter.windows?.find(w => ['monthly', 'month', '30d'].includes(w.key.toLowerCase()))
  const { includedUsd: left = NaN, allowanceUsd: whole = NaN } = meter
  const remainPct = month ? 100 - month.percent : left >= 0 && whole > 0 && Number.isFinite(left) && Number.isFinite(whole) ? Math.min(100, left / whole * 100) : NaN
  if (!(remainPct >= 0 && remainPct <= 100)) return undefined
  // 服务商报的月底（月窗口的重置时间，没有窗口时是余额自己的周期末）还没到就用它，比用户填的重置日优先；
  // 报的已经过了（对方晚翻月）或没报，才用用户填的日子；都没有按 30 天。
  const said = Date.parse(month?.resetsAt ?? meter.resetsAt ?? '')
  const at = said > now || resetDay === undefined ? said : cycleOfDay(resetDay, now)?.resetAt ?? NaN
  const daysLeft = at > now ? Math.max(1 / 24, (at - now) / DAY_MS) : 30
  return { remainPct, daysLeft, dailyRate: remainPct / daysLeft }
}

/** 五小时或一周那格剩得不到一成，算快见底。 */
const SHORT_LOW_PCT = 10
/** 本月的，再加上短窗口：一周那格更紧时，每天能用多少以它为准。 */
export function effectiveAllowanceOf(meter: LiveMeter | undefined, now: number, resetDay?: number):
  { remainPct?: number; daysLeft?: number; dailyRate?: number; shortLow?: boolean; shortPct?: number } {
  const monthly = monthlyAllowanceOf(meter, now, resetDay)
  if (!meter || meter.quotaUnknown === true || !meter.windows?.length) return monthly ?? {}
  let shortPct: number | undefined, weeklyLeft: number | undefined, weeklyDays: number | undefined
  for (const w of meter.windows) {
    const k = w.key.toLowerCase()
    const is5h = k === 'rolling' || k.includes('rolling') || k.includes('5h') || k.includes('hour')
    const isWeek = k.startsWith('week') || k === '7d'
    if (!is5h && !isWeek) continue
    const resetAt = Date.parse(w.resetsAt ?? '')
    if (Number.isFinite(resetAt) && resetAt <= now) continue
    const left = 100 - w.percent
    if (!(left >= 0 && left <= 100)) continue
    if (shortPct === undefined || left < shortPct) shortPct = left
    if (isWeek) {
      weeklyLeft = left
      weeklyDays = Number.isFinite(resetAt) && resetAt > now ? Math.max(1 / 24, (resetAt - now) / DAY_MS) : 7
    }
  }
  const shortLow = shortPct !== undefined && shortPct <= SHORT_LOW_PCT
  if (!monthly) {
    const dailyRate = weeklyLeft !== undefined && weeklyDays !== undefined ? weeklyLeft / weeklyDays : undefined
    return {
      ...dailyRate !== undefined ? { dailyRate } : {},
      ...shortLow ? { shortLow } : {},
      ...shortPct !== undefined ? { shortPct } : {},
    }
  }
  let dailyRate = monthly.dailyRate
  if (weeklyLeft !== undefined && weeklyDays !== undefined) {
    const weeklyCap = weeklyLeft / Math.min(weeklyDays, monthly.daysLeft)
    if (weeklyCap < dailyRate) dailyRate = weeklyCap
  }
  return {
    remainPct: monthly.remainPct, daysLeft: monthly.daysLeft, dailyRate,
    ...shortLow ? { shortLow } : {}, ...shortPct !== undefined ? { shortPct } : {},
  }
}
