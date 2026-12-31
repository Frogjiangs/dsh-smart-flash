#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, posix, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'

export const WARN_LINES = 500, MAX_LINES = 600
const SKIP_DIRS = new Set(['.git', 'node_modules', '_verify'])
// Only the in-tree mkdtemp fixtures used by the parallel gateway tests.
const SCRATCH = /^(?:\.caps|tests\/r6\/0615\/t3-harness\/\.(?:pool-test|gateway-pool)|tests\/r6\/0617\/conformance\/\.loopback)-[A-Za-z0-9]{6}$/
const PROD_DIRS = ['src', 'subscription']
const CODE_EXT = /\.(?:[cm]?[jt]sx?)$/i
const DECL_EXT = /\.d\.[cm]?ts$/i
const CLIENT_ENTRY = /^(?:src|subscription)\/client(?:$|[./-])/
const EXTS = ['', '.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.mjs', '/index.js']
const HOST_SPEC = /^(?:@deepseek-ai\/(?:dsh-[^/]+|cordis)|cordis|@cordisjs\/[^/]+)(?:\/|$)/
const HOST_TMPL = /^(?:@deepseek-ai\/(?:$|dsh|cordis)|cordis(?:\/|$)|@cordisjs\/)/
const isHostSpec = s => HOST_SPEC.test(s) || (s.includes('${') && HOST_TMPL.test(s))
const HOST_VAL_ALLOW = new Set([
  'src/remote.ts', 'subscription/account-line.ts', 'subscription/differences.ts', 'subscription/endings.ts',
  'subscription/flash-model.ts', 'subscription/history.ts', 'subscription/index.ts',
])
const HOST_TYPE_ALLOW = new Set([
  'src/client/remote.ts', 'subscription/bridge-port.ts', 'subscription/client-accounts.tsx', 'subscription/client-live.tsx',
  'subscription/client-pending.tsx', 'subscription/client.tsx', 'subscription/contracts.ts', 'subscription/failures.ts',
  'subscription/hide-keys.ts', 'subscription/host-commands.ts', 'subscription/host-providers.ts', 'subscription/live-state.ts',
  'subscription/request.ts', 'subscription/send-gate.ts', 'subscription/send-types.ts', 'subscription/send.ts',
  'subscription/session-warmer.ts', 'subscription/step.ts',
])
const SYNTH_USER = /^(?:alice(?:smith|_secret)?|bob|casey|other|tester|fake|me|a|u|owner|someone|some|example|user|lemon|canarywinuser|test|fixture|dummy)$/i
const SYNTH_KEY = /test|fake|dummy|example|fixture|mock|offline|placeholder|canary|sentinel|secret|attack|redact|forbidden-leak|123456|abcdef|0000|998877|9999|a1b2c3d4|otherleak|final-panel|enter-submit|instant-refresh|n11|n28|n32|a21|k02|v065|cc1|cc2|ds-official/i
const LEAK_RULES = [
  ['mimo-key', /(?<![A-Za-z0-9])tp-[\w.-]{10,}/gi],
  ['api-key', /(?<![A-Za-z0-9])sk-(?:proj-|ant-|kimi-|cp-)?[A-Za-z0-9_-]{20,}/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._-]{24,}/g],
  ['win-path', /[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'`<>|]+/gi],
  ['posix-path', /(?<![A-Za-z0-9._-])\/(?:home|Users)\/[A-Za-z0-9._-]+/g],
  ['private-key', /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g],
  ['gh-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ['aws-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
]
const REL_OBJ_RE = /\bRELEASE\b["']?\s*[:=]\s*(?:Object\.freeze\(\s*)?\{[^{}]*?\bversion\b["']?\s*:\s*["'`]([^"'`]+)["'`]/g
const lineCount = t => (t === '' ? 0 : t.split('\n').length - (t.endsWith('\n') ? 1 : 0))

function walk(root, sub, out = []) {
  const dir = join(root, sub)
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return out
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name)) continue
    const rel = sub ? `${sub}/${ent.name}` : ent.name
    if (ent.isDirectory() && !SCRATCH.test(rel)) walk(root, rel, out)
    else if (ent.isFile()) out.push(rel)
  }
  return out
}

