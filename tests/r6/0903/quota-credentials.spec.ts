import { expect, it, vi } from 'vitest'
import { readQuotaCredential, writeQuotaCredential, watchQuotaCredentials } from '../../../subscription/host-quota-credential.ts'
import type { Lines } from '../../../subscription/lines.ts'

const a = { provider: 'account-a', ref: 'SAME_REFERENCE', token: 'sk-ss-v1-test-inference' }
const b = { ...a, provider: 'account-b' }
const keyA = 'sk-mg-v1-test-a', keyB = 'sk-mg-v1-test-b'
const kind = 'bearer-sk-mg-v1'
const owner = (account: typeof a) => ({ id: account.provider, provider: account.provider, ref: account.ref })
function setup() {
  const records = new Map<string, any>()
  const store = {
    resolve: vi.fn(async (_ref: string) => ({ value: a.token })),
    readRecord: async (key: string) => records.get(key),
    listRecords: async () => [...records].map(([key, { kind }]) => ({ key, kind })),
    modifyRecord: async (key: string, fn: Function) => { records.set(key, await fn(records.get(key))) },
    deleteRecord: async (key: string) => { records.delete(key) },
  }
  const save = (account: typeof a, key: string | null) => writeQuotaCredential(store, account, kind, key)
  const read = (account: typeof a) => readQuotaCredential(store, account, kind)
  const start = (bindings: () => ReturnType<typeof owner>[] | undefined) =>
    watchQuotaCredentials(store, { onPlanChanged() {}, setOverageConsent: vi.fn() } as unknown as Lines, bindings)
  return { records, store, read, save, start }
}

it('providers sharing a reference retain separate slots through replacement and manual removal', async () => {
  const f = setup()
  await f.save(a, keyA)
  await f.save(b, keyB)
  expect(await f.read(a)).toBe(keyA)
  expect(await f.read(b)).toBe(keyB)
  await f.save(b, keyA + '-replacement')
  expect(await f.read(a)).toBe(keyA)
  await f.save(b, null)
  expect(await f.read(a)).toBe(keyA)
  expect(await f.read(b)).toBeUndefined()
})

it('changing a reference removes only the old slot of the affected provider', async () => {
  const f = setup()
  let rows = [owner(a), owner(b)]
  const watching = f.start(() => rows)
  await f.save(a, keyA)
  await f.save(b, keyB)
  rows = [{ ...owner(a), ref: 'NEW_REFERENCE' }, owner(b)]
  watching.sync()
  await vi.waitFor(() => expect(f.records.size).toBe(1))
  expect(await f.read(a)).toBeUndefined()
  expect(await f.read(b)).toBe(keyB)
})

it('startup removes records left by an offline account deletion but keeps live and foreign records', async () => {
  const f = setup()
  f.records.set('unrelated/credential', { kind: 'grant' })
  await f.save(a, keyA)
  await f.save(b, keyB)
  let ready = false
  const watching = f.start(() => ready ? [owner(b)] : undefined)
  await new Promise(resolve => setImmediate(resolve))
  expect(f.records.size).toBe(3)
  ready = true
  watching.sync()
  await vi.waitFor(() => expect(f.records.size).toBe(2))
  expect(await f.read(b)).toBe(keyB)
  expect(f.records.has('unrelated/credential')).toBe(true)
})

it('a provider row returning during the startup scan keeps its management key', async () => {
  const f = setup()
  await f.save(a, keyA)
  let ref = ''
  f.start(() => [{ ...owner(a), ref }])
  ref = a.ref
  await new Promise(resolve => setImmediate(resolve))
  expect(await f.read(a)).toBe(keyA)
})

it('a late provider row completes startup cleanup only once the changed reference is known', async () => {
  const f = setup()
  await f.save(a, keyA)
  let ref = ''
  const watching = f.start(() => [{ ...owner(a), ref }])
  await new Promise(resolve => setImmediate(resolve))
  expect(await f.read(a)).toBe(keyA)
  ref = 'REPLACEMENT'
  watching.sync()
  await vi.waitFor(() => expect(f.records.size).toBe(0))
})

it('startup detects an offline rekey but a failed credential store read is not a rekey', async () => {
  const f = setup()
  await f.save(a, keyA)
  f.store.resolve.mockRejectedValueOnce(Error('store unavailable'))
  f.start(() => [owner(a)])
  await new Promise(resolve => setImmediate(resolve))
  expect(f.records.size).toBe(1)
  f.store.resolve.mockResolvedValue({ value: 'sk-ss-v1-test-new' })
  f.start(() => [owner(a)])
  await vi.waitFor(() => expect(f.records.size).toBe(0))
})

it('a concurrent provider replacement cannot be deleted by an earlier key change', async () => {
  const f = setup()
  const watcher = f.start(() => [owner(a)])
  await f.save(a, keyA)
  const response = Promise.withResolvers<{ value: string }>()
  f.store.resolve.mockReturnValueOnce(response.promise)
  const changing = watcher.referenceChanged(a.ref)
  await vi.waitFor(() => expect(f.store.resolve).toHaveBeenCalled())
  const replacement = { ...a, token: 'sk-ss-v1-test-latest' }
  await f.save(replacement, keyB)
  response.resolve({ value: 'sk-ss-v1-test-intermediate' })
  await changing
  expect(await f.read(replacement)).toBe(keyB)
})

it('re-saving the same inference key retains usage monitoring', async () => {
  const f = setup()
  await f.save(a, keyA)
  const watching = f.start(() => [owner(a)])
  await watching.referenceChanged(a.ref)
  expect(await f.read(a)).toBe(keyA)
})
