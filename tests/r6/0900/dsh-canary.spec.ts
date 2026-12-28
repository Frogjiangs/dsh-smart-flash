/** The check for new DSH versions: which ones it picks, what it blames, what it reports, and the one issue it keeps. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error plain script without types
import { compareUses } from '../../../scripts/dsh-canary/compare.mjs'
// @ts-expect-error plain script without types
import { syncIssues } from '../../../scripts/dsh-canary/issue.mjs'
// @ts-expect-error plain script without types
import { judge, remember } from '../../../scripts/dsh-canary/judge.mjs'
// @ts-expect-error plain script without types
import { untested, unpin, widen } from '../../../scripts/dsh-canary/npm.mjs'
// @ts-expect-error plain script without types
import { markdown, page, titleOf, verdictOf } from '../../../scripts/dsh-canary/render.mjs'
// @ts-expect-error plain script without types
import { touched } from '../../../scripts/dsh-canary/touched.mjs'

const BASE = '0.4.0-rc.1', NEXT = '0.4.0-rc.2'
let dir = ''
const put = (path: string, content: unknown) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content))
}
const vitestReport = (tests: Record<string, string | undefined>) => ({
  testResults: [{
    name: '/w/t/dsh-smart-flash/tests/r6/a.spec.ts', status: Object.values(tests).some(Boolean) ? 'failed' : 'passed',
    assertionResults: Object.entries(tests).map(([fullName, why]) => ({ fullName, status: why ? 'failed' : 'passed', failureMessages: why ? [why] : [] })),
  }],
})
const greenTypes = ['tsconfig.live.json', 'tsconfig.live-client.json'].map(config => ({ config, code: 0, log: '' }))

/** A DSH with two of its packages, and our code that uses three things of it. */
function dsh(version: string, llm: string) {
  const at = `dsh-${version}/node_modules/@deepseek-ai`
  const manifest = { version, types: 'index.d.ts', exports: { '.': { types: './index.d.ts' } } }
  put(`${at}/dsh-llm/package.json`, { name: '@deepseek-ai/dsh-llm', ...manifest })
  put(`${at}/dsh-llm/index.d.ts`, llm)
  put(`${at}/cordis/package.json`, { name: '@deepseek-ai/cordis', ...manifest })
  put(`${at}/cordis/index.d.ts`, 'export interface Events { "llm/adapters-updated"(): void }\nexport interface Context { on(name: string, run: () => void): void }\n')
  return touched({ ts, tree: join(dir, 'tree'), modules: [join(dir, `dsh-${version}`)] })
}
const llm = (name: string, options: string) => `export interface AppIdentity { version: string }\n/** Who we are. */\nexport declare const ${name}: AppIdentity\nexport interface GenerateOptions { model: string${options} }\n`
const result = (over: object = {}) => judge({ results: join(dir, 'runs'), version: NEXT, base: BASE, tags: ['next'], commit: 'c0ffee1', date: '2026-12-28', engines: '^0.3.0-rc.2 || ^0.4.0-rc.1', ...over })

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-canary-'))
  put('tree/subscription/index.ts', 'import type { Context } from "@deepseek-ai/cordis"\nimport { APP_IDENTITY, type GenerateOptions } from "@deepseek-ai/dsh-llm"\n'
    + 'export const start = (ctx: Context, o: GenerateOptions) => { ctx.on("llm/adapters-updated", () => {}); return APP_IDENTITY.version + o.model }\n')
  put('tree/subscription/client.tsx', 'export {}\n')
  put(`runs/${BASE}/meta.json`, { version: BASE })
  put(`runs/${BASE}/uses.json`, dsh(BASE, llm('APP_IDENTITY', '')))
  put(`runs/${BASE}/types.json`, greenTypes)
  put(`runs/${BASE}/report.json`, vitestReport({ sends: undefined, queues: undefined, old: 'Error: always red' }))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const green = () => {
  put(`runs/${NEXT}/meta.json`, { version: NEXT })
  put(`runs/${NEXT}/uses.json`, dsh(NEXT, llm('APP_IDENTITY', '')))
  put(`runs/${NEXT}/types.json`, greenTypes)
  put(`runs/${NEXT}/report.json`, vitestReport({ sends: undefined, queues: undefined, old: 'Error: always red' }))
}

describe('which versions are tested', () => {
  const npm = ['0.5.0-alpha.1', NEXT, BASE, '0.4.0-alpha.3'].map(version => ({ version, tags: [] }))
  const picked = (tested: object, commit = 'a') => untested(npm, { base: BASE, tested, commit }).map((v: { version: string }) => v.version)
  it('only versions newer than the base', () => expect(picked({})).toEqual(['0.5.0-alpha.1', NEXT]))
  it('not again once they work', () => expect(picked({ [NEXT]: { ok: true, commit: 'old' } })).toEqual(['0.5.0-alpha.1']))
  it('again after our code changed, if they failed', () => {
    expect(picked({ [NEXT]: { ok: false, commit: 'a' } })).toEqual(['0.5.0-alpha.1'])
    expect(picked({ [NEXT]: { ok: false, commit: 'a' } }, 'b')).toEqual(['0.5.0-alpha.1', NEXT])
  })
})