function parseImports(code) {
  const typeOnly = [...code.matchAll(/\/\/\/\s*<reference\s+types=["']([^"']+)["']/g)].map(m => m[1])
  const clean = code.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^\S\r\n])\/\/[^\n]*/g, '$1')
  const statics = [...clean.matchAll(/(?:^|[\n;])\s*import\s+['"]([^'"]+)['"]/g)].map(m => m[1])
  for (const m of clean.matchAll(/(?:^|[\n;])\s*(import|export)\s+(type\s+)?([^;'"`=\n]*(?:\{[^};]*\}[^;'"`=\n]*)?)\s+from\s+['"]([^'"]+)['"]/g)) {
    const brace = m[3].trim().match(/^\{([\s\S]*)\}$/), items = brace ? brace[1].split(',').map(s => s.trim()).filter(Boolean) : null
    if (m[2] || (items?.length && items.every(i => /^type\s+/.test(i)))) typeOnly.push(m[4])
    else statics.push(m[4])
  }
  for (const m of clean.matchAll(/(?:^|[\n;])\s*import\s+(type\s+)?[^=\n]+\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) (m[1] ? typeOnly : statics).push(m[2])
  for (const m of clean.matchAll(/\bdeclare\s+module\s+['"]([^'"]+)['"]/g)) typeOnly.push(m[1])
  const dynamic = [...clean.matchAll(/(?:\b(?:import|require(?:\.resolve)?)|createRequire\s*\([^)]*\))\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g)].map(m => m[1])
  return { statics, dynamic, typeOnly }
}

function resolveRel(from, spec, codeSet) {
  if (!spec.startsWith('.')) return null
  const base = posix.normalize(posix.join(posix.dirname(from), spec)), bare = base.replace(/\.(?:[cm]?js|jsx)$/, '')
  for (const ext of EXTS) {
    if (codeSet.has(base + ext)) return base + ext
    if (bare !== base && codeSet.has(bare + ext)) return bare + ext
  }
  return null
}

function findCycles(codeSet, adj) {
  const color = new Map(), cycles = []
  const dfs = (u, stack) => {
    color.set(u, 1); stack.push(u)
    for (const v of adj.get(u) ?? []) {
      if (color.get(v) === 1) cycles.push([...stack.slice(stack.indexOf(v)), v].join(' -> '))
      else if (!color.get(v)) dfs(v, stack)
    }
    stack.pop(); color.set(u, 2)
  }
  for (const u of codeSet) if (!color.get(u)) dfs(u, [])
  return cycles
}

function isSyntheticTestHit(rel, tag, hit) {
  if (!rel.startsWith('tests/') || tag === 'private-key' || tag === 'mimo-key') return false
  if (tag === 'win-path' || tag === 'posix-path') return SYNTH_USER.test(hit.split(/[\\/]+/).filter(Boolean).at(-1) ?? '')
  return SYNTH_KEY.test(hit) || /^tests\/r6\/(?:atk[^/]*|audit|v30)\//.test(rel)
}

export function runHygiene(repoPath = process.cwd()) {
  try { return scan(repoPath) } catch (err) {
    if (!err.code) throw err
    return { ok: false, repo: basename(resolve(repoPath)), version: null, checks: {},
      errors: [{ check: 'read', detail: `${err.code} reading ${err.path ? relative(repoPath, err.path) : 'repository'}` }] }
  }
}

function scan(repoPath) {
  const root = resolve(repoPath), name = basename(root), errors = [], add = (check, detail) => errors.push({ check, detail })
  const pkgPath = join(root, 'package.json')
  if (!existsSync(pkgPath)) return { ok: false, repo: name, version: null, checks: {}, errors: [{ check: 'package', detail: 'Missing package.json' }] }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))

  const prodFiles = PROD_DIRS.flatMap(d => walk(root, d)).sort()
  const warnings = []
  let maxLines = 0
  for (const rel of prodFiles) {
    const n = lineCount(readFileSync(join(root, rel), 'utf8'))
    if (n > maxLines) maxLines = n
    if (n > MAX_LINES) add('line-cap', `${rel} has ${n} lines (limit ${MAX_LINES})`)
    else if (n >= WARN_LINES) warnings.push({file: rel, lines: n})
  }
  let textFiles = 0
  for (const rel of walk(root, '')) {
    const path = join(root, rel)
    let buf
    try { buf = readFileSync(path) } catch (err) {
      if ((err.code === 'ENOENT' || err.code === 'EBUSY') && rel.startsWith('tests/') && rel.includes('.sqlite') && !existsSync(path)) continue
      add('read', `${err.code} reading ${rel}`)
      continue
    }
    if (buf.includes(0)) continue
    textFiles++
    const txt = buf.toString('utf8')
    for (const [tag, re] of LEAK_RULES) for (const m of txt.matchAll(re)) if (!isSyntheticTestHit(rel, tag, m[0])) add('secrets', `${tag} leak in ${rel}`)
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) add('encoding', `UTF-8 BOM in ${rel}`)
    if (txt.includes('\r\n')) add('encoding', `CRLF in ${rel}`)
  }
  const codeFiles = prodFiles.filter(f => CODE_EXT.test(f) && !DECL_EXT.test(f)), codeSet = new Set(codeFiles)
  const staticAdj = new Map(), allAdj = new Map(), nodeSpecs = new Map()
  for (const rel of codeFiles) {
    const { statics, dynamic, typeOnly } = parseImports(readFileSync(join(root, rel), 'utf8')), sDeps = [], dDeps = [], nodes = []
    for (const [list, dst] of [[statics, sDeps], [dynamic, dDeps]]) for (const spec of list) {
      if (isHostSpec(spec) && !HOST_VAL_ALLOW.has(rel)) add('host-boundary', `host value import ${spec} in ${rel}`)
      if (spec.startsWith('node:')) nodes.push(spec)
      else { const t = resolveRel(rel, spec, codeSet); if (t) dst.push(t) }
    }
    for (const spec of typeOnly) if (isHostSpec(spec) && !HOST_VAL_ALLOW.has(rel) && !HOST_TYPE_ALLOW.has(rel)) {
      add('host-boundary', `host type import ${spec} in ${rel}`)
    }
    staticAdj.set(rel, sDeps); allAdj.set(rel, [...sDeps, ...dDeps])
    if (nodes.length) nodeSpecs.set(rel, nodes)
  }
  for (const cycle of findCycles(codeSet, staticAdj)) add('circular-deps', cycle)
  const clientEntries = codeFiles.filter(f => CLIENT_ENTRY.test(f))
  for (const entry of clientEntries) {
    const seen = new Set([entry]), queue = [entry]
    while (queue.length) {
      const cur = queue.shift()
      if (nodeSpecs.has(cur)) add('browser-node-imports', `${entry} reaches ${cur} (${nodeSpecs.get(cur).join(', ')})`)
      for (const next of allAdj.get(cur) ?? []) if (!seen.has(next)) { seen.add(next); queue.push(next) }
    }
  }
  const pkgVer = typeof pkg.version === 'string' && pkg.version ? pkg.version : null, relVersions = []
  if (!pkgVer) add('version-consistency', 'package.json missing valid version')
  for (const rel of codeFiles) {
    const txt = readFileSync(join(root, rel), 'utf8')
    for (const m of txt.matchAll(REL_OBJ_RE)) relVersions.push([rel, m[1]])
    for (const m of txt.matchAll(/\bRELEASE\.version\s*=\s*["'`]([^"'`]+)["'`]/g)) relVersions.push([rel, m[1]])
    if (/^(?:src|subscription)\/release\.[cm]?[jt]s$/.test(rel) && !relVersions.some(([f]) => f === rel)) {
      const m = txt.match(/\bexport\s+const\s+version\s*=\s*["'`]([^"'`]+)["'`]/); if (m) relVersions.push([rel, m[1]])
    }
  }
  if (!relVersions.length) add('version-consistency', 'RELEASE.version not found in src/ or subscription/')
  for (const [rel, v] of relVersions) if (pkgVer && v !== pkgVer) add('version-consistency', `${rel} has RELEASE.version=${v}, expected ${pkgVer}`)
  const depNames = pkg.dependencies && typeof pkg.dependencies === 'object' ? Object.keys(pkg.dependencies) : []
  if (depNames.length) add('runtime-deps', `Unexpected dependencies: ${depNames.join(', ')}`)
  const logs = (Array.isArray(pkg.files) ? pkg.files : []).filter(f => /^CHANGELOG[\w.-]*\.md$/.test(f))
  for (const f of readdirSync(root)) if (/^(?:CHANGELOG|RELEASE_NOTES)-\d.*\.md$/i.test(f)) add('changelog', `${f} belongs in CHANGELOG.md`)
  for (const f of logs) if (!existsSync(join(root, f))) add('changelog', `package.json lists ${f}, which does not exist`)
  // Releases and the site timeline are generated from this file, so its shape must not drift.
  if (existsSync(join(root, 'CHANGELOG.md'))) {
    let last
    for (const part of readFileSync(join(root, 'CHANGELOG.md'), 'utf8').split(/^(?=## )/m).slice(1)) {
      const head = part.slice(0, part.indexOf('\n')), v = head.match(/^## \[(?:Unreleased\]|(\d+)\.(\d+)\.(\d+)\] - \d{4}-\d{2}-\d{2})$/)
      if (!v) { add('changelog', `CHANGELOG.md: "${head}" should be "## [x.y.z] - YYYY-MM-DD"`); continue }
      if (!/^.*\n\n### 中文\n\n\*\*.+\*\*\n[^]*?\n### English\n\n\*\*.+\*\*\n/.test(part)) add('changelog', `CHANGELOG.md: ${head} needs 中文 then English, each starting with one bold line`)
      const n = v[1] === undefined ? Infinity : v[1] * 1e6 + v[2] * 1e3 + +v[3]
      if (last !== undefined && n >= last) add('changelog', `CHANGELOG.md: ${head} is out of order, newest goes first`)
      last = n
    }
  }
  const ok = c => !errors.some(e => e.check === c)
  const checks = {
    'line-cap': { ok: ok('line-cap'), files: prodFiles.length, maxLines, warnAt: WARN_LINES, limit: MAX_LINES, warnings }, encoding: { ok: ok('encoding'), files: textFiles },
    'circular-deps': { ok: ok('circular-deps'), modules: codeFiles.length }, 'browser-node-imports': { ok: ok('browser-node-imports'), entries: clientEntries.length },
    'version-consistency': { ok: ok('version-consistency'), sources: relVersions.map(([f, v]) => `${f}:${v}`) },
    secrets: { ok: ok('secrets'), files: textFiles }, 'runtime-deps': { ok: ok('runtime-deps'), count: depNames.length },
    changelog: { ok: ok('changelog'), files: logs },
    'host-boundary': { ok: ok('host-boundary'), valueAllowlist: HOST_VAL_ALLOW.size, typeAllowlist: HOST_TYPE_ALLOW.size },
  }
  return { ok: errors.length === 0, repo: name, version: pkgVer, checks, errors }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  try {
    const { values } = parseArgs({ args, options: { repo: { type: 'string' }, json: { type: 'boolean' } } })
    const res = runHygiene(values.repo ?? process.cwd())
    if (!res.ok) process.exitCode = 1
    if (!values.json) for (const {file, lines} of res.checks['line-cap']?.warnings ?? []) {
      console.warn(`WARN ${file} has ${lines} lines. Consider separating responsibilities.`)
    }
    if (values.json) console.log(JSON.stringify(res, null, 2))
    else console.log(res.ok ? `PASS ci-hygiene (${res.version}, ${res.checks['line-cap'].files} prod files, max ${res.checks['line-cap'].maxLines} lines)`
      : `FAIL ci-hygiene (${res.errors.length} issue(s)):\n` + res.errors.map(e => `- [${e.check}] ${e.detail}`).join('\n'))
  } catch (err) {
    process.exitCode = 1
    console[args.includes('--json') ? 'log' : 'error'](args.includes('--json') ? JSON.stringify({ ok: false, error: err.message }) : err.message)
  }
}
