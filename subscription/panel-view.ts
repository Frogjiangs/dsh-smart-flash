/** What people are shown: every line on the panel, what a waiting message waits for, why one left without a seat. */
import type { LimitSource } from '../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, isAllowedChannel, isOfficialBalanceRoute } from './channels.ts'
import { DEFAULT_WEIGHT, backOf, homeOf, leaves, noneOf, placesOf, preview, refused, works, type Decision, type LineNow, type None, type Place, type Preview } from './choose.ts'
import { OFFICIAL_UNSET, PAYMENT_RECOVERY } from './contracts.ts'
import type {
  LiveAccountMeter, LiveChannelInfo, LiveEndpointStatus, LiveGroupCache, LiveGroupStatus, LiveMeter, LiveSharePolicy, LiveStatus, LiveStatusKind, LiveView, LiveWaitDetail,
} from './contracts.ts'
import { doubleNow } from './double-hours.ts'
import { NOT_IN_DSH, OFFICIAL_EMPTY, PAUSED, PAYMENT_SOURCE_UNAVAILABLE, RESTING, type NoLine, type Pause, type Rest } from './failures.ts'
import { READ_REFUSED, isOld, saidBack, type LineFacts } from './line-health.ts'
import { CACHE_WINDOW, type Line, type LinesState, type LiveWait, type Waiter, type Want } from './lines-state.ts'
import { sharePolicy } from './owner-settings.ts'
import { minUsdWarnOf, peakHoursFor } from './profiles/builtin.ts'
import { WORK_SESSION_PREFIX, followersOf, peekSess } from './sessions.ts'

export type LinesView = LiveView & { groups: LiveGroupStatus[]; sharePolicy: LiveSharePolicy }
const fmtRemainPct = (pct: number): string => !(pct > 0) ? '0%' : pct < 1 ? '<1%' : pct >= 100 ? '100%' : `${Math.floor(pct)}%`
/** 「下一个新对话走谁」 (choose.ts preview): in a few words, what decided it. */
const NEXT_WORDS: Readonly<Record<Preview['why'], string>> = {
  paid: '订阅账号都在忙或不可用，临时走官方余额', busy: '都在忙，空出来先用它',
  first: '它排第一，有空位', 'before-full': '前面的都满了', 'before-out': '前面的暂时用不了',
  'all-zero': '比例全是 0，就平分，轮到它', zero: '设了比例的账号都在忙或用不了，先用它', 'due-full': '按比例该用的在忙，它有空位', due: '按你定的比例，该轮到它了',
  quick: '答得更快', 'quick-full': '更快的在忙', 'most-full': '剩得最多的在忙', 'other-full': '别的账号正在忙，它有空位', open: '有空位',
  turn: '和最多的差不多，轮着用', sooner: '更快重置', most: '剩得最多',
}

function groupCache(own: readonly Line[]): LiveGroupCache | undefined {
  const recent = own.flatMap(l => l.cacheSamples ?? []).sort((a, b) => b.revision - a.revision).slice(0, CACHE_WINDOW)
  let input = 0, read = 0, unreported = 0
  for (const s of recent) { input += s.input; if (s.cacheRead === undefined) unreported++; else read += s.cacheRead }
  if (unreported === recent.length) return
  const hitPct = (unreported ? Math.floor : Math.round)(1_000 * read / input) / 10
  return unreported ? { hitPct, samples: recent.length, unreported }
    : { hitPct, samples: recent.length, ...recent.length >= 5 && hitPct < 95 ? { bleed: true } : {} }
}

/** Custom routes can inherit a quota profile, just as in choose.ts. */
function peakInfo(route: string, quota: string, now: number, model?: string): Pick<LiveChannelInfo, 'peakMultiplier' | 'peakEndsAt'> {
  const key = doubleNow(route, now, model) ? route : doubleNow(quota, now, model) ? quota : undefined
  if (key === undefined) return {}
  const date = new Date(now), hour = date.getUTCHours()
  const range = peakHoursFor(key)?.find(([from, to]) => from <= hour && hour < to)
  return { peakMultiplier: 2, ...range ? { peakEndsAt: date.setUTCHours(range[1], 0, 0, 0) } : {} }
}

