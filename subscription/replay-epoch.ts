/** 账号换过密钥（或改指另一把）以后，换之前产生的思考内容不再发给它。每条回答盖上当时已知的“最近一次有账号换密钥”的时刻；
 * 账号自己换的时刻记在它名下，随 lines.json 保存，重启后照样认得。只拿上次看到的和现在看到的比：头一回见到、这次读不到，都不算换过。 */
import type { LinesState } from './lines-state.ts'
import type { KeyHealth } from './lines-types.ts'
import { bindingId } from './account-references.ts'
import { credentialSaved } from './line-health.ts'
import { save, type SavedLines } from './state-files.ts'

/** `changedRef`：这个密钥引用里的值刚被换掉。 */
export function syncReplay(state: LinesState, changedRef?: string): void {
  if (state.closed || !state.readBindings) return
  const { replay } = state, at = Math.max(Date.now(), replay.last + 1)
  const now = new Map(state.readBindings(state.plan.endpoints).map(r => [r.id, r]))
  // Reuse the same object across a rename or removal. Replacing the credential gives all its rows a fresh object.
  const keys = new Map<string, KeyHealth>()
  for (const [id, item] of replay.seen) if (item.key && item.ref !== changedRef && state.lines.has(id)) keys.set(item.key.id, item.key)
  let any = false
  for (const id of new Set([...replay.seen.keys(), ...now.keys()])) {
    const was = replay.seen.get(id), row = now.get(id), ref = row?.ref ?? was?.ref
    const sig = row ? JSON.stringify([row.provider, row.route, row.ref, row.url]) : was?.sig
    const moved = ref !== undefined && ref === changedRef || was?.sig !== undefined && was.sig !== sig
    const refId = row && bindingId(row.route, row.ref)
    let key = state.lines.has(id) ? was?.key : undefined
    if (row) {
      const url = row.url ?? state.d.registry.get(row.route)?.approvedBaseURLs[0] ?? ''
      const name = refId && refId + '\0' + url.replace(/\/$/, '')
      key = name ? keys.get(name) ?? { id: name } : undefined
      if (key) keys.set(key.id, key)
    }
    replay.seen.set(id, { ref, key, sig, rekeyed: moved ? at : was?.rekeyed ?? 0 })
    if (moved) {
      const line = state.lines.get(id)
      if (line && was?.key !== key) line.acct = { restUntil: 0, strikes: 0 }
      credentialSaved(state, id)
    }
    any ||= moved
  }
  if (!any) return
  replay.last = at
  save(state, 'lines')
}

/** 从 `sourceId` 来、盖着 `stamp` 的思考能不能发给 `targetId`：两边都没换过就能；换过的，只认换之后盖的。 */
export function canReplay(state: LinesState, targetId: string, sourceId: string, stamp?: string): boolean {
  syncReplay(state)
  const { seen } = state.replay, need = Math.max(seen.get(targetId)?.rekeyed ?? 0, seen.get(sourceId)?.rekeyed ?? 0)
  return need === 0 || Number(stamp) >= need
}

export function restoreReplay({ replay }: LinesState, saved: SavedLines['lines']): void {
  for (const [id, row] of Object.entries(saved ?? {})) {
    const at = row?.rekeyed
    if (!Number.isSafeInteger(at) || (at as number) <= 0) continue
    replay.seen.set(id, { rekeyed: at as number })
    replay.last = Math.max(replay.last, at as number)
  }
}
