/** A panel edit belongs to the account the owner saw. A reused row ID alone cannot identify that account. */
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../src/endpoints.ts'
import { isOfficialBalanceRoute } from './channels.ts'
import type { EditRow, LiveCommand, LiveView } from './contracts.ts'

export const ACCOUNT_CHANGED = '这个账号刚被另一个窗口改过。'
/** Non-secret identity captured at a form's own write, never reconstructed from the current selection. */
export type AdditionReceipt = { id: string; generation: number; keyStamp: string; observed: string }
export type AccountEdit = Extract<LiveCommand, { kind: 'setOfficial' | 'setOverageConsent' | 'setLimitMode' | 'setMonthlyResetDay' | 'changePlan' }>
type EditEndpoint = Pick<EndpointConfig, 'id' | 'route' | 'group' | 'providerRef' | 'enabled' | 'paidApproved'>
export type EditSource = Pick<LiveView, 'editEpochs'> & { endpointPlan: { revision: number; endpoints: EditEndpoint[] } }

/** An unreadable stamp or a plan that moved mid-read must never match a click. */
export function editEpochs(plan: EndpointPlan, store: EndpointStore): Record<string, number> | undefined {
  if (!store?.planStamp || !plan) return
  return Object.fromEntries(plan.endpoints.map(e => {
    const stamp = store.planStamp!(e.id)
    return [e.id, stamp?.revision === plan.revision ? stamp.generation : -1]
  }))
}

/** A name or a limit can follow a switch on the same account. Actions that authorize use also need its generation. */
export function observedAccount(cmd: AccountEdit, view?: EditSource, pendingPayer?: string): string | undefined {
  const epochs = view?.editEpochs
  if (!view || !epochs) return
  const endpoints = view.endpointPlan.endpoints
  const rows = (match: (e: EditEndpoint) => boolean, exact = true) => {
    const selected = endpoints.filter(match)
    // Revocation still names the visible account. The host may fall back to its last verified grant when SQLite is busy.
    const revoke = cmd.kind === 'setOverageConsent' && !cmd.allow
    if (!selected.length || (!revoke && selected.some(e => !Number.isSafeInteger(epochs[e.id]) || epochs[e.id]! < 0))) return '?'
    return JSON.stringify(selected.map(e => {
      // The panel may already display a newly selected payment source while waiting for the save reply.
      // Only that one change, on the still-disabled row, can satisfy the click.
      const previous = e.providerRef ?? ''
      const switching = cmd.kind === 'setOfficial' && cmd.on && !e.enabled && pendingPayer !== undefined && pendingPayer !== previous
      return [e.id, e.route, e.group, switching ? pendingPayer : previous,
        ...exact ? [epochs[e.id]! + Number(switching), e.enabled, !!e.paidApproved] : []]
    }))
  }
  const group = (id: string) => rows(e => e.group === id, false)
  switch (cmd.kind) {
    case 'setOfficial': {
      const id = cmd.id ?? endpoints.find(e => isOfficialBalanceRoute(e.route))?.id
      return rows(e => e.id === id && isOfficialBalanceRoute(e.route))
    }
    case 'setOverageConsent': return rows(e => e.id === cmd.endpoint, cmd.allow)
    case 'setMonthlyResetDay':
    case 'setLimitMode': return group(cmd.groupId)
    case 'changePlan': {
      const c = cmd.change
      if ('key' in c) {
        // Selecting a different payer never enables it. The host separately requires the balance to be off.
        const payer = 'providerRef' in c.set && endpoints.some(e => e.id === c.key && isOfficialBalanceRoute(e.route))
        return rows(e => e.id === c.key, !payer && !('label' in c.set))
      }
      if ('group' in c) return group(c.group)
      if ('addKey' in c) return group(c.addKey)
      if ('remove' in c) return rows(e => c.remove.includes(e.id))
      return
    }
  }
}

