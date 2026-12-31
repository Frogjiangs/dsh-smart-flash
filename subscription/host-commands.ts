/**
 * L5 Host RPC command dispatcher and validated plan-save workflow.
 *
 * Handles zero-session cold-start global commands (`sessionId === ''`, INV-10.3b),
 * official-source locking on `setOfficial(on: true)` (INV-04.4),
 * account-level `fixedGroups` locking on `changePlan` (INV-01b / INV-10.2a),
 * subscription-only custom accounts, and read-only `setModel` (INV-09a).
 */
import type { Context } from '@deepseek-ai/cordis'
import { addressHelp, addressIssueOf } from './address-issues.ts'
import type { Session } from '@deepseek-ai/dsh-session'
import { join } from 'node:path'
import { accountWrites } from './host-account-writes.ts'
import { addsModels, REFERENCE_IN_USE, repeatedReferences, type ReferenceCheck } from './account-references.ts'
import { validateEndpoints, type EndpointPlan, type EndpointStore } from '../src/endpoints.ts'
import { officialProvider, type AccountLine } from './account-line.ts'
import { isAccountCommand, runAccountCommand, type AccountCommand } from './accounts.ts'
import { ACCOUNT_CHANGED, checkEdit, editEpochs } from './account-edit.ts'
import type { SubscriptionDispatches } from './bridge-port.ts'
import { DEFAULT_REGISTRY, createChannelRegistry, customRouteId, customUnavailable, isOfficialBalanceRoute, isSubscriptionChannel, otherModels, type ChannelRegistry, type DiscoveredChannel } from './channels.ts'
import { isUnverifiablePlan, UNVERIFIABLE_PLAN } from './profiles/builtin.ts'
import { LIVE_CONTEXT_WINDOW, compactionTriggerTokens, declaredContextWindow, lineWindowOf } from './compaction.ts'
import {
  DEFAULT_COMPACTION_PRESET, JOIN_REQUIRED, LIVE_PROVIDER, LOGIN_CANNOT_PAY, OFFICIAL_UNSET, isCompactionPreset,
  type CompactionPreset, type LiveCommand, type LiveCompaction, type LiveModelRow, type LiveRoute, type LiveView,
} from './contracts.ts'
import { CATALOG_UNREADABLE_REASON } from './failures.ts'
import { asObject, readUnversioned, writeUnversioned } from './files.ts'
import {
  actualRef, routeProfile, waitAtMost,
  type OfficialLocks, type Providers, type Windows,
} from './host-providers.ts'
import { isGatewayCommandKind } from './gateway-contract.ts'
import type { SmartFlashOwner } from './gateway-owner.ts'
import type { KeepAwakeController } from './keep-awake.ts'
import { keepOfficial, offIn, type Lines } from './lines.ts'
import { changePlan } from './plan-change.ts'
import { createQuotaPreview, setQuotaCredential } from './quota-preview.ts'
import type { ProbeFetch } from './quota-probe.mjs'
import { commandFields } from './run-log.ts'

const OFF_UNSAVED = '已关闭，但设置没存上。重启 DSH 后可能又会打开，请稍后再关一次。'
const CONSENT_OFF_UNSAVED = '已取消确认，这个账号现在就不用了。设置还没存上，会自动再存。'
const OFFICIAL_OFF_UNSAVED = '官方余额已关闭，重启 DSH 也不会打开。设置还没存上，会自动再存。'

