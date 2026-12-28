/** Turns the files that one run per DSH version left behind into one result per version. */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { satisfiesDshRange } from '../../subscription/dsh-compat.mjs'
import { compareTests, compareTypes, compareUses, results } from './compare.mjs'
import { verdictOf } from './render.mjs'

/**
 * A run's folder holds meta.json { version, missing, notHere, stopped }, report.json (vitest), types.json [{ config, code, log }],
 * uses.json (touched) and, when failed files ran a second time, again.json (vitest).
 */
const load = dir => Object.fromEntries(['meta', 'report', 'types', 'uses', 'again'].map(name => {
  const file = join(dir, name + '.json')
  return [name, existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined]
}))

export function judge({ results: dir, version, base, tags, commit, date, engines }) {
  const a = load(join(dir, base)), b = load(join(dir, version))
  const about = { version, base, tags, commit, date, range: engines, installs: satisfiesDshRange(version, engines) }
  const missing = b.meta?.missing ?? []
  const stopped = [[base, a], [version, b]].map(([v, run]) => {
    if (v === version && missing.length) return undefined
    const lost = ['report', 'types', 'uses'].filter(name => !run[name])
    return run.meta?.stopped ?? (lost.length ? `DSH ${v}: no ${lost.join(', ')}` : undefined)
  }).find(Boolean)
  if (stopped) return { ...about, stopped }
  const uses = b.uses ? compareUses(a.uses, b.uses) : { gone: [], changed: [], added: [], docs: [], packages: [] }
  uses.missing = [...new Set([...missing, ...b.uses?.missing ?? []])]
  // On the base version a test counts as passing if it passed once.
  const before = results(a.report), second = a.again ? results(a.again) : new Map()
  for (const [key, t] of before) if (t.status === 'failed' && second.get(key)?.status === 'passed') before.set(key, second.get(key))
  const next = b.report ?? a.report
  return {
    ...about, uses, notHere: b.meta?.notHere ?? [],
    types: b.types ? compareTypes(a.types, b.types, uses) : [],
    tests: compareTests(before, results(next), uses, b.again && results(b.again)),
  }
}

/** The list of tested versions with this result added. What could not be tested stays off it and is tried again next time. */
export function remember(state, r) {
  const verdict = verdictOf(r)
  if (verdict === 'unknown') return state
  return { ...state, tested: { ...state.tested, [r.version]: { ok: verdict === 'ok', verdict, commit: r.commit, base: r.base, date: r.date } } }
}
