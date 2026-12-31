/** One short note for a receipt: roughly how much plan allowance that single request used.
 * It is worked out from the bundled price sheet and timetable, so it is an estimate and never a charge.
 * Anything not settled there returns undefined. Pure: no clock, storage or network. */
import { doubleAt, peakIsEstimate, planHours, planTime } from './plan-time.ts'
import { GO_PROVIDER, OLLAMA_PROVIDER } from './profiles/builtin.ts'
import { getCatalogProfile } from './profiles/catalog-0615.mjs'
import { guideFor, PRICE_DAYS, rateWindow, type UnitPrice } from './profiles/plan-guide.mjs'

export type AllowanceReceipt = {
  /** Live route, alias or catalog ID: `go` and `opencode-go` are the same plan. */
  route: string
  /** Present for a custom route. Never infer its rate from a user-supplied alias. */
  guideId?: string
  /** The exact ID sent upstream (`lease.model`), not the menu's `flash-1214`. Absent: not recorded, so not assumed to be Flash. */
  model?: string
  state: string
  /** A request can reserve a slot before the provider's rate changes. */
  at: number
  sentAt?: number
  endedAt?: number
  usageUncertain?: boolean
  /** Every prompt token, cache reads and writes included. */
  input?: number
  output?: number
  /** Absent: DSH cannot tell "no hit" from "not reported". */
  cacheRead?: number
  cacheWrite?: number
  auxiliary?: boolean
}

const HOUR = 3_600_000, DAY = 24 * HOUR
/** Plans whose bundled Flash prices were checked against real allowance readings. */
const PRICED: readonly string[] = [GO_PROVIDER, OLLAMA_PROVIDER]

const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0

type Usage = AllowanceReceipt & { input: number; output: number }

function hasUsage(r: AllowanceReceipt): r is Usage {
  const { input, output, cacheRead = 0, cacheWrite = 0 } = r
  return !r.usageUncertain && count(input) && input > 0 && count(output) && output > 0 &&
    count(cacheRead) && count(cacheWrite) && cacheRead + cacheWrite <= input
}

function validTimes(r: AllowanceReceipt, at: number, end: number) {
  return Number.isSafeInteger(r.at) && Number.isSafeInteger(at) && Number.isSafeInteger(end) &&
    at >= r.at && end >= at && end - at <= DAY
}

/** DSH omits zero hits. Assuming misses for an absent counter keeps cold starts in the sample
 * and bounds their cost using the same rule as the individual receipt. */
function units({ input, output, cacheRead = 0, cacheWrite = 0 }: Usage, price: UnitPrice) {
  return ((input - cacheRead - cacheWrite) * price.input + cacheRead * (price.cacheRead ?? 0)
    + cacheWrite * (price.cacheWrite ?? 0) + output * price.output) / 1e6
}

export type PlanCapacity = {
  plan: string; asOf: string; busy: boolean; nextAt?: number
  samples: number; eligible: number; total: number; assumedMisses: number; auxiliarySamples: number
  /** Total tokens per US dollar of plan allowance at the same input/cache/output mix. */
  standard: number; peak: number
}

/** Replay the same token mix at each bundled rate, independent of when these requests ran.
 * No account balance, plan fee, future cache reuse or renewal time can be inferred from these samples. */
export function allowanceCapacity(rows: readonly AllowanceReceipt[], now: number, scope: 'chat' | 'with-auxiliary' = 'chat'): PlanCapacity[] {
  return allowanceReport(rows, now, scope).plans
}