export interface RemoteHandlerDeps {
  owner?: SmartFlashOwner
  updates?: { command(value: Record<string, unknown>): unknown; view(): unknown }
  quotaFetch?: ProbeFetch
  ctx: Context; root: string; store: EndpointStore; registry: ChannelRegistry; lines: Lines; providers: Providers
  account: AccountLine; officialLocks: OfficialLocks; keepAwake: KeepAwakeController; sessionWarmer: { setEnabled(on: boolean): unknown }
  saveKeepWarm: (on: boolean) => void; hostChanged: () => void
  diffs: { markSeen(fps?: readonly string[]): void }; dispatches: SubscriptionDispatches; endSignal: AbortSignal; runtimeVersion: string | undefined
  record: (phase: string) => void; sessionOf: (id: string) => Session | undefined; isSubagentSession: (id: string) => boolean
  syncSubagentPick: (id: string) => void; isAllowedRoute: (route: string) => boolean; canPick: (route: LiveRoute) => boolean
  modelOf: (id: string) => string | undefined; fullView: (id: string, model: string | undefined) => LiveView
  references?: (fresh?: boolean) => ReferenceCheck
  syncDiscovery: (force?: boolean) => DiscoveredChannel[]; invalidateDiscovery: () => void; readGoModels: () => Promise<void>; askOllama: () => Promise<void>
  modelRows: () => LiveModelRow[]; setModelTicked: (id: string, name: string, on: boolean) => void; needsWindows: (model: string | undefined) => boolean
  ensureWindows: (signal?: AbortSignal, model?: string) => Promise<Windows>
  hasAskFill: (providerId: string) => boolean; completeProfiles: (only?: string) => Promise<void>
  logCommand: (name: string, value: unknown, session: string | undefined, by: string) => void
}

export function createCompactionStore(root: string, ctx: Context, dshVersion: string) {
  const compactionFile = join(root, 'compaction-preset.json'), savedPreset = readUnversioned(compactionFile)?.preset
  let preset: CompactionPreset = isCompactionPreset(savedPreset) ? savedPreset : DEFAULT_COMPACTION_PRESET
  return {
    get: () => preset,
    set(next: unknown) {
      if (!isCompactionPreset(next)) throw Error('不支持的压缩档位')
      if (!writeUnversioned(compactionFile, { preset: next })) throw Error('设置没存上：磁盘写不进去。请稍后再点一次')
      if (preset !== next) { preset = next; ctx.emit('llm/models-updated', LIVE_PROVIDER) }
    },
    status(values: Iterable<number> | undefined, outputCap?: number): LiveCompaction {
      const lineWindow = lineWindowOf(values), declaredWindow = declaredContextWindow(lineWindow, preset)
      return { preset, declaredWindow, lineWindow, triggerTokens: compactionTriggerTokens(declaredWindow, dshVersion, outputCap) }
    },
  }
}

function resolveCustomBindRoute(
  cmd: AccountCommand,
  deps: Pick<RemoteHandlerDeps, 'registry' | 'providers'>,
): AccountCommand {
  if (cmd.kind !== 'bindAccount' || DEFAULT_REGISTRY.get(cmd.route)) return cmd
  const rows = deps.providers()
  if (!rows || !Object.hasOwn(rows, cmd.ref) || !Object.hasOwn(rows, cmd.source)) return cmd
  const refProfile = rows[cmd.ref], srcProfile = rows[cmd.source]
  if (!refProfile || !srcProfile) return cmd
  const ch = deps.registry.matchProvider(cmd.ref, refProfile)
  if (!ch?.custom || ch.billing !== 'subscription' || ch.id === cmd.route) return cmd
  if (deps.registry.matchProvider(cmd.source, srcProfile)?.id !== ch.id) return cmd
  const statelessId = (table: typeof rows) => createChannelRegistry(() => table).matchProvider(cmd.source, srcProfile)?.id
  const allowedAlias = (ch.quota !== 'none' && cmd.route === ch.quota)
    || statelessId(rows) === cmd.route
    || (cmd.ref !== cmd.source && statelessId(Object.fromEntries(Object.entries(rows).filter(([id]) => id !== cmd.ref))) === cmd.route)
    || Object.entries(rows).some(([id, p]) => customRouteId(id) === cmd.route && deps.registry.matchProvider(id, p)?.id === ch.id)
  return allowedAlias ? { ...cmd, route: ch.id } : cmd
}

