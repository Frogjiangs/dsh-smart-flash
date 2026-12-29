/** Host-only binding state. Endpoint rows must stay readable by older strict validators. */
import { createHash } from 'node:crypto'
import type { EndpointConfig } from '../src/endpoints.ts'
import { ACCOUNT_PROVIDER, isOfficialBalanceRoute, type ChannelRegistry, type CustomPinStore } from './channels.ts'
import { asObject, ensureBindingMarker, readState, writeBindingState } from './files.ts'
import type { Profile } from './native.mjs'

function entries(file: string, field: string) {
  const { ours, newer, unreadable } = readState(file, { backup: false })
  const legacy = !unreadable && !ours && !newer
  const rows = ours?.version === 1 ? asObject(ours[field]) : undefined
  const valid = rows && Object.values(rows).every(v => typeof v === 'string' && v.length > 0)
  const values = new Map<string, string>(valid ? Object.entries(rows as Record<string, string>) : [])
  // Older builds created a backup only on the second save. Remember first saves too,
  // so losing a primary later cannot look like a fresh installation.
  const unprotected = !newer && values.size > 0 && !ensureBindingMarker(file)
  return { values, legacy, blocked: !legacy && !valid ? 'read' : unprotected ? 'write' : undefined } as const
}

export function customPinStore(file: string): CustomPinStore {
  const { values, blocked } = entries(file, 'pins')
  return {
    pins: values, blocked,
    fingerprint: url => createHash('sha256').update(url).digest('hex'),
    save: pins => writeBindingState(file, { version: 1, pins: Object.fromEntries(pins) }),
  }
}

export interface OfficialLocks {
  get(endpointId: string): string | undefined
  current?(endpointId: string, provider: string): boolean
  refresh?(): void
  needsApproval?(endpointId: string): boolean
  lock(endpointId: string, provider: string): void
  clear(): void
  seedFromPlan(endpoints: readonly EndpointConfig[], registry: ChannelRegistry, rows: Record<string, Profile> | undefined): void
  attach?(file: string): void
}

export function createOfficialLocks(file?: string): OfficialLocks {
  let { values: locks, legacy, blocked } = file ? entries(file, 'locks') : { values: new Map<string, string>(), legacy: true, blocked: undefined }
  const write = (next: Map<string, string>) => !file || writeBindingState(file, { version: 1, locks: Object.fromEntries(next) })
  return {
    attach(path) {
      if (file) return
      file = path
      const state = entries(file, 'locks')
      locks = state.values
      legacy = state.legacy
      blocked = state.blocked
    },
    get: id => blocked ? undefined : locks.get(id),
    current(id, provider) {
      if (blocked || locks.get(id) !== provider) return false
      if (!file) return true
      const { ours, unreadable } = readState(file, { backup: false, maxWaitMs: 0 })
      return !unreadable && ours?.version === 1 && asObject(ours.locks)?.[id] === provider
    },
    refresh() {
      if (!file) return
      const state = entries(file, 'locks')
      locks = state.values
      blocked = state.blocked
      // Losing a file in a running process never restores permission to migrate an old payment source.
      legacy = legacy && state.legacy
    },
    needsApproval: id => !!blocked || (!legacy && !locks.has(id)),
    lock(id, provider) {
      const next = new Map(locks).set(id, provider)
      if (!write(next)) throw Error('官方余额未开启：付款来源没存上，请稍后再试。')
      locks = next
      blocked = undefined
      legacy = false
    },
    clear() {
      if (!locks.size) return
      legacy = false
      locks.clear()
      write(locks)
    },
    seedFromPlan(endpoints, registry, rows) {
      if (blocked) return
      const next = new Map(locks)
      for (const ep of endpoints) {
        if (!isOfficialBalanceRoute(ep.route) || !ep.enabled || ep.paidApproved !== true || locks.has(ep.id)) continue
        const ref = ep.providerRef ?? registry.get(ep.route)?.defaultProvider
        if (!ref) continue
        const shared = ref === 'deepseek' || ref === 'deepseek-official'
        // Upgrade only once, from a populated provider directory. Empty migration snapshots are inconclusive.
        if (shared && !legacy) continue
        if (ref === ACCOUNT_PROVIDER || (rows && Object.hasOwn(rows, ref))) next.set(ep.id, ref)
        else if (shared && rows && Object.keys(rows).length) next.set(ep.id, ACCOUNT_PROVIDER)
      }
      if (next.size === locks.size) return
      // A failed save must not let a later settings refresh choose another payment source.
      const migrating = legacy
      if (file) legacy = false
      if (write(next)) locks = next
      // A busy primary need not block its companion. Leave evidence for a restart, never approval.
      else if (file && migrating) ensureBindingMarker(file)
    },
  }
}
