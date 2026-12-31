import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const packRoot = resolve(import.meta.dirname, '../../..')
const scriptPath = join(packRoot, 'scripts/ci-hygiene.mjs')
const verifyRoot = join(packRoot, '_verify')

function runCli(repoDir) {
  const r = spawnSync(process.execPath, [scriptPath, '--repo', repoDir, '--json'], { encoding: 'utf8', windowsHide: true })
  return { status: r.status, data: JSON.parse(r.stdout), stderr: r.stderr }
}

function withFixture(files, fn) {
  mkdirSync(verifyRoot, { recursive: true })
  const dir = mkdtempSync(join(verifyRoot, 'hygiene-'))
  try {
    const defaults = {
      'package.json': JSON.stringify({ name: '@personal/fixture', version: '0.6.19', type: 'module' }, null, 2) + '\n',
      'src/release.ts': "export const RELEASE = { version: '0.6.19' }\n",
      'src/index.ts': "export { RELEASE } from './release.ts'\n",
      'src/client.ts': "import type { Stats } from 'node:fs'\nexport type S = Stats\n",
      'README.md': '# Fixture\n',
    }
    for (const [rel, body] of Object.entries({ ...defaults, ...files })) {
      if (body === null) continue
      const full = join(dir, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, body)
    }
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    if (existsSync(verifyRoot) && readdirSync(verifyRoot).length === 0) rmdirSync(verifyRoot)
  }
}

