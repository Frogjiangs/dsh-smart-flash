/** limit-modes.json, share-policy.json and picks.json: what the owner set, in files without a revision that every DSH on
 * this folder writes. How they are read and checked, how another window's change is followed, and how one is written
 * without putting back what another window changed. */
import { dirname, join } from 'node:path'
import { LIMIT_GUARD, type LimitMode } from '../src/endpoints.ts'
import { isLivePickValue } from './channels.ts'
import { stepWeight } from './choose.ts'
import type { ShareEdit, ShareMode } from './contracts.ts'
import { asObject, follower, layOver, updateState, type FileRetryOptions } from './files.ts'
import type { LinesState, SharedSettings } from './lines-state.ts'
import { finite, type Choice, type ModesSnapshot, type PicksSnapshot, type SharePolicySnapshot } from './lines-types.ts'
import { sessionTag } from './run-log.ts'

/** Conversations whose pick is kept for the next start. */
export const MAX_PICKS = 2_000
/** Auto-revocation tombstones kept alongside picks so another window cannot revive a cleared pick. */
export const MAX_CLEARED_PICKS = 1_000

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

/** The shared files as last read or written here. What differs in the state now still waits for the disk. */
const picksFileOf = (state: LinesState) => state.d.file && join(dirname(state.d.file), 'picks.json')
export const sharedOf = (state: LinesState): SharedSettings => state.shared ??= {
  modes: state.modes, share: state.share,
  picks: clonePicksSnap({ picks: state.picks, cleared: state.clearedPicks }),
  newModes: follower(state.d.modesFile), newShare: follower(state.d.sharePolicyFile), newPicks: follower(picksFileOf(state)),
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

type PickEntry = { kind: 'pick'; choice: Choice; at?: number } | { kind: 'cleared'; at: number } | undefined

const clonePicked = (p: Choice['picked']): Choice['picked'] => p ? { ...p } : undefined
const cloneChoice = (c: Choice): Choice => ({ pick: c.pick, ...c.picked ? { picked: clonePicked(c.picked) } : {} })
const clonePicksSnap = (snap: { picks?: ReadonlyMap<string, Choice>; cleared?: ReadonlyMap<string, number> }): PicksSnapshot => ({
  picks: new Map(snap.picks ? [...snap.picks].map(([k, v]) => [k, cloneChoice(v)]) : []),
  cleared: new Map(snap.cleared ?? []),
})
export function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) map.delete(map.keys().next().value!)
}

/** Collect session tags for currently open (non-disposed) sessions in this window. */
export function openPickTags(state: LinesState): Set<string> {
  const tags = new Set<string>()
  for (const [id, s] of state.sessions ?? []) {
    if (!s.disposed && !id.includes('\0')) tags.add(sessionTag(id))
  }
  for (const id of state.memPicks?.keys() ?? []) {
    if (!id.includes('\0')) tags.add(sessionTag(id))
  }
  return tags
}

/** Evict over-cap picks oldest-first in 3 tiers: confirmed-deleted sessions (only when `liveTags` is reliably known),
 * then sessions not currently open in this window, then hard-cap FIFO fallback. Never runs or queries under cap. */
export function trimPicks(
  picks: Map<string, Choice>,
  max: number,
  openTags?: ReadonlySet<string> | (() => ReadonlySet<string>),
  liveTags?: ReadonlySet<string> | (() => ReadonlySet<string> | undefined),
): void {
  if (picks.size <= max) return
  const open = typeof openTags === 'function' ? openTags() : openTags
  let live: ReadonlySet<string> | undefined
  try { live = typeof liveTags === 'function' ? liveTags() : liveTags } catch { live = undefined }
  if (live !== undefined) {
    for (const tag of [...picks.keys()]) {
      if (picks.size <= max) return
      if (!live.has(tag) && !open?.has(tag)) picks.delete(tag)
    }
  }
  if (open !== undefined && open.size > 0) {
    for (const tag of [...picks.keys()]) {
      if (picks.size <= max) return
      if (!open.has(tag)) picks.delete(tag)
    }
  }
  trimMap(picks, max)
}

/** picks.json's rows; one that does not read as a pick is left out. */
export function parsePicks(raw: Record<string, unknown> | undefined): [string, Choice][] {
  const rows: unknown[] = Array.isArray(raw?.picks) ? raw.picks.slice(-MAX_PICKS) : []
  return rows.flatMap((row): [string, Choice][] => {
    const [tag, choice] = Array.isArray(row) ? row as unknown[] : []
    const { pick, picked } = asObject(choice) ?? {}, { by, at, note } = asObject(picked) ?? {}
    if (typeof tag !== 'string' || !isLivePickValue(pick)) return []
    if (by === 'fallback') return [[tag, { pick, picked: { by, ...typeof note === 'string' ? { note } : {} } }]]
    return finite(at) ? [[tag, { pick, picked: { ...by === 'user' ? { by } : {}, at } }]] : []
  })
}