function explainIdle(accounts: LiveAccountMeter[], groups: LiveGroupStatus[], channels: LiveChannelInfo[],
  policy: LiveSharePolicy, preferred: string | undefined, places: readonly Place[]): void {
  const subscriptions = new Set(channels.filter(c => c.billing === 'subscription').map(c => c.id))
  const peak = new Set(channels.filter(c => c.peakMultiplier === 2).map(c => c.id))
  const subs = accounts.filter(a => subscriptions.has(a.route)), usable = subs.filter(a => a.usable)
  const regular = usable.some(a => !peak.has(a.route))
  const first = policy.order.find(id => usable.some(a => a.group === id)) ?? usable[0]?.group
  for (const a of subs) {
    if (a.inFlight !== 0 || a.status?.confirm) continue
    const kind = a.status?.kind
    // Not used only until its quota is read again, which its own word says.
    if (!a.usable && (kind === 'stale' || kind === 'unread')) continue
    if (kind === 'quota' || kind === 'floor') a.idleReason = 'quota'
    else if (kind === 'rate') a.idleReason = 'rate'
    else if (!a.usable || kind === 'fault' || kind === 'key' || kind === 'permission' || kind === 'signin') a.idleReason = 'fault'
    else if (policy.mode === 'ratio' && (policy.weights[a.group] ?? DEFAULT_WEIGHT) === 0) a.idleReason = 'weight-0'
    else if (groups.find(g => g.id === a.group)?.speed?.quality === 'degraded') a.idleReason = 'slow'
    else if (regular && peak.has(a.route)) a.idleReason = 'peak-2x'
    else if (policy.mode === 'order' && first !== a.group) a.idleReason = 'order'
    else if (preferred !== undefined && preferred !== a.group) a.idleReason = 'sticky'
    else if (places.some(p => p.line.group === a.group && p.seat === 'kept')) a.idleReason = 'reserved'
  }
}

