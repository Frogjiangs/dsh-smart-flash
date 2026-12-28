/** What differs between two DSH versions: the declarations we use, and our own tests. Data in, data out. */

/** Interfaces that every package adds its own keys to. Only the keys we use matter, and those are listed one by one. */
const OPEN = /^(Context|Events|\w*Map)$/
const packageOf = id => id.split('#')[0]
const nameOf = id => id.split('#')[1]

/** A plugin manifest as lines, so that only the entries that differ are shown: 'client.inject: @deepseek-ai/dsh-llm'. */
const leaves = (value, path = '') => value && typeof value === 'object'
  ? Object.entries(value).flatMap(([k, v]) => leaves(v, Array.isArray(value) ? path : path ? path + '.' + k : k)) : value === undefined ? [] : [path + ': ' + value]

/** @param before, after results of touched() */
export function compareUses(before, after) {
  const gone = [], changed = [], added = [], docs = [], packages = []
  for (const [id, a] of Object.entries(before.uses)) {
    const b = after.uses[id], base = { id, pkg: packageOf(id), name: nameOf(id), at: a.at }
    if (OPEN.test(base.name)) continue
    if (!b && after.declared?.[id]) {
      if (before.declared?.[id] !== after.declared[id]) changed.push({ ...base, before: a.text || Object.values(a.members ?? {}).join(' ') })
      continue
    }
    if (!b) { gone.push({ ...base, before: a.text || Object.values(a.members ?? {}).join(' ') }); continue }
    if (a.text !== b.text) changed.push({ ...base, before: a.text, after: b.text })
    const fresh = Object.keys(b.members ?? {}).filter(m => !(m in (a.members ?? {})))
    if (fresh.length) added.push({ ...base, members: fresh.map(m => b.members[m]) })
    if (a.doc !== b.doc && a.text === b.text) docs.push({ ...base, before: a.doc, after: b.doc })
  }
  for (const [pkg, a] of Object.entries(before.manifests)) {
    const b = after.manifests[pkg]
    if (!b) { packages.push({ pkg, what: 'gone' }); continue }
    const lost = a.entries.filter(e => !b.entries.includes(e) && (before.imports ?? []).includes('@deepseek-ai/' + pkg + e.slice(1)))
    if (lost.length) packages.push({ pkg, what: 'entries', lost })
    const was = leaves(a.dsh), now = leaves(b.dsh), only = (x, y) => x.filter(line => !y.includes(line))
    if (only(was, now).length || only(now, was).length) packages.push({ pkg, what: 'plugin', before: only(was, now), after: only(now, was) })
  }
  // What was inside something that is gone went with it: one finding, not one per member.
  const inside = u => gone.some(g => u.id.startsWith(g.id + '.'))
  return { gone: gone.filter(u => !inside(u)), changed, added, docs, packages, missing: after.missing }
}

const clean = text => String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '').replaceAll('\\', '/')
const WHOLE = ' | (whole file)'
const fileOf = result => clean(result.name).split('/dsh-smart-flash/').pop().replace(/^.*?(?=tests\/)/, '')

/** vitest's JSON report as 'file | test' → { status, why }. A file that did not load counts as one failed entry. */
export function results(report) {
  const out = new Map()
  for (const file of report.testResults) {
    const name = fileOf(file), seen = {}
    if (!file.assertionResults.length) out.set(name + WHOLE, { file: name, status: file.status, why: clean(file.message) })
    for (const t of file.assertionResults) {
      const n = seen[t.fullName] = (seen[t.fullName] ?? 0) + 1
      out.set(name + ' | ' + t.fullName + (n > 1 ? ' #' + n : ''), { file: name, status: t.status, why: clean(t.failureMessages?.[0]) })
    }
  }
  return out
}

const NAMED = /export named '([^']+)'|Named export '([^']+)'|No "([^"]+)" export|(?:reading|setting) '([^']+)'|([\w$.]+) is not (?:a function|a constructor|defined|iterable)/g

