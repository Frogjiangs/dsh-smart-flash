import type { EndpointConfig, EndpointStore } from '../src/endpoints.ts'
import { keyNamed, modelKey, unsafeHeaders, type ChannelRegistry } from './channels.ts'
import type { Account } from './choose.ts'
import { LIVE_MODEL } from './contracts.ts'
import { GATEWAY_WIRES, type GatewayModelSummary } from './gateway-contract.ts'
import { wireOf, type GatewayGrants } from './gateway-grants.ts'
import { digest, type Consent } from './gateway-state.ts'
import type { GatewayTurn, GatewayWire, ModelDescriptor } from './harness/gateway-server.mjs'
import type { Lines, Seat } from './lines.ts'
import type { Profile, Target } from './native.mjs'
import { planKey } from './plan-consent.ts'
import { matchPlan } from './profiles/resolve.ts'
import { isValidCredentialForKind } from './profiles/catalog-0615.mjs'
import { describeModel, FLASH_PUBLIC, gatewayProduct, gatewayQuota, modelLimits } from './profiles/gateway-policy.ts'

export interface RouteDeps {
  lines: Lines
  registry: ChannelRegistry
  store: EndpointStore
  profileOf(ep: EndpointConfig, model?: string, strict?: boolean): { profile?: Profile; target: Target }
  otherModels(): readonly { id: string; output?: number }[]
  getProviderSeq(): number
  resolveCredential(ref: string): Promise<{ value?: unknown } | null | undefined>
  current(): boolean
}

type Row = ReturnType<Lines['gatewayRows']>[number]
/** When an account can answer again. With `guess` its provider named no time. */
export type Rest = { at: number; guess: boolean }
export type Outlook = Partial<Rest> & { why?: 'unconfirmed' | 'card' | 'off' | 'none' }
function inspect(d: RouteDeps, row: Row, model: string | undefined, output?: number) {
  const { ep } = row, channel = d.registry.get(ep.route), product = gatewayProduct(ep.route)
  if (!product || !channel || channel.custom || channel.id !== ep.route || !ep.enabled || ep.paidApproved
    || (channel.catalog ? channel.catalog !== product : !product.core)) return
  const { profile, target } = d.profileOf(ep, model ?? LIVE_MODEL, true)
  if (!profile || !keyNamed(profile.apiKeyEnv) || unsafeHeaders(profile.headers) || target.route !== ep.route
    || target.ref !== (ep.providerRef ?? channel.defaultProvider) || !channel.approvedBaseURLs.includes(target.baseURL)) return
  const match = matchPlan(target.ref, profile, product, target.model)
  if (!match || match.baseURL !== target.baseURL || match.isFlash1214 !== (model === undefined)
    || (model !== undefined && modelKey(match.model) !== model)) return
  return { ...row, ...modelLimits(product, profile, target, output), product, target, ref: profile.apiKeyEnv,
    // MiniMax and Tencent are confirmed on the account's own card, and that covers the gateway: never ask twice.
    model, id: model ?? FLASH_PUBLIC, mixed: product.billingBoundary === 'mixed' && !product.overageConsent,
    metered: product.tier === 'A' || product.billingBoundary === 'mixed' }
}