/** `model`: the conversation's, when it is not Flash 1214. Everything said about a line is about that one. */
export function view(state: LinesState, sessionId: string, model?: string): LinesView {
  const now = Date.now()
  const s = peekSess(state, sessionId)
  const pick = state.pickOf(sessionId, model)
  const lines = [...state.lines.values()].map(l => state.as(l, model)), facts = state.facts(model)
  // Account-level capacity clamp (INV-01): group/account/channel/total caps never double across multi-key groups.
  const sumCap = (subset: readonly Line[]): number => {
    const byG = new Map<string, number>()
    for (const l of subset) byG.set(l.ep.group, (byG.get(l.ep.group) ?? 0) + state.limit(l))
    let total = 0
    for (const [gid, sum] of byG) total += Math.min(sum, state.groupCap(gid))
    return total
  }
  const effGroup = (gid: string): number => sumCap(lines.filter(l => l.ep.group === gid && l.ep.enabled))
  const source = (l: Line): LimitSource => l.fixed !== undefined ? 'user' : l.limit !== l.ep.limit || state.groupLearned.has(l.ep.group) ? 'learned'
    : l.ep.limitSource ?? (state.d.registry.get(l.ep.route)?.limitSource === 'official' ? 'official' : 'default')
  const resetDays = new Map(state.plan.groups.flatMap(g => g.monthlyResetDay === undefined ? [] : [[g.id, { monthlyResetDay: g.monthlyResetDay }]]))
  const resetDayOf = (group: string): { monthlyResetDay?: number } => resetDays.get(group) ?? {}
  const statuses = new Map(lines.map(l => {
    const problem = state.problem(l, model)
    // A deleted custom account has no registered route. Keep it visible even when normalization switched it off.
    if (problem === 'PROVIDER_REMOVED' && !DEFAULT_REGISTRY.get(l.ep.route)) return [l, { kind: 'gone' } as LiveStatus] as const
    return [l, statusOf({
      ...l, busy: l.slots.busy, limit: state.limit(l), on: state.on(l.ep), problem,
      insufficient: state.paid(l) && state.insufficient !== undefined, confirm: state.needsConsent(l),
      metered: !state.paid(l) && state.d.registry.get(l.ep.route)?.quota !== 'none', ...resetDayOf(l.ep.group),
    }, now)] as const
  }))
  const statusFor = (own: readonly Line[]) => nearestStatus(own.map(l => statuses.get(l)!), own.some(l => l.slots.busy > 0))
  const shown = (m: LiveMeter): LiveMeter => isOld(m, now) ? { ...m, stale: true } : { ...m }
  const endpoints: LiveEndpointStatus[] = lines.map(l => {
    const usable = state.usable(l, model)
    // On and confirmed, but nothing is sent before its quota is read again. That is a rest, not 「已停用」. A plan with nothing
    // to read or to confirm (Ark) can never be proven and stays off.
    const provable = DEFAULT_REGISTRY.get(l.ep.route)?.catalog?.overageConsent !== undefined || state.d.registry.get(l.ep.route)?.quota !== 'none'
    const held = !usable && provable && state.on(l.ep) && !state.needsConsent(l) && state.needsProof(l) && state.safeTarget(l, model) !== undefined
    const inUse = usable || held
    // Not in DSH yet (「未接入」, the panel's 「去「设置 → 模型」加账号」) and paused lines are a fault to fix, not 「已停用」.
    const notSetUp = !usable && state.notSetUp(l)
    const paused = inUse ? l.paused : undefined
    const resting = inUse && paused === undefined && (l.restUntil > now || l.spent !== undefined)
    const retryAt = backOf(l, now)
    const offInsuff = state.paid(l) && state.insufficient !== undefined
    const status = statuses.get(l)!
    const reason = status.paymentSourceUnavailable ? PAYMENT_SOURCE_UNAVAILABLE
      : offInsuff ? OFFICIAL_EMPTY : notSetUp ? status.kind === 'model' ? undefined : NOT_IN_DSH
      : paused ? PAUSED[paused] : resting ? RESTING[l.spent ? 'quota' : l.restKind ?? 'fault'] : undefined
    const gl = effGroup(l.ep.group), groupInFlight = state.groupBusy(l.ep.group)
    return {
      ...l.ep, limit: state.limit(l), limitMode: state.paid(l) || l.fixed !== undefined ? 'fixed' : 'auto', limitSource: source(l),
      inFlight: l.slots.busy, groupInFlight, groupLimit: gl,
      state: notSetUp || paused || resting || held ? 'cooldown' : !usable ? 'disabled' : l.slots.busy >= state.limit(l) || (gl > 0 && groupInFlight >= gl) ? 'full' : 'ready',
      ...resting && retryAt !== undefined && retryAt > now ? { retryAtMs: retryAt } : {},
      status,
      checkState: notSetUp || paused ? 'fail' : !inUse ? 'off' : resting || held ? 'cooldown' : 'ok',
      ...reason ? { reason } : {},
    }
  })
  const groups: LiveGroupStatus[] = state.plan.groups.map(g => {
    const own = lines.filter(l => l.ep.group === g.id)
    const rest = Math.max(0, ...own.map(l => backOf(l, now) ?? 0))
    const cache = groupCache(own)
    const sampled = own.filter(l => l.samples >= 1 && l.ttft !== undefined && l.score !== undefined)
      .sort((a, b) => b.samples - a.samples || b.speedAt - a.speedAt)[0]
    const degraded = sampled !== undefined && ((sampled.qualityUntil !== undefined && now < sampled.qualityUntil) || (sampled.degradedRun ?? 0) >= 3)
    return {
      id: g.id, route: g.route, label: g.label, limit: effGroup(g.id) || state.groupCap(g.id),
      limitSource: own[0] ? source(own[0]) : 'default',
      limitMode: isOfficialBalanceRoute(g.route) || own.some(l => l.fixed !== undefined) ? 'fixed' : 'auto',
      inFlight: state.groupBusy(g.id), ...rest > now ? { retryAtMs: rest } : {}, ...resetDayOf(g.id),
      ...cache ? { cache } : {},
      ...sampled ? {
        speed: {
          ttftMs: Math.round(sampled.ttft!), estMs: Math.round(sampled.score!), samples: sampled.samples, updatedAt: sampled.speedAt, ready: true,
          ...sampled.tps !== undefined ? { tokPerSec: Math.round(sampled.tps) } : {},
          quality: degraded ? 'degraded' : 'ok',
          ...degraded && sampled.qualityReason ? { qualityReason: sampled.qualityReason } : {},
        },
      } : {},
    }
  })
  const meters: LiveView['meters'] = {}
  for (const l of lines) {
    if (!state.allowedRoute(l.ep.route)) continue
    if (l.ep.enabled && l.meter && (!meters[l.ep.route] || meters[l.ep.route]!.checkedAt < l.meter.checkedAt)) {
      meters[l.ep.route] = { ...shown(l.meter), ...resetDayOf(l.ep.group) }
    }
  }
  if (state.insufficient) {
    meters[OFFICIAL_BALANCE_ROUTE] = { eligible: false, checkedAt: state.insufficient.at || now, reason: OFFICIAL_EMPTY, ...state.insufficient.bal }
  }
  const routes = [...new Set(lines.map(l => l.ep.route))]
  const channels: LiveChannelInfo[] = routes.flatMap(route => {
    const ch = state.d.registry.get(route)
    if (!ch || !isAllowedChannel(ch)) return []
    const own = lines.filter(l => l.ep.route === route)
    const on = own.filter(l => state.usable(l, model))
    const enabled = own.some(l => state.on(l.ep))
    const pending = ch.catalog?.overageConsent ? own.filter(l => state.consent.pending(l.ep.id)).map(l => l.ep.id) : []
    return [{
      id: route, name: ch.name, shortName: ch.shortName, billing: state.billing(route), quota: ch.quota,
      ...(ch.enrollment ? { enrollment: ch.enrollment } : {}), ...(ch.overageWarning ? { overageWarning: ch.overageWarning } : {}),
      ...(ch.catalog?.overageConsent ? { overageConsent: { kind: ch.catalog.overageConsent,
        confirmed: own.filter(l => state.consent.has(l.ep.id)).map(l => l.ep.id), ...pending.length ? { pending } : {} } } : {}),
      ...peakInfo(route, ch.quota, now, model),
      enabled, ...route === OFFICIAL_BALANCE_ROUTE && enabled ? { paidApproved: true } : {},
      limit: sumCap(on) || sumCap(own) || ch.defaultLimit,
      limitSource: own[0] ? source(own[0]) : ch.limitSource,
      usable: sumCap(on.filter(l => works(l, now))),
      ...ch.defaultProvider ? { defaultProvider: ch.defaultProvider } : {},
    }]
  })
  const t3View = !sessionId.trim() || state.isSubscriptionOnly(sessionId) || sessionId.startsWith(WORK_SESSION_PREFIX)
  const next = preview(facts, state.rule, now, !t3View && model === undefined, model)
  const accounts: LiveAccountMeter[] = state.plan.groups.flatMap(g => {
    if (!state.allowedRoute(g.route)) return []
    const own = lines.filter(l => l.ep.group === g.id && state.on(l.ep))
    if (!own.length) return []
    // One key whose reading failed must not hide the numbers another key of the same account read.
    const meter = own.flatMap(l => l.meter ?? []).sort((a, b) => +!!a.readFailed - +!!b.readFailed || b.checkedAt - a.checkedAt)[0]
    return [{
      route: g.route, group: g.id, label: g.label, endpointIds: own.map(l => l.ep.id), ...meter ? { meter: shown(meter) } : {}, status: statusFor(own), ...resetDayOf(g.id),
      limit: sumCap(own), limitSource: source(own[0]!), inFlight: own.reduce((n, l) => n + l.slots.busy, 0),
      usable: own.some(l => state.usable(l, model) && works(l, now)),
      ...own.some(l => l.ep.id === next?.line.id) ? { autoNext: true as const } : {},
    }]
  })
  const totalLimit = sumCap(lines.filter(l => state.usable(l, model)))
  const totalUsableLimit = sumCap(lines.filter(l => state.usable(l, model) && works(l, now)))
  const totalInFlight = lines.reduce((n, l) => n + l.slots.busy, 0)
  const userTotal = state.modes.totalLimit
  const atTotalCap = userTotal !== undefined && totalInFlight >= userTotal
  const queuedByTotalCap = atTotalCap ? state.queue.filter(w => !w.want.aux).length : 0
  const home = pick === 'auto' ? homeOf(s.account, facts) : undefined
  const kept = home && works(home, now) ? home : undefined
  // 停在明显慢的那家：下一条消息会换去哪，首选就写哪。T3 和子任务不自动换；正在答的那一笔还没成功，先不说。
  const bgView = t3View || s.follow !== undefined
  const quicker = !bgView && kept && ![...state.seats].some(x => x.sessionId === sessionId && !x.warmEndpoint) ? leaves(s.account, facts, state.rule, now, !t3View && model === undefined, model) : undefined
  const preferred = quicker ?? kept
  const policy = sharePolicy(state)
  const waiter = state.queue.find(w => !w.want.aux && w.want.sessionId === sessionId && w.want.model === model)
  explainIdle(accounts, groups, channels, policy, quicker ? undefined : kept?.group, waiter ? state.choose(waiter, now, facts).places : [])
  const picked = s.picked?.by === 'fallback' ? undefined : s.picked
  const followers = followersOf(state, sessionId, model)
  const message = s.picked?.by === 'fallback' ? s.picked.note : undefined
  const shareBad = state.unreadableSettings.has('share'), modesBad = state.unreadableSettings.has('modes')
  const settingsNotice = shareBad && modesBad ? '分流和并发设置读不了，已用默认'
    : shareBad ? '分流设置读不了，已用默认'
    : modesBad ? '并发设置读不了，已用默认'
    : undefined
  return {
    revision: state.version,
    endpointPlan: structuredClone(state.plan), endpoints, groups, pick, ...picked ? { picked: { ...picked } } : {},
    ...s.last ? { active: s.last } : {}, meters,
    routeStatus: Object.fromEntries(routes.map(r => [r, statusFor(lines.filter(l => l.ep.route === r))])),
    ...preferred ? { preferredEndpoint: preferred.id } : {},
    ...followers ? { followers } : {},
    receipts: s.receipts?.map(r => ({ ...r })) ?? [],
    channels, accounts,
    capacity: {
      totalUsableLimit, atTotalCap, queuedByTotalCap,
      totalLimit, totalInFlight, totalEffectiveLimit: userTotal === undefined ? totalLimit : Math.min(totalLimit, userTotal),
      ...userTotal === undefined ? {} : { userTotalLimit: userTotal },
    },
    ...(state.d.store.unreadable || state.d.store.needsRebuild) ? { endpointsLocked: true } : {},
    ...settingsNotice ? { settingsNotice } : {},
    ...message ? { message } : {},
    sharePolicy: policy,
    ...next ? { nextAuto: {
      route: next.line.route, group: next.line.group, label: state.plan.groups[next.line.groupAt]?.label ?? next.line.id,
      reason: (next.pct === undefined ? '' : `本月还剩 ${fmtRemainPct(next.pct)}，`) + (next.nth ? `排第 ${next.nth}，` : '') + NEXT_WORDS[next.why],
    } } : {},
  }
}