/** Timestamped auto revocations stored alongside picks so another window cannot revive a cleared pick. */
export function parseClearedPicks(raw: Record<string, unknown> | undefined): [string, number][] {
  const rows: unknown[] = Array.isArray(raw?.cleared) ? raw.cleared.slice(-MAX_CLEARED_PICKS) : []
  return rows.flatMap((row): [string, number][] => {
    const [tag, at] = Array.isArray(row) ? row as unknown[] : []
    return typeof tag === 'string' && finite(at) ? [[tag, at]] : []
  })
}

function normalizePicksSnap(raw: Record<string, unknown> | undefined): PicksSnapshot {
  const picks = new Map(parsePicks(raw))
  const cleared = new Map(parseClearedPicks(raw))
  for (const [tag, clearedAt] of [...cleared]) {
    const c = picks.get(tag)
    if (!c) continue
    const pickAt = c.picked && 'at' in c.picked ? c.picked.at : undefined
    if (pickAt !== undefined && pickAt > clearedAt) cleared.delete(tag)
    else picks.delete(tag)
  }
  return { picks, cleared }
}

/** Read startup picks.json (0.9.15/0.9.9 files omit `cleared`). */
export const loadPicksSnap = (raw: Record<string, unknown> | undefined): PicksSnapshot => normalizePicksSnap(raw)

const theirPicks = (raw: unknown): PicksSnapshot | undefined => {
  const obj = asObject(raw)
  return obj?.version === 1 && Array.isArray(obj.picks) ? normalizePicksSnap(obj) : undefined
}

const entryOf = (snap: PicksSnapshot, tag: string): PickEntry => {
  const c = snap.picks.get(tag)
  if (c) return { kind: 'pick', choice: c, at: c.picked && 'at' in c.picked ? c.picked.at : undefined }
  const at = snap.cleared.get(tag)
  return at !== undefined ? { kind: 'cleared', at } : undefined
}

function sameChoice(a: Choice | undefined, b: Choice | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.pick !== b.pick) return false
  const pa = a.picked, pb = b.picked
  if (pa === pb) return true
  if (!pa || !pb || pa.by !== pb.by) return false
  if (pa.by === 'fallback' && pb.by === 'fallback') return pa.note === pb.note
  return 'at' in pa && 'at' in pb && pa.at === pb.at
}

function sameEntry(a: PickEntry, b: PickEntry): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  return a.kind === 'cleared' ? a.at === (b as { kind: 'cleared'; at: number }).at
    : sameChoice(a.choice, (b as { kind: 'pick'; choice: Choice }).choice)
}

function samePicksSnap(a: PicksSnapshot, b: PicksSnapshot): boolean {
  if (a.picks.size !== b.picks.size || a.cleared.size !== b.cleared.size) return false
  for (const [k, v] of a.picks) if (!sameChoice(v, b.picks.get(k))) return false
  for (const [k, v] of a.cleared) if (b.cleared.get(k) !== v) return false
  return true
}

function mergePickEntry(b: PickEntry, d: PickEntry, o: PickEntry): PickEntry {
  if (sameEntry(o, b)) return d
  if (sameEntry(d, b)) return o
  if (d === undefined) return o
  if (o === undefined) return d
  if (d.at !== undefined && o.at !== undefined) {
    if (o.at !== d.at) return o.at > d.at ? o : d
    if (o.kind === 'cleared' && d.kind !== 'cleared') return o
    return d
  }
  if (d.at !== undefined) return d
  if (o.at !== undefined) return o
  return d
}

function mergePicks(
  base: PicksSnapshot,
  disk: PicksSnapshot,
  ours: PicksSnapshot,
  openTags?: () => ReadonlySet<string>,
  liveTags?: () => ReadonlySet<string> | undefined,
): PicksSnapshot {
  const picks = new Map<string, Choice>(), cleared = new Map<string, number>()
  const resolved = new Map<string, { entry: PickEntry; fromOurs: boolean }>()
  for (const tag of new Set([...base.picks.keys(), ...base.cleared.keys(), ...disk.picks.keys(), ...disk.cleared.keys(), ...ours.picks.keys(), ...ours.cleared.keys()])) {
    const b = entryOf(base, tag), d = entryOf(disk, tag), o = entryOf(ours, tag)
    const entry = mergePickEntry(b, d, o)
    if (entry) resolved.set(tag, { entry, fromOurs: !sameEntry(o, b) && sameEntry(entry, o) && !sameEntry(entry, d) })
  }
  for (const tag of disk.picks.keys()) {
    const r = resolved.get(tag)
    if (r && !r.fromOurs && r.entry?.kind === 'pick') picks.set(tag, cloneChoice(r.entry.choice))
  }
  for (const tag of ours.picks.keys()) {
    const r = resolved.get(tag)
    if (r && r.entry?.kind === 'pick' && !picks.has(tag)) picks.set(tag, cloneChoice(r.entry.choice))
  }
  for (const tag of disk.cleared.keys()) {
    const r = resolved.get(tag)
    if (r && !r.fromOurs && r.entry?.kind === 'cleared') cleared.set(tag, r.entry.at)
  }
  for (const tag of ours.cleared.keys()) {
    const r = resolved.get(tag)
    if (r && r.entry?.kind === 'cleared' && !cleared.has(tag)) cleared.set(tag, r.entry.at)
  }
  trimPicks(picks, MAX_PICKS, openTags, liveTags)
  trimMap(cleared, MAX_CLEARED_PICKS)
  return { picks, cleared }
}