/** What this window's own accepted edits turn its earlier screen into. Another window's change in between stays visible as a mismatch. */
export function rebase(command: AccountEdit, source: EditSource | undefined, edits: readonly NonNullable<LiveView['editApplied']>[]): EditSource | undefined {
  // Payment permissions belong to the account the owner actually saw. Never transfer them to a replacement.
  if (!source?.editEpochs || command.kind === 'setOverageConsent' || command.kind === 'setOfficial' || !edits.length) return source
  const endpoints = new Map(source.endpointPlan.endpoints.map(e => [e.id, e]))
  const epochs: Record<string, number> = { ...source.editEpochs }
  for (const edit of edits) {
    if (!edit.rows || (edit.revision ?? 0) <= source.endpointPlan.revision) continue
    for (const [id, [was, now]] of Object.entries(edit.rows)) {
      const row = endpoints.get(id)
      if (!was) {
        // A group edit can follow a key we added. A command about a removed key cannot follow a reused ID.
        if (row || (command.kind === 'changePlan' && ('key' in command.change || 'remove' in command.change))) continue
      } else if (!row || row.route !== was.route || row.group !== was.group || (row.providerRef ?? '') !== was.ref
        || epochs[id] !== was.epoch || row.enabled !== was.on || !!row.paidApproved !== was.paid) continue
      if (!now) { endpoints.delete(id); continue }
      endpoints.set(id, { id, route: now.route, group: now.group, enabled: now.on, paidApproved: now.paid, ...now.ref ? { providerRef: now.ref } : {} })
      epochs[id] = now.epoch
    }
  }
  return { endpointPlan: { revision: source.endpointPlan.revision, endpoints: [...endpoints.values()] }, editEpochs: epochs }
}

/** Only advance a click that was already waiting on this very edit, never to a later refresh from another window. */
export function followEdit<T extends AccountEdit>(command: T, edit?: LiveView['editApplied']): T {
  return edit && edit.after !== '?' && command.observed === edit.before ? { ...command, observed: edit.after } : command
}

/** Keep older RPCs without a panel snapshot compatible. The global off action always takes effect. */
export function checkEdit(command: LiveCommand, plan: () => EndpointPlan, store: EndpointStore) {
  if (!('observed' in command)) return
  const snapshot = () => {
    const endpointPlan = plan()
    return { endpointPlan, editEpochs: editEpochs(endpointPlan, store) }
  }
  const old = snapshot(), before = observedAccount(command, old)
  if (!before || before === '?' || before !== command.observed) {
    if (command.kind === 'setOfficial') {
      if (!command.on) return
      const payer = plan().endpoints.find(e => isOfficialBalanceRoute(e.route) && (!command.id || e.id === command.id))
      if (payer && command.provider && (payer.providerRef ?? 'deepseek') !== command.provider)
        throw Error('没有打开：官方余额现在用的提供商和你看到的不一样。请到「管理线路和账号」看一眼再点。')
      throw Error('没有打开：官方余额设置刚被另一个窗口改过。请核对付款来源后再点。')
    }
    if (before === '?' && command.kind === 'changePlan' && 'key' in command.change) {
      const id = command.change.key
      if (!plan().endpoints.some(e => e.id === id)) throw Error('找不到这把密钥，可能在别处删了。')
    }
    throw Error(ACCOUNT_CHANGED)
  }
  if (command.kind !== 'setOfficial' && command.kind !== 'changePlan') return
  const change = command.kind === 'changePlan' ? command.change : undefined
  if (change && !('addKey' in change || 'remove' in change || ('key' in change && !('label' in change.set)))) return
  return () => {
    const now = snapshot(), revision = now.endpointPlan.revision
    // A second commit between these reads is not evidence of what this command changed.
    if (revision !== old.endpointPlan.revision + 1) return
    const after = observedAccount(command, now) ?? '?'
    if (!change) return { before, after }
    const previous = new Map(old.endpointPlan.endpoints.map(e => [e.id, e]))
    const current = new Map(now.endpointPlan.endpoints.map(e => [e.id, e]))
    const ids = 'key' in change ? [change.key] : 'remove' in change ? change.remove :
      [...current.keys()].filter(id => !previous.has(id))
    const row = (e: EndpointConfig | undefined, view: EditSource): EditRow | null => e ? {
      route: e.route, group: e.group, ref: e.providerRef ?? '', on: e.enabled, paid: !!e.paidApproved, epoch: view.editEpochs?.[e.id] ?? -1,
    } : null
    const rows = Object.fromEntries(ids.map(id => [id, [row(previous.get(id), old), row(current.get(id), now)] as const]))
    return { before, after, revision, rows }
  }
}