const PAUSE_KIND = { auth: 'key', login: 'signin', permission: 'permission', region: 'permission', model: 'model' } as const satisfies Record<Pause, LiveStatusKind>
const PROBLEM_KIND: Readonly<Record<string, LiveStatusKind>> = { PROVIDER_REMOVED: 'gone', MODEL_NOT_CONFIGURED: 'model', MODEL_ABSENT: 'absent', LOGIN_CANNOT_PAY: 'login' }
const REST_KIND = { rate: 'rate', fault: 'fault', quota: 'quota', billing: 'balance' } as const satisfies Record<Rest, LiveStatusKind>

/** The one judgement of a line's state, from what the router already knows: what only a person can fix, then what comes
 * back by itself, then work, then the reading. It decides nothing: choose.ts never looks at it. */
export function statusOf(l: LineFacts, now: number): LiveStatus {
  if (l.on && l.problem === 'PAYMENT_SOURCE_UNAVAILABLE') return { kind: 'unset', paymentSourceUnavailable: true }
  if (l.insufficient) return { kind: 'balance' }
  const missing = l.problem === undefined ? undefined : PROBLEM_KIND[l.problem] ?? 'unset'
  if (!l.on) return { kind: missing === 'login' || l.problem === 'PROVIDER_NOT_CONFIGURED' ? missing! : 'off' }
  if (missing) return { kind: missing }
  if (l.paused !== undefined) return { kind: PAUSE_KIND[l.paused] }
  if (l.confirm) return { kind: 'off', confirm: true }
  const m = l.meter, reset = l.spent && saidBack(l)
  // Past its reset, a reading from before it says nothing any more: the next request reads again and goes out.
  if (reset && reset <= now && !m!.quotaUnknown && (m!.lastAttemptAt ?? m!.checkedAt) < reset) l = { ...l, spent: undefined }
  if (l.spent || (l.restUntil ?? 0) > now) {
    const route = l.route ?? l.ep?.route
    const minUsd = route === undefined ? 1 : minUsdWarnOf(route)
    const floor = l.spent?.floor === true || (
      minUsd !== undefined && !m?.windows?.length && m?.reason !== 'INSUFFICIENT_CREDITS'
      && (m?.includedUsd ?? 0) > 0 && (m?.includedUsd ?? 0) < minUsd
    )
    const kind = !l.spent ? REST_KIND[l.restKind ?? 'fault'] : floor ? 'floor' : 'quota'
    const until = saidBack(l)
    return {
      kind, ...until !== undefined ? { until } : kind !== 'balance' && l.monthlyResetDay ? { day: l.monthlyResetDay } : {},
      ...kind === 'rate' && l.retrySource ? { source: l.retrySource } : {},
    }
  }
  const refused = m?.readFailed ? READ_REFUSED[m.reason ?? ''] : undefined
  if (refused && (l.metered || refused === 'key') && !l.answered) return { kind: refused }
  if (l.recheck === 'reading') return { kind: 'rate' }
  if (l.busy > 0) return { kind: l.busy >= l.limit ? 'full' : 'running' }
  if (!l.metered || m?.quotaUnknown) return { kind: 'ok' }
  if (!m) return { kind: 'stale', ...l.reading && { reading: true as const } }
  return { kind: m.readFailed ? 'unread' : isOld(m, now) ? 'stale' : 'ok' }
}