/** The DSH declaration a failure is about, as far as its message and stack can tell. */
export function blame(why, uses) {
  const suspects = [...uses.gone, ...uses.changed]
  const names = [...why.matchAll(NAMED)].map(m => m.slice(1).find(Boolean).split('.').pop())
  const byName = suspects.find(s => names.includes(s.name.split('.').pop()))
  if (byName) return { id: byName.id, sure: true }
  // Stack lines in our code: did that very line use something that changed?
  const lines = [...why.matchAll(/((?:subscription|src)\/[\w./-]+\.(?:ts|tsx|mjs)):(\d+)/g)].map(m => m[1] + ':' + m[2])
  const byLine = suspects.find(s => s.at.some(at => lines.includes(at)))
  if (byLine) return { id: byLine.id, sure: true }
  const files = new Set(lines.map(l => l.split(':')[0]))
  const byFile = suspects.find(s => s.at.some(at => files.has(at.split(':')[0])))
  if (byFile) return { id: byFile.id, sure: false }
  // Many stacks pass through DSH. Only where the error was thrown says something.
  const top = why.split('\n').find(line => /^\s*at /.test(line)) ?? '', pkg = /@deepseek-ai\/((?:dsh-|cordis)[\w-]*)/.exec(top)?.[1]
  return pkg ? { id: pkg, sure: false } : undefined
}

const firstLine = why => why.split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 300) ?? ''

/**
 * @param base, next results() of the two versions
 * @param again results() of a second run of the files that failed, if there was one
 */
export function compareTests(base, next, uses, again) {
  const red = s => s?.status === 'failed'
  const broken = [], flaky = [], both = [], fixed = [], gone = []
  for (const [key, t] of next) {
    const was = base.get(key)
    if (red(t) && again && !red(again.get(key) ?? t)) flaky.push({ key, why: firstLine(t.why) })
    else if (red(t) && red(was)) both.push({ key, why: firstLine(t.why) })
    else if (red(t)) broken.push({ key, file: t.file, why: firstLine(t.why), blame: blame(t.why, uses) })
    else if (red(was)) fixed.push({ key })
  }
  for (const [key, was] of base) if (was.status === 'passed' && !next.has(key)) gone.push({ key, file: was.file })
  // A file that fails to load takes all its tests with it: one cause, not hundreds of missing tests.
  const unloaded = new Set(broken.filter(b => b.key.endsWith(WHOLE)).map(b => b.file))
  // The same missing name in the same words is the same cause, even where the stack shows only the test's own lines.
  const known = new Map(broken.filter(b => b.blame?.sure && b.why.search(NAMED) >= 0).map(b => [b.why, b.blame]))
  const groups = new Map()
  for (const b of broken) {
    if (!b.blame?.sure) b.blame = known.get(b.why) ?? b.blame
    const cause = (b.blame?.id ?? '') + '|' + b.why.replace(/\d+/g, 'N').replace(/'[^']*tests\/[^']*'/g, "'…'")
    const g = groups.get(cause) ?? { why: b.why, blame: b.blame, tests: [] }
    g.tests.push(b.key)
    groups.set(cause, g)
  }
  return {
    passed: [...next.values()].filter(t => t.status === 'passed').length, total: next.size, broken: broken.length,
    lostWithFiles: gone.filter(g => unloaded.has(g.file)).length, gone: gone.filter(g => !unloaded.has(g.file)).map(g => g.key),
    groups: [...groups.values()].sort((a, b) => b.tests.length - a.tests.length), flaky, fixed: fixed.length,
    // A file that loads on neither version tells nothing about either. Its tests are not known to fail; they did not run.
    both: both.filter(b => !b.key.endsWith(WHOLE)), unloadable: both.filter(b => b.key.endsWith(WHOLE)),
  }
}

/** Type errors as [{ config, file, line, code, text, blame }], without the ones the base version has too. */
export function compareTypes(base, next, uses) {
  const read = checks => checks.flatMap(({ config, log }) => clean(log).split('\n').flatMap(line => {
    const m = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(line)
    if (!m) return []
    const file = m[1].split('/dsh-smart-flash/').pop()
    const named = /'([\w$]+)'/g, names = [...m[4].matchAll(named)].map(x => x[1]), at = file + ':' + m[2]
    const s = [...uses.gone, ...uses.changed].find(u => names.includes(u.name.split('.').pop()) || u.at.includes(at))
    return [{ config, file, line: +m[2], code: m[3], text: m[4].slice(0, 300), blame: s && { id: s.id, sure: true } }]
  }))
  const key = e => e.file + e.code + e.text, had = new Set(read(base).map(key))
  const errors = read(next).filter(e => !had.has(key(e)))
  // tsc stopped without naming a line, for example because a package is missing.
  for (const { config, code, log } of next) if (code !== 0 && !read([{ config, log }]).length) errors.push({ config, text: firstLine(clean(log)) || 'tsc exit ' + code })
  return errors
}