it('a version outside our range is tested with the range widened, everywhere it is written', () => {
  const repo = join(import.meta.dirname, '../../..'), copy = join(dir, 'copy'), files = ['package.json', 'subscription/dsh-compat.mjs', 'subscription/dsh-compat.d.ts']
  for (const f of files) cpSync(join(repo, f), join(copy, f))
  const range = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).engines.dsh
  expect(widen(copy, [BASE])).toBeUndefined()
  expect(widen(copy, ['0.5.0-alpha.1', BASE])).toBe(range + ' || ^0.5.0-alpha.1')
  for (const f of files) expect(readFileSync(join(copy, f), 'utf8')).toContain(range + ' || ^0.5.0-alpha.1')
})

it('another DSH is installed without the pins made for ours', () => {
  const before = readFileSync(join(import.meta.dirname, '../../../pnpm-workspace.yaml'), 'utf8'), pin = /^ +'@deepseek-ai\/.+\n/gm
  put('pinned/pnpm-workspace.yaml', before)
  unpin(join(dir, 'pinned'))
  expect(before).toMatch(pin)
  expect(readFileSync(join(dir, 'pinned/pnpm-workspace.yaml'), 'utf8')).toBe(before.replace(pin, ''))
})

describe('what a version did to us', () => {
  it('works: a test that fails on both versions is not held against the new one', () => {
    green()
    const r = result()
    expect(verdictOf(r)).toBe('ok')
    expect(r.tests).toMatchObject({ broken: 0, both: [{ key: 'tests/r6/a.spec.ts | old' }] })
    expect(remember({ tested: {} }, r).tested[NEXT]).toMatchObject({ ok: true, commit: 'c0ffee1' })
  })

  it('a renamed export is named, with the tests and type errors it caused and the line that uses it', () => {
    green()
    put(`runs/${NEXT}/uses.json`, dsh(NEXT, llm('APP_ID', '; sessionId: string')))
    put(`runs/${NEXT}/types.json`, [{ config: 'tsconfig.live.json', code: 2, log: `subscription/index.ts(2,10): error TS2305: Module '"@deepseek-ai/dsh-llm"' has no exported member 'APP_IDENTITY'.\n` }, greenTypes[1]])
    put(`runs/${NEXT}/report.json`, vitestReport({ sends: `TypeError: Cannot read properties of undefined (reading 'version')\n    at start (/w/t/dsh-smart-flash/subscription/index.ts:3:1)`, queues: `TypeError: Cannot read properties of undefined (reading 'version')\n    at /w/t/dsh-smart-flash/tests/r6/a.spec.ts:9:9`, old: 'Error: always red' }))
    const r = result()
    expect(verdictOf(r)).toBe('broken')
    // AppIdentity.version is still there; our code just cannot reach it any more. Only the export is gone.
    expect(r.uses.gone).toMatchObject([{ id: 'dsh-llm#APP_IDENTITY', at: ['subscription/index.ts:2', 'subscription/index.ts:3'] }])
    expect(r.uses.gone).toHaveLength(1)
    expect(r.uses.changed).toEqual([])
    expect(r.uses.added).toMatchObject([{ id: 'dsh-llm#GenerateOptions', members: ['sessionId: string;'] }])
    expect(r.tests.groups).toMatchObject([{ blame: { id: 'dsh-llm#APP_IDENTITY', sure: true }, tests: ['tests/r6/a.spec.ts | sends', 'tests/r6/a.spec.ts | queues'] }])
    expect(r.types).toMatchObject([{ blame: { id: 'dsh-llm#APP_IDENTITY' } }])
    for (const lang of ['zh', 'en']) {
      expect(markdown(r, lang)).toContain('`dsh-llm · APP_IDENTITY`')
      expect(page([r], lang)).toContain('dsh-llm · APP_IDENTITY')
    }
  })

  it('files that load on neither version are said not to have run', () => {
    green()
    const lost = { name: '/w/t/dsh-smart-flash/tests/r6/b.spec.ts', status: 'failed', message: "Cannot find package '@deepseek-ai/dsh-scope'", assertionResults: [] }
    const kept = vitestReport({ sends: undefined, queues: undefined, old: 'Error: always red' }), both = { testResults: [...kept.testResults, lost] }
    for (const v of [BASE, NEXT]) put(`runs/${v}/report.json`, both)
    const r = result()
    put(`runs/${BASE}/report.json`, kept)
    expect(r.tests).toMatchObject({ broken: 0, both: [{ key: 'tests/r6/a.spec.ts | old' }], unloadable: [{ key: 'tests/r6/b.spec.ts | (whole file)' }] })
    expect(markdown(r, 'en')).toContain('1 test file could not be loaded on either version')
  })

  it('a test that passes the second time is listed but not counted', () => {
    green()
    put(`runs/${NEXT}/report.json`, vitestReport({ sends: 'Error: timed out', queues: undefined, old: 'Error: always red' }))
    put(`runs/${NEXT}/again.json`, vitestReport({ sends: undefined, queues: undefined, old: 'Error: always red' }))
    const r = result()
    rmSync(join(dir, `runs/${NEXT}/again.json`))
    expect(verdictOf(r)).toBe('ok')
    expect(r.tests.flaky).toMatchObject([{ key: 'tests/r6/a.spec.ts | sends' }])
  })

  it('a version outside engines.dsh works but cannot be installed', () => {
    green()
    const r = result({ engines: '^0.3.0-rc.2' })
    expect(verdictOf(r)).toBe('blocked')
    expect(titleOf(r, 'zh')).toContain('装不上')
  })

  it('a run that left no results is no finding, and the version stays on the list', () => {
    green()
    rmSync(join(dir, `runs/${NEXT}/report.json`))
    const r = result()
    expect(verdictOf(r)).toBe('unknown')
    expect(remember({ tested: {} }, r)).toEqual({ tested: {} })
  })
})