/** Nearest to taking work first. Several keys of an account, or accounts of a line: as long as one can work, it works. */
const NEAREST: readonly (readonly LiveStatusKind[])[] = [
  ['running'], ['ok'], ['unread', 'stale'], ['full'], ['rate', 'quota', 'floor', 'fault'], ['balance', 'key', 'signin', 'permission', 'model'],
  ['gone'], ['unset', 'login'], ['absent'], ['off'],
]
const ORDER = NEAREST.flat()
export function nearestStatus(all: readonly LiveStatus[], busy: boolean): LiveStatus {
  const place = (s: LiveStatus) => NEAREST.findIndex(kinds => kinds.includes(s.kind))
  const best = [...all].sort((a, b) => place(a) - place(b) || (a.until ?? Infinity) - (b.until ?? Infinity)
    || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))[0] ?? { kind: 'off' as const }
  return busy && place(best) <= 2 ? { kind: 'running' } : best
}

function waitOf(state: LinesState, w: Waiter, facts?: LineNow[]): LiveWait {
  const now = Date.now()
  const d = state.choose(w, now, facts)
  const { asked: since, limit: { seat } } = w
  const { on, first } = d.kind === 'take' ? { on: 'seat', first: undefined } : d
  if (first) {
    return { reason: first.place.seat === 'checking' ? 'quota_check' : 'capacity', route: first.place.line.route,
      accountWait: true, since, until: seat }
  }
  const onlyPaid = on === 'seat' && d.places.some(p => p.line.paid && !p.out) && !d.places.some(p => !p.line.paid && !p.out)
  const routes = new Set((onlyPaid ? d.places.filter(p => p.line.paid) : d.places).map(p => p.line.route))
  // Waiting for quota: `until` is when it comes back (the panel's 「等额度 HH:MM」), not the request's deadline; none
  // when no line says when.
  const until = on === 'quota' ? firstBack(d.places, now) : seat
  return {
    reason: on === 'quota' ? 'quota_reset' : on === 'rest' ? 'rate_limited'
      : d.places.some(p => p.seat === 'checking') && d.places.every(p => p.out || p.seat === 'checking') ? 'quota_check' : 'capacity',
    ...routes.size === 1 ? { route: [...routes][0]! } : {}, since, ...until === Infinity ? {} : { until },
  }
}
export function waiting(state: LinesState, id: string): LiveWait | undefined {
  const w = state.queue.find(x => x.want.sessionId === id && !x.want.aux)
  return w && waitOf(state, w)
}
export function waitDetail(state: LinesState, id: string): LiveWaitDetail | undefined {
  const at = state.queue.findIndex(x => x.want.sessionId === id && !x.want.aux)
  if (at < 0) return
  const w = state.queue[at]!, d = state.choose(w, Date.now())
  // The last seat can be on a different account. Keeping only the last good one leaves a usable alternative.
  const reserved = d.home && !d.home.out && d.places.some(p => !p.line.paid && p.seat === 'kept')
    && !d.places.some(p => !p.line.paid && p.seat === 'free')
  // Only while another subscription could take over then; a seat kept for the user is not a wait for this account.
  const first = d.kind === 'take' ? undefined : d.first
  const waitsFor = first && !reserved && d.places.some(p => p !== first.place && !p.line.paid && works(p.line, first.until))
    ? { endpointId: first.place.line.id, until: first.until } : undefined
  // Under the user's cap on all lines the official line may be closed to it as well ('kept').
  const pays = first
    ? d.places.some(p => p.line.paid && p.seat !== 'kept' && works(p.line, first.until)) ? first.until : undefined
    : !first && d.places.some(p => p.line.paid && p.seat !== 'kept') ? 0 : undefined
  return { position: at + 1, ahead: at, ...waitsFor ? { waitsFor } : {}, ...reserved ? { reserved: true as const } : {},
    ...pays !== undefined ? { paysFrom: pays } : {}, ...w.want.paidOnce ? { paidOnce: true as const } : {} }
}