export function createGatewayRoutes(d: RouteDeps, grants: GatewayGrants, withdrawn: () => void, saved: Consent = {}, stillOn = d.current) {
  // The user confirms for each account that its provider charges no overage. That covers this account with this key at
  // this provider and nothing else. Quota refreshes and concurrency changes must not change the identity.
  const approved = new Map<string, { id: string; value: string }>()
  // Consent from before this start. It counts again once the account is there and its key is seen to be the same.
  const waiting = new Map(Object.entries(saved))
  let readable = false, revision: number, listed: EndpointConfig[] = []
  function scan() {
    readable = false
    if (!d.current()) return []
    if (d.store.planStamp) d.lines.syncPlan()
    if (d.store.unreadable) return []
    const plan = d.lines.endpointPlan(), stored = d.store.read(), seq = d.getProviderSeq()
    if (stored.revision !== plan.revision || d.store.unreadable || d.store.incomplete) return []
    const now = Date.now(), models: { id?: string; output?: number }[] = [{}, ...d.otherModels()]
    const all = models.flatMap(({ id: model, output }) => d.lines.gatewayRows(model).flatMap(row => {
      const saved = stored.endpoints.find(e => e.id === row.ep.id)
      if (!saved?.enabled || saved.paidApproved || saved.group !== row.ep.group || saved.route !== row.ep.route
        || saved.providerRef !== row.ep.providerRef) return []
      try {
        const found = inspect(d, row, model, output)
        if (!found) return []
        const { ep, target, ref, product, mixed, metered } = found
        const account = JSON.stringify([ep.id, ep.group, target.route, target.ref, target.baseURL, ref, row.rekeyed])
        const key = JSON.stringify([account, target.model, row.bindingRevision, seq]), confirmed = mixed ? approved.has(account) : row.confirmed
        const eligibleIf = (allow: boolean) => row.usable && !row.needsProof && !row.spent && !row.paused && !row.recheck
          && row.restUntil <= now && d.lines.billingOf(ep.route) === 'subscription'
          && (product.meterMode === 'none' || (row.readAt > 0 && row.source?.rekeyed === row.rekeyed
            && row.source.route === target.route && row.source.baseURL === target.baseURL && row.source.provider === target.ref))
          && gatewayQuota(product, row.meter, allow, now)
        const eligible = eligibleIf(confirmed), renews = row.reading && row.due && !row.paused && metered
        // Any change of a provider or key in DSH makes all readings start over. This account is only waiting for its own.
        // So is one whose used-up quota should be back by now.
        // Wait for the first prepaid reading too. Only a verified reading can make the row eligible.
        const soon = !eligible && renews && confirmed
          && (!product.requirePrepaid || !row.meter || (row.meter.prepaid === true && !row.meter.readFailed))
        // Only the user's word is missing: with it, the account answers now or as soon as it is read.
        const ready = !confirmed && (renews || eligibleIf(true))
        // Rows with one key on one plan are one account at the provider. The name stays in memory.
        const credential = JSON.stringify([target.route, ref])
        return [{ ...found, account, credential, key, eligible, soon, ready }]
      } catch { return [] }
    }))
    readable = true
    revision = stored.revision
    listed = stored.endpoints
    return all
  }
  type Route = ReturnType<typeof scan>[number]
  const accounts = (all: Route[]) => new Map(all.filter(r => r.mixed).map(r => [r.account, r]))
  function rows(): Route[] {
    let all: Route[]
    try { all = scan() } catch { readable = false; all = [] }
    // Nothing is known about the accounts now, so nothing is sent and nothing is withdrawn.
    if (!readable) return []
    let lost = false
    const present = accounts(all)
    for (const account of approved.keys()) if (!present.has(account)) lost = approved.delete(account)
    if (waiting.size) {
      // An account whose provider DSH has not read yet is not in the rows, but still switched on.
      const on = new Set(listed.filter(ep => ep.enabled && !ep.paidApproved).map(ep => digest(ep.id)))
      for (const id of waiting.keys()) if (!on.has(id)) lost = waiting.delete(id)
    }
    if (lost) withdrawn()
    return all
  }
  /** What a restart may bring back. */
  function consent(): Consent | undefined {
    const all = { ...Object.fromEntries(waiting), ...Object.fromEntries([...approved.values()].map(g => [g.id, g.value])) }
    return Object.keys(all).length ? all : undefined
  }
  /** Another DSH can withdraw accounts when it edits their settings. Never authorize from a file change. */
  function retain(saved: Consent = {}) {
    let lost = false
    for (const [key, g] of approved) if (saved[g.id] !== g.value) lost = approved.delete(key)
    for (const [id, value] of waiting) if (saved[id] !== value) lost = waiting.delete(id)
    return lost
  }
  // Never cache the credential. A reference may be reused for another key while DSH is closed.
  async function read([account, row]: [string, Route]) {
    let value: unknown
    try { value = (await d.resolveCredential(row.ref))?.value } catch { /* Key not available yet. */ }
    return { account, id: digest(row.ep.id), value: isValidCredentialForKind(row.product.credentialKind, value) ? digest([account, value]) : undefined }
  }
  /** Restore each account as soon as its own key is ready. */
  const reading = new Set<string>()
  async function restore(ready: () => void) {
    if (!waiting.size) return
    const checks = []
    for (const item of accounts(rows())) {
      const [key, row] = item, before = waiting.get(digest(row.ep.id))
      if (!before || reading.has(key)) continue
      reading.add(key)
      checks.push(read(item).then(({ account, id, value }) => {
        if (!value || waiting.get(id) !== before || !accounts(rows()).has(account)) return
        waiting.delete(id)
        if (value !== before) return withdrawn()
        approved.set(account, { id, value })
        ready()
      }).finally(() => reading.delete(key)))
    }
    await Promise.all(checks)
  }
  /** The user's word for these accounts, or for all of them. The result makes it count, once `save` has it on disk. */
  async function confirm(only?: readonly string[]) {
    const all = accounts(rows()), at = revision
    for (const [account, row] of all) if (approved.has(account) || (only && !only.includes(row.ep.id))) all.delete(account)
    const checked = await Promise.all([...all].map(read))
    return (save: (consent: Consent | undefined) => void) => {
      const present = accounts(rows()), good = checked.flatMap(c => c.value && present.has(c.account) ? [{ ...c, value: c.value }] : [])
      // The accounts were edited meanwhile. This word may be about another one.
      if (!readable || revision !== at || !good.length) return
      save({ ...consent(), ...Object.fromEntries(good.map(g => [g.id, g.value])) })
      for (const { account, id, value } of good) { approved.set(account, { id, value }); waiting.delete(id) }
    }
  }
  function revokeMetered() {
    approved.clear()
    waiting.clear()
    withdrawn()
  }
  const granted = (row: Route) => row.mixed ? approved.has(row.account) : row.confirmed
  function matchesCredential(row: Route, value: string) {
    if (row.product.overageConsent && !d.lines.matchesPlanKey(row.ep.id, planKey(row.target, row.ref, value))) return false
    if (row.product.requirePrepaid || row.product.quotaCredential || row.product.requireFreshWindows || row.product.billingBoundary === 'requires-proof')
      return d.lines.matchesProofKey(row.ep.id, value, row.source?.account)
    if (!row.mixed || approved.get(row.account)?.value === digest([row.account, value])) return true
    if (approved.delete(row.account)) withdrawn()
    return false
  }
  function allows(clientId: string, model: string, wire: GatewayWire) {
    const grant = grants.get(clientId)
    return grant?.model === model && wireOf[grant.wire] === wire
  }
  function models(all: Route[], clientId?: string): ModelDescriptor[] {
    const scope = clientId && grants.get(clientId)
    const groups = new Map<string, Route[]>()
    for (const row of all) {
      if (!(row.eligible || row.soon) || (clientId !== undefined && (!scope || scope.model !== row.id))) continue
      if (!groups.has(row.id)) groups.set(row.id, [])
      groups.get(row.id)!.push(row)
    }
    const wires = scope ? [wireOf[scope.wire]] : Object.values(wireOf)
    return [...groups].map(([id, group]) => describeModel(id, group, wires.filter(w => w !== 'gemini' || !id.includes('/'))))
  }
  function view() {
    const all = rows()
    const summaries = models(all).map(({ id, capabilities, contextWindow, maxOutputTokens, images }): GatewayModelSummary => ({
      id, wires: GATEWAY_WIRES.filter(w => capabilities?.wires?.includes(wireOf[w])),
      ...(contextWindow && { contextWindow }), ...(maxOutputTokens && { maxOutputTokens }), images: images === true,
    }))
    const mixed = [...accounts(all).values()], hasMeteredPool = mixed.length > 0
    const asks = mixed.filter(r => !granted(r) && !waiting.has(digest(r.ep.id))), { groups, endpoints } = asks.length ? d.lines.endpointPlan() : { groups: [], endpoints: [] }
    const meteredPending = asks.map(({ ep: { id, route, group, label } }) => {
      // The panel names an account with one key by its group.
      const alone = endpoints.filter(e => e.group === group).length === 1
      return { id, route, group, label: (alone && groups.find(g => g.id === group)?.label) || label }
    })
    return { models: summaries, hasMeteredPool, meteredPoolAvailable: hasMeteredPool && !all.some(r => (r.eligible || r.soon) && !r.mixed),
      ...(asks.length ? { meteredPending, meteredReady: asks.some(r => r.ready) }
        : hasMeteredPool && !approved.size && { meteredReady: false }) }
  }
  function candidates(turn: GatewayTurn) {
    const { scope, source, subscriptionOnly } = turn.session
    if (source !== 'gateway' || subscriptionOnly !== true || !allows(scope, turn.model, turn.wire)) return []
    const generation = grants.get(scope)!.generation
    return rows().filter(r => r.eligible && r.id === turn.model).map(row => ({ ...row, generation, scope, key: generation + ':' + row.key }))
  }
  /** The account for this request that will be back as soon as its quota is read. `fits` leaves out those that cannot do what it asks for. */
  const renewing = ({ session, model, wire }: GatewayTurn, home?: Account, fits?: (row: Route) => boolean) => allows(session.scope, model, wire)
    ? rows().find(r => r.soon && r.id === model && (!home || (r.ep.id === home.id && r.target.ref === home.provider && r.target.model === home.model))
      && (!fits || fits(r))) : undefined
  /** Why this client gets no answer now: the earliest time an account can give one, or what the user has to do first.
   * `restOf` holds the refusals that only the gateway saw. `key` is the one account that knows an earlier answer.
   * An account that does not `fit` the request is no answer to it. */
  function outlook(clientId: string, restOf: (id: string, account: string, model?: string, row?: Route) => Rest | undefined, key?: string,
    fits?: (row: Route) => boolean): Outlook {
    const grant = grants.get(clientId), now = Date.now()
    const all = rows().filter(r => r.id === grant?.model && (!key || grant.generation + ':' + r.key === key) && (!fits || fits(r)))
    const known = (r: Route) => granted(r) || waiting.has(digest(r.ep.id))
    const times = all.flatMap((r): Rest[] => {
      if (!granted(r)) return []
      const rest = restOf(r.ep.id, r.account, r.target.model, r)
      if (r.eligible || r.soon) return [rest ?? { at: now, guess: false }]
      if (r.paused || (!r.spent && r.restUntil <= now)) return []
      // Both limits must have lifted. A reset already past is no promise of a usable account.
      const at = r.back && r.back > now ? r.back : Math.max(r.restUntil, r.look ?? 0)
      if (rest && rest.at >= at) return [rest]
      return at > now ? [{ at, guess: r.guess || at !== r.back }] : []
    })
    if (times.length) return times.reduce((first, t) => t.at < first.at ? t : first)
    const asks = all.find(r => !known(r))
    if (asks) return { why: asks.mixed ? 'unconfirmed' : 'card' }
    return { why: readable && !listed.some(ep => ep.enabled && !ep.paidApproved) ? 'off' : 'none' }
  }
  function valid(clientId: string, model: string, key: string) {
    const grant = grants.get(clientId)
    return grant?.model === model && rows().some(r => r.eligible && r.id === model && grant.generation + ':' + r.key === key)
  }
  /** Tells which bindings are still the same account under the same grant, whether or not they can answer now. */
  function holding() {
    const all = rows()
    return ({ scope, generation, account, id }: ReturnType<typeof candidates>[number]) => grants.get(scope)?.generation === generation
      && grants.get(scope)?.model === id && all.some(r => r.account === account && granted(r))
  }
  function recheck(binding: ReturnType<typeof candidates>[number], seat: Seat) {
    const { target, ep, scope, id, key } = binding
    return stillOn() && seat.billing === 'subscription' && !seat.paidApproved && seat.endpointId === ep.id && seat.route === target.route
      && seat.provider === target.ref && seat.model === target.model && seat.baseURL === target.baseURL && valid(scope, id, key)
  }
  function refresh(signal: AbortSignal) {
    const seen = new Set<string>()
    for (const row of rows()) {
      const { ep, model } = row
      if (signal.aborted || seen.has(ep.id) || !row.metered || !granted(row)) continue
      seen.add(ep.id)
      void d.lines.refreshGatewayMeter(ep.id, model, signal).catch(() => {})
    }
  }
  return { rows, view, allows, listModels: (clientId: string) => models(rows(), clientId), candidates, renewing, outlook, valid, holding, recheck, refresh, retain,
    restore, confirm, consent, granted, matchesCredential, revokeMetered, get metered() { return approved.size > 0 && readable } }
}
export type GatewayRoutes = ReturnType<typeof createGatewayRoutes>
export type GatewayFit = NonNullable<Parameters<GatewayRoutes['outlook']>[3]>
export type GatewayBinding = ReturnType<GatewayRoutes['candidates']>[number]