function validateYaml(filePath) {
  const buf = readFileSync(filePath)
  assert.ok(!(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `BOM in ${filePath}`)
  const text = buf.toString('utf8')
  assert.ok(!text.includes('\r\n'), `CRLF in ${filePath}`)
  const topKeys = new Set()
  let blockIndent = null
  for (const [idx, line] of text.split('\n').entries()) {
    if (!line.trim()) continue
    const indent = line.match(/^ */)[0].length
    assert.ok(!/^\s*\t/.test(line), `Tab indent at ${filePath}:${idx + 1}`)
    if (blockIndent !== null) { if (indent > blockIndent) continue; blockIndent = null }
    const trimmed = line.trim()
    if (trimmed.startsWith('#')) continue
    let sq = false, dq = false, sqB = 0, cuB = 0
    for (let j = 0; j < trimmed.length; j++) {
      const ch = trimmed[j], prev = trimmed[j - 1]
      if (ch === "'" && !dq) sq = !sq
      else if (ch === '"' && !sq && prev !== '\\') dq = !dq
      else if (!sq && !dq) {
        if (ch === '#' && (j === 0 || /\s/.test(prev))) break
        if (ch === '[') sqB++; else if (ch === ']') sqB--; else if (ch === '{') cuB++; else if (ch === '}') cuB--
      }
    }
    assert.ok(!sq && !dq && sqB === 0 && cuB === 0, `Unbalanced delimiters at ${filePath}:${idx + 1}`)
    const isSeq = /^-(?:$|\s)/.test(trimmed), keyMatch = trimmed.match(/^(?:-\s+)?([A-Za-z0-9_.-]+):(?:\s*(.*))?$/)
    assert.ok(isSeq || keyMatch, `Invalid YAML line at ${filePath}:${idx + 1}: ${trimmed}`)
    if (indent === 0 && keyMatch && !isSeq) {
      assert.ok(!topKeys.has(keyMatch[1]), `Duplicate top key ${keyMatch[1]} in ${filePath}`)
      topKeys.add(keyMatch[1])
    }
    if (/[|>][-+]?$/.test(trimmed.replace(/\s+#.*$/, ''))) blockIndent = indent
  }
  return { text, topKeys }
}

export function registerCiHygiene(test) {
  test('passes against the current repository', () => {
    const { status, data } = runCli(packRoot)
    assert.equal(status, 0, JSON.stringify(data.errors))
    assert.equal(data.ok, true)
    assert.equal(Object.keys(data.checks).length, 9)
    assert.ok(data.checks['line-cap'].maxLines <= 600)
    assert.equal(data.checks['host-boundary'].ok, true)
  })

  test('passes clean fixture including erased type-only node:* imports, synthetic test path, and self-pack files', () => {
    withFixture({ 'tests/ok.test.mjs': `export const p = "${'C:' + '\\\\Users\\\\' + 'alice\\\\proj'}"\n` }, dir => {
      for (const rel of ['.github', 'scripts/ci-hygiene.mjs', 'SECURITY.md', 'CONTRIBUTING.md', 'tests/r6/0619/ci-hygiene.cases.mjs']) {
        cpSync(join(packRoot, rel), join(dir, rel), { recursive: true })
      }
      const { status, data } = runCli(dir)
      assert.equal(status, 0, JSON.stringify(data.errors))
      assert.equal(data.ok, true)
    })
  })

  test('allows synthetic L-3 redaction test fixtures inside tests/ without weakening real leak rules', () => {
    const synthTest = [
      "export const homes = ['/home/tester', '/Users/other', '/Users/casey', '/home/alice_secret/.dsh']",
      `export const win = "${'C:' + '\\\\Users\\\\' + 'AliceSmith\\\\AppData'}"`,
      `export const keys = ["${'sk-' + 'outside-FORBIDDEN-LEAK-7777'}", "${'sk-' + 'fake-redaction-fixture-123456'}"]`,
      '',
    ].join('\n')
    withFixture({ 'tests/r6/0619/redaction-synth.cases.mjs': synthTest }, dir => {
      const { status, data } = runCli(dir)
      assert.equal(status, 0, JSON.stringify(data.errors))
      assert.equal(data.ok, true)
      assert.equal(data.checks.secrets.ok, true)
    })
  })

  test('allows allowlisted INV-12D value and type-only host imports under host-boundary', () => {
    withFixture({
      'src/remote.ts': "import { SessionId } from '@deepseek-ai/dsh-session/types'\nexport const s = SessionId\n",
      'subscription/contracts.ts': "import type { TokenUsage } from '@deepseek-ai/dsh-llm'\nexport type U = TokenUsage\n",
    }, dir => {
      const { status, data } = runCli(dir)
      assert.equal(status, 0, JSON.stringify(data.errors))
      assert.equal(data.ok, true)
      assert.equal(data.checks['host-boundary'].ok, true)
    })
  })

  const LOG = '# Log\n\n## [0.6.19] - 2026-12-28\n\n### 中文\n\n**一句话。**\n\n- 新增：甲\n\n### English\n\n**One line.**\n\n- Added: A\n\n'
  test('accepts a changelog in the fixed bilingual format', () => withFixture({ 'CHANGELOG.md': LOG.replace('## [', '## [Unreleased]\n\n### 中文\n\n**下一版。**\n\n### English\n\n**Next.**\n\n## [') }, dir => {
    const { status, data } = runCli(dir)
    assert.equal(status, 0, JSON.stringify(data.errors))
  }))

  for (const n of [499, 500, 501, 600]) {
    test('module of ' + n + ' lines passes with the expected size advice', () => withFixture({
      'src/big.ts': '// single comment\n'.repeat(n),
    }, dir => {
      const {status, data} = runCli(dir)
      assert.equal(status, 0, JSON.stringify(data.errors))
      const check = data.checks['line-cap']
      assert.deepEqual([check.warnAt, check.limit], [500, 600])
      assert.deepEqual(check.warnings, n < 500 ? [] : [{file: 'src/big.ts', lines: n}])
    }))
  }

  const badCases = [
    ['over-600-line file', { 'src/big.ts': 'export const a = 1\n'.repeat(601) }, 'line-cap'],
    ['over-600-line queue', { 'subscription/lines-queue.ts': 'export const a = 1\n'.repeat(601) }, 'line-cap'],
    ['planted host value leak in pure core', { 'subscription/pure-core.ts': "import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'\nexport const x = APP_IDENTITY\n" }, 'host-boundary'],
    ['planted host dynamic import leak in pure core', { 'subscription/pure-dyn.ts': "export const load = () => import('@deepseek-ai/cordis')\n" }, 'host-boundary'],
    ['planted host value upgrade in type-only allowlisted file', { 'subscription/contracts.ts': "import { LlmError } from '@deepseek-ai/dsh-llm'\nexport const e = LlmError\n" }, 'host-boundary'],
    ['planted host type leak in pure core', { 'subscription/pure-type.ts': "import type { Context } from '@deepseek-ai/cordis'\nexport type C = Context\n" }, 'host-boundary'],
    ['planted host named type leak in pure core', { 'subscription/pure-named-type.ts': "import { type LlmFailure } from '@deepseek-ai/dsh-llm'\nexport type F = LlmFailure\n" }, 'host-boundary'],
    ['planted cordis declare module leak in pure core', { 'subscription/pure-decl.ts': "declare module '@cordisjs/core' { interface Context {} }\nexport const ok = true\n" }, 'host-boundary'],
    ['CRLF license', { LICENSE: 'MIT\r\n' }, 'encoding'],
    ['CRLF in test CSS', { 'tests/theme.css': 'a {}\r\n' }, 'encoding'],
    ['MiMo key in YAML', { 'config.yml': 'key: tp-' + 'Qk7zX'.repeat(6) }, 'secrets'],
    ['CRLF line endings', { 'src/win.ts': 'export const x = 1\r\n' }, 'encoding'],
    ['UTF-8 BOM', { 'README.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# BOM\n')]) }, 'encoding'],
    ['static ESM circular dependency', { 'src/a.ts': "import { b } from './b.ts'\nexport const a = b\n", 'src/b.ts': "import { a } from './a.ts'\nexport const b = a\n" }, 'circular-deps'],
    ['browser transitive node:fs import', { 'src/client.ts': "import { load } from './helper.ts'\nexport { load }\n", 'src/helper.ts': "import fs from 'node:fs'\nexport const load = () => fs\n" }, 'browser-node-imports'],
    ['leaked sk- API key', { 'src/leak.ts': `export const k = "${'sk-' + 'LiveKeyAbCdEf0123456789XyZ'}"\n` }, 'secrets'],
    ['leaked Bearer token', { 'docs/guide.md': `Auth: ${'Bearer ' + 'AbCdEfGhIjKlMnOpQrStUvWxYz0123'}\n` }, 'secrets'],
    ['leaked personal Windows path', { 'scripts/helper.mjs': `export const h = "${'C:' + '\\\\Users\\\\' + 'jdoe\\\\work'}"\n` }, 'secrets'],
    ['leaked personal path in tests', { 'tests/bad.test.mjs': `export const h = "${'C:' + '\\\\Users\\\\' + 'jdoe\\\\work'}"\n` }, 'secrets'],
    ['leaked numeric Windows path in scripts', { 'scripts/num-win.mjs': `export const h = "${'C:' + '\\\\Users\\\\' + '90210\\\\work'}"\n` }, 'secrets'],
    ['leaked numeric Windows path in tests', { 'tests/num-win.test.mjs': `export const h = "${'C:' + '\\\\Users\\\\' + '90210\\\\work'}"\n` }, 'secrets'],
    ['leaked real sk- API key in tests', { 'tests/real-key.test.mjs': `export const k = "${'sk-' + 'ProjLiveK9mQ2xR7vN4wP8tB5zL'}"\n` }, 'secrets'],
    ['synthetic path leaked outside tests', { 'scripts/synth-leak.mjs': "export const h = '/home/tester/.config'\n" }, 'secrets'],
    ['private key header in tests', { 'tests/priv.test.mjs': `export const pem = "${'-----BEGIN ' + 'PRIVATE KEY-----'}"\n` }, 'secrets'],
    ['RELEASE.version mismatch', { 'src/release.ts': "export const RELEASE = { version: '0.6.18' }\n" }, 'version-consistency'],
    ['versioned changelog in the root', { 'CHANGELOG-0619.md': '# 0.6.19\n' }, 'changelog'],
    ['versioned release notes in the root', { 'RELEASE_NOTES-0800.md': '# 0.8.0\n' }, 'changelog'],
    ['changelog heading in another shape', { 'CHANGELOG.md': LOG.replace('## [0.6.19] - 2026-12-28', '## 0.6.19 (Dec 28)') }, 'changelog'],
    ['changelog version without English', { 'CHANGELOG.md': LOG.replace(/### English[^]*$/, '') }, 'changelog'],
    ['changelog section without its one-line summary', { 'CHANGELOG.md': LOG.replace('**One line.**', 'One line.') }, 'changelog'],
    ['changelog with an older version on top', { 'CHANGELOG.md': LOG + LOG.slice(LOG.indexOf('## ')).replace('0.6.19', '0.7.0') }, 'changelog'],
    ['packed changelog that does not exist', { 'package.json': JSON.stringify({ name: '@personal/fixture', version: '0.6.19', files: ['CHANGELOG.md'] }) + '\n' }, 'changelog'],
    ['unexpected runtime dependency', { 'package.json': JSON.stringify({ name: '@personal/fixture', version: '0.6.19', dependencies: { leftpad: '1.0.0' } }) + '\n' }, 'runtime-deps'],
  ]
  for (const [label, files, expectedCheck] of badCases) {
    test('rejects ' + label, () => withFixture(files, dir => {
      const { status, data } = runCli(dir)
      assert.equal(status, 1)
      assert.equal(data.ok, false)
      assert.equal(data.checks[expectedCheck].ok, false)
      assert.ok(data.errors.some(e => e.check === expectedCheck), JSON.stringify(data.errors))
    }))
  }

  test('validates all .github YAML workflows and issue templates cleanly', () => {
    const ci = validateYaml(join(packRoot, '.github/workflows/ci.yml'))
    for (const k of ['name', 'on', 'permissions', 'jobs']) assert.ok(ci.topKeys.has(k), `ci.yml missing ${k}`)
    for (const token of ['ubuntu-latest', 'macos-latest', 'windows-latest', 'ci-hygiene.mjs', 'node scripts/l1-micro-probes.mjs --repo .', 'tar-mode-fix.mjs', 'verify-release-tgz.mjs --verify']) {
      assert.ok(ci.text.includes(token), `ci.yml missing ${token}`)
    }
    const bug = validateYaml(join(packRoot, '.github/ISSUE_TEMPLATE/bug_report.yml'))
    for (const k of ['name', 'description', 'body']) assert.ok(bug.topKeys.has(k))
    assert.match(bug.text, /smart-flash diag`/)
    const req = validateYaml(join(packRoot, '.github/ISSUE_TEMPLATE/provider_request.yml'))
    for (const k of ['name', 'description', 'body']) assert.ok(req.topKeys.has(k))
    assert.match(req.text, /can charge extra/)
    for (const { text } of [bug, req]) assert.doesNotMatch(text, /INV-\d|requires-proof/)
  })
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) registerCiHygiene((await import('node:test')).test)