const notifyWait = (state: LinesState, id: string, wait: LiveWait | undefined): void => {
  for (const receive of state.waitWatchers) { try { receive(id, wait) } catch { /* ignore */ } }
}

export function reportWaits(state: LinesState, facts: { of(model?: string): LineNow[] }): void {
  state.syncQueueSize()
  const now = new Set<string>()
  for (const w of state.queue) {
    if (w.want.aux || now.has(w.want.sessionId)) continue
    now.add(w.want.sessionId)
    const wait = waitOf(state, w, facts.of(w.want.model)), key = JSON.stringify(wait)
    if (state.reported.get(w.want.sessionId) === key) continue
    state.reported.set(w.want.sessionId, key)
    notifyWait(state, w.want.sessionId, wait)
  }
  reportGone(state)
}
/** Tell whom it concerns that a session waits no more. */
export function reportGone(state: LinesState): void {
  state.syncQueueSize()
  const here = new Set(state.queue.filter(w => !w.want.aux).map(w => w.want.sessionId))
  for (const id of [...state.reported.keys()]) {
    if (here.has(id)) continue
    state.reported.delete(id)
    notifyWait(state, id, undefined)
  }
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
/** When a line comes back, as the user reads it: 14:05, 明天 09:00, 12月20日 09:00. */
const quotaClock = (ms: number): string => {
  const d = new Date(ms), today = new Date(), day = d.toDateString()
  const prefix = day === today.toDateString() ? ''
    : day === new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).toDateString() ? '明天 '
      : `${d.getMonth() + 1}月${d.getDate()}日 `
  return `${prefix}${clock(ms)}`
}
/** Why no line can ever take a request (choose.ts noneOf), as the user is told. */
export const noneWords = (none: None, facts: readonly LineNow[], model: string | undefined): NoLine => model !== undefined && !facts.some(l => l.at)
  ? { say: NONE_WORDS.absent } : none.why === 'paused'
  ? { lines: none.lines.length, full: 0, out: (['auth', 'login', 'permission', 'region', 'model'] as const).filter(k => none.lines.some(l => l.paused === k)) }
  : { say: NONE_WORDS[none.why] }
