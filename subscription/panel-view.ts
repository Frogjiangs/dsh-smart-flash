/** What people are shown: every line on the panel, what a waiting message waits for, why one left without a seat. */
import { ADDRESS_CODES, ADDRESS_ISSUES, isAddressIssue } from './address-issues.ts'
import type { LimitSource } from '../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, isAllowedChannel, isOfficialBalanceRoute, planGuideRef } from './channels.ts'
import { DEFAULT_WEIGHT, backOf, homeOf, leaves, noneOf, pickedNext, placesOf, preview, refused, works, type Decision, type LineNow, type None, type Place, type Preview } from './choose.ts'
import { belowMinimum, SMALL_WINDOW } from './compaction.ts'
import { activeAfterEdits } from './active-requests.ts'
import { freeInLine, groupStats, totalSeats } from './choose-share.ts'
import { BINDING_HELP, BINDING_MISMATCH, OFFICIAL_UNSET, PAYMENT_RECOVERY } from './contracts.ts'
import type {
  LiveAccountMeter, LiveChannelInfo, LiveEndpointStatus, LiveGroupCache, LiveGroupStatus, LiveMeter, LiveSharePolicy, LiveStatus, LiveView, LiveWaitDetail,
} from './contracts.ts'
import { peakKeyFor } from './double-hours.ts'
import { CATALOG_UNREADABLE_REASON, CHECK_PLAN, NOT_IN_DSH, OFFICIAL_EMPTY, PAUSED, PAYMENT_RECORD_BUSY, PAYMENT_RECORD_UNAVAILABLE, PAYMENT_SOURCE_UNAVAILABLE, READ_AGAIN, RESTING, type NoLine } from './failures.ts'
import { READ_REFUSED, isOld, saidBack, nearestStatus, statusOf, mismatchedBinding } from './line-health-helpers.ts'
export { nearestStatus, statusOf }
import { CACHE_WINDOW, type Line, type LinesState, type LiveWait, type Sess, type Waiter, type Want } from './lines-state.ts'
import { MANUAL_WORDS, manualStep, withoutManual } from './manual-models.ts'
import { sharePolicy } from './owner-settings.ts'
import { isUnverifiablePlan, peakHoursFor, UNVERIFIABLE_PLAN } from './profiles/builtin.ts'
import { readHold } from './quota-adapters/read-hold.mjs'
import { receiptProjection } from './receipt-binding.ts'
import { WORK_SESSION_PREFIX, followersOf, peekSess } from './sessions.ts'

export { noteSentAccount } from './receipt-binding.ts'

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
  const key = peakKeyFor(route, quota, now, model)
  if (key === undefined) return {}
  const date = new Date(now), hour = date.getUTCHours()
  const range = peakHoursFor(key)?.find(([from, to]) => from <= hour && hour < to)
  return { peakMultiplier: 2, ...range ? { peakEndsAt: date.setUTCHours(range[1], 0, 0, 0) } : {} }
}

function explainIdle(accounts: LiveAccountMeter[], groups: LiveGroupStatus[], channels: LiveChannelInfo[],
  policy: LiveSharePolicy, places: readonly Place[], next: { pick: string; group?: string; kept?: string; peak?: string }): void {
  const subscriptions = new Set(channels.filter(c => c.billing === 'subscription').map(c => c.id))
  const subs = accounts.filter(a => subscriptions.has(a.route)), usable = subs.filter(a => a.usable)
  const first = policy.order.find(id => usable.some(a => a.group === id)) ?? usable[0]?.group
  for (const a of subs) {
    if (a.inFlight !== 0 || a.status?.confirm || a.status?.billing || a.status?.usagePending || a.status?.bindingMismatch) continue
    const kind = a.status?.kind
    // Not used only until its quota is read again, which its own word says.
    if (!a.usable && (kind === 'stale' || kind === 'unread')) continue
    if (kind === 'quota' || kind === 'floor') a.idleReason = 'quota'
    else if (kind === 'rate') a.idleReason = 'rate'
    else if (!a.usable || kind === 'fault' || kind === 'key' || kind === 'permission' || kind === 'signin') a.idleReason = 'fault'
    else if (a.group === next.group || a.route === next.pick) continue
    else if (policy.mode === 'ratio' && (policy.weights[a.group] ?? DEFAULT_WEIGHT) === 0) a.idleReason = 'weight-0'
    else if (groups.find(g => g.id === a.group)?.speed?.quality === 'degraded') a.idleReason = 'slow'
    else if (a.group === next.peak) a.idleReason = 'peak-2x'
    else if (policy.mode === 'order' && first !== a.group) a.idleReason = 'order'
    else if (next.kept !== undefined && next.kept !== a.group) a.idleReason = 'sticky'
    else if (places.some(p => p.line.group === a.group && p.seat === 'kept')) a.idleReason = 'reserved'
  }
}

