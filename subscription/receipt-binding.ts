import { DEFAULT_REGISTRY } from './channels.ts'
import { meterSource } from './line-health.ts'
import type { LinesState } from './lines-state.ts'
import type { KeyHealth, Line, Receipt } from './lines-types.ts'
import { quotaDisplayModeOf } from './profiles/builtin.ts'

// A label can change while the conversation is open. A row ID can also be reused by another person.
// Keep the in-memory binding next to the receipt, never in the data the panel receives.
const accountsAtSend = new WeakMap<Receipt, {
  acct: Line['acct']; group: string; key?: KeyHealth; epoch: number; label: string; main: boolean; observedRevision: number
}>()

export function noteSentAccount(state: LinesState, line: Line, row: Receipt): void {
  const { group, route, label, id } = line.ep
  const main = group === route + '-main' && id === route + '-1' && label === DEFAULT_REGISTRY.get(route)?.name
    && state.plan.groups.some(g => g.id === group && (g.label === '默认额度组' || g.label === '默认账号'))
    && state.plan.groups.some(g => g.route === route && g.id !== group)
  const binding = state.replay.seen.get(id)
  accountsAtSend.set(row, {
    acct: line.acct, group, key: binding?.key, epoch: binding?.rekeyed ?? 0, label, main,
    observedRevision: state.storedPlan.revision,
  })
}

function displayedReceipt(state: LinesState, row: Receipt, meteredKeys: ReadonlyMap<string, KeyHealth>): Receipt {
  const copy = { ...row }, at = accountsAtSend.get(row)
  if (!at || row.state === 'unsent') return copy
  copy.label = at.label
  if (at.main) copy.defaultAccount = true
  const line = state.lines.get(row.endpointId)
  if (!line || state.d.store.unreadable || state.d.store.incomplete) return copy
  const epoch = state.replay.seen.get(row.endpointId)?.rekeyed ?? 0
  if (line.acct !== at.acct || line.ep.group !== at.group || epoch > at.epoch) copy.bindingChanged = true
  // If a peer made several unseen edits, it could have deleted and re-created the same row.
  // Consecutive verified renames retain their earlier binding revision.
  else if (epoch === at.epoch && state.storedPlan.revision >= at.observedRevision
    && state.bindingRevision <= at.observedRevision + 1) {
    at.observedRevision = state.storedPlan.revision
    if (line.ep.label !== at.label) copy.currentLabel = line.ep.label
    if (at.key && meteredKeys.get(row.endpointId) === at.key) copy.bindingChanged = false
  }
  return copy
}

/** Find the credential behind the account meter the panel shows, without returning its identity. */
export function receiptProjection(state: LinesState, rows: readonly Receipt[] = []) {
  const supportsMoneyEstimate = (route: string) => {
    const channel = state.d.registry.get(route)
    return channel?.core === true && channel.billing === 'subscription' && quotaDisplayModeOf(route, false) === 'money'
  }
  const meteredKeys = new Map<string, KeyHealth>()
  const estimates = rows.some(r => r.state !== 'unsent' && accountsAtSend.get(r)?.key && supportsMoneyEstimate(r.route))
  const bindings = estimates && !state.d.store.unreadable && !state.d.store.incomplete
    ? state.readBindings?.(state.plan.endpoints) ?? [] : []
  const current = new Map(bindings.flatMap(binding => {
    const { id, route, ref, url, provider } = binding
    if (!supportsMoneyEstimate(route)) return []
    const seen = state.replay.seen.get(id)
    return seen?.key && seen.sig === JSON.stringify([provider, route, ref, url])
      ? [[id, { key: seen.key, epoch: seen.rekeyed, route, provider, url }]] as const : []
  }))

  return {
    accountMeter(own: readonly Line[], peers: readonly Line[]) {
      const newest = peers.flatMap(l => l.meter ? [{ id: l.ep.id, meter: l.meter }] : [])
        .sort((a, b) => +!!a.meter.readFailed - +!!b.meter.readFailed || b.meter.checkedAt - a.meter.checkedAt)[0]
      if (!newest) return
      const from = current.get(newest.id), evidence = meterSource(newest.meter)
      // A capacity pool can include several different credentials. Use the one that supplied this meter.
      if (from && evidence?.route === from.route && evidence.provider === from.provider
        && evidence.rekeyed === from.epoch && (!from.url || evidence.baseURL === from.url.replace(/\/$/, ''))) {
        for (const line of own) if (current.get(line.ep.id)?.key === from.key) meteredKeys.set(line.ep.id, from.key)
      }
      return newest.meter
    },
    receipts: () => rows.map(row => displayedReceipt(state, row, meteredKeys)),
  }
}
