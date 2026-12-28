export const BILLING_UNVERIFIED = 'BILLING_UNVERIFIED'

const OMITTED_STATUS_KINDS = new Set(['unset', 'gone', 'fault', 'permission', 'floor', 'balance'])
const OMITTED_METER_REASONS = new Set([
  'SERVICE_HTTP_403', 'SERVICE_HTTP_402', 'PROVIDER_NOT_CONFIGURED', 'PROVIDER_REMOVED',
])
const AUTH_REASONS = new Set([
  'AUTH_INVALID', 'SERVICE_HTTP_401', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED',
])
const MODEL_REASONS = new Set([
  'MODEL_NOT_CONFIGURED', 'MODEL_ABSENT', 'MODEL_NOT_FOUND', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED',
])

const isNonNegInt = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** Map internal Binding.billing to Bridge v1 leaseBilling() output (fail-closed on unmatched). */
export function mapLeaseBillingToV1(billing) {
  if (billing === 'subscription') return 'subscription'
  if (billing === 'official' || billing === 'payg') return 'payg'
  if (billing === 'unknown') return 'unknown'
  return undefined
}

/** Separate healthy subscription capacity (availableLines/lines) from free slots and session busy state. */
export function computeAvailableLinesAndSlots({ healthyCap, occupied = 0, userTotalLimit, sessionBusy = false } = {}) {
  const used = isNonNegInt(occupied) ? occupied : 0
  let cap = isNonNegInt(healthyCap) ? healthyCap : undefined
  if (cap !== undefined && isNonNegInt(userTotalLimit) && userTotalLimit > 0) {
    cap = Math.min(cap, userTotalLimit)
  }
  const available = cap === undefined ? 0 : Math.max(0, cap - used)
  return Object.freeze({
    ...(cap !== undefined && cap > 0 ? { lines: cap } : {}),
    ...(cap !== undefined ? { availableLines: cap } : {}),
    slots: Object.freeze({ limit: cap ?? 0, occupied: used, available }),
    busy: sessionBusy === true,
    officialBalanceServesT3: false,
  })
}

/** A rate limit alone does not prove that a subscription has run out. */
export function narrowMeterReasonCode(kind, meter) {
  const reason = meter?.reason?.trim()
  if (OMITTED_STATUS_KINDS.has(kind)) return
  if (reason === 'NOT_CONFIGURED' && kind !== 'signin') return

  const windows = meter?.windows
  const expiredOnly = windows?.length && !reason && windows.every(w => w.status === 'ok' && w.percent < 100)
  const hasEvidence = reason === 'QUOTA_EXHAUSTED' || reason === 'INSUFFICIENT_CREDITS' ||
    meter?.includedUsd === 0 || windows?.some(w => w.percent >= 100)
  const rateLimitedOnly = !hasEvidence && windows?.some(w => w.status === 'rate-limited')
  const exhausted = meter && !meter.eligible && !meter.readFailed && !meter.quotaUnknown && !expiredOnly && hasEvidence
  if (kind === 'rate' && !exhausted) return
  if (kind === 'key' || kind === 'signin' || AUTH_REASONS.has(reason)) return 'AUTH_INVALID'
  if (kind === 'model' || kind === 'absent' || MODEL_REASONS.has(reason)) return 'MODEL_NOT_FOUND'
  if (exhausted || (kind === 'quota' && !expiredOnly && !rateLimitedOnly)) return 'QUOTA_EXHAUSTED'
  if (reason === 'UNSUPPORTED_QUOTA_KIND') return reason
  if (OMITTED_METER_REASONS.has(reason)) return
  if (kind === 'unread' || meter?.readFailed || reason === 'METER_UNAVAILABLE' || reason === 'QUOTA_UNAVAILABLE') {
    return 'METER_UNAVAILABLE'
  }
}

function meterWithCode({ stale, resetsAt, windows, meterReasonCode, ...base }, code) {
  return {
    ...base,
    ...(stale && base.readFailed ? { stale } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(windows ? { windows: windows.map(({ resetsAt, ...w }) => resetsAt ? { ...w, resetsAt } : w) } : {}),
    ...(code ? { meterReasonCode: code } : {}),
  }
}

export function projectMeter(meter, statusKind) {
  return meterWithCode(meter, narrowMeterReasonCode(statusKind, meter))
}

export function projectAccount({ meter, meterReasonCode, ...account }) {
  const code = narrowMeterReasonCode(account.status?.kind, meter)
  return {
    ...account,
    ...(code ? { meterReasonCode: code } : {}),
    ...(meter === undefined ? {} : { meter: meterWithCode(meter, code) }),
  }
}

/** Pure, synchronous, zero-I/O Bridge v1 projection builder. Always emits officialBalanceServesT3: false. */
export function projectSubscription(input) {
  const meters = Object.fromEntries(Object.entries(input.meters ?? {})
    .filter(([, meter]) => meter !== undefined)
    .map(([route, meter]) => [route, projectMeter(meter)]))
  const capacity = computeAvailableLinesAndSlots(input)
  return {
    pick: input.pick,
    meters,
    ...(input.active === undefined ? {} : { active: { ...input.active } }),
    ...(input.lastDispatch === undefined ? {} : { lastDispatch: { ...input.lastDispatch } }),
    ...(input.lastReceipt === undefined ? {} : { lastReceipt: { ...input.lastReceipt } }),
    ...(input.lastFailureCode === undefined ? {} : { lastFailureCode: input.lastFailureCode }),
    ...(input.auxiliary === undefined ? {} : { auxiliary: input.auxiliary }),
    ...(input.waiting === undefined ? {} : { waiting: { ...input.waiting } }),
    ...(input.picked === undefined ? {} : { picked: { ...input.picked } }),
    ...(capacity.lines === undefined ? {} : { lines: capacity.lines }),
    ...(capacity.availableLines === undefined ? {} : { availableLines: capacity.availableLines }),
    ...(input.workRoutesRestricted === true ? { workRoutesRestricted: true } : {}),
    ...(input.subscriptionRoutes === undefined ? {} : { subscriptionRoutes: [...input.subscriptionRoutes] }),
    ...(input.officialBalanceEnabled === undefined ? {} : { officialBalanceEnabled: input.officialBalanceEnabled }),
    officialBalanceServesT3: false,
    ...(input.accounts === undefined ? {} : { accounts: input.accounts.map(projectAccount) }),
  }
}

/** Adapt a host's already authorized, synchronous snapshots. Never expose the owner's per-host breakdown. */
export function createBridgeV1Facade(host) {
  const facade = {
    apiVersion: 1,
    project: id => projectSubscription(host.snapshot(id)),
    view: id => host.view(id),
    pick: (...args) => host.pick(...args),
    owns: (...args) => host.owns(...args),
  }
  if (host.leaseBilling) {
    facade.leaseBilling = (...args) => mapLeaseBillingToV1(host.leaseBilling(...args))
  }
  if (host.slots) {
    facade.slots = id => {
      const { revision, epoch, sampledAt, stale, limit, held, active, uncertain, available } = host.slots(id)
      return { revision, epoch, sampledAt, stale, limit, held, active, uncertain, available: stale ? 0 : available }
    }
  }
  for (const key of ['followPick', 'linesVersion', 'onLinesChanged', 'officialBalanceEnabled',
    'refresh', 'observeDispatch', 'observeWait']) {
    if (typeof host[key] === 'function') facade[key] = (...args) => host[key](...args)
  }
  return Object.freeze(facade)
}
