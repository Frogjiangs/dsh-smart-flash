import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { CAPS_BOUNDS, runCaps } from '../../../scripts/cli/caps-cmd.mjs'
import { openClientCapsStore } from '../../../subscription/gateway-client-caps-store.mjs'
import { createClientLimiter } from '../../../subscription/gateway-client-caps.mjs'

const root = new URL('../../../', import.meta.url)

const CJK = /[\u2e80-\u9fff\uff00-\uffef]/
const colWidth = s => [...s].reduce((sum, ch) => sum + (ch > '\u2e80' ? 2 : 1), 0)
const secret43 = randomBytes(32).toString('base64url')

function withSandbox(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-caps-cmd-'))
  const home = join(dir, 'home'), outside = join(dir, 'outside'), state = join(home, 'state')
  mkdirSync(home, { recursive: true }); mkdirSync(outside, { recursive: true })
  try { fn({ dir, home, outside, state, file: join(state, 'gateway', 'client-caps.v1.json') }) }
  finally { rmSync(dir, { recursive: true, force: true }) }
  assert.equal(existsSync(dir), false)
}

export function registerCliCapsCmd(test) {
  test('lifecycle: empty list (0 writes) -> set -> alias normalization -> json/EN/ZH tables -> clear -> idempotent -> clear --all', () => withSandbox(({ home, state, file }) => {
    const sqlite = join(state, 'endpoints.sqlite')
    mkdirSync(state, { recursive: true })
    writeFileSync(sqlite, 'endpoint_config_v2_sentinel_bytes', 'utf8')
    const sqliteBefore = readFileSync(sqlite)

    // Empty list performs zero disk writes
    const emptyEn = runCaps({ action: 'list', home, storePath: state, lang: 'en' })
    const emptyZh = runCaps({ action: 'list', home, storePath: state, lang: 'zh' })
    const emptyJson = runCaps({ action: 'list', home, storePath: state, json: true })
    assert.deepEqual([existsSync(file), existsSync(dirname(file)), 'text' in emptyJson], [false, false, false])
    assert.deepEqual([emptyEn.ok, emptyEn.readOnly, emptyEn.defaultPolicy, emptyEn.unreadable, emptyEn.caps], [true, true, 'uncapped', false, []])
    assert.match(emptyEn.text, /uncapped by default/i)
    assert.doesNotMatch(emptyEn.text, CJK)
    assert.match(emptyZh.text, /默认不限流/)

    // Set hermes + alias normalization (omp -> oh-my-pi, claude -> claude-code, 赫尔墨斯 -> hermes)
    const setH = runCaps({ action: 'set', client: 'hermes', maxConcurrent: 1, maxPerWindow: 12, home, storePath: state, lang: 'en' })
    assert.match(setH.text, /Restart the gateway/)
    assert.deepEqual([setH.ok, setH.client, setH.cap, CJK.test(setH.text)], [true, 'hermes', { maxConcurrent: 1, maxPerWindow: 12 }, false])
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(readdirSync(dirname(file)), ['client-caps.v1.json'])

    const setOmp = runCaps({ action: 'set', client: 'omp', maxConcurrent: '2', home, storePath: file, lang: 'en' })
    assert.deepEqual([setOmp.ok, setOmp.client, setOmp.aliasNormalized, setOmp.normalizedFrom, setOmp.cap], [true, 'oh-my-pi', true, 'omp', { maxConcurrent: 2, maxPerWindow: null }])
    assert.match(setOmp.text, /oh-my-pi \(from omp\)/)

    const setCnEn = runCaps({ action: 'set', client: '赫尔墨斯', maxPerWindow: 24, home, storePath: state, lang: 'en' })
    assert.deepEqual([setCnEn.ok, setCnEn.client, setCnEn.aliasNormalized, setCnEn.cap], [true, 'hermes', true, { maxConcurrent: 1, maxPerWindow: 24 }])
    assert.doesNotMatch(JSON.stringify(setCnEn), CJK)

    const setClaudeZh = runCaps({ action: 'set', client: 'claude', maxConcurrent: 3, maxPerWindow: 60, home, storePath: state, lang: 'zh' })
    assert.deepEqual([setClaudeZh.ok, setClaudeZh.client, setClaudeZh.normalizedFrom], [true, 'claude-code', 'claude'])
    assert.match(setClaudeZh.text, /已保存限流.*claude-code.*重启网关/)

    // Custom resolveHarness hook + grant UUID + limiter hydration
    const grantId = randomUUID()
    assert.equal(runCaps({ action: 'set', client: 'myalias', maxConcurrent: 4, home, storePath: state, resolveHarness: id => id === 'myalias' ? 'codex-cli' : undefined }).client, 'codex-cli')
    assert.equal(runCaps({ action: 'set', client: grantId, maxConcurrent: 1, home, storePath: state }).client, grantId)
    assert.deepEqual(openClientCapsStore(state).hydrate(createClientLimiter()), [])

    // list --json + EN/ZH human tables (0 CJK in EN, 0 raw $HOME leak)
    const listJson = runCaps({ action: 'list', home, storePath: state, json: true })
    const listEn = runCaps({ action: 'list', home, storePath: state, lang: 'en' })
    const listZh = runCaps({ action: 'list', home, storePath: state, lang: 'zh' })
    assert.deepEqual(['text' in listJson, listJson.caps.length], [false, 5])
    assert.deepEqual(listJson.caps.find(c => c.client === 'hermes'), { client: 'hermes', maxConcurrent: 1, maxPerWindow: 24 })
    assert.deepEqual(listJson.caps.find(c => c.client === 'oh-my-pi'), { client: 'oh-my-pi', maxConcurrent: 2, maxPerWindow: null })
    assert.doesNotMatch(JSON.stringify([listJson, listEn.text]), CJK)
    assert.equal(JSON.stringify([listJson, listEn.text, listZh.text]).includes(home), false)
    for (const line of [...listEn.text.split('\n'), ...listZh.text.split('\n')]) assert.ok(colWidth(line) <= 104, line)

    // clear hermes -> idempotent clear hermes -> clear via alias omp -> clear --all -> idempotent clear --all
    const clr1 = runCaps({ action: 'clear', client: 'hermes', home, storePath: state, lang: 'en' })
    assert.deepEqual([clr1.ok, clr1.changed, clr1.cleared, CJK.test(clr1.text)], [true, true, ['hermes'], false])
    const clr2 = runCaps({ action: 'clear', client: 'hermes', home, storePath: state, lang: 'zh' })
    assert.deepEqual([clr2.ok, clr2.changed, clr2.cleared], [true, false, []])
    assert.match(clr2.text, /未做任何更改/)
    const clrOmp = runCaps({ action: 'clear', client: 'omp', home, storePath: state, json: true })
    assert.deepEqual([clrOmp.ok, clrOmp.client, clrOmp.changed], [true, 'oh-my-pi', true])

    const clrAll = runCaps({ action: 'clear', all: true, home, storePath: state, lang: 'en' })
    assert.deepEqual([clrAll.ok, clrAll.all, clrAll.changed, clrAll.cleared.length], [true, true, true, 3])
    assert.deepEqual(runCaps({ action: 'list', home, storePath: state, json: true }).caps, [])
    const clrAllAgain = runCaps({ action: 'clear', all: true, home, storePath: state, json: true })
    assert.deepEqual([clrAllAgain.ok, clrAllAgain.changed, clrAllAgain.cleared], [true, false, []])
    assert.deepEqual(readFileSync(sqlite), sqliteBefore)
  }))

  test('default DSH data dir resolution and idempotent clear on missing file (0 writes)', () => withSandbox(({ home }) => {
    const c1 = runCaps({ action: 'clear', client: 'hermes', home, lang: 'en' })
    const c2 = runCaps({ action: 'clear', all: true, home, lang: 'zh' })
    assert.deepEqual([c1.ok, c1.changed, c2.ok, c2.changed, existsSync(join(home, '.dsh'))], [true, false, true, false, false])
    assert.equal(runCaps({ action: 'set', client: 'omp', maxConcurrent: 1, home, json: true }).ok, true)
    assert.equal(existsSync(join(home, '.dsh', 'state', 'smart-flash-subscriptions', 'gateway', 'client-caps.v1.json')), true)
  }))

  test('rejects invalid actions, out-of-range bounds, prototype-pollution & unsafe IDs (0 writes, 0 CJK in EN)', () => withSandbox(({ home, state, file }) => {
    assert.deepEqual(CAPS_BOUNDS, { maxConcurrent: 32, maxPerWindow: 600 })
    for (const badAction of [undefined, '', 'delete', '__proto__', 'constructor', 42]) {
      for (const lang of ['en', 'zh']) {
        const r = runCaps({ action: badAction, home, storePath: state, lang })
        assert.deepEqual([r.ok, r.error, CJK.test(r.text)], [false, 'INVALID_ACTION', lang === 'zh'])
      }
    }
    for (const badClient of ['', ' ', 'a b', ' hermes', '../x', 'a/b', 'a\\b', '__proto__', 'prototype', 'constructor', 'toString', '-flag', 'sk-test1234', secret43, null]) {
      for (const action of ['set', 'clear']) {
        const rEn = runCaps({ action, client: badClient, ...(action === 'set' && { maxConcurrent: 1 }), home, storePath: state, lang: 'en' })
        const rZh = runCaps({ action, client: badClient, ...(action === 'set' && { maxConcurrent: 1 }), home, storePath: state, lang: 'zh' })
        assert.deepEqual([rEn.ok, rEn.error, rZh.ok, rZh.error, CJK.test(rEn.text), CJK.test(rZh.text)], [false, 'INVALID_CLIENT', false, 'INVALID_CLIENT', false, true], String(badClient))
        assert.equal(rEn.text.includes(secret43) || rEn.text.includes('__proto__'), false)
      }
    }
    for (const bad of [0, -1, 33, 999, 1.5, NaN, Infinity, '0', '-1', '01', '33', '999', 'NaN', '1.5', '', null, true]) {
      const r = runCaps({ action: 'set', client: 'hermes', maxConcurrent: bad, home, storePath: state, lang: 'en' })
      assert.deepEqual([r.ok, r.error, CJK.test(r.text)], [false, 'INVALID_BOUNDS', false], String(bad))
    }
    for (const bad of [0, -1, 601, 999, NaN, '0', '601', '999', 'NaN']) {
      const r = runCaps({ action: 'set', client: 'hermes', maxPerWindow: bad, home, storePath: state, lang: 'zh' })
      assert.deepEqual([r.ok, r.error, CJK.test(r.text)], [false, 'INVALID_BOUNDS', true], String(bad))
    }
    assert.deepEqual([
      runCaps({ action: 'set', client: 'hermes', home, storePath: state }).error,
      runCaps({ action: 'clear', home, storePath: state }).error,
      runCaps({ action: 'clear', client: 'hermes', all: true, home, storePath: state }).error,
      runCaps({ action: 'list', client: 'hermes', home, storePath: state }).error,
    ], ['INVALID_BOUNDS', 'INVALID_ARGS', 'INVALID_ARGS', 'INVALID_ARGS'])
    assert.deepEqual([existsSync(file), Object.hasOwn(Object.prototype, 'maxConcurrent')], [false, false])
  }))

  test('rejects outside-$HOME, traversal, symlink/junction, and hardlink store paths with CONFIG_UNSAFE', () => withSandbox(({ home, outside, state }) => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    assert.equal(runCaps({ action: 'set', client: 'hermes', maxConcurrent: 1, home, storePath: outside, lang: 'en' }).error, 'CONFIG_UNSAFE')
    assert.equal(runCaps({ action: 'list', home, storePath: home + (process.platform === 'win32' ? '\\..\\outside' : '/../outside') }).error, 'CONFIG_UNSAFE')
    assert.equal(runCaps({ action: 'list', home, env: { HOME: home, USERPROFILE: home, DSH_HOME: outside }, lang: 'zh' }).error, 'CONFIG_UNSAFE')
    const linkStore = join(home, 'linked-state')
    symlinkSync(outside, linkStore, linkType)
    const rSym = runCaps({ action: 'set', client: 'hermes', maxConcurrent: 1, home, storePath: linkStore, lang: 'en' })
    assert.deepEqual([rSym.ok, rSym.error, CJK.test(rSym.text)], [false, 'CONFIG_UNSAFE', false])
    mkdirSync(state, { recursive: true })
    symlinkSync(outside, join(state, 'gateway'), linkType)
    assert.deepEqual([runCaps({ action: 'list', home, storePath: state }).error, runCaps({ action: 'set', client: 'hermes', maxConcurrent: 1, home, storePath: state }).error], ['CONFIG_UNSAFE', 'CONFIG_UNSAFE'])
    const state2 = join(home, 'state2'), gw2 = join(state2, 'gateway'), outFile = join(outside, 'out.json')
    mkdirSync(gw2, { recursive: true }); writeFileSync(outFile, '{"schemaVersion":1,"clients":{}}\n', 'utf8')
    linkSync(outFile, join(gw2, 'client-caps.v1.json'))
    assert.deepEqual([runCaps({ action: 'list', home, storePath: state2 }).error, existsSync(join(outside, 'gateway'))], ['CONFIG_UNSAFE', false])
  }))

  test('malformed existing client-caps.v1.json recovery via clear --all and static audit', () => withSandbox(({ home, state, file }) => {
    mkdirSync(dirname(file), { recursive: true })
    for (const broken of ['{not-valid-json', '{"schemaVersion":0,"clients":{}}']) {
      writeFileSync(file, broken, 'utf8')
      const listEn = runCaps({ action: 'list', home, storePath: state, lang: 'en' })
      const listZh = runCaps({ action: 'list', home, storePath: state, lang: 'zh' })
      assert.deepEqual([listEn.ok, listEn.unreadable, listEn.caps, CJK.test(listEn.text)], [true, true, [], false])
      assert.match(listEn.text, /clear --all/); assert.match(listZh.text, /clear --all/)
      assert.equal(runCaps({ action: 'set', client: 'hermes', maxConcurrent: 1, home, storePath: state }).error, 'STORE_CORRUPT')
      assert.equal(runCaps({ action: 'clear', client: 'hermes', home, storePath: state }).error, 'STORE_CORRUPT')
      assert.equal(readFileSync(file, 'utf8'), broken)
      const rec = runCaps({ action: 'clear', all: true, home, storePath: state, lang: 'en' })
      assert.deepEqual([rec.ok, rec.recovered, rec.changed, CJK.test(rec.text)], [true, true, true, false])
      assert.equal(runCaps({ action: 'list', home, storePath: state, json: true }).unreadable, false)
      assert.equal(runCaps({ action: 'set', client: 'hermes', maxConcurrent: 2, home, storePath: state }).ok, true)
    }
    assert.doesNotMatch(readFileSync(new URL('scripts/cli/caps-cmd.mjs', root), 'utf8'), /node:(?:child_process|http|https|net|tls|dns|sqlite)|endpoint_config/)
  }))
}
