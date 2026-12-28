/** Host-only binding state. Endpoint rows must stay readable by older strict validators. */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { EndpointConfig } from '../src/endpoints.ts'
import { ACCOUNT_PROVIDER, isOfficialBalanceRoute, type ChannelRegistry, type CustomPinStore } from './channels.ts'
import { asObject, readState, writeState } from './files.ts'
import type { Profile } from './native.mjs'

function entries(file: string, field: string): Map<string, string> {
  const state = readState(file).ours
  const rows = state?.version === 1 ? asObject(state[field]) : undefined
  return new Map(Object.entries(rows ?? {}).filter((row): row is [string, string] => typeof row[1] === 'string' && !!row[1]))
}

export function customPinStore(file: string): CustomPinStore {
  return {
    pins: entries(file, 'pins'),
    fingerprint: url => createHash('sha256').update(url).digest('hex'),
    save: pins => writeState(file, { version: 1, pins: Object.fromEntries(pins) }),
  }
}

export interface OfficialLocks {
  get(endpointId: string): string | undefined
  lock(endpointId: string, provider: string): void
  clear(): void
  seedFromPlan(endpoints: readonly EndpointConfig[], registry: ChannelRegistry, rows: Record<string, Profile> | undefined): void
  attach?(file: string): void
}

export function createOfficialLocks(file?: string): OfficialLocks {
  let legacy = !file || !existsSync(file)
  let locks = file ? entries(file, 'locks') : new Map<string, string>()
  const write = (next: Map<string, string>) => !file || writeState(file, { version: 1, locks: Object.fromEntries(next) })
  return {
    attach(path) {
      if (file) return
      file = path
      legacy = !existsSync(file)
      locks = entries(file, 'locks')
    },
    get: id => locks.get(id),
    lock(id, provider) {
      const next = new Map(locks).set(id, provider)
      if (!write(next)) throw Error('官方余额未开启：付款来源没存上，请稍后再试。')
      locks = next
      legacy = false
    },
    clear() {
      if (!locks.size) return
      legacy = false
      locks.clear()
      write(locks)
    },
    seedFromPlan(endpoints, registry, rows) {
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
      if (next.size !== locks.size && write(next)) {
        locks = next
        if (file) legacy = false
      }
    },
  }
}
