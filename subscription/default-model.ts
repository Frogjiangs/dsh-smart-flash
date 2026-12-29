/** The model DSH starts new chats with, while this plugin is there and once it is not.
 * DSH saves the model a user picks as its default. After the plugin is switched off or removed, that default can name
 * a model nobody serves, and every new chat stops at "Select model". So the default from before is remembered, comes
 * back when the plugin goes, and makes room for Smart Flash again when the plugin returns.
 * Only a known subscription is put back by itself. Anything that may charge is the user's own choice (INV-05). */
import {
  isSafePublicHttpsUrl, keyNamed, providerNamed, readProfile, stripTrailingSlashes, unsafeHeaders,
  type ChannelRegistry, type StoredProviderProfile,
} from './channels.ts'
import type { ModelChoice, WhenOff } from './contracts.ts'
import { asObject, readState, writeState } from './files.ts'
import { matchPlan } from './profiles/resolve.ts'

/** DSH's root context. It stays when this plugin goes. */
export interface DefaultModelHost {
  get(name: string): unknown
  on(event: string, listener: (operation: { phase?: string }) => void): () => unknown
  llm: {
    listProviders(): readonly { id: string }[]
    listModels?(provider: string): Promise<readonly { id: string }[]>
  }
}
export interface SubscriptionCheck {
  registry: ChannelRegistry
  effectiveProfiles: (strict?: boolean) => ReadonlyMap<string, StoredProviderProfile> | undefined
  hasVerifiedMeter: (route: string, provider: string, baseURL: string) => boolean
  bareModels?: (provider: string) => ReadonlySet<string> | undefined
  host: DefaultModelHost
}

/** True only when `choice` points to a non-custom, non-payg subscription configured in DSH with that exact model
 * (and, for opt-in catalog plans, an active live meter check that has not been invalidated by rekeying). */
export function isRestorableSubscription(choice: ModelChoice, d: SubscriptionCheck): boolean {
  const id = choice.provider, model = choice.model.trim()
  if (!providerNamed(id) || !model || choice.model !== model) return false
  const row = d.effectiveProfiles(true)?.get(id)
  if (!row || typeof row !== 'object') return false
  const ch = d.registry.matchProvider(id, row)
  if (!ch || ch.custom || ch.strictMeter || ch.catalog?.strictMeter || ch.billing !== 'subscription') return false
  // Once the plugin leaves, DSH cannot renew an account check or enforce an overage confirmation.
  if (ch.catalog?.requirePrepaid || ch.catalog?.billingBoundary === 'requires-proof' || ch.catalog?.overageConsent) return false
  if (!keyNamed(row.apiKeyEnv)) return false
  if (row.models != null && !Array.isArray(row.models)) return false
  const has = readProfile(id, row, ch)
  if (has.ownHeaders || unsafeHeaders(row.headers) || has.unsupported || !has.protocol || has.baseURL === undefined) return false
  if (!isSafePublicHttpsUrl(has.baseURL)) return false
  try {
    const listed = d.host.llm.listProviders()
    if (!Array.isArray(listed) || !listed.some(p => p.id === id)) return false
  } catch { return false }
  const bare = ch.match.allowBuiltinBare === true && id === ch.defaultProvider && !row.api && !row.baseURL
  const apis = ch.match.apis ?? ['openai-completions']
  if (Array.isArray(row.models) && row.models.length > 0) {
    const entry = row.models.map(asObject).find(m => typeof m?.id === 'string' && m.id.trim() === model)
    if (!entry) return false
    if (entry.api !== undefined && (typeof entry.api !== 'string' || !apis.includes(entry.api))) return false
    if (entry.baseURL !== undefined) {
      const mUrl = typeof entry.baseURL === 'string' && entry.baseURL === entry.baseURL.trim() ? stripTrailingSlashes(entry.baseURL) : undefined
      if (!mUrl || mUrl !== has.baseURL || !ch.approvedBaseURLs.includes(mUrl)) return false
    }
  } else if (!bare) {
    return false
  } else {
    const catalog = d.bareModels?.(id)
    if (catalog && !catalog.has(model)) return false
  }
  if (ch.core !== true) {
    if (!ch.catalog) return false
    const plan = matchPlan(id, row, ch.catalog, model)
    if (!plan || plan.baseURL !== has.baseURL || plan.model !== model) return false
    if (!d.hasVerifiedMeter(ch.id, id, has.baseURL)) return false
  }
  return true
}

/** DSH's own service for the default. A save is refused inside DSH's plugin changes and does nothing before DSH is up. */
interface DefaultModelService { currentSelection(): ModelChoice; saveSelection(next: ModelChoice): Promise<void> }
interface Options {
  file: string
  host: DefaultModelHost
  live: string
  /** Ends with this plugin. */
  signal: AbortSignal
  /** Known to be a subscription, and set up in DSH with this model. */
  subscription(choice: ModelChoice, bareModels?: (provider: string) => ReadonlySet<string> | undefined): boolean
  /** Optional final check right before writing back the default model (e.g. live key kind & effective config). */
  verifyRestore?(choice: ModelChoice): Promise<boolean>
}
interface Saved { before?: ModelChoice; lent?: { from: ModelChoice; to: ModelChoice } }

const TRIES = 30, GAP_MS = 1000

function choice(value: unknown): ModelChoice | undefined {
  const o = asObject(value)
  if (typeof o?.provider !== 'string' || !o.provider || typeof o.model !== 'string' || !o.model) return undefined
  return { provider: o.provider, model: o.model, ...typeof o.reasoningEffort === 'string' ? { reasoningEffort: o.reasoningEffort } : {} }
}
const same = (a: ModelChoice | undefined, b: ModelChoice | undefined) =>
  a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort

