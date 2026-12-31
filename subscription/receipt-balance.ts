import type { LiveReceiptExt, LiveViewExt } from './client-live-helpers.ts'
import { DEFAULT_REGISTRY } from './channels.ts'
import { OLLAMA_PROVIDER } from './profiles/builtin.ts'
import { allowanceReport, type PlanCapacity } from './receipt-allowance.ts'

type Account = LiveViewExt['accounts'][number]

export type BalanceCapacity = {
  group: string
  label: string
  checkedAt: number
  expiresAt: number
  remaining: number
  allowance?: number
  plan: PlanCapacity
}

// The panel considers a quota reading old after two 60-second refresh intervals.
const FRESH_MS = 120_000

function confirmed(status: Account['status'], empty: boolean): boolean {
  if (!status || status.confirm || status.bindingMismatch || status.addressIssue
    || status.chatDenied || status.billing || status.usagePending) return false
  return status.kind === 'ok' || status.kind === 'running' || status.kind === 'full'
    || (empty && status.kind === 'quota')
}

function budgetOf(account: Account, now: number) {
  const { meter } = account
  if (!meter || meter.stale || meter.readFailed || meter.quotaUnknown || meter.billingUnverified || meter.windows?.length) return
  const { checkedAt, includedUsd: remaining, allowanceUsd: allowance } = meter
  if (!Number.isSafeInteger(checkedAt) || checkedAt <= 0 || checkedAt > now) return
  const expiresAt = Math.min(checkedAt + FRESH_MS + 1, meter.resetsAt === undefined ? Infinity : Date.parse(meter.resetsAt))
  if (!(now < expiresAt)) return
  if (remaining === undefined || !Number.isFinite(remaining) || remaining < 0) return
  if (allowance !== undefined && (!Number.isFinite(allowance) || allowance < remaining)) return
  if (remaining > 0 && (!meter.eligible || !account.usable)) return
  return { checkedAt, expiresAt, remaining, ...allowance === undefined ? {} : { allowance } }
}

type Wallet = Omit<BalanceCapacity, 'plan' | 'label'> & { route: string; endpoints: Map<string, Account> }

/** Separate account rows can share the very same meter. Only the host knows which ones. */
function walletsOf(view: LiveViewExt, now: number) {
  const owners = new Map(view.groups?.map(g => [g.id, g.capacityGroup]))
  const wallets = new Map<string, Wallet | null>()
  for (const account of view.accounts ?? []) {
    const { route, group, endpointIds } = account
    if (DEFAULT_REGISTRY.get(route)?.defaultProvider !== OLLAMA_PROVIDER || !endpointIds?.length) continue
    const budget = budgetOf(account, now)
    if (!budget) continue
    const empty = budget.remaining === 0
    if (!confirmed(account.status, empty)) continue
    const consent = view.channels.find(channel => channel.id === route)?.overageConsent
    const owner = owners.get(group) ?? group
    const wallet = wallets.get(owner)
    if (wallet === null) continue
    if (wallet && (wallet.route !== route || wallet.checkedAt !== budget.checkedAt || wallet.expiresAt !== budget.expiresAt
      || wallet.remaining !== budget.remaining || wallet.allowance !== budget.allowance)) {
      wallets.set(owner, null)
      continue
    }
    const endpoints = wallet?.endpoints ?? new Map<string, Account>()
    for (const ep of view.endpoints) {
      if (ep.route !== route || ep.group !== group || !endpointIds.includes(ep.id) || !ep.enabled || ep.state === 'disabled') continue
      if (!confirmed(ep.status, empty) || (consent && (!consent.confirmed.includes(ep.id) || consent.pending?.includes(ep.id)))) continue
      endpoints.set(ep.id, account)
    }
    if (!wallet) wallets.set(owner, { ...budget, group: owner, route, endpoints })
  }
  return wallets.values()
}

/** Pair this chat's measured usage with one account's included USD. */
export function balanceCapacity(view: LiveViewExt, rows: readonly LiveReceiptExt[], now: number, includeAux: boolean): BalanceCapacity[] {
  if (!Number.isSafeInteger(now)) return []
  const scope = includeAux ? 'with-auxiliary' : 'chat'
  const out: BalanceCapacity[] = []
  for (const wallet of walletsOf(view, now)) {
    if (!wallet) continue
    const { route, endpoints, ...budget } = wallet
    const samples = rows.filter(row => row.route === route && row.guideId === undefined
      && endpoints.has(row.endpointId) && row.bindingChanged === false)
    const { plans: [plan], chatSamples } = allowanceReport(samples, now, scope)
    if (!plan) continue
    // The owner of a concurrency limit need not be the account that supplied this reading.
    const sources = Array.from(chatSamples, row => endpoints.get(row.endpointId)!)
    const source = sources.find(a => a.group === budget.group) ?? sources[0]
    if (!source) continue
    const largest = (budget.allowance ?? budget.remaining) * Math.max(plan.standard, plan.peak)
    if (largest > Number.MAX_SAFE_INTEGER) continue
    out.push({ ...budget, label: source.label, plan })
  }
  return out
}
