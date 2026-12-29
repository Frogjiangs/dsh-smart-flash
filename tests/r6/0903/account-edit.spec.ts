import { expect, it } from 'vitest'
import { defaultEndpoints, type EndpointStore } from '../../../src/endpoints.ts'
import { checkEdit, editEpochs, observedAccount, rebase, type AccountEdit } from '../../../subscription/account-edit.ts'

function windowEdit() {
  const plan = defaultEndpoints()
  const row = plan.endpoints.find(x => x.route === 'go')!
  const stamp = { revision: plan.revision, generation: 0 }
  const store: EndpointStore = {
    read: () => structuredClone(plan),
    save: () => { throw Error('unexpected save') },
    planStamp: id => ({ ...stamp, generation: id === row.id ? stamp.generation : 0 }),
  }
  const view = () => ({ endpointPlan: store.read(), editEpochs: editEpochs(plan, store)! })
  const start = view()
  const change: AccountEdit = { kind: 'changePlan', change: { key: row.id, set: { providerRef: 'go-second' } } }
  const receipt = checkEdit({ ...change, observed: observedAccount(change, start)! }, store.read, store)!
  function switchTo(ref: string) {
    row.providerRef = ref
    stamp.revision = ++plan.revision
    stamp.generation++
  }
  switchTo('go-second')
  return { start, row, store, view, receipt, switchTo }
}

it('a completed rebind can carry a follow-up label, never permission to charge or a payer approval', () => {
  const { start, view, receipt, row } = windowEdit()
  const own = receipt()!
  const rename: AccountEdit = { kind: 'changePlan', change: { group: row.group, set: { label: 'Work' } } }
  expect(observedAccount(rename, rebase(rename, start, [own]))).toBe(observedAccount(rename, view()))
  for (const allow of [true, false]) {
    const consent: AccountEdit = { kind: 'setOverageConsent', endpoint: row.id, allow }
    const observed = observedAccount(consent, rebase(consent, start, [own]))
    expect(observed).toBe(observedAccount(consent, start))
    expect(observed).not.toBe(observedAccount(consent, view()))
  }
  expect(rebase({ kind: 'setOfficial', on: true }, start, [own])).toBe(start)
})

it('a peer commit between the write and its reply cannot advance a queued switch', () => {
  const { receipt, switchTo } = windowEdit()
  switchTo('go-third')
  expect(receipt()).toBeUndefined()
})

it('a peer change before the next click prevents using an older successful write', () => {
  const { start, row, store, receipt, switchTo } = windowEdit()
  const edits = [receipt()!]
  switchTo('go-third')
  switchTo('go-second')
  const command: AccountEdit = { kind: 'changePlan', change: { key: row.id, set: { enabled: false } } }
  const observed = observedAccount(command, rebase(command, start, edits))!
  expect(() => checkEdit({ ...command, observed }, store.read, store)).toThrow(/另一个窗口/)
})

it('while the stamp is unreadable a panel can only withdraw for the visible account', () => {
  const { start, row, store, view } = windowEdit()
  const shown = view()
  const busy: EndpointStore = { ...store, planStamp: () => undefined }
  const revoke: AccountEdit = { kind: 'setOverageConsent', endpoint: row.id, allow: false }
  const grant = { ...revoke, allow: true }
  const submit = (command: typeof revoke, screen: typeof start) => () =>
    checkEdit({ ...command, observed: observedAccount(command, screen)! }, store.read, busy)
  expect(submit(revoke, shown)).not.toThrow()
  expect(submit(revoke, start)).toThrow(/另一个窗口/)
  expect(submit(grant, shown)).toThrow(/另一个窗口/)
})
