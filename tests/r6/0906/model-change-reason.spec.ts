/** A chat that only changed its model and lands on another account of the same service: its old account works, so the record must not say it does not. */
import { expect, it } from 'vitest'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'

const NOW = Date.UTC(2026, 11, 22, 12), NONE: ReadonlySet<string> = new Set()
const RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 120_000 }
/** Both accounts have the new model; `old` is the one that answered the last model. */
const why = (old: Partial<LineNow>, model:string|undefined='glm', prior?:string) => {
  const line = (id: string, more: Partial<LineNow>): LineNow => ({ id, route: 'go', group: id, groupAt: 0, paid: false, on: true, at: { provider: id, model: 'glm' },
    busy: 0, limit: 2, restUntil: 0, strikes: 0, reading: false, sees: false, window: 1_000_000, ...more })
  const ask: Ask = { model: model||undefined, rank: 0, aux: false, primary: false, compare: false, pay: 'never', image: false, reads: false, exclude: NONE, avoid: NONE, pick: 'auto',
    since: NOW, asked: NOW, limit: { seat: NOW, quota: NOW, undated: false }, account: { id: 'go-1', provider: 'go-1', model: 'flash', selectedModel: prior } }
  const d = choose(ask, [line('go-1', { busy: 1, ...old }), line('go-2', {})], RULE, NOW)
  return d.kind === 'take' ? [d.line.id, d.why] : [d.kind]
}

it('the old account works: no false reason', () => { expect(why({})).toEqual(['go-2', undefined]) })
it('the old account is off, resting or has another key: still said', () => {
  for (const broken of [{ on: false }, { paused: 'auth' as const }, { spent: {back:NOW+5000,look:NOW+5000} }, { restUntil: NOW + 60_000 }, { at: { provider: 'other', model: 'glm' } }]) expect(why(broken)).toEqual(['go-2', 'unavailable'])
})

it('returning to the default model also clears the previous model preference', () => {
  expect(why({}, '', 'old-menu-id')).toEqual(['go-2', undefined])
})
it('a changed model binding for the same menu entry remains unavailable', () => {
  expect(why({}, '', undefined)).toEqual(['go-2', 'unavailable'])
  expect(why({}, 'glm', 'glm')).toEqual(['go-2', 'unavailable'])
})
