#!/usr/bin/env node
// node scripts/publish.mjs --gate <summary.json> --lib <folder with the built index.js and client.js> --out <new folder>
//   [--remote <address of the public repository> [--merged <public commit>] [--keep-readmes]]
// Writes the public files, commits them and sets the tag. It pushes nothing. With --remote the commit follows the public main.
// Push the tag first. GitHub checks it and publishes the release. Push main after that, because whoever installs by the
// address of the repository gets main.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import ts from 'typescript'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { checkPublic, generate } from './release-content.mjs'
import { runHygiene } from './ci-hygiene.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 })
const git = (cwd, ...args) => run(cwd, ...args).trim()
export const allowed = /^(?:\.github\/|docs\/|locale\/|icon\.svg$|scripts\/|src\/|subscription\/|tests\/(?:release\/|r6\/(?:(?:061[5-9]|09\d\d)\/|(?:clock|stopwatch|warm-cadence|lite-router|off-peak)\.ts$|(?:service\/(?:host-fixture|legacy-ark|home-account-rig|seat-decision-rig)|history\/fixture|native-usage\/fixture|channels\/owner-rpc|routing\/harness)\.ts$|endpoint-ui\/editor-rig\.tsx$|subscription-ui\/(?:fixture\.tsx|served\.ts)$))|(?:\.gitattributes|\.gitignore|package\.json|cordis\.patch\.yml|pnpm-workspace\.yaml|vitest\.config\.ts|tsconfig(?:\.live(?:-client)?)?\.json|LICENSE|(?:SECURITY|CONTRIBUTING|README(?:\.zh-CN)?|CHANGELOG(?:-\d+)?|RELEASE_NOTES-\d+)\.md)$)/

// With Git, include new files during development. The isolated release gate has only the archived files.
function candidatePaths(dir) {
  if (existsSync(join(dir, '.git'))) {
    return run(dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean)
  }
  const paths = []
  function collect(relativeDir) {
    for (const item of readdirSync(join(dir, relativeDir), {withFileTypes:true})) {
      if (['node_modules', '.git', '_verify'].includes(item.name)) continue
      const path = posix.join(relativeDir, item.name)
      if (item.isDirectory()) collect(path)
      else paths.push(path)
    }
  }
  collect('')
  return paths
}

export function checkExport(dir, paths = candidatePaths(dir)) {
  const files = paths.filter(path => allowed.test(path))
  for (const file of files) {
    const from = join(dir, file)
    assert(lstatSync(from).isFile(), 'Expected a regular file in the export: ' + file)
    checkPublic(file, readFileSync(from))
  }
  checkTestFiles(dir, files)
  return files.length
}

// Check the planned export before creating its repository. Relative imports in tests
// must resolve there even if the developer has additional files next to the originals.
export function checkTestFiles(dir, paths) {
  const names = new Set(paths)
  const need = (from, path) => assert(names.has(path), from + ' needs ' + path)
  const setup = /setupFiles\s*:\s*\[([^\]]+)\]/.exec(readFileSync(join(dir, 'vitest.config.ts'), 'utf8'))
  assert(setup, 'Missing Vitest setup list')
  for (const [, path] of setup[1].matchAll(/['"]([^'"]+)['"]/g)) need('vitest.config.ts', path)
  for (const file of names) {
    if (!/^tests\/.*\.[cm]?[jt]sx?$/.test(file)) continue
    const code = readFileSync(join(dir, file), 'utf8')
    for (const { fileName: spec } of ts.preProcessFile(code, true, true).importedFiles) {
      if (!spec.startsWith('.')) continue
      const path = posix.join(posix.dirname(file), spec)
      // Type-only references to the host API may resolve to declarations.
      if (/\.m?js$/.test(path) && names.has(path.replace(/\.(m?)js$/, '.d.$1ts'))) continue
      need(file, path)
    }
  }
}