export function allowanceReport<T extends AllowanceReceipt>(rows: readonly T[], now: number, scope: 'chat' | 'with-auxiliary' = 'chat') {
  const plans: PlanCapacity[] = [], expired: string[] = []
  const chatSamples = new Set<T>()
  if (!Number.isSafeInteger(now)) return { plans, expired, chatSamples }
  for (const id of PRICED) {
    const plan = getCatalogProfile(id), rate = guideFor(id)?.rate
    if (!plan || !rate || rate.currency !== 'USD' || !plan.supportedModelIds.includes(rate.model) ||
      rate.regular.cacheRead === undefined || rate.peak?.cacheRead === undefined) continue
    const { asOf, since, expires } = rateWindow(rate, now)
    if (!(now >= since)) continue
    const earliest = Date.parse(rate.previousAsOf ?? rate.asOf)
    let total = 0, standard = 0, peak = 0, samples = 0, eligible = 0, assumedMisses = 0, auxiliarySamples = 0
    for (const r of rows) {
      if ((r.auxiliary && scope === 'chat') || r.state !== 'ok' || r.model !== rate.model || getCatalogProfile(r.guideId ?? r.route)?.id !== id) continue
      eligible++
      const at = r.sentAt ?? r.at, end = r.endedAt
      if (!hasUsage(r) || end === undefined || !validTimes(r, at, end) ||
        at < earliest || end > now || !Number.isSafeInteger(r.input + r.output)) continue
      if (r.cacheWrite && (rate.regular.cacheWrite === undefined || rate.peak.cacheWrite === undefined)) continue
      samples++
      if (r.auxiliary) auxiliarySamples++
      else chatSamples.add(r)
      if (r.cacheRead === undefined) assumedMisses++
      total += r.input + r.output
      standard += units(r, rate.regular)
      peak += units(r, rate.peak)
    }
    // Including background work should never make an otherwise unrelated plan appear.
    if (samples - auxiliarySamples >= 2 && Number.isSafeInteger(total) && standard > 0 && peak > 0) {
      if (now >= expires) { expired.push(plan.name); continue }
      if (peakIsEstimate(id, now, rate.model)) continue
      const period = planTime(id, now, rate.model)
      if (!period) continue
      const nextAt = period.nextAt !== undefined && period.nextAt < expires ? period.nextAt : undefined
      plans.push({ plan: plan.name, asOf, busy: period.busy, nextAt, samples, eligible, total, assumedMisses, auxiliarySamples,
        standard: total / standard, peak: total / peak })
    }
  }
  return { plans, expired, chatSamples }
}

/** Standard first, then peak. Rates change on the hour, so every hour mark in between counts, not only both ends. */
function periodsOf(route: string, model: string, from: number, to: number): boolean[] | undefined {
  const seen = new Set<boolean>()
  for (let at = from; ; at = Math.min(to, (Math.floor(at / HOUR) + 1) * HOUR)) {
    const busy = doubleAt(route, at, model)
    if (busy === undefined) return
    seen.add(busy)
    if (at >= to) return [false, true].filter(busy => seen.has(busy))
  }
}

/** Two significant digits below 1, cents above. An upper bound is never rounded down. */
function digits(n: number, up = false): string {
  const places = n < 1 ? Math.max(2, 1 - Math.floor(Math.log10(n))) : 2, scale = 10 ** places
  return ((up ? Math.ceil(n * scale - 1e-6) : Math.round(n * scale)) / scale).toFixed(places)
}

