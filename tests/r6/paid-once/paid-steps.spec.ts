/** paid-steps.ts: one record per step sent to the official (paid) line — isolated, scoped, bounded, durable marks. */
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { paidSteps } from '../../../subscription/paid-steps.ts'

describe('paid-once · paid-steps record', () => {
  it('paidSteps() returns two different records: a mark on one is not seen on the other', () => {
    const a = paidSteps()
    const b = paidSteps()
    expect(a).not.toBe(b)
    a.add('s', 'k')
    expect(a.has('s', 'k')).toBe(true)
    expect(b.has('s', 'k')).toBe(false)
  })

  it('a scope shares one record with itself and not with another scope', () => {
    const suffix = randomUUID()
    const x = `x-${suffix}`
    const y = `y-${suffix}`
    expect(paidSteps(x)).toBe(paidSteps(x))
    expect(paidSteps(x)).not.toBe(paidSteps(y))
    paidSteps(x).add('s', 'k')
    expect(paidSteps(x).has('s', 'k')).toBe(true)
    expect(paidSteps(y).has('s', 'k')).toBe(false)
  })

  it('session and step are kept apart', () => {
    const record = paidSteps()
    record.add('a', '1:m')
    expect(record.has('a', '1:m')).toBe(true)
    expect(record.has('a', '1:n')).toBe(false)
    expect(record.has('b', '1:m')).toBe(false)
    record.add('a', 'b:c')
    expect(record.has('a:b', 'c')).toBe(false)
  })

  it('past 1024 marks the oldest goes and the rest stay', () => {
    const record = paidSteps()
    for (let i = 0; i < 1025; i++) record.add('s', `step-${i}`)
    expect(record.has('s', 'step-0')).toBe(false)
    expect(record.has('s', 'step-1')).toBe(true)
    expect(record.has('s', 'step-1024')).toBe(true)
  })

  it('marks are not overwritten by marks of other sessions', () => {
    const record = paidSteps()
    record.add('s', 'k1')
    for (let i = 0; i < 100; i++) record.add(`other-${i}`, `step-${i}`)
    expect(record.has('s', 'k1')).toBe(true)
  })
})