export function createDefaultModel(d: Options) {
  const service = () => d.host.get('agentDefaultModel') as DefaultModelService | undefined
  // The state folder is shared by all DSH profiles, the default is not.
  const profile = String((d.host.get('profileContext') as { dir?: unknown } | undefined)?.dir ?? '')
  let known: Saved | undefined, tries = 0, busy = false, timer: ReturnType<typeof setTimeout> | undefined
  const catalogs = new Map<string, ReadonlySet<string>>(), warming = new Set<string>()
  const bareModels = (provider: string) => catalogs.get(provider)
  function warm(provider: string): void {
    if (!d.host.llm.listModels || d.signal.aborted || catalogs.has(provider) || warming.has(provider)) return
    warming.add(provider)
    void d.host.llm.listModels(provider).then(models => {
      if (!d.signal.aborted && Array.isArray(models)) catalogs.set(provider, new Set(models.map(m => String(m.id))))
    }, () => {}).finally(() => { warming.delete(provider) })
  }
  function read(): Saved {
    const mine = asObject(asObject(readState(d.file).ours?.profiles)?.[profile]), lent = asObject(mine?.lent)
    const before = choice(mine?.before), from = choice(lent?.from), to = choice(lent?.to)
    return known = { ...before ? { before } : {}, ...from && to ? { lent: { from, to } } : {} }
  }
  function write(next: Saved): boolean {
    known = next
    return writeState(d.file, { version: 1, profiles: { ...asObject(readState(d.file).ours?.profiles), [profile]: next } })
  }
  d.signal.addEventListener('abort', () => clearTimeout(timer), { once: true })
  const current = () => { try { return choice(service()?.currentSelection()) } catch { return undefined } }
  async function save(next: ModelChoice): Promise<boolean> {
    try { await service()?.saveSelection(next) } catch { return false }
    return same(current(), next)
  }

  /** Keep the default from before in mind for as long as it is not ours. */
  function note(): void {
    const now = current()
    if (!now || now.provider === d.live) return
    warm(now.provider)
    const saved = known ?? read()
    if (!same(saved.before, now)) write({ ...saved, before: now })
  }
  function whenOff(): WhenOff | undefined {
    const now = current()
    if (!now) return undefined
    if (now.provider !== d.live) return { kind: 'keep', model: now }
    const { before } = known ?? read()
    if (!before) return { kind: 'ask' }
    warm(before.provider)
    return { kind: d.subscription(before, bareModels) ? 'back' : 'paid', model: before }
  }
  /** Decided while the plugin is still whole. The write itself has to wait until DSH has finished taking it down. */
  function leave(): (() => Promise<boolean>) | undefined {
    let plan: WhenOff | undefined
    try { plan = whenOff() } catch { return undefined }
    const from = current(), to = plan?.model
    if (plan?.kind !== 'back' || !from || !to) return undefined
    return async () => {
      if (!same(current(), from)) return false
      try { if (!d.subscription(to, bareModels)) return false } catch { return false }
      if (d.host.llm.listModels) {
        try {
          const models = await d.host.llm.listModels(to.provider)
          if (!Array.isArray(models) || !models.some(m => String(m.id) === to.model)) return false
        } catch { return false }
      }
      try { if (!d.subscription(to, bareModels)) return false } catch { return false }
      if (d.verifyRestore && !await d.verifyRestore(to).catch(() => false)) return false
      if (!same(current(), from)) return false
      // On record first: a copy that starts in the middle knows what to undo.
      if (!write({ ...read(), lent: { from, to } })) return false
      if (await save(to)) return true
      const { before } = read()
      write({ ...before ? { before } : {} })
      return false
    }
  }
  /** The plugin is being taken down, by a switch, a removal or DSH's own update. DSH says when the whole of it is done.
   * Closing DSH ends without that word, and nothing changes then. */
  function left(): void {
    const go = leave()
    if (!go) return
    const stop = d.host.on('plugin-manager/operation', ({ phase }) => {
      if (phase === 'started') return
      stop()
      try { if (!d.host.llm.listProviders().some(p => p.id === d.live)) void go() } catch { return }
    })
  }
  /** The plugin is here again. A default the user has changed since then stays.
   * `fresh`: DSH has just finished a change to its plugins, so what was refused during it may work now. */
  async function back(fresh = false): Promise<void> {
    if (d.signal.aborted) return
    if (fresh) tries = 0
    else if (busy) return
    const { before, lent } = fresh ? read() : known ?? read()
    const now = current()
    if (!lent || !now) return
    const done = () => write({ ...before ? { before } : {} })
    if (!same(now, lent.to)) { done(); return }
    busy = true
    clearTimeout(timer)
    if (await save(lent.from)) done()
    // DSH takes a moment to come up, and until then a save goes nowhere.
    else if (++tries < TRIES && !d.signal.aborted) { timer = setTimeout(() => { busy = false; void back() }, GAP_MS); timer.unref(); return }
    busy = false
  }
  /** For the panel's view, which is read often: also remembers the default, and puts Smart Flash back if that is still to be done. */
  function fields(leaving = false): { whenOff?: WhenOff } {
    note()
    if (!leaving) void back()
    const value = whenOff()
    return value ? { whenOff: value } : {}
  }
  return { fields, note, leave, left, back }
}
