import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'
import { getHarness, renderHarnessPlan, listHarnesses, takesOutputLimit } from '../../../subscription/harness/templates/index.mjs'
import { renderWrite30Recipe } from '../../../subscription/harness/templates/write30-recipes.mjs'
import { createClientLimiter } from '../../../subscription/gateway-client-caps.mjs'
import { GLM_KIMI_OVERAGE_NOTICES as notices, KIMI_PROFILES_0619 } from '../../../subscription/profiles/glm-kimi-profiles.mjs'
import { CATALOG_PROFILES_0615 } from '../../../subscription/profiles/catalog-0615.mjs'
import { formatQuotaProbeResult } from '../../../subscription/probe-format-i18n.mjs'
import { formatGatewayErrorHint } from '../../../subscription/harness/error-hints.mjs'
import { createGatewayTelemetry, trackGatewayEngine } from '../../../subscription/gateway-telemetry.mjs'
import { createGateway, createFullGatewayOptions } from '../../../subscription/harness/gateway-server.mjs'

const base = new URL('../../../', import.meta.url)
const at = path => new URL('subscription/' + path, base)
const req = createRequire(new URL('package.json', base))
/** The same esbuild settings as the package build, on the integrated sources. */
async function bundle(path) {
  const { metafile, outputFiles } = await build({
    entryPoints: [fileURLToPath(at(path))], bundle: true, packages: 'external', write: false, metafile: true, outfile: 'out.js',
    platform: 'browser', format: 'cjs', target: 'es2022', jsx: 'automatic', logLevel: 'silent',
  })
  return { code: outputFiles[0].text, imports: Object.values(metafile.outputs).flatMap(o => o.imports.map(i => i.path)) }
}
const FIVE = ['zed', 'openclaw', 'nanobot', 'zeroclaw', 'aider'], FLASH = 'deepseek-v4.1-flash-1214'
export function registerAuditP1Fixes(test) {
  test('P1-1: the card passes port, window and output limit for all five clients on every wire', async () => {
    const mod = { exports: {} }
    new Function('require', 'module', 'exports', (await bundle('client-gateway-picker.tsx')).code)(req, mod, mod.exports)
    for (const id of FIVE) for (const wire of getHarness(id).wires) {
      const model = { id: FLASH, contextWindow: 200000, maxOutputTokens: 8192 }
      const command = mod.exports.writeCommand(getHarness(id), { port: 19001, wire, model })
      assert.match(command ?? '', /--port 19001.* --context-window 200000 --max-output-tokens 8192$/, id + ' ' + wire)
      assert.match(renderHarnessPlan(id, { port: 19001, wire, model: FLASH }).guide.snippet, /127\.0\.0\.1:19001/)
    }
  })
  test('P1-2: every launch hands the token to a child process and leaves the parent shell unchanged', async () => {
    const clients = { aider: 'AIDER_OPENAI_API_KEY', zed: 'SMART_FLASH_API_KEY', zeroclaw: 'ZEROCLAW_providers__models__custom__smart_flash__api_key' }
    const env = { ...process.env, NODE_EXE: process.execPath, SMART_FLASH_TOKEN: 'inert-fixture' }
    for (const key of Object.values(clients)) env[key] = 'outer'
    // Only the client name is replaced, by a Node process that prints the variable it received.
    const script = shell => Object.entries(clients).map(([id, key]) => {
      const [before, after, ...more] = renderWrite30Recipe(id, { shell }).launch.split(new RegExp('(?<![\\w-])' + id + '(?= -| agent|\\n|$)'))
      assert.deepEqual([typeof after, more], ['string', []])
      return before + (shell === 'pwsh' ? '& $env:NODE_EXE' : '"$NODE_EXE"') + ' -p process.env.' + key + ' --' + after + '\n' +
        (shell === 'pwsh' ? 'Write-Output "parent $env:' : 'echo "parent $') + key + '"'
    }).join('\n')
    const core = spawnSync('pwsh', ['-NoProfile', '-Command', '1'], { windowsHide: true }).status === 0
    const text = "$ProgressPreference = 'SilentlyContinue'\n" + (core ? '' : 'function pwsh { & powershell.exe @args }\n') + script('pwsh')
    const encoded = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(text, 'utf16le').toString('base64')]
    for (const [file, args] of [[core ? 'pwsh' : 'powershell.exe', encoded], ['sh', ['-c', script('sh')]]]) {
      const { error, stdout, stderr } = spawnSync(file, args, { env, encoding: 'utf8', windowsHide: true })
      if (error?.code !== 'ENOENT') assert.equal(stdout.trim().split(/\s+/).join(' '), Array(3).fill('inert-fixture parent outer').join(' '), file + stderr)
    }
    const aider = renderWrite30Recipe('aider', { shell: 'pwsh', port: 19001 }).launch
    assert.match(aider, /pwsh -NoProfile -Command @'\n[^"]*\$env:AIDER_OPENAI_API_BASE = 'http:\/\/127\.0\.0\.1:19001\/v1'[^"]*\n'@$/)
  })
  test('P1-4: only clients with a cap are limited, and a full table never lets a capped client through', async () => {
    let t = 0; const caps = createClientLimiter({ now: () => t }), one = { maxConcurrent: 1 }
    const denied = (reason, retryAfterSec) => ({ ok: false, status: 429, code: 'RATE_LIMITED', reason, retryAfterSec })
    for (const id of ['claude-code', 'codex-cli', '00000000-0000-4000-8000-000000000001']) for (let i = 0; i < 100; i++) assert.equal(caps.acquire(id).ok, true, id + ' ' + i)
    assert.deepEqual(caps.snapshot(), {})
    const first = caps.acquire('hermes', one)
    assert.deepEqual(caps.acquire('hermes'), denied('concurrency', 1))
    assert.deepEqual(caps.snapshot().hermes, { active: 1, limit: 1, windowUsed: 1, windowLimit: null }); first.release()
    assert.equal(caps.setClientCap('hermes', { maxPerWindow: 1 }), true); t = 2_500
    assert.deepEqual(caps.acquire('hermes'), denied('burst', 8))
    caps.clearClient('hermes')
    for (let i = 0; i < 3; i++) assert.equal(caps.acquire('hermes').ok, true)
    for (let i = 0; i < 200; i++) caps.acquire('idle-' + i, one).release()
    assert.deepEqual([Object.keys(caps.snapshot()).length, caps.snapshot()['idle-135'], caps.snapshot()['idle-136'].active], [64, undefined, 0])
    const held = Array.from({ length: 64 }, (_, i) => caps.acquire('busy-' + i, one))
    assert.deepEqual([held.every(p => p.ok), caps.setClientCap('late', one), caps.acquire('claude-code').ok], [true, false, true])
    assert.deepEqual(caps.acquire('late', one), denied('concurrency', 1))
    const everyone = createClientLimiter({ defaultMaxConcurrent: 2 })
    assert.deepEqual([1, 2, 3].map(() => everyone.acquire('claude-code').ok), [true, true, false])
    assert.throws(() => caps.acquire('x'.repeat(43)), TypeError)
  })
  test('P1-5: the Kimi notice rules out manual routing too, and GLM stays out of the catalog', async () => {
    for (const { en, zh } of Object.values(notices)) {
      assert.match(en, /so neither automatic nor manual routing will use it\./)
      assert.match(zh, /无法在线确认，因此自动和手动选路都不会使用它。/)
      assert.doesNotMatch(en + zh, /routing is paused|暂停自动分流/)
    }
    assert.deepEqual(KIMI_PROFILES_0619.map(p => [p.id, p.billingBoundary]), [['kimi-code-plan-cn', 'requires-proof'], ['kimi-code-plan-global', 'requires-proof']])
    assert.deepEqual(CATALOG_PROFILES_0615.filter(p => /glm|kimi/.test(p.id)), [...KIMI_PROFILES_0619])
    const overageWarning = 'kimi-extra-usage-auto-deducted'
    for (const lang of ['en', 'zh']) assert.equal(formatQuotaProbeResult({ ok: true, overageWarning }, lang).warning, notices[overageWarning][lang])
  })
  test('P1-7: the output limit hint agrees with takesOutputLimit for every client', async () => {
    for (const { id, wires } of listHarnesses()) {
      const { command } = formatGatewayErrorHint('INVALID_MAX_TOKENS', { cap: 8192, client: id })
      const launchOnly = ['copilot-cli', 'claude-code', 'openclaude'].includes(id)
      assert.equal(command.includes('--max-output-tokens 8192' + (launchOnly ? '' : ' --write')), wires.some(w => takesOutputLimit(id, w)) || FIVE.includes(id), id)
    }
  })
  test('P1-8: no request that began before a revoke can bring its client back', async () => {
    const t = createGatewayTelemetry({ maxClients: 2 }), rows = () => t.snapshot().clients.map(c => [c.clientId, c.activeCount, c.okCount, c.errCount])
    for (let i = 0; i < 2; i++) t.begin('gone', 'chat')
    assert.equal(t.removeClient('gone'), true)
    for (const ok of [false, true, false]) assert.equal(t.end('gone', { ok, status: 503, errorCode: 'upstream_error' }), false)
    assert.deepEqual([rows(), t.snapshot().recentErrors, t.snapshot().totalActive], [[], [], 0])
    const old = t.track('gone', 'chat'); t.removeClient('gone')
    const next = t.track('gone', 'messages')
    assert.deepEqual([old({ ok: false }), rows()], [false, [['gone', 1, 0, 0]]])
    assert.deepEqual([next({ ok: true }), next({ ok: true }), rows()], [true, false, [['gone', 0, 1, 0]]])
    const evicted = t.track('a', 'chat')
    for (const id of ['b', 'c']) t.track(id, 'chat')
    t.removeClient('a')
    assert.deepEqual([evicted({ ok: false }), rows().map(r => r[0]).sort()], [false, ['b', 'c']])
    const open = t.track('c', 'chat'); t.reset()
    assert.deepEqual([open({ ok: false }), t.end('b', { ok: false }), rows()], [false, false, []])
    assert.deepEqual([t.end('pre-engine', { ok: false, status: 400, errorCode: 'INVALID_MAX_TOKENS' }), rows()], [true, [['pre-engine', 0, 0, 1]]])
  })
  test('P1-8: a real gateway counts each run with its HTTP status, and a revoke in flight leaves nothing behind', async () => {
    const t = createGatewayTelemetry(), started = Promise.withResolvers(), failures = [Error('UPSTREAM_ERROR'), Object.assign(Error('BUSY'), { status: 429 })]
    const engine = { async *run(turn, signal) {
      if (failures.length) throw failures.shift()
      started.resolve()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('UNAVAILABLE')), { once: true }))
    } }
    const gateway = await createGateway(trackGatewayEngine(engine, t), createFullGatewayOptions(createFullGatewayOptions().codecs, { listModels: () => ['flash'] }))
    try {
      const headers = { authorization: 'Bearer ' + gateway.issueToken('hermes') }, body = JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] })
      const post = () => fetch(gateway.baseUrl + '/v1/chat/completions', { method: 'POST', headers, body }).then(r => r.status, () => 'closed')
      assert.deepEqual([await post(), await post()], [502, 429])
      assert.deepEqual(t.snapshot().recentErrors.map(e => [e.status, e.errorCode]), [[429, 'RATE_LIMITED'], [502, 'UPSTREAM_UNAVAILABLE']])
      const waiting = post(); await started.promise
      assert.equal(t.snapshot().totalActive, 1)
      gateway.revokeToken('hermes'); t.removeClient('hermes')
      await waiting; await new Promise(setImmediate)
      assert.deepEqual([t.snapshot().clients, t.snapshot().recentErrors], [[], []])
    } finally { await gateway.close() }
    // A finished run counts once. A run that its client left does not count as an error, and one revoked before it starts adds no row.
    const turn = { session: { scope: 'pi' }, wire: 'chat' }, stop = new AbortController()
    const { run } = trackGatewayEngine({ async *run() { yield { kind: 'delta' }; yield { kind: 'finish' } } }, t)
    for await (const event of run(turn, stop.signal)) if (event.kind === 'finish') break
    for await (const _ of run(turn, stop.signal)) { stop.abort(); break }
    assert.deepEqual(t.snapshot().clients.map(c => [c.clientId, c.activeCount, c.okCount, c.errCount]), [['pi', 0, 1, 0]])
    t.removeClient('pi')
    for await (const _ of run(turn, stop.signal)) break
    assert.deepEqual(t.snapshot().clients, [])
  })
  test('P1-8: strict TypeScript accepts the telemetry modules and the engine wiring without annotations', () => {
    const file = path => fileURLToPath(new URL('subscription/' + path, base)).replaceAll('\\', '/'), probe = file('probe.ts')
    const text = `import type { GatewayEngine } from './harness/gateway-server.mjs'
      import { createGatewayTelemetry, trackGatewayEngine } from './gateway-telemetry.mjs'
      declare const inner: GatewayEngine
      export const checked: GatewayEngine = trackGatewayEngine(inner, createGatewayTelemetry())`
    const options = { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true,
      allowImportingTsExtensions: true, jsx: ts.JsxEmit.ReactJSX, types: ['node', 'react'], lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'] }
    const host = ts.createCompilerHost(options), { readFile, fileExists } = host
    host.fileExists = f => f === probe || fileExists(f)
    host.readFile = f => f === probe ? text : readFile(f)
    const names = ['probe.ts', 'gateway-telemetry.d.ts', 'client-gateway-telemetry.tsx', 'gateway-client-caps.d.ts', 'harness/error-hints.d.ts', 'profiles/glm-kimi-profiles.d.ts'].map(file)
    const program = ts.createProgram(names, options, host)
    const found = names.map(f => program.getSourceFile(f)).flatMap(f => [...program.getSyntacticDiagnostics(f), ...program.getSemanticDiagnostics(f)])
    assert.deepEqual(found.map(d => 'TS' + d.code + ' ' + ts.flattenDiagnosticMessageText(d.messageText, ' ')), [])
  })
  test('browser files carry no Node import, and the panel stacks commands and pairs its buttons', async () => {
    for (const path of ['gateway-client-caps.mjs', 'gateway-telemetry.mjs', 'client-gateway-telemetry.tsx', 'harness/error-hints.mjs', 'profiles/glm-kimi-profiles.mjs', 'client-gateway-picker.tsx']) {
      const { imports, code } = await bundle(path)
      assert.deepEqual(imports.filter(id => !['react', 'react/jsx-runtime'].includes(id)), [], path)
      assert.doesNotMatch(code, /["']node:/)
    }
    const panel = readFileSync(at('client-gateway-telemetry.tsx'), 'utf8')
    assert.match(panel, /const COMMAND=\{\.\.\.WRAP,flexBasis:'100%'\}[\s\S]*gateway-telemetry-cmd" style=\{COMMAND\}/)
    assert.match(panel, /gateway-telemetry-confirm" role="group">[\s\S]*?<div className="sfl-gateway-row">\s*<button[^\n]*confirm-yes[\s\S]*?confirm-no[^\n]*\n\s*<\/div>\n\s*<\/div>\}/)
  })
}