it('reads the same from packages that are links into a store, as pnpm installs them', () => {
  const flat = dsh(BASE, llm('APP_IDENTITY', '')), scope = 'node_modules/@deepseek-ai'
  mkdirSync(join(dir, 'linked', scope), { recursive: true })
  for (const name of ['dsh-llm', 'cordis']) symlinkSync(join(dir, `dsh-${BASE}`, scope, name), join(dir, 'linked', scope, name), 'junction')
  expect(Object.keys(flat.uses)).toContain('cordis#Events.llm/adapters-updated')
  expect(touched({ ts, tree: join(dir, 'tree'), modules: [join(dir, 'linked')] })).toEqual(flat)
})

it('of a package it lists only entry points we import and manifest lines that differ', () => {
  const side = (entries: string[], inject: string[]) => ({ uses: {}, missing: [], imports: ['@deepseek-ai/dsh-ui/client'], manifests: { 'dsh-ui': { entries, dsh: { client: { platform: 'web', inject } } } } })
  expect(compareUses(side(['.', './client', './types'], ['a', 'b']), side(['.'], ['b', 'c'])).packages).toEqual([
    { pkg: 'dsh-ui', what: 'entries', lost: ['./client'] },
    { pkg: 'dsh-ui', what: 'plugin', before: ['client.inject: a'], after: ['client.inject: c'] },
  ])
})

it('keeps one issue per version and closes it when the version works', async () => {
  const issues = [{ number: 1, state: 'open', user: 'someone', title: 'mine', body: `<!-- dsh-canary:${NEXT} -->` }] as any[]
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    const body = text ? JSON.parse(text) : {}, url = new URL(req.url!, 'http://x'), number = Number(/issues\/(\d+)/.exec(url.pathname)?.[1])
    const send = (value: unknown) => res.setHeader('content-type', 'application/json').end(JSON.stringify(value))
    expect(req.headers.authorization).toBe('Bearer t')
    if (req.method === 'GET') return send(issues.filter(i => i.state === 'open' && i.user === url.searchParams.get('creator')))
    if (url.pathname.endsWith('/comments')) { issues[number - 1].comment = body.body; return send({}) }
    if (req.method === 'PATCH') return send(Object.assign(issues[number - 1], body))
    issues.push({ number: issues.length + 1, state: 'open', user: 'github-actions[bot]', ...body })
    return send(issues.at(-1))
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const options = { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, repo: 'o/r', token: 't' }
  try {
    green()
    const bad = result({ engines: '^0.3.0-rc.2' }), good = result()
    expect(await syncIssues([bad], options)).toEqual([`opened #2 for DSH ${NEXT}`])
    expect(await syncIssues([bad], options)).toEqual([`updated #2 for DSH ${NEXT}`])
    expect(issues).toHaveLength(2)
    expect(issues[1].title).toContain(NEXT)
    expect(await syncIssues([good], options)).toEqual([`closed #2 (DSH ${NEXT})`])
    expect(issues.map(i => i.state)).toEqual(['open', 'closed'])
    // Tested in one run with a newer version that works: nobody needs the older one.
    expect(await syncIssues([{ ...good, version: '0.4.0-rc.3' }, bad], options)).toEqual([])
  } finally { server.close() }
})