/** `model`: the conversation's, when it is not Flash 1214. Everything said about a line is about that one. */
export function view(state: LinesState, sessionId: string, model?: string, earlier?: (id: string) => Sess['account']): LinesView {
  const now = Date.now()
  const s = peekSess(state, sessionId)
  const pick = state.pickOf(sessionId, model)
  const pools = state.sharedLimits(), poolOf = (id: string) => pools.get(id)?.id ?? id
  const lines = [...state.lines.values()].map(l => state.as(l, model)), facts = state.facts(model, undefined, pools)
  // Use the same account and per-key bounds as admission. Preserve the per-group controls.
  const stats = groupStats(facts), byId = new Map(facts.map(l => [l.id, l]))
  // The same key can be full through a sibling, even when this row has zero requests.
  const fits = (l: Line) => !belowMinimum(byId.get(l.ep.id)?.window)
  const atCapacity = (l: Line): boolean => freeInLine(byId.get(l.ep.id)!, stats) === 0
  const sumCap = (subset: readonly Line[]): number => totalSeats(subset.map(l => byId.get(l.ep.id)!), stats)
  const effGroup = (gid: string): number => sumCap(lines.filter(l => l.ep.group === gid && l.ep.enabled))
  const source = (l: Line): LimitSource => l.fixed !== undefined ? 'user' : l.limit !== l.ep.limit || state.groupLearned.has(l.ep.group)
    || state.groupLearned.has(pools.get(l.ep.group)?.tag ?? '') ? 'learned'
    : l.ep.limitSource ?? (state.d.registry.get(l.ep.route)?.limitSource === 'official' ? 'official' : 'default')
  const resetDays = new Map(state.plan.groups.flatMap(g => g.monthlyResetDay === undefined ? [] : [[g.id, { monthlyResetDay: g.monthlyResetDay }]]))
  const resetDayOf = (group: string): { monthlyResetDay?: number } => resetDays.get(group) ?? {}
  const statuses = new Map(lines.map(l => {
    const problem = state.problem(l, model)
    // A deleted custom account has no registered route. Keep it visible even when normalization switched it off.
    if (problem === 'PROVIDER_REMOVED' && !DEFAULT_REGISTRY.get(l.ep.route)) return [l, { kind: 'gone' } as LiveStatus] as const
    return [l, statusOf({
      ...l, busy: l.slots.busy, limit: state.limit(l), atCapacity: atCapacity(l), on: state.on(l.ep), problem, manual: manualStep(state, l, model),
      insufficient: state.paid(l) && state.insufficient !== undefined, confirm: state.needsConsent(l),
      metered: !state.paid(l) && state.d.registry.get(l.ep.route)?.quota !== 'none', ...resetDayOf(l.ep.group),
    }, now)] as const
  }))
  const statusFor = (own: readonly Line[]) => nearestStatus(own.map(l => statuses.get(l)!), own.some(l => l.slots.busy > 0))
  const shown = (m: LiveMeter): LiveMeter => isOld(m, now) ? { ...m, stale: true } : { ...m }
  const endpoints: LiveEndpointStatus[] = lines.map(l => {
    const usable = fits(l) && state.usable(l, model)
    // On and confirmed, but nothing is sent before its quota is read again. That is a rest, not 「已停用」. A plan with nothing
    // to read or to confirm (Ark) can never be proven and stays off.
    const provable = DEFAULT_REGISTRY.get(l.ep.route)?.catalog?.overageConsent !== undefined || state.d.registry.get(l.ep.route)?.quota !== 'none'
    const held = !usable && provable && state.on(l.ep) && !state.needsConsent(l) && state.needsProof(l) && state.safeTarget(l, model) !== undefined
    const inUse = usable || held
    // Not in DSH yet (「未接入」, the panel's 「去「设置 → 模型」加账号」) and paused lines are a fault to fix, not 「已停用」.
    const notSetUp = !usable && (state.notSetUp(l, model) || (!fits(l) && state.on(l.ep)))
    const paused = inUse ? l.paused : undefined
    const resting = inUse && paused === undefined && (l.restUntil > now || l.spent !== undefined)
    const retryAt = backOf(l, now)
    const offInsuff = state.paid(l) && state.insufficient !== undefined
    const status = statuses.get(l)!
    const reason = status.paymentSourceUnavailable ? PAYMENT_SOURCE_UNAVAILABLE
      : status.windowTooSmall ? SMALL_WINDOW[0]
      : status.addressIssue ? ADDRESS_ISSUES[status.addressIssue][0]
      : status.bindingMismatch ? BINDING_MISMATCH
      : offInsuff ? OFFICIAL_EMPTY : notSetUp ? ['gone', 'unset', 'login'].includes(status.kind) ? NOT_IN_DSH : state.problem(l, model) === 'CATALOG_UNREADABLE' ? CATALOG_UNREADABLE_REASON : undefined
      : paused ? PAUSED[paused] : resting && !status.billing && !status.usagePending ? RESTING[l.spent ? 'quota' : l.restKind ?? 'fault'] : undefined
    const gl = effGroup(l.ep.group), groupInFlight = pools.get(l.ep.group)?.busy ?? state.groupBusy(l.ep.group)
    return {
      ...l.ep, limit: state.limit(l), limitMode: state.paid(l) || l.fixed !== undefined ? 'fixed' : 'auto', limitSource: source(l),
      inFlight: l.slots.busy, groupInFlight, groupLimit: gl,
      state: notSetUp || paused || resting || held ? 'cooldown' : !usable ? 'disabled' : atCapacity(l) ? 'full' : 'ready',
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
      ...pools.has(g.id) ? { capacityGroup: poolOf(g.id), capacityLimit: pools.get(g.id)!.limit, capacityBusy: pools.get(g.id)!.busy } : {},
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
    const on = own.filter(l => fits(l) && state.usable(l, model))
    const enabled = own.some(l => state.on(l.ep))
    const pending = ch.catalog?.overageConsent ? own.filter(l => state.consent.pending(l.ep.id)).map(l => l.ep.id) : []
    return [{
      id: route, name: ch.name, shortName: ch.shortName, billing: state.billing(route), quota: ch.quota,
      ...(ch.enrollment ? { enrollment: ch.enrollment } : {}), ...(ch.overageWarning ? { overageWarning: ch.overageWarning } : {}),
      ...(ch.catalog?.overageConsent ? { overageConsent: { kind: ch.catalog.overageConsent,
        confirmed: own.filter(l => state.consent.has(l.ep.id)).map(l => l.ep.id), ...pending.length ? { pending } : {} } } : {}),
      ...peakInfo(route, ch.quota, now, model), ...planGuideRef(ch),
      enabled, ...route === OFFICIAL_BALANCE_ROUTE && enabled ? { paidApproved: true } : {},
      limit: sumCap(on) || sumCap(own) || ch.defaultLimit,
      limitSource: own[0] ? source(own[0]) : ch.limitSource,
      usable: sumCap(on.filter(l => works(l, now))),
      ...ch.defaultProvider ? { defaultProvider: ch.defaultProvider } : {},
    }]
  })
  const t3View = !sessionId.trim() || state.isSubscriptionOnly(sessionId) || sessionId.startsWith(WORK_SESSION_PREFIX)
  const manual = facts.find(l => l.paymentHold)
  const pays = !t3View && model === undefined && !manual
  const next = preview(facts, state.rule, now, pays, model)
  const accountReceipts = receiptProjection(state, s.receipts)
  const accounts: LiveAccountMeter[] = state.plan.groups.flatMap(g => {
    if (!state.allowedRoute(g.route)) return []
    const own = lines.filter(l => l.ep.group === g.id && state.on(l.ep))
    if (!own.length) return []
    // Retain each group's identity for warming, routing settings and conversation history.
    const pool = pools.get(g.id)
    const peers = pool ? lines.filter(l => pool.groups.has(l.ep.group) && state.on(l.ep)) : own
    const meter = accountReceipts.accountMeter(own, peers)
    return [{
      route: g.route, group: g.id, label: g.label, endpointIds: own.map(l => l.ep.id), ...meter ? { meter: shown(meter) } : {}, status: statusFor(own), ...resetDayOf(g.id),
      limit: sumCap(own), limitSource: source(own[0]!), inFlight: own.reduce((n, l) => n + l.slots.busy, 0),
      usable: own.some(l => fits(l) && state.usable(l, model) && works(l, now)),
      ...own.some(l => l.ep.id === next?.line.id) ? { autoNext: true as const } : {},
    }]
  })
  const totalLimit = sumCap(lines.filter(l => fits(l) && state.usable(l, model)))
  const totalUsableLimit = sumCap(lines.filter(l => fits(l) && state.usable(l, model) && works(l, now)))
  const totalInFlight = state.seats.size
  const userTotal = state.modes.totalLimit
  const atTotalCap = userTotal !== undefined && totalInFlight >= userTotal
  const queuedByTotalCap = atTotalCap ? state.queue.filter(w => !w.want.aux).length : 0
  // Mirror acquire's history preference without reviving removed accounts or reserving a slot.
  const prior = !s.account && !s.sent && sessionId ? earlier?.(sessionId) : undefined
  const account = s.account ?? (prior && !state.left.has(`${prior.id} ${prior.provider}`) ? prior : undefined)
  const home = pick === 'auto' ? homeOf(account, facts) : undefined
  const kept = home && works(home, now) ? home : undefined
  // Predict a switch only for an idle foreground conversation. A peak multiplier does not by itself imply a switch.
  const bgView = t3View || s.follow !== undefined
  const size = account?.inputTokens
  const change = !bgView && kept && ![...state.seats].some(x => x.sessionId === sessionId && !x.warmEndpoint)
    ? leaves(account, facts, state.rule, now, pays, model, size, state.declinedRoute(sessionId, model, size)) : undefined
  const preferred = change ?? kept
  const pickedTarget = pick !== 'auto' && !bgView
    ? pickedNext(pick, account, facts, state.rule, now, pays, model, size, state.declinedRoute(sessionId, model, size)) : undefined
  const policy = sharePolicy(state)
  const waiter = state.queue.find(w => !w.want.aux && w.want.sessionId === sessionId && w.want.model === model)
  explainIdle(accounts, groups, channels, policy, waiter ? state.choose(waiter, now, facts).places : [], {
    pick, group: pick === 'auto' ? preferred?.group ?? next?.line.group : pickedTarget?.group,
    kept: change ? undefined : kept?.group, peak: change?.why === 'peak' ? kept?.group : undefined,
  })
  const picked = s.picked?.by === 'fallback' ? undefined : s.picked
  const followers = followersOf(state, sessionId, model)
  const message = s.picked?.by === 'fallback' ? s.picked.note : undefined
  const shareBad = state.unreadableSettings.has('share'), modesBad = state.unreadableSettings.has('modes')
  const settingsNotice = shareBad && modesBad ? '分流和并发设置读不了，已用默认'
    : shareBad ? '分流设置读不了，已用默认'
    : modesBad ? '并发设置读不了，已用默认'
    : undefined
  return {
    revision: state.version, ...manual ? { manualPaymentFor: manual.route } : {},
    ...isAddressIssue(manual?.paymentHold) ? { manualPaymentIssue: manual.paymentHold } : {},
    ...pays && pick === 'auto' && facts.some(l => l.on && l.at && isOfficialBalanceRoute(l.route)) ? { autoMayBill: true as const } : {},
    endpointPlan: structuredClone(state.plan), endpoints, groups, pick, ...picked ? { picked: { ...picked } } : {},
    ...s.last ? { active: s.last } : {}, meters,
    routeStatus: Object.fromEntries(routes.map(r => [r, statusFor(lines.filter(l => l.ep.route === r))])),
    ...preferred ? { preferredEndpoint: preferred.id } : {}, ...prior ? { earlierSubscription: true as const } : {},
    ...pickedTarget ? { pickedEndpoint: pickedTarget.id } : {},
    ...followers ? { followers } : {},
    receipts: accountReceipts.receipts(),
    channels, accounts,
    capacity: {
      totalUsableLimit, atTotalCap, queuedByTotalCap, ...activeAfterEdits(state, poolOf),
      totalLimit, totalInFlight, totalEffectiveLimit: userTotal === undefined ? totalLimit : Math.min(totalLimit, userTotal),
      ...userTotal === undefined ? {} : { userTotalLimit: userTotal },
    },
    ...(state.d.store.unreadable || state.d.store.needsRebuild) ? { endpointsLocked: true } : {},
    ...state.d.store.newerFormat ? { endpointsNewerFormat: true } : {},
    ...settingsNotice ? { settingsNotice } : {},
    ...message ? { message } : {},
    sharePolicy: policy,
    ...next ? { nextAuto: {
      route: next.line.route, group: next.line.group, label: state.plan.groups[next.line.groupAt]?.label ?? next.line.id,
      reason: (next.pct === undefined ? '' : `本月还剩 ${fmtRemainPct(next.pct)}，`) + (next.nth ? `排第 ${next.nth}，` : '') + NEXT_WORDS[next.why],
    } } : {},
  }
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
  if (d.kind === 'wait' && d.keyWait) return { reason: on === 'rest' ? 'rate_limited' : 'capacity', since, until: d.wakeAt }
  const onlyPaid = on === 'seat' && d.places.some(p => p.line.paid && !p.out) && !d.places.some(p => !p.line.paid && !p.out)
  const routes = new Set((onlyPaid ? d.places.filter(p => p.line.paid) : d.places).map(p => p.line.route))
  // Promise a reset time only for a quota known to be exhausted.
  const checking = on === 'quota' && d.places.every(unread)
  const until = on === 'quota' && !checking ? firstBack(d.places.filter(p => !held(p) && !unread(p)), now) : seat
  return {
    reason: checking ? 'quota_check' : on === 'quota' ? 'quota_reset' : on === 'rest' ? 'rate_limited'
      : d.places.some(p => p.seat === 'checking') && d.places.every(p => p.out || p.seat === 'checking') ? 'quota_check' : 'capacity',
    ...routes.size === 1 ? { route: [...routes][0]! } : {}, since, ...until === Infinity ? {} : { until },
  }
}
export function waiting(state: LinesState, id: string): LiveWait | undefined {
  const w = state.queue.find(x => x.want.sessionId === id && !x.want.aux)
  return w && waitOf(state, w)
}
// The same local journal can be unreadable during subscription-only work. Mention it only for a relevant paid route.
function heldForPaymentRecord(state: LinesState, want: Want): boolean {
  if (!want.paymentRecordUnavailable || want.workRoutes || state.isSubscriptionOnly(want.sessionId)) return false
  const pick = state.pickOf(want.sessionId)
  return (pick === 'auto' || isOfficialBalanceRoute(pick)) && [...state.lines.values()].some(line =>
    isOfficialBalanceRoute(line.ep.route) && state.usable(line))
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
  if (d.kind === 'wait' && d.keyWait) return { position: at + 1, ahead: at, keyWait: true, paysFrom: d.wakeAt }
  const pays = first
    ? d.places.some(p => p.line.paid && p.seat !== 'kept' && works(p.line, first.until)) ? first.until : undefined
    : !first && d.places.some(p => p.line.paid && p.seat !== 'kept') ? 0 : undefined
  const holds = d.kind !== 'take' && d.on === 'quota' && d.places.some(p => held(p) || unread(p))
    ? { billing: d.places.some(held), unread: d.places.some(unread), exhausted: d.places.some(p => !held(p) && !unread(p)) } : undefined
  return { position: at + 1, ahead: at, ...holds ? { quotaHolds: holds } : {}, ...waitsFor ? { waitsFor } : {}, ...reserved ? { reserved: true as const } : {},
    ...heldForPaymentRecord(state, w.want)
      ? { paymentRecordUnavailable: true as const, ...w.want.paymentRecordBusy ? { paymentRecordBusy: true as const } : {} }
      : { ...pays !== undefined ? { paysFrom: pays } : {}, ...w.want.paidOnce ? { paidOnce: true as const } : {} } }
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
  ...ADDRESS_ISSUES,
  absent: ['现在开着的账号都没有这个模型', '请在「设置 → 模型」给账号加上它，或者在模型菜单换一个'],
  unset: ['还没加订阅账号', '请点输入栏的闪电，加一个 OpenCode Go 或 Ollama Cloud 账号'],
  linkable: ['DSH 里已有可接入的订阅账号', '请点输入栏的闪电 →「加账号」，在「已有账号」里核对密钥并接入'],
  signin: ['官方余额还没登录', OFFICIAL_UNSET + '，再发一次'],
  confirm: ['订阅账号还没确认', '请点输入栏的闪电，到「管理线路和账号」勾上它的确认'],
  postpaid: ['订阅账号没通过预付费核实，暂时不用它', '请到服务商那里核对账号类型，换成预付费后再点输入栏的闪电，点右上角「刷新用量」，然后再发一次'],
  billing: ['订阅账号的计费状态需要核对', CHECK_PLAN],
  terms: ['订阅账号的套餐或余额不符合要求，暂时不用它', '请点输入栏的闪电，到「管理线路和账号」看它的提示'],
  key: ['订阅账号的密钥无效，暂时不用它', '请到 DSH「设置 → 模型」核对密钥，改好后再发一次'],
  'usage-key': ['查用量的管理密钥无效，暂时不用这个账号', '请点输入栏的闪电，到「管理线路和账号」更换它的管理密钥'],
  refused: ['服务商拒绝了用量查询，暂时不用这个账号', '请到服务商控制台核对账号状态和密钥权限，然后刷新用量'],
  binding: [BINDING_MISMATCH, BINDING_HELP], window: SMALL_WINDOW,
  unproven: ['订阅账号还没通过核实，暂时不用它', READ_AGAIN],
  unsupportedBinding: [BINDING_MISMATCH, UNVERIFIABLE_PLAN],
  unsupported: [UNVERIFIABLE_PLAN, '请点输入栏的闪电，添加其他可用的订阅账号'],
  off: ['没有开着的订阅账号', '请点输入栏的闪电，到「管理线路和账号」打开一个'],
  unfit: ['没有线路能接这条消息', '请点输入栏的闪电，到「管理线路和账号」再打开一条订阅线路'], ...MANUAL_WORDS,
} as const
const NONE: ReadonlySet<string> = new Set()

/** What keeps the subscriptions from taking anything, nearest to working first. */
const HOLDS = ['confirm', 'postpaid', 'billing', 'terms', 'key', 'usage-key', 'refused', ...ADDRESS_CODES, 'binding', 'window', 'unproven', 'choose', 'tick', 'consent', 'add', 'absent', 'off', 'unsupportedBinding', 'unsupported'] as const
/** DSH holds no account for the row. Go and Ollama have one from the start, switched on, whether or not the user has a plan. */
const NO_ACCOUNT: ReadonlySet<string | undefined> = new Set(['PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED', 'SUBSCRIPTION_ONLY'])
const NO_MODEL: ReadonlySet<string | undefined> = new Set(['MODEL_NOT_CONFIGURED', 'MODEL_ABSENT'])
function holdOf(state: LinesState, l: Line, model: string | undefined): typeof HOLDS[number] | undefined {
  const problem = state.problem(l, model), manual = manualStep(state, l, model)
  if (state.paid(l) || NO_ACCOUNT.has(problem)) return undefined
  if (!state.on(l.ep)) return isUnverifiablePlan(l.ep.route) ? 'unsupported' : 'off'
  if (isAddressIssue(problem)) return isUnverifiablePlan(l.ep.route) ? 'unsupportedBinding' : problem
  if (mismatchedBinding(problem)) return isUnverifiablePlan(l.ep.route) ? 'unsupportedBinding' : 'binding'
  if (isUnverifiablePlan(l.ep.route)) return 'unsupported'
  if (problem === 'WINDOW_TOO_SMALL') return 'window'
  if (NO_MODEL.has(problem) && !manual) return 'absent'
  // Confirming helps neither an account that is not prepaid nor one whose address or key entry in DSH does not fit the plan.
  const why = l.meter?.readFailed ? l.meter.reason : undefined, held = readHold(why, state.d.registry.get(l.ep.route)?.quota)
  if (held === 'billing') return DEFAULT_REGISTRY.get(l.ep.route)?.catalog?.requirePrepaid ? 'postpaid' : 'billing'
  if (held === 'terms' || held === 'refused') return held
  if (problem === undefined && state.needsConsent(l)) return 'confirm'
  return held ?? (READ_REFUSED[why ?? ''] === 'key' && !l.answered ? 'key' : manual && manual !== 'fault' ? manual : 'unproven')
}
/** No subscription can take it, none is paused: what is left to do. It only words the refusal, the router has decided. */
function holdWords(state: LinesState, { model, workRoutes }: Want, pick: string): NoLine {
  const lines = [...state.lines.values()].filter(l => !workRoutes || workRoutes.has(l.ep.route))
  // A legacy plan cannot be repaired by editing a different account on another route.
  const selected = isUnverifiablePlan(pick) ? lines.filter(l => l.ep.route === pick) : []
  const holds = new Set((selected.length ? selected : lines).map(l => holdOf(state, l, model)))
  const locked = state.d.store.unreadable || state.d.store.needsRebuild
  return { say: NONE_WORDS[HOLDS.find(h => holds.has(h)) ?? (locked ? 'off' : state.d.hasLinkable?.(workRoutes) ? 'linkable' : 'unset')] }
}

/** P2-24: when no able line remains after prior subscriptions timed out silently, surface timedOutOthers on NoLine. */
export function noLineFacts(
  state: LinesState, who: ReturnType<LinesState['who']>, facts: readonly LineNow[], want: Want, now: number,
): NoLine {
  const manual = facts.find(l => l.paymentHold)
  if (manual && (who.pick === 'auto' || who.pick === manual.route) && !want.workRoutes && !want.timedOutOthers?.length
    && !facts.some(f => f.on && !f.paid && f.at)) {
    if (isAddressIssue(manual.paymentHold)) return { say: NONE_WORDS[manual.paymentHold] }
    return { say: ['千帆个人版尚未核实 Flash 1214，这条消息没有使用官方余额',
      '若套餐包含 Flash 1017，请在 DSH「设置 → 模型」添加 deepseek-v4.1-flash-1017 并手动选择'] }
  }
  if (heldForPaymentRecord(state, want)) return { say: want.paymentRecordBusy ? PAYMENT_RECORD_BUSY : PAYMENT_RECORD_UNAVAILABLE }
  const none = withoutManual(state, noneOf(who, facts), want.model)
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
  if (none.why === 'unset' || none.why === 'off') return holdWords(state, want, who.pick)
  return noneWords(none, facts, want.model)
}

/** An account stopped over its billing does not come back when its quota does. */
const held = (p: Place): boolean => p.out === 'quota' && p.line.spent?.billing === true
const unread = (p: Place): boolean => p.out === 'quota' && p.line.spent?.unread === true
/** Why a request leaves without a seat (failures.ts words it). */
export function endFacts(state: LinesState, w: Waiter, { places }: Decision, now: number): NoLine {
  const facts = state.facts(w.want.model), who = state.who(w.want, facts)
  if (!places.length || heldForPaymentRecord(state, w.want)) return noLineFacts(state, who, facts, w.want, now)
  // A timed-out subscription can no longer take this step, but still counts when explaining a failed handover.
  const skipped = who.exclude.size ? placesOf({ ...who, exclude: NONE }, facts, state.rule, now)
    .filter(p => !p.line.paid && p.out === 'fault' && !who.exclude.has(p.line.route) && refused(who, p.line)) : []
  const lines = [...places, ...skipped]
  const out = lines.filter(p => p.out)
  // One not read since the restart may be back at the next reading: like a full one, it leaves no earliest time to give.
  const back = out.length < lines.length || out.some(unread) ? Infinity : firstBack(out.filter(p => !held(p)), now)
  return {
    lines: lines.length, full: lines.length - out.length, out: [...new Set(out.map(p => held(p) ? 'plan' : unread(p) ? 'unread' : p.out!))],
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
    && !belowMinimum(state.d.contextWindow?.(l.ep, want.model)) && works(state.as(l, want.model), now)
    && l.slots.busy < state.limit(l))
}
/** When the first of these resting lines is back, as the user is told; Infinity: nobody said for any of them. */
function firstBack(out: readonly Place[], now: number): number {
  return Math.min(...out.map(({ line, back }) => {
    const at = saidBack(line)
    return at === undefined ? Infinity : at > now ? at : back
  }))
}
