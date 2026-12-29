/** limit-modes.json and share-policy.json: what the owner set, in files without a revision that every DSH on this folder
 * writes. How they are read and checked, how another window's change is followed, and how one is written without putting
 * back what another window changed. */
import { LIMIT_GUARD, type LimitMode } from '../src/endpoints.ts'
import { stepWeight } from './choose.ts'
import type { ShareEdit, ShareMode } from './contracts.ts'
import { asObject, follower, layOver, updateState, type FileRetryOptions } from './files.ts'
import type { LinesState, SharedSettings } from './lines-state.ts'
import { finite, type ModesSnapshot, type SharePolicySnapshot } from './lines-types.ts'

/** Accounts a state file may name: the technical bound only, never a cap on how many accounts are stacked. */
const MAX_SHARE_ENTRIES = LIMIT_GUARD
const isShareMode = (v: unknown): v is ShareMode => v === 'balance' || v === 'ratio' || v === 'order'
const validGroupId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64 && !/[\p{C}]/u.test(v)
export const isLimitMode = (v: unknown): v is LimitMode => v === 'auto' || v === 'fixed'
/** What `read` makes of each account's number, for as many accounts as a file may name; undefined leaves one out. */
const byId = (raw: unknown, read: (v: unknown) => number | undefined): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const [id, v] of Object.entries(asObject(raw) ?? {}).filter(([id]) => validGroupId(id)).slice(0, MAX_SHARE_ENTRIES)) {
    const n = read(v)
    if (n !== undefined) out[id] = n
  }
  return out
}
/** Accounts in the order given, each once. */
const idsIn = (raw: readonly unknown[]): string[] => [...new Set(raw.filter(validGroupId))].slice(0, MAX_SHARE_ENTRIES)

export function parseModes(raw: unknown): ModesSnapshot | undefined {
  const o = asObject(raw)
  if (o?.version !== 1) return undefined
  const pick = (v: unknown): Record<string, LimitMode> => {
    const out: Record<string, LimitMode> = {}
    for (const [id, mode] of Object.entries(asObject(v) ?? {}).slice(0, MAX_SHARE_ENTRIES)) {
      if (validGroupId(id) && isLimitMode(mode)) out[id] = mode
    }
    return out
  }
  // The owner's number as written: no cap of its own (0.2.27 reads a larger one back as 12, and one above 64 as 自动).
  const total = typeof o.totalLimit === 'number' && Number.isSafeInteger(o.totalLimit) && o.totalLimit >= 1
    ? Math.min(LIMIT_GUARD, o.totalLimit) : undefined
  return { version: 1, groups: pick(o.groups), endpoints: pick(o.endpoints), ...total === undefined ? {} : { totalLimit: total } }
}

export function parseShareSnap(raw: unknown): SharePolicySnapshot | undefined {
  const o = asObject(raw)
  if (o?.version !== 1 || !isShareMode(o.mode)) return undefined
  return {
    version: 1, mode: o.mode, weights: byId(o.weights, stepWeight), order: Array.isArray(o.order) ? idsIn(o.order) : [],
    counts: byId(o.counts, v => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined),
    countsSince: finite(o.countsSince) && o.countsSince >= 0 ? o.countsSince : 0,
  }
}

export interface SharePolicyInput { mode: ShareMode; weights?: Readonly<Record<string, number>>; order?: readonly string[]; edit?: ShareEdit }

export function validateSharePolicyInput(raw: unknown): { mode: ShareMode; weights: Record<string, number>; order: string[] } {
  const obj = asObject(raw)
  if (!obj) throw Error('分配方式参数无效')
  if (!isShareMode(obj.mode)) throw Error('不支持的分配方式')
  if (obj.weights !== undefined && !asObject(obj.weights)) throw Error('分配比例参数无效')
  const weights = byId(obj.weights, v => {
    const w = stepWeight(v)
    if (w === undefined) throw Error('分配比例必须在 0 到 100 之间')
    return w
  })
  if (obj.order !== undefined && !Array.isArray(obj.order)) throw Error('分配顺序参数无效')
  return { mode: obj.mode, weights, order: idsIn(obj.order ?? []) }
}