const NONE_WORDS = {
  absent: ['现在开着的账号都没有这个模型', '请在「设置 → 模型」给账号加上它，或者在模型菜单换一个'],
  unset: ['还没加订阅账号', '请点输入栏的闪电，加一个 OpenCode Go 或 Ollama Cloud 账号'],
  signin: ['官方余额还没登录', OFFICIAL_UNSET + '，再发一次'],
  confirm: ['订阅账号还没确认', '请点输入栏的闪电，到「管理线路和账号」勾上它的确认'],
  off: ['没有开着的订阅账号', '请点输入栏的闪电，到「管理线路和账号」打开一个'],
  unfit: ['没有线路能接这条消息', '请点输入栏的闪电，到「管理线路和账号」再打开一条订阅线路'],
} as const
const NONE: ReadonlySet<string> = new Set()

/** P2-24: when no able line remains after prior subscriptions timed out silently, surface timedOutOthers on NoLine. */
export function noLineFacts(
  state: LinesState, who: ReturnType<LinesState['who']>, facts: readonly LineNow[], want: Want, now: number,
): NoLine {
  const none = noneOf(who, facts)
  if (none.why === 'signin' && want.model === undefined) {
    for (const f of facts) {
      if (!f.on || !f.paid || who.avoid.has(f.id) || (who.pick !== 'auto' && who.pick !== f.route)) continue
      const line = state.lines.get(f.id)
      if (line && state.problem(line) === 'PAYMENT_SOURCE_UNAVAILABLE') return { say: [PAYMENT_SOURCE_UNAVAILABLE, PAYMENT_RECOVERY] }
    }
  }
  if (none.why === 'unfit' && want.timedOutOthers?.length) {
    return {
      lines: want.timedOutOthers.length, full: 0, out: ['fault'],
      timedOutOthers: [...want.timedOutOthers],
      ...elsewhere(state, want, now) ? { swap: true as const } : {},
    }
  }
  if (none.why === 'off' && [...state.lines.values()].some(l => state.on(l.ep) && state.needsConsent(l))) return { say: NONE_WORDS.confirm }
  return noneWords(none, facts, want.model)
}