function syncSessionsFromPicks(state: LinesState, prev: PicksSnapshot, next: PicksSnapshot): void {
  const apply = (id: string, target: Choice, allowDeleteMem: boolean) => {
    if (target.picked?.by === 't3') return
    const tag = sessionTag(id), before = entryOf(prev, tag), after = entryOf(next, tag)
    if (sameEntry(before, after)) return
    const ownAt = target.picked && 'at' in target.picked ? target.picked.at : undefined
    if (after?.kind === 'pick') {
      if (ownAt !== undefined && after.at !== undefined && ownAt > after.at) return
      target.pick = after.choice.pick
      target.picked = clonePicked(after.choice.picked)
      if (allowDeleteMem) state.memPicks?.delete(id)
    } else if (after?.kind === 'cleared') {
      if (ownAt !== undefined && ownAt > after.at) return
      target.pick = 'auto'
      delete target.picked
      if (allowDeleteMem) state.memPicks?.delete(id)
    }
  }
  for (const [id, s] of state.sessions ?? []) apply(id, s, true)
  for (const [id, m] of [...state.memPicks ?? []]) {
    apply(id, m, false)
    if (m.pick === 'auto' && m.picked === undefined && m.follow === undefined) state.memPicks.delete(id)
  }
}

const serializePicks = (snap: PicksSnapshot) => ({
  version: 1,
  picks: [...snap.picks],
  ...snap.cleared.size ? { cleared: [...snap.cleared] } : {},
})

/** Follow picks written by another DSH window without losing unsaved local changes. */
export function followPicks(state: LinesState): boolean {
  const saved = sharedOf(state), theirs = theirPicks(saved.newPicks())
  if (!theirs) return false
  const prev: PicksSnapshot = { picks: state.picks ?? new Map(), cleared: state.clearedPicks ?? new Map() }
  const openTags = () => openPickTags(state), liveTags = () => state.d?.liveSessionTags?.()
  const next = mergePicks(saved.picks, theirs, prev, openTags, liveTags), moved = !samePicksSnap(prev, next)
  saved.picks = clonePicksSnap(theirs)
  if (moved) {
    state.picks = next.picks
    state.clearedPicks = next.cleared
    syncSessionsFromPicks(state, prev, next)
  }
  return moved
}

/** Merge local pick changes with what another DSH wrote on disk and atomically replace picks.json. */
export function writePicks(state: LinesState, file: string, opts?: FileRetryOptions): boolean {
  const shared = state.shared
  const picks = state.picks ?? new Map<string, Choice>(), cleared = state.clearedPicks ?? new Map<string, number>()
  const openTags = () => openPickTags(state), liveTags = () => state.d?.liveSessionTags?.()
  if (!shared) {
    const trimmed = clonePicksSnap({ picks, cleared })
    trimPicks(trimmed.picks, MAX_PICKS, openTags, liveTags)
    trimMap(trimmed.cleared, MAX_CLEARED_PICKS)
    return updateState(file, () => serializePicks(trimmed), undefined, opts)
  }
  const prev: PicksSnapshot = { picks, cleared }
  let written = clonePicksSnap(prev)
  if (!updateState(file, now => {
    const theirs = theirPicks(now)
    if (theirs) {
      written = mergePicks(shared.picks, theirs, prev, openTags, liveTags)
    } else {
      written = clonePicksSnap(prev)
      trimPicks(written.picks, MAX_PICKS, openTags, liveTags)
      trimMap(written.cleared, MAX_CLEARED_PICKS)
    }
    return serializePicks(written)
  }, undefined, opts)) return false
  const moved = !samePicksSnap(prev, written)
  shared.picks = clonePicksSnap(written)
  if (moved) {
    state.picks = written.picks
    state.clearedPicks = written.cleared
    syncSessionsFromPicks(state, prev, written)
  }
  return true
}