/** The full policy is still sent for older hosts. On a shared folder the sliders, ordering and mode are independent. */
export function applyShareEdit(state: LinesState, input: SharePolicyInput) {
  const next = validateSharePolicyInput(input)
  if (input.edit === undefined) return next
  const { field, revision } = input.edit, { mode, weights, order } = state.share
  const changed = '这个账号刚被另一个窗口改过。'
  if (revision !== state.storedPlan.revision || (state.d.store.planStamp && state.d.store.planStamp()?.revision !== revision)) throw Error(changed)
  if (field === 'mode') return { mode: next.mode, weights, order: order.length ? order : next.order }
  if (next.mode !== mode) throw Error(changed)
  if (field === 'order' && mode === 'order') return { mode, weights, order: next.order }
  if (mode !== 'ratio' || !Array.isArray(field) || !field.length || field.length > MAX_SHARE_ENTRIES) throw Error(changed)
  const patch = field.map(id => {
    if (!validGroupId(id) || !Object.hasOwn(next.weights, id)) throw Error(changed)
    return [id, next.weights[id]!] as const
  })
  return { mode, weights: { ...weights, ...Object.fromEntries(patch) }, order }
}

/** The two files as last read or written here. What differs in the state now still waits for the disk. */
export const sharedOf = (state: LinesState): SharedSettings => state.shared ??= {
  modes: state.modes, share: state.share, newModes: follower(state.d.modesFile), newShare: follower(state.d.sharePolicyFile),
}
/** Every version writes `groups`, empty too: a file without it is damaged, not another window's "all back to 自动". */
const theirModes = (raw: unknown) => asObject(asObject(raw)?.groups) && parseModes(raw)
/** `later` counts where it differs from `base`, `other` everywhere else. */
function mergeModes(base: ModesSnapshot, later: ModesSnapshot, other: ModesSnapshot): ModesSnapshot {
  const rows = (m: ModesSnapshot, key: 'groups' | 'endpoints') => new Map(Object.entries(m[key]))
  const table = (key: 'groups' | 'endpoints') => Object.fromEntries(layOver(rows(base, key), rows(later, key), rows(other, key)))
  const total = (later.totalLimit !== base.totalLimit ? later : other).totalLimit
  return { version: 1, groups: table('groups'), endpoints: table('endpoints'), ...total === undefined ? {} : { totalLimit: total } }
}
/** What the owner chose. The counts are only what this DSH has sent so far. */
const policyOf = (s: SharePolicySnapshot): string => JSON.stringify([s.mode, s.weights, s.order, s.countsSince])

/** Take over what another DSH changed; a change of ours the disk refused stays. A file that is missing, damaged or busy
 * changes nothing. True: the caller has to put the plan together again (state.apply). */
export function followModes(state: LinesState): boolean {
  const saved = sharedOf(state), theirs = theirModes(saved.newModes())
  if (!theirs) return false
  const next = mergeModes(saved.modes, theirs, state.modes), moved = JSON.stringify(next) !== JSON.stringify(state.modes)
  saved.modes = theirs
  state.unreadableSettings.delete('modes')
  if (moved) state.modes = next
  return moved
}
/** A refused policy is never in force (setSharePolicy), so the file's own is always the one to use. */
export function followShare(state: LinesState): void {
  const saved = sharedOf(state), theirs = parseShareSnap(saved.newShare())
  if (!theirs) return
  state.unreadableSettings.delete('share')
  if (policyOf(theirs) !== policyOf(state.share)) state.share = theirs
  saved.share = state.share
}
/** Every write, the retries and the last one of a shutdown too: what another DSH changed since stays as it is in the
 * file, and is followed at the next look. */
export function writeSetting(state: LinesState, what: 'modes' | 'share', file: string, opts?: FileRetryOptions): boolean {
  const { modes, share, shared } = state
  let accepted = share
  if (!updateState(file, now => {
    if (what === 'modes') {
      const theirs = theirModes(now)
      return shared && theirs ? mergeModes(shared.modes, theirs, modes) : modes
    }
    const theirs = parseShareSnap(now)
    if (!shared) return share
    const edited = policyOf(share) !== policyOf(shared.share)
    if (edited && state.d.store.planStamp && state.d.store.planStamp()?.revision !== state.storedPlan.revision) return undefined
    if (theirs && policyOf(theirs) !== policyOf(shared.share)) {
      if (edited) return undefined
      accepted = theirs
    }
    return accepted
  }, 2, opts)) return false
  if (what === 'share') state.share = accepted
  if (shared) Object.assign(shared, what === 'modes' ? { modes } : { share: accepted })
  return true
}
