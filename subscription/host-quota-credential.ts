import { digest } from './gateway-state.ts'
import type { Lines } from './lines.ts'
import { createCredentialResolvers, quotaCredentialRef, validateQuotaCredential, type QuotaCredentialKind } from './quota-credential.ts'

interface Store {
  resolve(ref: string): Promise<{ value: string } | undefined>
  readRecord(key: string): Promise<{ kind: string; payload?: unknown } | undefined>
  listRecords(): Promise<readonly { key: string; kind: string }[]>
  modifyRecord(key: string, update: () => Promise<{ kind: 'grant'; payload: unknown }>): Promise<unknown>
  deleteRecord(key: string): Promise<void>
}
type Account = { ref: string; provider: string }
type Owner = Account & { token: string }
const scope = 'smart-flash-subscriptions/quota-'
const prefix = (provider: string) => scope + digest(provider) + '-'

// DSH CredentialRef accepts POSIX variable names only. Different providers may use the
// same reference, so each gets its own <ref>:quota in the plugin record namespace.
function address({ ref, provider }: Account) {
  const slot = quotaCredentialRef(ref)
  if (!slot || !provider) throw Error('INVALID_PROVIDER_BINDING')
  return { slot, key: prefix(provider) + digest(slot) }
}

export const quotaRecordKey = (account: Account) => address(account).key

const binding = ({ provider, token }: Owner) => digest([provider, token])

async function recordOf(store: Store, account: Account) {
  const { slot, key } = address(account)
  const record = await store.readRecord(key)
  if (!record) return
  const data = record.payload as { slot?: string; binding?: string; value?: unknown }
  if (record.kind !== 'grant' || data?.slot !== slot || typeof data.binding !== 'string' || data.value === undefined)
    throw Error('INVALID_PROVIDER_BINDING')
  return { key, binding: data.binding, value: data.value }
}

// While the inference lookup was pending another window might have installed a new management key.
type Stored = Awaited<ReturnType<typeof recordOf>>
async function retire(store: Store, account: Account, before: Stored, token: string | undefined) {
  if (!before || (token && before.binding === binding({ ...account, token }))) return
  const current = await recordOf(store, account)
  if (current?.binding !== before.binding || current.value !== before.value) throw Error('PROVIDER_CHANGED')
  await store.deleteRecord(before.key)
}

export async function readQuotaCredential(store: Store, owner: Owner, kind: QuotaCredentialKind, cleanup = false) {
  return createCredentialResolvers(async () => {
    const data = await recordOf(store, owner)
    if (!data) return
    if (data.binding === binding(owner)) return { value: data.value }
    // The live reader also detects silent rotation. Panel previews are read-only.
    if (cleanup) {
      const token = (await store.resolve(owner.ref))?.value
      if (token !== owner.token) throw Error('PROVIDER_CHANGED')
      await retire(store, owner, data, token)
    }
  }).resolveQuotaCredential(owner.ref, kind)
}

export async function clearQuotaCredential(store: Store, account: Account) {
  try { await store.deleteRecord(address(account).key) } catch { throw Error('INVALID_PROVIDER_BINDING') }
}

export async function writeQuotaCredential(store: Store, owner: Owner, kind: QuotaCredentialKind, value: unknown) {
  if (value === null) return clearQuotaCredential(store, owner)
  if (!validateQuotaCredential(kind, value)) throw Error('INVALID_CREDENTIAL')
  const { slot, key } = address(owner)
  try {
    await store.modifyRecord(key, async () => ({ kind: 'grant', payload: { slot, binding: binding(owner), value } }))
  } catch { throw Error('INVALID_PROVIDER_BINDING') }
}

type Binding = { id: string; provider: string; ref?: string }
type Tracked = Account & { id: string; key: string }

/** Only a complete plan can prove removal. A missing provider row says nothing about its credential. */
export function watchQuotaCredentials(store: Store, lines: Lines, bindings: () => Binding[] | undefined,
  savedProviders: () => string[] | undefined = () => []) {
  let known: Tracked[] = [], started = false
  async function reconcile() {
    const records = (await store.listRecords()).filter(({ key, kind }) =>
      kind === 'grant' && key.startsWith(scope) && /^[a-f0-9]{64}-[a-f0-9]{64}$/.test(key.slice(scope.length)))
    if (!records.length) return
    const plan = bindings()
    if (!plan) { started = false; return }
    // A provider can have a management key on its DSH card before joining the routing plan.
    const providers = savedProviders()
    if (!providers) started = false
    const saved = providers && new Set(providers.map(prefix))
    const accounts = new Map(plan.map(row => [prefix(row.provider), row]))
    for (const { key } of records) {
      const source = key.slice(0, key.lastIndexOf('-') + 1), owner = accounts.get(source)
      if (!owner && (!saved || saved.has(source))) continue
      if (owner) {
        if (!owner.ref || !quotaCredentialRef(owner.ref)) { started = false; continue }
        const account = { ref: owner.ref, provider: owner.provider }
        if (key === quotaRecordKey(account)) {
          try {
            const before = await recordOf(store, account)
            const token = (await store.resolve(account.ref))?.value
            if (token) await retire(store, account, before, token)
          } catch { /* A failed lookup cannot prove that a key changed. */ }
          continue
        }
      }
      await store.deleteRecord(key).catch(() => {})
    }
  }
  function sync() {
    const plan = bindings()
    if (!plan) return
    const old = known
    known = plan.flatMap(({ id, provider, ref }) => {
      if (!ref || !quotaCredentialRef(ref)) {
        const previous = old.find(row => row.provider === provider)
        return previous ? [{ ...previous, id }] : []
      }
      return [{ id, provider, ref, key: quotaRecordKey({ provider, ref }) }]
    })
    for (const { key } of old) if (!known.some(row => row.key === key))
      void store.deleteRecord(key).catch(() => {})
    if (!started) {
      started = true
      void reconcile().catch(() => { started = false })
    }
  }
  sync()
  lines.onPlanChanged(sync)
  function changed(key: string) {
    for (const row of known) if (row.key === key) lines.invalidateProof(row.id)
  }
  async function referenceChanged(ref: string) {
    const affected = known.filter(row => row.ref === ref)
    if (!affected.length) return
    const records = await Promise.all(affected.map(row => recordOf(store, row).catch(() => undefined)))
    let token: string | undefined
    try { token = (await store.resolve(ref))?.value } catch { return }
    for (const [index, row] of affected.entries()) {
      if (!known.some(current => current.id === row.id && current.key === row.key)) continue
      // Withdrawal does not depend on whether the credential store accepts a deletion.
      if (!token) await lines.setOverageConsent(row.id, false)
      await retire(store, row, records[index], token).catch(() => {})
    }
  }
  return { sync, changed, referenceChanged }
}