/** The export replaces every public file. Whatever reached the public branch since the last release would vanish with it. */
export function checkUpstream(dest, patch, merged) {
  git(dest, 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main', '+refs/tags/v*:refs/upstream/v*')
  const head = git(dest, 'rev-parse', 'refs/remotes/origin/main')
  if (merged === head) return head
  const last = git(dest, 'for-each-ref', '--merged', head, '--sort=-version:refname', '--count=1', '--format=%(refname)', 'refs/upstream')
  // Withdrawing a release puts the files of an older tag on main and keeps the workflows of a later one. Nothing in it is new.
  const like = (...paths) => git(dest, 'for-each-ref', '--format=%(refname)', 'refs/upstream').split('\n')
    .some(tag => tag && !git(dest, 'diff', '--name-only', tag, head, '--', ...paths))
  if (like('.', ':!.github') && like('.github')) return head
  const extra = git(dest, 'log', '--format=%h %an: %s', last ? last + '..' + head : head)
  if (!extra) return head
  // Without a tag the whole tree counts as new.
  const from = last || git(dest, 'hash-object', '-t', 'tree', '--stdin')
  writeFileSync(patch, run(dest, 'diff', '--binary', from, head))
  throw Error(['The public branch has changes that this release would remove:', extra, '',
    git(dest, 'diff', '--stat', from, head), '', 'Bring them into the private source first:',
    '  git apply --3way "' + patch + '"', 'Leave out what the release generates again: docs/index.html and the README badges.',
    'Commit, pass the gate again and publish to a new folder with', '  --merged ' + head].join('\n'))
}

// A site-only documentation update can leave both existing repository landing pages intact.
export function keepPublishedReadmes(dest) {
  for (const name of ['README.md', 'README.zh-CN.md']) {
    writeFileSync(join(dest, name), run(dest, 'show', 'HEAD:' + name))
  }
}

export function exportRelease({ gate, lib, out, remote, merged, keepReadmes = false }) {
  assert(!keepReadmes || remote, 'Use --keep-readmes with a public repository')
  assert(gate && lib && out, 'Supply --gate <summary.json> --lib <folder> --out <new directory>')
  const report = JSON.parse(readFileSync(gate, 'utf8'))
  const { head, tree, version } = report
  // A quick local run or a repeat of single suites is not enough to publish.
  assert(report.ok && ['l2+', 'l3'].includes(report.mode) && report.dryRun === false && report.l1?.hygiene && report.l1.offline?.fail === 0 &&
    report.l1.probes?.passed === 6 && report.l1.probes?.failed === 0 && report.l1.links?.broken === 0, 'Expected a passing gate')
  assert.equal(git(root, 'rev-parse', 'HEAD'), head, 'Gate must match HEAD')
  assert.equal(git(root, 'rev-parse', 'HEAD^{tree}'), tree, 'Gate tree mismatch')
  assert(!git(root, 'status', '--porcelain'), 'Commit pending changes before preparing a release')
  const dest = resolve(out)
  assert(relative(root, dest).split(sep)[0] === '..' || isAbsolute(relative(root, dest)), 'Use an output folder outside the source checkout')
  mkdirSync(dirname(dest), { recursive: true })
  mkdirSync(dest)
  const names = git(root, 'ls-tree', '-rz', head).split('\0').filter(Boolean).map(line => {
    const m = /^100(?:644|755) blob [a-f0-9]+\t(.+)$/.exec(line)
    assert(m, 'Only regular files can be exported')
    return m[1]
  }).filter(f => allowed.test(f))
  checkExport(root, names)
  // An empty index prevents private commits and excluded files from entering public history.
  git(dest, 'init', '-q', '-b', 'main')
  for (let start = 0; start < names.length; start += 100) {
    git(root, 'checkout-index', '--prefix=' + dest.replaceAll('\\', '/') + '/', '--', ...names.slice(start, start + 100))
  }
  const release = generate(dest, undefined, git(root, 'show', '-s', '--format=%cs', head))
  assert.equal(release.version, version)
  // With the built files in place, the address of the repository installs without running a build.
  for (const file of ['index.js', 'client.js']) cpSync(join(lib, file), join(dest, 'lib', file))
  if (remote) {
    git(dest, 'remote', 'add', 'origin', remote)
    git(dest, 'update-ref', 'refs/heads/main', checkUpstream(dest, dest + '.patch', merged))
  }
  if (keepReadmes) keepPublishedReadmes(dest)
  const scan = directory => {
    for (const file of readdirSync(directory)) {
      if (file === '.git' && directory === dest) continue
      const full = join(directory, file)
      if (statSync(full).isDirectory()) scan(full)
      else checkPublic(relative(dest, full).split(sep).join('/'), readFileSync(full))
    }
  }
  scan(dest)
  const result = runHygiene(dest)
  assert(result.ok, JSON.stringify(result.errors))
  const tag = 'v' + version
  git(dest, 'add', '-Af', '.')
  git(dest, '-c', 'user.name=Frogjiangs', '-c', 'user.email=77086332+Frogjiangs@users.noreply.github.com',
    'commit', '-qm', 'Release ' + tag)
  git(dest, 'tag', tag)
  return { tag, files: names.length + 2 }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { gate: { type: 'string' }, lib: { type: 'string' }, out: { type: 'string' }, remote: { type: 'string' }, merged: { type: 'string' }, 'keep-readmes': { type: 'boolean' } } })
  console.log(exportRelease({ ...values, keepReadmes: values['keep-readmes'] }))
}