export function allowanceEstimate(r: AllowanceReceipt, lang: 'zh' | 'en'): { summary: string; basis: string; detail?: string } | undefined {
  const { model, endedAt, cacheRead, cacheWrite = 0 } = r, zh = lang !== 'en'
  const route = r.guideId ?? r.route
  // Cache refreshes, titles and summaries are auxiliary. They are never included in a chat estimate.
  if (r.state !== 'ok' || r.auxiliary || endedAt === undefined) return
  const plan = getCatalogProfile(route)
  if (!plan || plan.billingBoundary === 'official-only') return
  const skipped = (cn: string, en: string) => ({ summary: zh ? '套餐额度未估算' : 'No estimate', basis: zh ? cn : en })
  const noPrice = () => skipped('本版资料不足以核算这个型号的套餐用量。', 'The bundled data does not cover usage for this model and plan.')
  const at = r.sentAt ?? r.at
  if (!validTimes(r, at, endedAt)) return skipped(
      '请求的起止时间不可靠，无法判断计费时段。', 'The request timestamps are unreliable, so the rate period is unknown.')
  if (r.usageUncertain && count(cacheRead) && cacheRead > 0 && cacheRead === r.input && cacheWrite === 0) return skipped(
    '宿主的用量记录无法区分缓存全命中和输入计数异常。这条未计入试算。',
    'The host’s usage counts cannot distinguish a full cache hit from an invalid input count. This request is excluded.')
  if (!hasUsage(r)) return skipped(
      '用量数字缺失或不一致。请查看供应商的用量记录。', 'Some usage counts are missing or inconsistent. Check the provider’s usage records.')
  const guide = guideFor(route)
  if (!model || !plan.supportedModelIds.includes(model) || !guide) return noPrice()
  const hours = planHours(route, model)
  // MiMo's night rate is unconfirmed by region. Flat rates do not need peak multipliers.
  if (hours?.busy !== 2 || peakIsEstimate(route, at, model)) return noPrice()
  const priced = PRICED.includes(plan.id), rate = priced ? guide.rate : undefined
  if (priced && rate?.model !== model) return noPrice()

  const { asOf, since, expires } = rateWindow(rate ?? guide, at)
  if (!(at >= since)) return noPrice()
  if (endedAt >= expires) return skipped(
    `这份资料核对于 ${asOf}。Smart Flash 仅使用 ${PRICE_DAYS} 天内的资料估算。`,
    `The data was checked on ${asOf}. Smart Flash only estimates usage with data less than ${PRICE_DAYS} days old.`)
  const periods = periodsOf(route, model, at, endedAt)
  if (!periods) return noPrice()

  const when = periods.length > 1 ? zh ? '跨平时和高峰' : 'spans standard and peak'
    : periods[0] ? zh ? '高峰' : 'peak' : zh ? '平时' : 'standard'
  const bill = zh ? '实扣以供应商账单为准。' : 'Check your provider’s bill for actual usage.'
  if (!rate) {
    const times = periods.map(busy => '×' + (busy ? hours.busy : hours.calm)).join(zh ? ' 或 ' : ' or ')
    const summary = zh ? `套餐额度估算 · ${times}` : `Estimated plan usage · ${times}`
    const detail = zh ? `估算套餐额度按 ${times} 计（${when}，${asOf} 资料）。${bill}`
      : `Estimated usage counts ${times} against plan allowance (${when}, data from ${asOf}). ${bill}`
    const reason = plan.id === 'tencent-tokenhub-personal'
      ? zh ? '限时优惠未核实，未估算金额。' + (periods.length > 1 ? '腾讯云按收到请求的时间扣额，本地无法确定该时刻。' : '')
        : 'The discount is unconfirmed, so only the multiplier is shown. ' + (periods.length > 1 ? 'Tencent uses the time it receives the request, which is unknown here. ' : '')
      : zh ? '单价不全，未估算金额。' : 'Rates are incomplete, so no amount is shown. '
    const basis = zh ? `${when}，按 ${asOf} 资料估算倍率。${reason}${bill}`
      : `Based on ${asOf} plan rules (${when}). ${reason}${bill}`
    return { summary, basis, detail }
  }

  const sums: number[] = [], charges: string[] = []
  for (const busy of periods) {
    const price: UnitPrice | undefined = busy ? rate.peak : rate.regular
    if (price?.cacheRead === undefined) return noPrice()
    if (cacheWrite > 0 && price.cacheWrite === undefined)
      return skipped('这次有缓存写入，本版缺少写入单价。', 'This request includes cache writes with no published rate in this version.')
    const label = busy ? (zh ? '高峰' : 'Peak') : (zh ? '平时' : 'Standard')
    charges.push(zh ? `${label}输入 ${price.input}，缓存命中 ${price.cacheRead}，输出 ${price.output}。`
      : `${label} rates are ${price.input} for input, ${price.cacheRead} for cached input and ${price.output} for output.`)
    sums.push(units(r, price))
  }
  const low = Math.min(...sums), high = Math.max(...sums), sign = rate.currency === 'CNY' ? '¥' : 'US$'
  const [used, amount] = high < 1e-4 ? [zh ? '估算用了不到' : 'less than', '0.0001']
    : cacheRead === undefined ? [zh ? '估算最多用了' : 'up to', digits(high, true)]
      : [zh ? '估算用了约' : 'about', (low < high ? digits(low) + '–' : '') + digits(high)]
  const facts = [...cacheRead === undefined ? [zh ? '没有缓存读数' : 'no cache reading'] : [], when,
    zh ? asOf + ' 标价' : 'prices from ' + asOf].join(zh ? '，' : ', ')
  const qualifier = high < 1e-4 ? '不到' : cacheRead === undefined ? '最多' : '约'
  const summary = zh ? `套餐额度估算 · ${qualifier} ${sign}${amount}` : `Estimated plan usage · ${used} ${sign}${amount}`
  const detail = zh ? `${used} ${sign}${amount} 套餐额度（${facts}）。${bill}`
    : `Estimated usage is ${used} ${sign}${amount} of plan allowance (${facts}). ${bill}`
  const rates = charges.join(zh ? '' : ' ')
  const upper = cacheRead === undefined ? zh ? '没有缓存读数，按全部未命中估算上限。' : 'No cache reading. The upper estimate assumes no cache hits. ' : ''
  const basis = zh ? `${asOf} 标价，每百万 token 以${rate.currency === 'CNY' ? '人民币' : '美元'}计。${rates}${upper}${bill}`
    : `Prices on ${asOf} in ${rate.currency} per million tokens. ${rates} ${upper}${bill}`
  return { summary, basis, detail }
}

export function receiptAllowance(r: AllowanceReceipt, lang: 'zh' | 'en'): string | undefined {
  return allowanceEstimate(r, lang)?.detail
}
