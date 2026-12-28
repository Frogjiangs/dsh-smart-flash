// Runs on GitHub. After `npm run release:pack`:  node scripts/release-github.mjs publish
// To withdraw a release:                         VERSION=0.9.2 node scripts/release-github.mjs rollback
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveName, releaseBody, releaseFacts, selectRelease, upstream, versionPattern } from './release-content.mjs'

const newer = (a, b) => a.localeCompare(b, 'en', { numeric: true }) > 0
const open = item => !item.draft && !item.withdrawn

/** A draft first. It becomes public once the archive on its page installs and runs. Safe to repeat. */
export async function publish(repo, version) {
  const all = await repo.list(), own = all.find(item => item.version === version)
  assert(!own?.withdrawn, 'A withdrawn release cannot be published again')
  assert(!all.some(item => open(item) && newer(item.version, version)), 'A newer release is already out')
  if (!own || own.draft) {
    // A draft left by a failed try gets the notes of this one.
    await repo.draft(version, Boolean(own))
    await repo.upload(version)
  }
  await repo.check(version)
  if (!own || own.draft) await repo.show(version)
}

/** The release before becomes the latest again, so nobody is offered the withdrawn one. Safe to repeat. */
export async function rollback(repo, version) {
  assert(versionPattern.test(version ?? ''), 'Name the version to withdraw')
  const all = await repo.list(), own = all.find(item => item.version === version)
  assert(own && !own.draft, 'There is no public release ' + version)
  const rest = all.filter(item => open(item) && item !== own).sort((a, b) => newer(a.version, b.version) ? -1 : 1)
  assert(rest.length, 'There is no earlier release to go back to')
  assert(!newer(rest[0].version, version), 'A newer release is already out')
  const previous = rest[0].version
  await repo.check(previous)
  await repo.withdraw(version, previous)
  await repo.restore(version, previous)
  return previous
}

function run(program, ...args) {
  return execFileSync(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 << 20 }).trim()
}
const gh = (...args) => run('gh', 'release', ...args)

/** @param release what this checkout publishes, when it publishes. */
function github(release) {
  const notes = text => { writeFileSync('release-notes.md', text + '\n'); return ['--notes-file', 'release-notes.md'] }
  return {
    async list() {
      return JSON.parse(gh('list', '--limit', '1000', '--json', 'tagName,isDraft,isPrerelease'))
        .map(item => ({ version: item.tagName.slice(1), draft: item.isDraft, withdrawn: item.isPrerelease })).filter(item => versionPattern.test(item.version))
    },
    async draft(version, again) {
      gh(again ? 'edit' : 'create', 'v' + version, ...(again ? [] : ['--draft', '--verify-tag']), '--title', 'Smart Flash v' + version, ...notes(releaseBody(release)))
    },
    async upload(version) {
      writeFileSync('release.json', JSON.stringify(releaseFacts(release, readFileSync(archiveName(version)))) + '\n')
      gh('upload', 'v' + version, archiveName(version), 'SHA256SUMS', 'release.json', '--clobber')
    },
    /** Downloads what the release page holds, compares it, installs it and runs its command. */
    async check(version) {
      const dir = mkdtempSync(join(tmpdir(), 'sf-release-'))
      try {
        gh('download', 'v' + version, '--dir', dir)
        const [, sum, file] = /^([0-9a-f]{64})  ([\w.-]+\.tgz)\n$/.exec(readFileSync(join(dir, 'SHA256SUMS'), 'utf8')), archive = readFileSync(join(dir, file))
        assert.equal(createHash('sha256').update(archive).digest('hex'), sum, 'SHA256SUMS describes another archive')
        if (release) {
          assert(file === archiveName(version) && archive.equals(readFileSync(file)), 'The release page holds another archive')
          assert.equal(readFileSync(join(dir, 'release.json'), 'utf8'), JSON.stringify(releaseFacts(release, archive)) + '\n')
        }
        run('npm', 'install', '--prefix', dir, '--no-audit', '--no-fund', '--ignore-scripts', '--legacy-peer-deps', join(dir, file))
        const [name] = Object.keys(JSON.parse(readFileSync(join(dir, 'package.json'))).dependencies), path = join(dir, 'node_modules', name)
        const installed = JSON.parse(readFileSync(join(path, 'package.json')))
        assert.equal(installed.version, version)
        // v0.6.13 had no command yet.
        if (!release && !installed.bin) return
        const result = JSON.parse(run(process.execPath, join(path, installed.bin['smart-flash']), 'init', '--list', '--json'))
        assert(result.ok && result.harnesses?.length)
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },
    async show(version) { gh('edit', 'v' + version, '--draft=false', '--latest') },
    async withdraw(version, previous) {
      const tag = 'v' + version, body = gh('view', tag, '--json', 'body', '--jq', '.body')
      if (!body.startsWith('> 已撤回')) gh('edit', tag, '--title', '[已撤回 / Withdrawn] Smart Flash ' + tag, ...notes(withdrawnBody(version, previous) + '\n\n' + body))
      gh('edit', tag, '--prerelease')
      gh('edit', 'v' + previous, '--latest')
    },
    /** Whoever installs by the address of the repository gets main. A new commit there brings the older content back.
     * The workflows stay: GitHub lets no job push a change to them. */
    async restore(version, previous) {
      run('git', 'read-tree', 'v' + previous)
      run('git', 'rm', '-rqf', '--cached', '--ignore-unmatch', '.github')
      run('git', 'read-tree', '--prefix=.github/', 'HEAD:.github')
      const tree = run('git', 'write-tree')
      if (tree === run('git', 'rev-parse', 'HEAD^{tree}')) return
      const commit = run('git', '-c', 'user.name=Frogjiangs', '-c', 'user.email=77086332+Frogjiangs@users.noreply.github.com', 'commit-tree', tree, '-p', 'HEAD',
        '-m', 'Withdraw v' + version + ' and bring back v' + previous)
      run('git', 'push', 'origin', commit + ':refs/heads/main')
    },
  }
}
const site = 'https://github.com/' + upstream
export const withdrawnBody = (version, previous) => '> 已撤回，请用 [v' + previous + '](' + site + '/releases/tag/v' + previous + ')。已经装了这一版的，照[「退回旧版本」](' + site + '/blob/v' + version + '/docs/INSTALL.zh-CN.md#退回旧版本)换回去，账号和设置都还在。\n>\n' +
  '> Withdrawn. Please use [v' + previous + '](' + site + '/releases/tag/v' + previous + '). If you have this version, see [Go back to an older version](' + site + '/blob/v' + version + '/docs/INSTALL.md#go-back-to-an-older-version). Your accounts and settings are kept.'

if (import.meta.main) {
  assert.equal(process.env.GITHUB_REPOSITORY, upstream)
  if (process.argv[2] === 'rollback') {
    assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
    console.log('Back to v' + await rollback(github(), process.env.VERSION))
  } else {
    assert.equal(process.argv[2], 'publish')
    const { version } = JSON.parse(readFileSync('package.json'))
    assert.equal(process.env.GITHUB_REF, 'refs/tags/v' + version)
    await publish(github(selectRelease(readFileSync('CHANGELOG.md', 'utf8'), version)), version)
  }
}
