/** Offline quota schedules, used both in the account panel and for new-request peak avoidance.
 * Times are instants. The device zone only affects presentation. Money is not a quota multiplier. */
import { getCatalogProfile } from './profiles/catalog-0615.mjs'
import { CHINA, RULES, type Rule } from './profiles/plan-schedules.ts'

export interface PlanTime {
  /** In the dearer part of the plan's own timetable. That is not always 2x: MiMo counts 1x by day and 0.8x at night. */
  busy: boolean
  /** What one unit of quota counts as now. */
  multiplier: number
  /** Epoch ms of the next change. Absent when the rate never changes, or when the next change is not known. */
  nextAt?: number
  nextBusy?: boolean
  /** IANA name of the time zone the provider states its hours in. */
  zone: string
}

const HOUR = 3_600_000, DAY = 24 * HOUR, LAST_DATE = 8.64e15

// The busy windows with a Chinese holiday exception lie entirely within the same calendar day in China and UTC.
// Statutory dates and the extra days off are distinct. Only the former are a known exception.
// https://app.www.gov.cn/govdata/gov/202411/12/521605/article.html
// https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html
// https://www.forestry.gov.cn/lyj/1/szxx/20261105/695102.html
const CN_HOLIDAYS = new Set([
  '2026-01-01', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-04-05', '2026-05-01',
  '2026-05-02', '2026-06-19', '2026-09-25', '2026-10-01', '2026-10-02', '2026-10-03',
  '2027-01-01', '2027-02-05', '2027-02-06', '2027-02-07', '2027-02-08', '2027-04-05', '2027-05-01',
  '2027-05-02', '2027-06-09', '2027-09-15', '2027-10-01', '2027-10-02', '2027-10-03',
])
// Weekdays off in the published calendars, but outside the statutory dates.
// Whether these also receive a plan discount is not confirmed. A weekend is outside the Mon–Fri peak rule.
const EXTRA_WEEKDAYS_OFF = new Set([
  '2026-01-02', '2026-02-20', '2026-02-23', '2026-04-06', '2026-05-04', '2026-05-05', '2026-10-05', '2026-10-06', '2026-10-07',
  '2027-02-09', '2027-02-10', '2027-02-11', '2027-02-12', '2027-05-03', '2027-05-04', '2027-05-05',
  '2027-10-04', '2027-10-05', '2027-10-06', '2027-10-07',
])

/** Undefined: a public holiday may apply and nothing on file settles it. */
function busyAt(rule: Rule, at: number): boolean | undefined {
  const date = new Date(at), hour = (at - Math.floor(at / DAY) * DAY) / HOUR, week = date.getUTCDay()
  if (!rule.hours.some(([from, to]) => hour >= from && hour < to)) return false
  if (!rule.daily && (week === 0 || week === 6)) return false
  if (!rule.holidays) return true
  const day = date.toISOString().slice(0, 10)
  if (CN_HOLIDAYS.has(day)) return rule.holidays === true ? false : undefined
  if (date.getUTCFullYear() < 2026 || date.getUTCFullYear() > 2027 || EXTRA_WEEKDAYS_OFF.has(day)) return
  return true
}

function ruleFor(route: string, model?: string) {
  const plan = getCatalogProfile(route)
  if (!plan || (model !== undefined && typeof model !== 'string')) return
  const useDefault = model === undefined || model === 'flash-1214' || model === 'deepseek-v4.1-flash-1214'
  const id = (useDefault ? plan.flash1214Ids[0] ?? plan.supportedModelIds[0] ?? '' : model).toLowerCase()
  return RULES.get(plan.id)?.find(r => r.models.some(m => m.toLowerCase() === id))
}

/** Display hours in the provider's own zone. All current rules use UTC or a fixed China offset. */
export function planHours(route: string, model?: string) {
  const rule = ruleFor(route, model)
  if (!rule) return
  const offset = rule.zone === CHINA ? 8 : 0
  const hour = (h: number) => String((h + offset) % 24).padStart(2, '0') + ':00'
  return {
    zone: rule.zone, holidays: rule.holidays === true, daily: !!rule.daily, busy: rule.busy, calm: rule.calm,
    ...(rule.holidays === 'unconfirmed' ? { holidayUnknown: true } : {}),
    windows: rule.hours.map(([from, to]) => hour(from) + '–' + hour(to)),
  }
}

/** Fast path for the scheduler. Only an explicit 2x rule can mark a request as expensive. */
export function doubleAt(route: string, now: number, model?: string): boolean | undefined {
  const rule = ruleFor(route, model)
  if (!rule || !Number.isFinite(now) || Math.abs(now) > LAST_DATE) return
  return rule.busy === 2 && busyAt(rule, now)
}

/** A conservative routing weight need not be the rate an account actually pays. */
export function peakIsEstimate(route: string, now: number, model?: string) {
  const id = getCatalogProfile(route)?.id
  return id === 'minimax-m-plan-cn' || (id === 'stepfun-step-plan-cn' && model?.toLowerCase() === 'step-5')
    || doubleAt(route, now, model === 'deepseek' ? undefined : model) === undefined
}

export function planTime(route: string, now: number, model?: string): PlanTime | undefined {
  if (!Number.isFinite(now) || Math.abs(now) > LAST_DATE) return
  const rule = ruleFor(route, model)
  const busy = rule && busyAt(rule, now)
  if (!rule || busy === undefined) return
  const result: PlanTime = { busy, multiplier: busy ? rule.busy : rule.calm, zone: rule.zone }
  const today = Math.floor(now / DAY) * DAY, edges = rule.hours.flat().sort((a, b) => a - b)
  // Two weeks reach past any weekend and holiday in the tables.
  for (let day = 0; day < 14; day++) for (const hour of edges) {
    const at = today + day * DAY + hour * HOUR
    if (at <= now) continue
    if (at > LAST_DATE) return result
    const next = busyAt(rule, at)
    if (next === undefined) return result
    if (next !== busy) return { ...result, nextAt: at, nextBusy: next }
  }
  return result
}