/** A seeded child can also see its parent's descriptor. Only the child's own identity permits edits. */
function continuableChild(ctx: Context, session: Session): boolean {
  try {
    const snapshot = ctx.get('sessionProjections')?.getProjections(session, ['subagent'])
    if (!snapshot || 'error' in snapshot) return false
    const identity = snapshot.values.subagent
    return identity?.mode === 'continuable' && session.isOwnSeq(identity.seq)
  } catch { return false }
}

export function createRemoteHandler(deps: RemoteHandlerDeps, compaction: ReturnType<typeof createCompactionStore>) {
  const preview = createQuotaPreview(deps.ctx, deps.endSignal, deps.quotaFetch)
  const writes=accountWrites(deps)
  const {keyStamp,rememberWrite}=writes
  // Reopen an unchanged legacy row under the shared limit. New bindings must add actual model coverage.
  const checkReferences = (next: EndpointPlan, before: EndpointPlan) => {
    const enabled = next.endpoints.filter(ep => ep.enabled && ep.route !== 'official' && !isOfficialBalanceRoute(ep.route))
    if (enabled.length < 2) return
    const prior = new Map(before.endpoints.map(ep => [ep.id, ep]))
    const changed = (ep: EndpointPlan['endpoints'][number]) => {
      const prev = prior.get(ep.id)
      return !prev || prev.route !== ep.route || actualRef(prev, deps.registry) !== actualRef(ep, deps.registry)
    }
    if (!enabled.some(changed)) return
    const check = deps.references?.(true), rows = deps.providers()
    const provider = (ep: EndpointPlan['endpoints'][number]) => actualRef(ep, deps.registry) ?? ''
    const conflicts = repeatedReferences(enabled, ep => check ? check.ref(provider(ep)) : rows?.[provider(ep)]?.apiKeyEnv)
    for (const group of conflicts) for (const ep of group) {
      if (changed(ep) && !addsModels(check, ep.route, provider(ep), group.filter(e => e !== ep).map(provider))) throw Error(REFERENCE_IN_USE)
    }
  }
  // Non-Flash-only plans must verify a supported model.
  const boundTarget = (providers: Providers, ep: EndpointPlan['endpoints'][number], locked?: string) => {
    const ch = deps.registry.get(ep.route)
    const firstOther = ch ? (row: Parameters<typeof otherModels>[0], ref: string) => otherModels(row, ch, ref, LIVE_CONTEXT_WINDOW).values().next().value : undefined
    if (ch?.catalog?.flash1214Ids.length === 0) {
      try { return routeProfile(providers, ep, deps.registry, deps.account, firstOther, locked) } catch (err) {
        const hint = ch.catalog.unsupportedModelHint
        if (hint && err instanceof Error && (err.message === 'MODEL_ABSENT' || err.message === 'MODEL_NOT_CONFIGURED')) throw Error(hint)
        throw err
      }
    }
    try { return routeProfile(providers, ep, deps.registry, deps.account, undefined, locked) } catch (err) {
      if (!(err instanceof Error) || err.message !== 'MODEL_NOT_CONFIGURED' || !ch?.catalog || !isSubscriptionChannel(ch)) throw err
      try { return routeProfile(providers, ep, deps.registry, deps.account, firstOther, locked) } catch (fallbackErr) {
        if (fallbackErr instanceof Error && fallbackErr.message === 'MODEL_ABSENT') throw err
        throw fallbackErr
      }
    }
  }
  const checkBinding = (providers: Providers, ep: EndpointPlan['endpoints'][number], locked?: string) => {
    const unsupported = isUnverifiablePlan(ep.route)
    try { boundTarget(providers, ep, locked) } catch (err) {
      // Retain real provider/address errors. Changing a model cannot make subscription billing verifiable.
      if (!unsupported || !(err instanceof Error) || !['MODEL_NOT_CONFIGURED', 'MODEL_ABSENT'].includes(err.message)) throw err
    }
    if (unsupported) throw Error(UNVERIFIABLE_PLAN)
  }
  let warmOffUnsaved: string | undefined
  return async (rawId: string, value: unknown, peer?: { readonly principal: { readonly kind: string }; readonly signal: AbortSignal }): Promise<unknown> => {
    const id = rawId ?? ''
    const operation = asObject(value)
    if (operation?.kind === 'updateMode' || operation?.kind === 'installUpdate' || operation?.kind === 'updateSeen' || operation?.kind === 'repairUpdate') {
      if (rawId !== '' || peer?.principal.kind !== 'owner' || peer.signal.aborted || !deps.updates) throw Error('LOCAL_OWNER_REQUIRED')
      return deps.updates.command(operation)
    }
    if (isGatewayCommandKind(operation?.kind)) {
      if (rawId !== '' || peer?.principal.kind !== 'owner' || peer.signal.aborted || !deps.owner) throw Error('LOCAL_OWNER_REQUIRED')
      return deps.owner.command(value, peer)
    }
    if (operation?.kind === 'setQuotaCredential') {
      if (rawId !== '' || peer?.principal.kind !== 'owner' || peer.signal.aborted) throw Error('LOCAL_OWNER_REQUIRED')
      await setQuotaCredential(deps.ctx, operation, AbortSignal.any([deps.endSignal, peer.signal]))
      return true
    }
    if (operation?.kind === 'testQuotaRead' || operation?.kind === 'cancelQuotaRead') {
      // Only SimulationRemote has the verified invocation context. Never read identity from the command.
      if (peer?.principal.kind !== 'owner' || peer.signal.aborted) throw Error('LOCAL_OWNER_REQUIRED')
      return preview(operation, peer.signal)
    }
    const child = id !== '' && deps.isSubagentSession(id)
    if (child && operation?.kind !== 'read' && operation?.kind !== 'pick') throw Error('请从主会话修改线路')
    deps.record('panel')
    // Account commands work with or without an open session (used by the settings form).
    if (isAccountCommand(value)) {
      if (value.kind === 'bindAccount' || value.inspectAddition) deps.syncDiscovery(true)
      if (value.kind === 'bindAccount' && value.trackAddition) writes.track(value.ref,value.prepared,value.expectedEndpoint)
      // Observing an uncertain write must not invalidate another form's valid receipt.
      if (value.kind === 'accountCatalog' && value.watchKey && !keyStamp(value.provider)) rememberWrite(value.provider)
      return runAccountCommand(resolveCustomBindRoute(value, deps), {
        read: () => deps.lines.endpointPlan(),
        check: ep => {
          const channel = deps.registry.get(ep.route)
          if (channel?.custom && channel.billing !== 'subscription') throw Error(customUnavailable(channel))
          if (channel?.custom && !deps.canPick(ep.route)) {
            throw Error(JOIN_REQUIRED)
          }
          checkBinding(deps.providers, ep,
            isOfficialBalanceRoute(ep.route) ? deps.officialLocks.get(ep.id) : undefined)
        },
        save: plan => {
          checkReferences(plan, deps.lines.endpointPlan())
          const saved = deps.lines.save(plan)
          deps.invalidateDiscovery()
          deps.syncDiscovery(true)
          return saved
        },
        stamp: deps.store?.planStamp?.bind(deps.store),
        keyStamp, prepare: writes.prepare, currentWrite: writes.valid, created: writes.created,
        verify: ep => deps.lines.verify(ep.id),
      })
    }

    const cmd = value as LiveCommand
    const session = id === '' ? undefined : deps.sessionOf(id)
    if (id !== '' && !session) throw Object.assign(Error('请先打开会话'), { code: 'smart-flash/no-session' })
    const officialSnapshot = cmd.kind === 'setOfficial' && cmd.on === true ? deps.providers() : undefined
    deps.syncDiscovery()
    if (id !== '') deps.syncSubagentPick(id)
    deps.lines.seen()
    if (child && cmd.kind === 'pick' && (!session || !continuableChild(deps.ctx, session))) throw Error('请从主会话修改线路')

    const captureEdit = checkEdit(cmd, () => deps.lines.endpointPlan(), deps.store)
    let offNote: string | undefined, linkedAccount: LiveView['linkedAccount']
    const switchOff = (): string | undefined => {
      try { deps.lines.save(offIn(deps.lines.endpointPlan()), true) } finally {
        if (!deps.lines.isOfficialEnabled()) { deps.officialLocks.clear(); deps.logCommand('official', false, id || undefined, 'user') }
      }
      deps.invalidateDiscovery(); deps.syncDiscovery(true)
      return deps.lines.officialOffUnsaved() ? (deps.lines.officialOffKept() ? OFFICIAL_OFF_UNSAVED : OFF_UNSAVED) : undefined
    }
    const saveChecked = (raw: unknown, official = false, fixedGroups?: readonly string[], pending?: { id: string; source?: string; providers: Providers }): string | undefined => {
      const inForce = deps.lines.endpointPlan(), plan: EndpointPlan = official ? validateEndpoints(raw) : keepOfficial(validateEndpoints(raw), inForce)
      const prevById = new Map(inForce.endpoints.map(e => [e.id, e])), configured = new Set<string>()
      for (const ep of plan.endpoints) {
        if (ep.route === 'official') { ep.enabled = false; ep.paidApproved = false; continue }
        const prev = prevById.get(ep.id), sameBinding = prev?.route === ep.route && prev.providerRef === ep.providerRef
        if (!deps.isAllowedRoute(ep.route)) {
          if (!sameBinding || (ep.enabled && !prev.enabled)) throw Error('这个提供商不能加入，请到「设置 → 模型」检查接口、地址和模型。')
          ep.paidApproved = false; continue
        }
        const channel = deps.registry.get(ep.route)
        if (channel?.custom) {
          if (channel.billing !== 'subscription') {
            if (ep.enabled) throw Error(customUnavailable(channel))
            ep.paidApproved = false
          }
          if (cmd.kind === 'saveEndpoints' && !sameBinding) throw Error('请在「管理线路和账号」点「加入选路」。')
          ep.providerRef ??= channel.defaultProvider!
        }
        const actual = actualRef(ep, deps.registry), ref = actual?.toLowerCase()
        if (ref && configured.has(ref)) throw Error('这个提供商已经在用，请换一个。')
        if (ref) configured.add(ref)
        const officialRow = isOfficialBalanceRoute(ep.route)
        if (officialRow) ep.paidApproved = ep.enabled
        if (!official && officialRow && prev !== undefined && prev.route === ep.route && prev.enabled && prev.paidApproved === true && actualRef(prev, deps.registry) !== actual) {
          throw Error('请先关掉官方余额，再换提供商。')
        }
        const untouched = prev !== undefined && prev.enabled && prev.route === ep.route && (
          officialRow ? !official && prev.paidApproved === true && actualRef(prev, deps.registry) === actual : actualRef(prev, deps.registry)?.toLowerCase() === ref
        )
        if (ep.enabled && !untouched) {
          const lockedOfficial = officialRow ? (pending?.id === ep.id ? pending.source : deps.officialLocks.get(ep.id)) : undefined
          try { checkBinding(pending?.providers ?? deps.providers, ep, lockedOfficial) } catch (err) {
            const code = err instanceof Error ? err.message : ''
            if (officialRow && code === 'LOGIN_CANNOT_PAY') throw Error(LOGIN_CANNOT_PAY + '，再打开。')
            if (officialRow && code === 'PROVIDER_NOT_CONFIGURED') throw Error(OFFICIAL_UNSET + '，再打开。')
            if (!officialRow && (code === 'MODEL_NOT_CONFIGURED' || code === 'MODEL_ABSENT')) throw Error('找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后再打开。')
            if (!officialRow && (code === 'PROVIDER_NOT_CONFIGURED' || code === 'PROVIDER_REMOVED')) throw Error('DSH 里找不到这个提供商：请到「设置 → 模型」核对后再打开。')
            if (!officialRow && code === 'CATALOG_UNREADABLE') throw Error(CATALOG_UNREADABLE_REASON + '。')
            const addressProblem = addressIssueOf(err)
            if (!officialRow && addressProblem) throw Error(addressHelp(addressProblem))
            if (!officialRow && (code === 'UNAPPROVED_PROVIDER_TARGET' || code === 'INVALID_PROVIDER_BINDING')) throw Error('这个账号的地址、接口或密钥配置不对：请到 DSH「设置 → 模型」核对后再打开。')
            throw err
          }
        }
      }
      checkReferences(plan, inForce)
      const officialWas = deps.lines.isOfficialEnabled()
      // Persist consent before the plan can go live or wake a waiting request.
      if (pending) {
        if (!pending.source) throw Error(OFFICIAL_UNSET + '，再打开。')
        deps.officialLocks.lock(pending.id, pending.source)
      }
      try {
        deps.lines.save(plan, official, fixedGroups)
        if (!official) deps.registry.resetUnboundPins?.(plan.endpoints)
      } finally {
        if (!deps.lines.isOfficialEnabled()) deps.officialLocks.clear()
        if (deps.lines.isOfficialEnabled() !== officialWas) deps.logCommand('official', !officialWas, id || undefined, 'user')
      }
      const note = deps.lines.officialOffUnsaved() ? (deps.lines.officialOffKept() ? OFFICIAL_OFF_UNSAVED : OFF_UNSAVED) : undefined
      deps.invalidateDiscovery(); deps.syncDiscovery(true); return note
    }

    const kind = (cmd as { kind: string }).kind
    switch (kind) {
      case 'read': break
      case 'pick': {
        if (id === '') throw Object.assign(Error('请先打开会话'), { code: 'smart-flash/no-session' })
        const pickCmd = cmd as Extract<LiveCommand, { kind: 'pick' }>
        if (pickCmd.value !== 'auto' && (!deps.canPick(pickCmd.value) || (child && deps.lines.billingOf(pickCmd.value) !== 'subscription'))) {
          throw Error('这条线路现在不能选，请选别的。')
        }
        deps.lines.pick(id, pickCmd.value, 'user'); break
      }
      case 'refresh': deps.invalidateDiscovery(); await deps.lines.refresh(deps.endSignal); break
      case 'rebuildEndpoints':
        deps.store.rebuild?.(); deps.lines.reload(); deps.invalidateDiscovery(); deps.syncDiscovery(true); break
      case 'setLimitMode': { const c = cmd as Extract<LiveCommand, { kind: 'setLimitMode' }>; deps.lines.setLimitMode(c.groupId, c.mode, c.limit); break }
      case 'setTotalLimit': { deps.lines.setTotalLimit((cmd as Extract<LiveCommand, { kind: 'setTotalLimit' }>).limit); break }
      case 'setMonthlyResetDay': { const c = cmd as Extract<LiveCommand, { kind: 'setMonthlyResetDay' }>; deps.lines.setMonthlyResetDay(c.groupId, c.monthlyResetDay); break }
      case 'setSharePolicy': { deps.lines.setSharePolicy((cmd as Extract<LiveCommand, { kind: 'setSharePolicy' }>).policy); break }
      case 'markDifferencesSeen':
      case 'ackDifferences': deps.diffs.markSeen((cmd as { fingerprints?: string[] }).fingerprints); deps.hostChanged(); break
      case 'setKeepAwake': {
        const c = cmd as Extract<LiveCommand, { kind: 'setKeepAwake' }>
        if (typeof c.enabled !== 'boolean') throw Error('防睡眠设置无效')
        deps.keepAwake.setEnabled(c.enabled); deps.hostChanged(); break
      }
      case 'setKeepWarm': {
        const { on } = cmd as Extract<LiveCommand, { kind: 'setKeepWarm' }>
        if (typeof on !== 'boolean') throw Error('缓存保温设置无效')
        // Stop immediately even on a read-only disk. Only start after the preference is durable.
        if (!on) deps.sessionWarmer.setEnabled(false)
        try {
          deps.saveKeepWarm(on)
          warmOffUnsaved = undefined
        } catch (error) {
          if (on) throw error
          warmOffUnsaved = '缓存保温已关闭，但设置没存上。重启 DSH 后可能重新开启。'
          offNote = warmOffUnsaved
        }
        if (on) deps.sessionWarmer.setEnabled(true)
        break
      }
      case 'fillAccount':
      case 'fillProvider': {
        const providerId = (cmd as { providerId?: unknown }).providerId
        if (typeof providerId !== 'string' || !deps.hasAskFill(providerId)) throw Error('这个账号的资料已经齐了')
        await deps.completeProfiles(providerId); deps.hostChanged(); break
      }
      case 'setCompactionPreset': compaction.set((cmd as Extract<LiveCommand, { kind: 'setCompactionPreset' }>).preset); deps.hostChanged(); break
      case 'setModel': {
        const c = cmd as Extract<LiveCommand, { kind: 'setModel' }>
        await deps.readGoModels()
        const row = deps.modelRows().find(m => m.id === c.id)
        if (!row || typeof c.on !== 'boolean' || (c.on && !row.groups.length)) throw Error('你的账号里没有这个模型了')
        // INV-09a: never mutate host llm-pi-ai; only persist Smart Flash's own models.json selection.
        deps.setModelTicked(row.id, row.name, c.on); deps.hostChanged(); break
      }
      case 'setOverageConsent': {
        const c = cmd as Extract<LiveCommand, { kind: 'setOverageConsent' }>
        if (typeof c.endpoint !== 'string' || typeof c.allow !== 'boolean') throw Error('不支持的订阅操作')
        if (c.allow) {
          const ep = deps.lines.endpointPlan().endpoints.find(row => row.id === c.endpoint)
          if (ep && deps.registry.get(ep.route)?.catalog?.unsupportedModelHint) checkBinding(deps.providers, ep)
        }
        await deps.lines.setOverageConsent(c.endpoint, c.allow)
        if (!c.allow && !deps.lines.overageConsentSaved()) offNote = CONSENT_OFF_UNSAVED
        break
      }
      case 'saveEndpoints': offNote = saveChecked((cmd as Extract<LiveCommand, { kind: 'saveEndpoints' }>).plan); break
      case 'changePlan': {
        const c = cmd as Extract<LiveCommand, { kind: 'changePlan' }>
        if (!c.change || typeof c.change !== 'object') throw Error('不支持的订阅操作')
        // An opt-in can be refused before bindAccount. Track only the form's fresh credential write.
        if (c.trackAddition === true && 'addProvider' in c.change && typeof c.change.addProvider === 'string')
          writes.track(c.change.addProvider,c.prepared)
        if ('remove' in c.change && c.change.keyStamp !== undefined) {
          const change = c.change
          if (change.remove.length !== 1 || !change.seen?.[0] || keyStamp(change.seen[0]) !== change.keyStamp)
            throw Error(ACCOUNT_CHANGED)
        }
        const fixedGroups = 'group' in c.change && 'limit' in c.change.set ? [c.change.group] : undefined
        const next = changePlan(deps.lines.endpointPlan(), c.change, deps.syncDiscovery())
        offNote = saveChecked(next, false, fixedGroups)
        if ('addProvider' in c.change) {
          // The returned view can include a later edit. Only the generation we just wrote can be undone.
          const added = next.endpoints.at(-1)!
          const stamp = deps.store.planStamp?.(added.id)
          if (stamp?.revision === next.revision + 1) {
            linkedAccount = { id: added.id, generation: stamp.generation }
            if(c.trackAddition&&c.prepared)writes.created(c.change.addProvider,c.prepared,linkedAccount)
          }
        }
        break
      }
      case 'setOfficial': {
        const c = cmd as Extract<LiveCommand, { kind: 'setOfficial' }>
        if (typeof c.on !== 'boolean' || [c.id, c.provider].some(x => x !== undefined && typeof x !== 'string')) {
          throw Error('不支持的订阅操作')
        }
        if (!c.on) {
          if (deps.lines.isOfficialEnabled() || deps.lines.officialOffPending()) offNote = switchOff()
          else deps.officialLocks.clear()
          break
        }
        const inForce = deps.lines.endpointPlan()
        const rows = inForce.endpoints.filter(e => isOfficialBalanceRoute(e.route))
        const row = c.id === undefined ? rows[0] : rows.find(e => e.id === c.id)
        if (!row) throw Error('找不到这个官方账号，可能在别处删了。开关没变。')
        const ref = actualRef(row, deps.registry)
        if (c.provider !== undefined && c.provider !== ref) {
          throw Error('没有打开：官方余额现在用的提供商和你看到的不一样。请到「管理线路和账号」看一眼再点。')
        }
        if (row.enabled && row.paidApproved === true && deps.lines.isOfficialEnabled()) break
        // INV-04.4: lock to the exact official source active at opt-in (API Key wins if configured, else login wallet).
        const snapshot = officialSnapshot
        if (snapshot === undefined) throw Error('官方余额未开启：还没读到模型设置，请稍后再试。')
        const source = officialProvider(ref, snapshot, deps.account.ready())
        offNote = saveChecked(
          { ...inForce, endpoints: inForce.endpoints.map(e => e.id === row.id ? { ...e, enabled: true } : e) },
          true,
          undefined,
          { id: row.id, source, providers: () => snapshot },
        )
        break
      }
      default:
        throw Error('不支持的订阅操作')
    }

    // Capture our write before awaiting model discovery. A later view may already reflect another window's click.
    const editApplied = captureEdit?.()
    const logged = kind === 'setOfficial' ? undefined : commandFields(cmd as unknown as Record<string, unknown>)
    if (logged) deps.logCommand(logged[0], logged[1], id || undefined, 'user')
    const model = deps.modelOf(id)
    void deps.readGoModels()
    void deps.askOllama()
    if (deps.needsWindows(model)) await waitAtMost(2000, deps.endSignal, signal => deps.ensureWindows(signal, model))
    const view = deps.fullView(id, model)
    const { active: busy, lastDispatch, lastReceipt, auxiliary, waiting, accounts } = deps.dispatches.project(session, view, deps.lines.waiting(id))
    const waitDetail = waiting ? deps.lines.waitDetail(id) : undefined
    return JSON.parse(JSON.stringify({
      ...view, updates: deps.updates?.view(),
      editEpochs: editEpochs(view.endpointPlan, deps.store), editApplied, linkedAccount,
      ...(warmOffUnsaved && view.keepWarm ? { keepWarm: { ...view.keepWarm, offUnsaved: warmOffUnsaved } } : {}),
      ...(deps.runtimeVersion !== undefined ? { runtimeVersion: deps.runtimeVersion } : {}),
      projection: {
        active: busy, lastDispatch, lastReceipt, auxiliary, waiting,
        ...(waitDetail !== undefined ? { waitDetail } : {}),
        ...(accounts !== undefined ? { accounts } : {}),
      },
      ...(offNote ? { message: offNote } : {}),
    }))
  }
}
