#!/usr/bin/env node
/**
 * Does the plugin still work on the newest DSH? The steps of .github/workflows/dsh-canary.yml, each of which also runs by hand:
 *   plan  --state <file>                     which versions on npm are not tested yet
 *   pin   <version> [--versions <json>]      package.json with that version of every DSH package (then: pnpm install).
 *                                            --versions: all versions of this run, so that every one is tested with the same code
 *   run   <version> --out <folder>           type checks, all tests, and the DSH declarations we use
 *   judge --results <folder> --state <file> --out <folder> --versions <json>     compare with the base version and write the reports
 *   issue --out <folder>                     open, update or close issues (needs GITHUB_TOKEN)
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { issueBody, syncIssues } from './issue.mjs'
import { judge, remember } from './judge.mjs'
import { APP_PACKAGES, collect, isVersion, published, SCOPE, unpin, untested, widen } from './npm.mjs'
import { markdown, page, titleOf, verdictOf } from './render.mjs'
import { touched } from './touched.mjs'

const tree = resolve(import.meta.dirname, '../..')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const { values: o, positionals: [command, argument] } = parseArgs({ allowPositionals: true, options: {
  state: { type: 'string' }, out: { type: 'string' }, results: { type: 'string' }, versions: { type: 'string' },
} })
const need = (...names) => { for (const n of names) if (!o[n]) throw Error('--' + n + ' is missing') }
const base = json(join(import.meta.dirname, 'base.json')).dsh
const commit = process.env.GITHUB_SHA ?? spawnSync('git', ['rev-parse', 'HEAD'], { cwd: tree, encoding: 'utf8' }).stdout.trim()
const version = () => { if (!isVersion(argument)) throw Error('not a DSH version: ' + argument); return argument }
const readState = () => o.state && existsSync(o.state) ? json(o.state) : { tested: {} }
const output = (name, value) => process.env.GITHUB_OUTPUT && appendFileSync(process.env.GITHUB_OUTPUT, name + '=' + value + '\n')

const commands = {
  async plan() {
    const all = await published(), next = untested(all, { base, tested: readState().tested, commit })
    output('versions', JSON.stringify(next))
    output('matrix', JSON.stringify(next.length ? [base, ...next.map(v => v.version)] : []))
    const line = next.length ? 'To test: DSH ' + next.map(v => v.version).join(', ') + ' against ' + base : `Nothing new. npm has DSH ${all.map(v => v.version).join(', ')}.`
    console.log(line)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, line + '\n')
  },

  async pin() {
    const v = version(), wide = widen(tree, o.versions ? JSON.parse(o.versions).map(x => x.version) : [v])
    const file = join(tree, 'package.json'), pkg = json(file)
    const names = [...Object.keys(pkg.devDependencies).filter(n => n.startsWith(SCOPE + 'dsh-')), ...APP_PACKAGES]
    // DSH's packages ask for each other as peers, by range. Named here one by one, all of them come in this very version.
    const { packages, missing } = await collect(v, names, true)
    for (const n of missing) delete pkg.devDependencies[n]
    for (const [n, about] of packages) pkg.devDependencies[n] = about.version
    save(file, pkg)
    unpin(tree)
    console.log(`DSH ${v}, ${packages.size} packages, cordis ${packages.get(SCOPE + 'cordis').version}` + (missing.length ? '; not on npm: ' + missing.join(', ') : '') + (wide ? '; range widened to ' + wide : ''))
  },

  async run() {
    need('out')
    const v = version(), out = resolve(o.out)
    mkdirSync(out, { recursive: true })
    const require = createRequire(join(tree, 'package.json')), found = require(SCOPE + 'dsh-llm/package.json').version
    if (found !== v) throw Error('installed is DSH ' + found + ', not ' + v)
    const node = args => spawnSync(process.execPath, args, { cwd: tree, encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, DSH_APP_DIR: tree } })
    save(join(out, 'uses.json'), touched({ ts: require('typescript'), tree, modules: [tree] }))
    save(join(out, 'types.json'), ['tsconfig.live.json', 'tsconfig.live-client.json'].map(config => {
      const { status, stdout, stderr } = node([require.resolve('typescript/bin/tsc'), '-p', config])
      return { config, code: status, log: stdout + stderr }
    }))
    const vitest = join(require.resolve('vitest/package.json'), '../vitest.mjs'), report = join(out, 'report.json')
    const { status, stdout, stderr } = node([vitest, 'run', '--retry=1', '--reporter=json', '--outputFile.json=' + report])
    writeFileSync(join(out, 'vitest.log'), stdout + stderr)
    save(join(out, 'meta.json'), { version: v, ...existsSync(report) ? {} : { stopped: `vitest on DSH ${v}, exit ${status}` } })
    const n = existsSync(report) ? json(report) : {}
    console.log(`DSH ${v}: ${n.numPassedTests} passed, ${n.numFailedTests} failed`)
    if (!existsSync(report)) { console.log((stdout + stderr).slice(-3000)); process.exitCode = 1 }
  },

  async judge() {
    need('results', 'out', 'versions')
    mkdirSync(o.out, { recursive: true })
    const engines = json(join(tree, 'package.json')).engines.dsh, date = new Date().toISOString().slice(0, 10)
    const list = JSON.parse(o.versions).map(({ version, tags }) => judge({ results: o.results, version, base, tags, commit, date, engines }))
    save(join(o.out, 'results.json'), list)
    writeFileSync(join(o.out, 'report.html'), page(list, 'en'))
    if (o.state) save(o.state, list.reduce(remember, readState()))
    for (const r of list) {
      console.log(titleOf(r, 'en'))
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## ${titleOf(r, 'en')}\n\n${markdown(r, 'en')}\n`)
    }
  },

  async issue() {
    need('out')
    const list = json(join(o.out, 'results.json')), { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_API_URL: api, GITHUB_SERVER_URL: site, GITHUB_RUN_ID: id } = process.env
    if (!token || !repo) { for (const r of list) if (!['ok', 'unknown'].includes(verdictOf(r))) console.log(titleOf(r, 'en') + '\n\n' + issueBody(r)); return }
    for (const line of await syncIssues(list, { api, repo, token, run: id && `${site}/${repo}/actions/runs/${id}` })) console.log(line)
    // What could not be tested is no finding about DSH. The red run says that somebody should look.
    const stopped = list.filter(r => r.stopped)
    for (const r of stopped) console.log(titleOf(r, 'en') + ': ' + r.stopped)
    if (stopped.length) process.exitCode = 1
  },
}
if (!Object.hasOwn(commands, command ?? '')) { console.error('usage: cli.mjs plan | pin <version> | run <version> | judge | issue'); process.exit(64) }
await commands[command]()
