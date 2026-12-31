import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { address, checkInstall, checkPublic, generate, releaseBody, releaseFacts, selectRelease } from '../../scripts/release-content.mjs'
import { publish, rollback, withdrawnBody } from '../../scripts/release-github.mjs'
import { allowed, checkTestFiles, checkUpstream, keepPublishedReadmes } from '../../scripts/publish.mjs'
import { RELEASES, archive } from '../../subscription/update-contract.ts'

const changes = '# History\n\n## [0.9.1] - 2026-12-28\n\n### 中文\n\n**说明**\n\n### English\n\n**Notes**\n\n<!-- manual -->\n\n## [0.9.0] - 2026-12-27\n\n### 中文\n\n**旧**\n\n### English\n\n**Old**\n'
const repo = fileURLToPath(new URL('../../', import.meta.url))
test('one release section, both languages and exact newest tag only', () => {
  const release = selectRelease(changes, '0.9.1', 'v0.9.1')
  assert.equal(release.manual, true)
  assert.match(release.notes, /说明/)
  assert.doesNotMatch(release.notes, /Old/)
  assert.throws(() => selectRelease(changes, '0.9.0'))
  assert.throws(() => selectRelease(changes, '0.9.1', 'v9.0.0'))
  assert.throws(() => selectRelease(changes.replace('### English',''), '0.9.1'))
  assert.throws(() => selectRelease(changes+changes, '0.9.1'))
})
test('badge and website timeline are regenerated idempotently', t => {
  const root=mkdtempSync(join(tmpdir(),'sf-content-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'docs'))
  const badge='<img src="https://img.shields.io/github/v/release/Frogjiangs/dsh-smart-flash?style=flat-square&label=download&color=2563eb"/>\n'
  for(const f of ['README.md','README.zh-CN.md','docs/INSTALL.md'])writeFileSync(join(root,f),badge+address('0.9.0')+'\n')
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'dsh-smart-flash',version:'0.9.1'}))
  writeFileSync(join(root,'CHANGELOG.md'),changes)
  generate(root)
  const page=readFileSync(join(root,'docs/index.html'),'utf8')
  generate(root)
  assert.equal(readFileSync(join(root,'docs/index.html'),'utf8'),page)
  assert.equal(readFileSync(join(root,'README.md'),'utf8').match(/shields\.io/g).length,1)
  assert.match(page, /0\.9\.1[^]*说明[^]*Notes[^]*0\.9\.0/)
  assert.equal((page.match(/class="metric-cell"/g) ?? []).length, 4)
  assert.equal((page.match(/class="cap-card"/g) ?? []).length, 6)
  assert.equal((page.match(/class="thumb-card\b/g) ?? []).length, 6)
  assert.equal((page.match(/class="tl-item is-latest"/g) ?? []).length, 1)
  assert(!/\{\{(?:version|timeline)\}\}/.test(page))
  assert(page.includes('原来的默认模型是订阅的话，新对话自动换回去'))
  assert(page.includes('New chats go back to your old default model if that was a subscription.'))
  assert(!page.includes('顺序反了，那些对话会报错'))
  assert(!page.includes('The other way round, those chats will show errors.'))
  assert.match(readFileSync(join(root,'README.md'),'utf8'),/download-v0\.9\.1/)
  for(const f of ['README.md','README.zh-CN.md','docs/INSTALL.md','docs/index.html']) {
    const text=readFileSync(join(root,f),'utf8')
    assert(text.includes(address('0.9.1')),f)
    assert(!text.includes(address('0.9.0')),f)
  }
  writeFileSync(join(root,'README.md'),badge)
  assert.throws(()=>generate(root),/Missing install address in README\.md/)
})
// The name is free on npm. Whoever takes it could reach everybody who was told to type it.
test('the product page never renders formatting tags as literal text when changing languages', () => {
  const html = readFileSync(join(repo, 'scripts/page-template.html'), 'utf8')
  const plain = new Set([...html.matchAll(/\bdata-i18n="([^"]+)"/g)].map(m => m[1]))
  const problems = new Set()
  let checked = 0
  for (const [, key, quoted] of html.matchAll(/^\s*"([^"]+)":\s*("(?:[^"\\]|\\.)*")/gm)) {
    if (!plain.has(key)) continue
    checked++
    if (/<\/?[a-z][^>]*>/i.test(JSON.parse(quoted))) problems.add(key)
  }
  assert(checked > 0)
  assert.deepEqual([...problems], [])
})

test('nothing public tells people to install by name', () => {
  for (const text of ['输入 `dsh-smart-flash`，点「安装」', 'enter <code>dsh-smart-flash</code>', 'Run npm i -g dsh-smart-flash', 'npx dsh-smart-flash init',
    'https://www.npmjs.com/package/dsh-smart-flash', 'install by package name', '按包名安装']) assert.throws(() => checkInstall('README.md', text), /by name/, text)
  for (const text of ['在「插件」里找到 `dsh-smart-flash`，点「卸载」', '贴上 ' + address('0.9.1'), 'https://github.com/Frogjiangs/dsh-smart-flash']) checkInstall('README.md', text)
  for (const file of globSync(['docs/*.md', 'CHANGELOG.md', 'SECURITY.md', 'CONTRIBUTING.md'], { cwd: repo })) checkInstall(file, readFileSync(join(repo, file), 'utf8'))
})
test('a release page carries the address that the panel installs, and the file that the panel reads', () => {
  assert.equal(address('0.9.1'), archive('0.9.1'))
  assert(address('0.9.1').startsWith(RELEASES + '/'))
  const release = selectRelease(changes, '0.9.1'), body = releaseBody(release)
  for (const part of [address('0.9.1'), '说明', 'Notes']) assert(body.includes(part), part)
  assert.doesNotMatch(body, /Old/)
  assert.deepEqual(releaseFacts(release, Buffer.from('x')),
    { version: '0.9.1', manual: '0.9.1', sha256: '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881' })
  // Someone who skips the release that asks still gets asked.
  const next = changes.replace('## [0.9.1]', '## [0.9.2] - 2026-12-29\n\n### 中文\n\n**新**\n\n### English\n\n**New**\n\n## [0.9.1]')
  assert.equal(releaseFacts(selectRelease(next, '0.9.2'), '').manual, '0.9.1')
})
test('private material stops a public export',()=>{
  for(const text of ['npm_'+'0'.repeat(36), 'tmp/'+'0900/work/', 'C:'+'/Users/'+'person/project', 'AKIA'+'X'.repeat(16)]) {
    assert.throws(()=>checkPublic('README.md',Buffer.from(text)))
  }
  assert.throws(()=>checkPublic('docs/.npmrc',Buffer.from('')))
})
test('AI attribution trailers stop a public export while self-checks stay green', () => {
  const trailer = 'Co-' + 'Authored-By'
  assert.throws(() => checkPublic('README.md', Buffer.from(trailer + ': Example <example@example.com>\n')))
  assert.throws(() => checkPublic('subscription/index.ts', Buffer.from('// ' + trailer.toLowerCase() + ': bot\n')))
  checkPublic('scripts/release-content.mjs', readFileSync(join(repo, 'scripts/release-content.mjs')))
  checkPublic('tests/release/publish.test.mjs', readFileSync(join(repo, 'tests/release/publish.test.mjs')))
})
// The public checks run on the exported files alone. A support file left behind turns every one of them red.
test('the public export brings along every file that its tests load', () => {
  const root = repo, missing = []
  const need = (from, path) => { if (existsSync(join(root, path)) && !allowed.test(path)) missing.push(from + ' needs ' + path) }
  const setup = /setupFiles:\[([^\]]+)\]/.exec(readFileSync(join(root, 'vitest.config.ts'), 'utf8'))[1]
  for (const [, path] of setup.matchAll(/'([^']+)'/g)) need('vitest.config.ts', path)
  const files = globSync('tests/**/*.{ts,tsx,mjs,mts}', { cwd: root }).map(f => f.replaceAll('\\', '/')).filter(f => allowed.test(f))
  assert(files.length > 100)
  for (const file of files) for (const [, path] of readFileSync(join(root, file), 'utf8').matchAll(/(?:from |import |import\()'(\.{1,2}\/[^']+\.\w+)'/g)) {
    need(file, posix.join(posix.dirname(file), path))
  }
  assert.deepEqual(missing, [])
})
test('public test support is checked before export, including setup and dynamic imports', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-test-imports-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'tests'))
  writeFileSync(join(dir, 'vitest.config.ts'), 'export default {setupFiles:["tests/clock.ts"]}')
  writeFileSync(join(dir, 'tests/clock.ts'), '')
  writeFileSync(join(dir, 'tests/helper.ts'), '')
  const names = ['tests/clock.ts', 'tests/sample.ts']
  for (const code of ['import "./helper.ts"', 'export { run } from "./helper.ts"', 'await import("./helper.ts")']) {
    writeFileSync(join(dir, 'tests/sample.ts'), code)
    assert.throws(() => checkTestFiles(dir, names), /sample\.ts needs tests\/helper\.ts/)
    checkTestFiles(dir, [...names, 'tests/helper.ts'])
  }
  assert.throws(() => checkTestFiles(dir, ['tests/sample.ts']), /needs tests\/clock\.ts/)
  assert(allowed.test('tests/r6/service/legacy-ark.ts'))
  assert(!allowed.test('tests/r6/service/unlisted.ts'))
  assert(allowed.test('tests/r6/endpoint-ui/editor-rig.tsx'))
  assert(!allowed.test('tests/r6/endpoint-ui/editor-rig.tsx.bak'))
  assert(!allowed.test('tests/r6/endpoint-ui/endpoint-editor.spec.tsx'))
})
// npm with --legacy-peer-deps leaves out packages that DSH expects next to its own, and the type check fails.
test('the workflows install with the pnpm version that the package names', () => {
  const read = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
  const { packageManager } = JSON.parse(read('package.json'))
  for (const file of ['ci.yml', 'release.yml']) {
    assert.deepEqual(read('.github/workflows/' + file).match(/^.*\binstall --ignore-scripts.*$/gm).map(line => line.trim().replace(/^run: /, '')),
      ['npx --yes ' + packageManager + ' install --ignore-scripts --no-frozen-lockfile'], file)
  }
})
test('the workflows name scripts that exist and run every public test', () => {
  for (const file of globSync('.github/workflows/*.yml', { cwd: repo })) {
    for (const [, path] of readFileSync(join(repo, file), 'utf8').matchAll(/\bnode (?:--check )?(scripts\/[\w./-]+)/g)) assert(existsSync(join(repo, path)), file + ' runs ' + path)
  }
  const ci = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8')
  const run = globSync(JSON.parse(/const patterns = (\[.*\]);/.exec(ci)[1]), { cwd: repo }), [, folders] = /npm test -- (.+)/.exec(ci)
  const left = (globs, taken) => globSync(globs, { cwd: repo }).map(f => f.replaceAll('\\', '/')).filter(f => allowed.test(f) && !taken(f))
  assert.deepEqual(left('tests/**/*.test.mjs', f => run.some(r => r.replaceAll('\\', '/') === f)), [])
  assert.deepEqual(left('tests/r6/**/*.{spec,test}.{ts,tsx}', f => folders.split(' ').some(d => f.startsWith(d)) || f.startsWith('tests/r6/0619/')), [])
})
/** The releases of a repository, and what was done to them. */
function releases(...items) {
  const done = [], find = version => items.find(item => item.version === version)
  return { items, done, state: () => items.map(i => i.version + (i.draft ? ' draft' : i.withdrawn ? ' withdrawn' : '') + (i.latest ? ' latest' : '')).join(', '),
    async list() { return items.map(item => ({ ...item })) },
    async draft(version, again) { done.push(again ? 'draft again' : 'draft'); if (!again) items.push({ version, draft: true }) },
    async upload() { done.push('upload') },
    async check(version) { done.push('check ' + version) },
    async show(version) { done.push('show'); for (const item of items) item.latest = item.version === version; find(version).draft = false },
    async withdraw(version, previous) { done.push('withdraw'); find(version).withdrawn = true; for (const item of items) item.latest = item.version === previous },
    async restore(version, previous) { done.push('restore ' + previous) } }
}
test('a release becomes public after the archive on its page has run, and a repeat changes nothing', async () => {
  const f = releases({ version: '0.9.0', latest: true })
  await publish(f, '0.9.1')
  assert.deepEqual(f.done, ['draft', 'upload', 'check 0.9.1', 'show'])
  await publish(f, '0.9.1')
  assert.deepEqual(f.done.slice(4), ['check 0.9.1'])
  assert.equal(f.state(), '0.9.0, 0.9.1 latest')
})
test('an archive that does not run stays a draft, and the next try gives the same draft new notes', async () => {
  const f = releases({ version: '0.9.0', latest: true }), check = f.check
  f.check = async () => { throw Error('broken') }
  await assert.rejects(publish(f, '0.9.1'), /broken/)
  assert.equal(f.state(), '0.9.0 latest, 0.9.1 draft')
  f.check = check
  await publish(f, '0.9.1')
  assert.deepEqual(f.done, ['draft', 'upload', 'draft again', 'upload', 'check 0.9.1', 'show'])
  assert.equal(f.state(), '0.9.0, 0.9.1 latest')
})
test('withdrawing makes the release before the latest again, and running an old job cannot undo that', async () => {
  const f = releases({ version: '0.9.0' }, { version: '0.9.1' }, { version: '0.9.10', latest: true }, { version: '0.9.11', draft: true })
  assert.equal(await rollback(f, '0.9.10'), '0.9.1')
  assert.deepEqual(f.done, ['check 0.9.1', 'withdraw', 'restore 0.9.1'])
  await rollback(f, '0.9.10')
  assert.equal(f.state(), '0.9.0, 0.9.1 latest, 0.9.10 withdrawn, 0.9.11 draft')
  await assert.rejects(publish(f, '0.9.10'), /withdrawn/)
  await assert.rejects(publish(f, '0.9.0'), /newer/)
  for (const version of ['0.9.11', '0.9.8', undefined]) await assert.rejects(rollback(f, version))
  // Only the newest one can be withdrawn this way. For an older one nothing has to change.
  await assert.rejects(rollback(f, '0.9.0'))
  assert.equal(f.state(), '0.9.0, 0.9.1 latest, 0.9.10 withdrawn, 0.9.11 draft')
  await assert.rejects(rollback(releases({ version: '0.9.0' }), '0.9.0'), /no earlier/)
})
test('the notice on a withdrawn release points at headings that exist', () => {
  const links = [...withdrawnBody('0.9.1', '0.9.0').matchAll(/blob\/v0\.9\.1\/(docs\/[\w.-]+)#([^)]+)\)/g)]
  assert.equal(links.length, 2)
  for (const [, file, anchor] of links) {
    const headings = readFileSync(join(repo, file), 'utf8').match(/^#+ .+$/gm).map(h => h.replace(/^#+ /, '').toLowerCase().replaceAll(' ', '-'))
    assert(headings.includes(anchor), file + '#' + anchor)
  }
})

test('the public page, release notes, and locale files share the shipped package identity', () => {
  const read = name => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
  const pkg = JSON.parse(read('package.json'))
  const content = read('CHANGELOG.md').replace(/^## \[Unreleased\]$/m, '## [' + pkg.version + '] - 2026-12-28')
  const result = selectRelease(content, pkg.version)
  assert(result.history.length > 1)
  assert(!result.notes.includes('## [' + result.history[1].version + ']'))
  assert.equal(read(pkg.icon),read('docs/assets/logo.svg'))
  for (const keyword of ['dsh','dsh-plugin','deepseek-harness']) assert(pkg.keywords.includes(keyword))
  for (const lang of ['zh','en']) {
    const { meta } = JSON.parse(read('locale/' + lang + '.json'))
    assert.equal(meta.title,'DSH Smart Flash')
    assert.equal(/[\u4e00-\u9fff]/.test(meta.description), lang === 'zh')
    assert(read(meta.detail).includes(meta.title))
  }
})

function publicRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'sf-upstream-')), work = join(root, 'work'), bare = join(root, 'public.git'), dest = join(root, 'export')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const commit = (file, text, subject) => { writeFileSync(join(work, file), text); git(work, 'add', '-A'); git(work, 'commit', '-qm', subject); git(work, 'push', '-q', bare, 'HEAD:refs/heads/main', '--tags'); return git(work, 'rev-parse', 'HEAD') }
  for (const dir of [work, dest]) { mkdirSync(dir); git(dir, 'init', '-q', '-b', 'main') }
  git(root, 'init', '-q', '--bare', '-b', 'main', bare)
  git(dest, 'remote', 'add', 'origin', bare)
  return { git, commit, dest, work, patch: dest + '.patch' }
}
test('a site release can keep both public READMEs byte for byte', t => {
  const { git, commit, dest, patch } = publicRepo(t)
  const en = 'Published guide\n\n', zh = '仓库首页\n'
  commit('README.md', en, 'Guide')
  const last = commit('README.zh-CN.md', zh, 'Translation')
  git(dest, 'update-ref', 'refs/heads/main', checkUpstream(dest, patch, last))
  for (const name of ['README.md','README.zh-CN.md']) writeFileSync(join(dest,name),'new draft\n')
  writeFileSync(join(dest,'CHANGELOG.md'),'new release\n')
  keepPublishedReadmes(dest)
  assert.equal(readFileSync(join(dest,'README.md'),'utf8'),en)
  assert.equal(readFileSync(join(dest,'README.zh-CN.md'),'utf8'),zh)
  assert.equal(readFileSync(join(dest,'CHANGELOG.md'),'utf8'),'new release\n')
})
test('a release goes on from the last tag and stops when the public branch has more, naming it and saving it', t => {
  const { git, commit, dest, work, patch } = publicRepo(t)
  commit('README.md', 'one\n', 'Release v0.9.0')
  git(work, 'tag', 'v0.9.0')
  git(work, 'push', '-q', '--tags', join(work, '../public.git'))
  checkUpstream(dest, patch)
  assert.equal(existsSync(patch), false)
  const merged = commit('SECURITY.md', 'fixed\n', 'Merge pull request #7')
  assert.throws(() => checkUpstream(dest, patch), error => {
    for (const part of ['Merge pull request #7', 'SECURITY.md', patch, '--merged ' + merged]) assert(error.message.includes(part), part)
    return true
  })
  // The saved patch brings the change into another tree.
  const own = join(dest, '../own')
  mkdirSync(own)
  git(own, 'init', '-q')
  git(own, 'apply', patch)
  assert.equal(readFileSync(join(own, 'SECURITY.md'), 'utf8'), 'fixed\n')
  checkUpstream(dest, patch, merged)
  // Naming one commit never lets a later one through.
  commit('LICENSE', 'new\n', 'Later change')
  assert.throws(() => checkUpstream(dest, patch, merged), /Later change/)
  assert.throws(() => checkUpstream(dest, patch, 'main'))
})
test('a withdrawn release leaves nothing to bring over, a change to a workflow after it does', t => {
  const { git, commit, dest, work, patch } = publicRepo(t)
  mkdirSync(join(work, '.github'))
  commit('README.md', 'one\n', 'Start')
  commit('.github/ci.yml', 'one\n', 'Release v0.9.0')
  git(work, 'tag', 'v0.9.0')
  writeFileSync(join(work, 'README.md'), 'two\n')
  commit('.github/ci.yml', 'two\n', 'Release v0.9.1')
  git(work, 'tag', 'v0.9.1')
  const back = commit('README.md', 'one\n', 'Withdraw v0.9.1 and bring back v0.9.0')
  assert.equal(checkUpstream(dest, patch), back)
  commit('.github/ci.yml', 'three\n', 'Fix a workflow')
  assert.throws(() => checkUpstream(dest, patch), /Fix a workflow/)
})
test('a public branch without any release tag also stops', t => {
  const { commit, dest, patch } = publicRepo(t), first = commit('README.md', 'one\n', 'First import')
  assert.throws(() => checkUpstream(dest, patch), /First import/)
  checkUpstream(dest, patch, first)
})

test('the license forbids commercial use and AI collection, keeps the notice of the code we started from, and package.json points at it', () => {
  const license = readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8')
  for (const part of ['Copyright (c) 2026 Frogjiangs', '2. Noncommercial use only.', '3. No AI collection.', 'ClaudeBot,\n   Claude-User and Claude-SearchBot', 'MIT License\n\nCopyright (c) 2026 liyuk']) assert(license.includes(part), part)
  assert.equal(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).license, 'SEE LICENSE IN LICENSE')
})