/** Why a request leaves without a seat (failures.ts words it). */
export function endFacts(state: LinesState, w: Waiter, { places }: Decision, now: number): NoLine {
  const who = state.who(w.want), facts = state.facts(w.want.model)
  if (!places.length) return noLineFacts(state, who, facts, w.want, now)
  // A timed-out subscription can no longer take this step, but still counts when explaining a failed handover.
  const skipped = who.exclude.size ? placesOf({ ...who, exclude: NONE }, facts, state.rule, now)
    .filter(p => !p.line.paid && p.out === 'fault' && !who.exclude.has(p.line.route) && refused(who, p.line)) : []
  const lines = [...places, ...skipped]
  const out = lines.filter(p => p.out)
  const back = out.length < lines.length ? Infinity : firstBack(out, now)
  return {
    lines: lines.length, full: lines.length - out.length, out: [...new Set(out.map(p => p.out!))],
    waitedS: Math.round((now - w.asked) / 1000), ...back < Infinity ? { back: quotaClock(back) } : {},
    ...elsewhere(state, w.want, now) ? { swap: true } : {},
    ...w.want.timedOutOthers?.length ? { timedOutOthers: [...w.want.timedOutOthers] } : {},
  }
}

/** The user picked the line, and another subscription could take the message now: only then does changing lines help. */
function elsewhere(state: LinesState, want: Want, now: number): boolean {
  const pick = state.pickOf(want.sessionId, want.model)
  return pick !== 'auto' && [...state.lines.values()].some(l => l.ep.route !== pick && !state.paid(l)
    && !want.exclude.has(l.ep.route) && !want.exclude.has(l.ep.id) && state.usable(l, want.model)
    && works(state.as(l, want.model), now)
    && l.slots.busy < state.limit(l))
}
/** When the first of these resting lines is back, as the user is told; Infinity: nobody said for any of them. */
function firstBack(out: readonly Place[], now: number): number {
  return Math.min(...out.map(({ line, back }) => {
    const at = saidBack(line)
    return at === undefined ? Infinity : at > now ? at : back
  }))
}
