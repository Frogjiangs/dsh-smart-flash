import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { HARNESS_IDS } from '../../../subscription/harness/templates/catalog.mjs'
import { buildDiagBundle } from '../../../scripts/cli/diag-bundle.mjs'
import { assertDiagClean } from '../../../scripts/cli/diag-redact.mjs'
import { oldCodexRows } from '../../../scripts/cli/config-patch.mjs'
import { runScan } from '../../../scripts/cli/scan-cmd.mjs'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'

const ROOT = new URL('../../../', import.meta.url)
const TOKEN = 'T'.repeat(43)
const put = (file, body) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body, 'utf8') }

function makeTemp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeBin(dir, name, platform = process.platform) {
  mkdirSync(dir, { recursive: true })
  const target = join(dir, platform === 'win32' ? name + '.cmd' : name)
  writeFileSync(target, platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8')
  if (platform !== 'win32') chmodSync(target, 0o755)
  return target
}

function extractInitCommand(action) {
  const m = /(?:Update it with |运行 )(init [^\r\n]+?)(?:\.| 即可更新。)$/.exec(action ?? '')
  return m?.[1] ?? null
}

export function registerCliResilience(test) {
  test('P1-2: scan and diag isolate per-harness lstatSync/realpathSync/openSync errors instead of failing whole run', () => {
    const home = makeTemp('sf-p1-2-mock-')
    try {
      put(join(home, '.codex', 'config.toml'), '[model_providers.smart_flash]\n')
      put(join(home, '.gemini', 'settings.json'), '{}')
      put(join(home, '.qwen', 'settings.json'), '{}')
      const probe = `
        import assert from 'node:assert/strict'
        import fs from 'node:fs'
        import { syncBuiltinESMExports } from 'node:module'
        const [cliUrl, homedir] = process.argv.slice(1)
        const { lstatSync, realpathSync, openSync } = fs
        const origNative = realpathSync.native
        const { runCli } = await import(cliUrl)
        const deps = { homedir, env: {}, pathEntries: [] }

        // 1. lstatSync EACCES on .qwen/settings.json
        for (const code of ['EACCES', 'EPERM']) {
          fs.lstatSync = (p, o) => {
            if (String(p).replaceAll('\\\\', '/').endsWith('/.qwen/settings.json')) {
              throw Object.assign(new Error(code), { code })
            }
            return lstatSync(p, o)
          }
          syncBuiltinESMExports()
          try {
            const s = await runCli(['scan', '--json'], deps)
            assert.equal(s.ok, true, 'scan failed on lstatSync ' + code)
            const qwen = s.harnesses.find(h => h.id === 'qwen-code')
            const codex = s.harnesses.find(h => h.id === 'codex-cli')
            const gemini = s.harnesses.find(h => h.id === 'gemini-cli')
            assert.equal(qwen?.status, 'unreadable')
            assert.equal(qwen?.detected, true)
            assert.equal(qwen?.nextCommand, null)
            assert.equal(codex?.status, 'configured')
            assert.equal(gemini?.status, 'detected-unconfigured')
            assert.equal(s.summary.unreadable, 1)

            const dj = await runCli(['diag', '--json'], deps)
            assert.equal(dj.ok, true, 'diag --json failed on ' + code)
            const rep = JSON.parse(dj.text)
            assert.equal(rep.scan.harnesses.find(h => h.id === 'qwen-code')?.status, 'unreadable')
            assert.equal(rep.scan.harnesses.find(h => h.id === 'codex-cli')?.status, 'configured')
            const dZh = await runCli(['diag', '--lang', 'zh'], deps)
            assert.equal(dZh.ok, true)
            assert.match(dZh.text, /qwen-code · 不可读/)
          } finally {
            fs.lstatSync = lstatSync
            syncBuiltinESMExports()
          }
        }

        // 2. realpathSync.native EACCES on .codex directory
        fs.realpathSync.native = (p, o) => {
          if (String(p).replaceAll('\\\\', '/').endsWith('/.codex')) {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
          }
          return origNative(p, o)
        }
        syncBuiltinESMExports()
        try {
          const s = await runCli(['scan', '--json'], deps)
          assert.equal(s.ok, true, 'scan failed on realpathSync.native EACCES')
          assert.equal(s.harnesses.find(h => h.id === 'codex-cli')?.status, 'unreadable')
          assert.equal(s.harnesses.find(h => h.id === 'gemini-cli')?.status, 'detected-unconfigured')
          const d = await runCli(['diag'], deps)
          assert.equal(d.ok, true, 'diag failed on realpathSync.native EACCES')
          assert.match(d.text, /codex-cli · unreadable/)
          assert.match(d.text, /gemini-cli · detected-unconfigured/)
        } finally {
          fs.realpathSync.native = origNative
          syncBuiltinESMExports()
        }

        // 3. openSync EACCES on .codex/config.toml (file exists, open denied)
        fs.openSync = (p, ...rest) => {
          if (String(p).replaceAll('\\\\', '/').endsWith('/.codex/config.toml')) {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
          }
          return openSync(p, ...rest)
        }
        syncBuiltinESMExports()
        try {
          const s = await runCli(['scan', '--json'], deps)
          assert.equal(s.ok, true)
          assert.equal(s.harnesses.find(h => h.id === 'codex-cli')?.status, 'unreadable')
          assert.equal(s.harnesses.find(h => h.id === 'gemini-cli')?.status, 'detected-unconfigured')
        } finally {
          fs.openSync = openSync
          syncBuiltinESMExports()
        }
      `
      const res = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', probe, new URL('scripts/smart-flash-cli.mjs', ROOT).href, home],
        { encoding: 'utf8', windowsHide: true },
      )
      assert.equal(res.status, 0, res.stderr || res.stdout)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('P1-2: real Windows ACL deny on synthetic .codex still lists gemini-cli and lets diag succeed', async () => {
    if (process.platform !== 'win32' || !process.env.SystemRoot) return
    const home = makeTemp('sf-p1-2-acl-')
    const codexDir = join(home, '.codex')
    const icacls = join(process.env.SystemRoot, 'System32', 'icacls.exe')
    put(join(codexDir, 'config.toml'), '[model_providers.smart_flash]\n')
    put(join(home, '.gemini', 'settings.json'), '{}')
    const env = { USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') }
    const deps = { homedir: home, env, pathEntries: [], platform: 'win32' }
    const denied = spawnSync(icacls, [codexDir, '/deny', '*S-1-1-0:(F)'], { encoding: 'utf8', windowsHide: true })
    assert.equal(denied.status, 0, denied.stderr || denied.stdout)
    try {
      const scanJson = await runCli(['scan', '--json'], deps)
      assert.equal(scanJson.ok, true)
      assert.equal(scanJson.harnesses.find(h => h.id === 'codex-cli')?.status, 'unreadable')
      assert.equal(scanJson.harnesses.find(h => h.id === 'gemini-cli')?.status, 'detected-unconfigured')

      const scanZh = await runCli(['scan', '--lang', 'zh'], deps)
      assert.equal(scanZh.ok, true)
      assert.match(scanZh.text, /codex-cli\s+不可读/)
      assert.match(scanZh.text, /gemini-cli\s+已检测/)

      const diagEn = await runCli(['diag'], deps)
      assert.equal(diagEn.ok, true)
      assert.match(diagEn.text, /codex-cli · unreadable/)
      assert.match(diagEn.text, /gemini-cli · detected-unconfigured/)
      assertDiagClean(diagEn.text)
    } finally {
      spawnSync(icacls, [codexDir, '/remove:d', '*S-1-1-0'], { encoding: 'utf8', windowsHide: true })
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('P1-4: outside-$HOME env directories report 0/72 detected when uninstalled while preserving in-home unsafe-link refusal', () => {
    const tmp = makeTemp('sf-p1-4-')
    try {
      const home = join(tmp, 'home'), outside = join(tmp, 'outside'), bin = join(tmp, 'bin')
      mkdirSync(home, { recursive: true })
      mkdirSync(outside, { recursive: true })
      const secret = 'TEST_ONLY_outside_fixture_sentinel'
      put(join(outside, 'config.toml'), `[model_providers.smart_flash]\napi_key = "${secret}"\n[mcp_servers.dsh-bridge]\n`)

      // 1. All 4 Windows environments from audit C1 must report 0/72 detected and 0 unsafeLinks
      // On non-win32 hosts, POSIX /tmp paths lack drive letters so use synthetic Windows paths for win32 emulation.
      const winHome = process.platform === 'win32' ? home : 'C:\\Users\\tester'
      const winOutside = process.platform === 'win32' ? outside : 'D:\\outside'
      const winCases = [
        ['default', {}, 0],
        ['CODEX_HOME', { CODEX_HOME: winOutside }, 1],
        ['APPDATA', { APPDATA: win32.join(winOutside, 'Roaming') }, 12],
        ['APPDATA+LOCALAPPDATA', { APPDATA: win32.join(winOutside, 'Roaming'), LOCALAPPDATA: win32.join(winOutside, 'Local') }, 16],
        ['UNC APPDATA', { APPDATA: '\\\\fileserver\\profiles\\alice\\Roaming' }, 12],
      ]
      for (const [label, env, expectedOutside] of winCases) {
        const res = runScan({ home: winHome, env, pathEntries: [], platform: 'win32', json: true })
        assert.equal(res.ok, true, label)
        assert.equal(res.summary.total, 72, label)
        assert.equal(res.summary.detected, 0, label + ' detected')
        assert.equal(res.summary.unsafeLinks, 0, label + ' unsafeLinks')
        assert.equal(res.summary.bridgeCoexistence, 0, label + ' bridge')
        assert.equal(res.harnesses.length, 0, label + ' harnesses')
        assert.equal(res.summary.outsideHome ?? 0, expectedOutside, label + ' outsideHome')
        assert.equal(JSON.stringify(res).includes(secret), false, label + ' secret leak')
      }

      // --all distinguishes outside-home from not-detected without reading outside/config.toml
      const allCodex = runScan({ home: winHome, env: { CODEX_HOME: winOutside }, pathEntries: [], platform: 'win32', all: true, json: true })
      const codexRow = allCodex.harnesses.find(h => h.id === 'codex-cli')
      assert.deepEqual([codexRow.status, codexRow.detected, codexRow.bridgeDetected, codexRow.nextCommand],
        ['outside-home', false, false, null])
      const enOutText = runScan({ home: winHome, env: { CODEX_HOME: winOutside }, pathEntries: [], platform: 'win32', all: true, lang: 'en' }).text
      const zhOutText = runScan({ home: winHome, env: { CODEX_HOME: winOutside }, pathEntries: [], platform: 'win32', all: true, lang: 'zh' }).text
      assert.match(enOutText, /outside-home/)
      assert.doesNotMatch(enOutText, /[\u2e80-\u9fff]/)
      assert.match(zhOutText, /主目录外/)

      // Real on-disk outside-$HOME check on the host's native platform (covers Linux/macOS disk isolation as well)
      const nativeOut = runScan({ home, env: { CODEX_HOME: outside }, pathEntries: [], platform: process.platform, json: true })
      assert.deepEqual([nativeOut.ok, nativeOut.summary.detected, nativeOut.summary.unsafeLinks, nativeOut.summary.outsideHome],
        [true, 0, 0, 1])
      assert.equal(JSON.stringify(nativeOut).includes(secret), false)

      // Linux XDG outside $HOME also reports 0/72 detected
      const linuxOut = runScan({
        home: '/home/tester',
        env: { XDG_CONFIG_HOME: '/opt/xdg', XDG_DATA_HOME: '/opt/data', HERMES_HOME: '/opt/hermes' },
        pathEntries: [], platform: 'linux', json: true,
      })
      assert.equal(linuxOut.summary.detected, 0)
      assert.equal(linuxOut.summary.unsafeLinks, 0)

      // Binary on PATH + CODEX_HOME outside $HOME => detected via PATH with status outside-home (not unsafe-link)
      makeBin(bin, 'codex')
      const pathAndOut = runScan({ home, env: { CODEX_HOME: outside }, pathEntries: [bin], json: true })
      const codexPath = pathAndOut.harnesses.find(h => h.id === 'codex-cli')
      assert.deepEqual([codexPath.status, codexPath.detected, codexPath.detectedBy, codexPath.nextCommand],
        ['outside-home', true, ['path'], null])
      assert.equal(pathAndOut.summary.unsafeLinks, 0)

      // Real in-home symlink/junction and hardlink MUST still be caught as unsafe-link even when outside env vars are set
      put(join(outside, 'mcp.json'), JSON.stringify({ mcpServers: { 'dsh-bridge': { key: secret } }, smart_flash: true }))
      symlinkSync(outside, join(home, '.cursor'), process.platform === 'win32' ? 'junction' : 'dir')
      const outFile = join(outside, 'outside-opencode.json')
      put(outFile, JSON.stringify({ providers: { smart_flash: { key: secret } } }))
      mkdirSync(join(home, '.config', 'opencode'), { recursive: true })
      linkSync(outFile, join(home, '.config', 'opencode', 'opencode.json'))

      const mixed = runScan({ home, env: { APPDATA: join(outside, 'Roaming'), CODEX_HOME: outside }, pathEntries: [], json: true })
      assert.equal(mixed.summary.detected, 2)
      assert.equal(mixed.summary.unsafeLinks, 2)
      assert.equal(mixed.harnesses.find(h => h.id === 'cursor')?.status, 'unsafe-link')
      assert.equal(mixed.harnesses.find(h => h.id === 'opencode')?.status, 'unsafe-link')
      assert.equal(JSON.stringify(mixed).includes(secret), false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  test('P1-6: configs over 256 KiB (including .claude.json) detect markers cleanly and files over hard cap report incomplete', () => {
    const home = makeTemp('sf-p1-6-')
    try {
      const pad = '# ' + 'x'.repeat(98) + '\n'
      const ours = '\n[model_providers.smart_flash]\nname = "Smart Flash"\nbase_url = "http://127.0.0.1:18432/v1"\n'

      // 1. Marker past 256 KiB (~257 KiB and ~300 KiB) must be detected as configured
      for (const kib of [257, 300]) {
        const n = Math.ceil((kib * 1024) / pad.length)
        put(join(home, '.codex', 'config.toml'), pad.repeat(n) + ours)
        const s = runScan({ home, env: {}, pathEntries: [], json: true })
        assert.equal(s.harnesses.find(h => h.id === 'codex-cli')?.status, 'configured', `codex ${kib} KiB`)
      }

      // 2. Chunk-boundary split (smart_ at end of 64 KiB chunk, flash at start of next) + anti-false-positive (smart_flashy)
      const splitOffset = 64 * 1024 - 6
      put(join(home, '.codex', 'config.toml'), ' '.repeat(splitOffset) + 'smart_flash\n')
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'codex-cli')?.status, 'configured')

      const falseOffset = 64 * 1024 - 11
      put(join(home, '.codex', 'config.toml'), ' '.repeat(falseOffset) + 'smart_flashy\n')
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'codex-cli')?.status, 'detected-unconfigured')

      // 3. 300 KiB file without markers is genuinely detected-unconfigured (not truncated)
      put(join(home, '.codex', 'config.toml'), pad.repeat(Math.ceil((300 * 1024) / pad.length)))
      const clean300 = runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'codex-cli')
      assert.equal(clean300.status, 'detected-unconfigured')
      assert.equal(clean300.truncated, undefined)

      // 4. .claude.json at 100 KiB and 300 KiB detects Bridge MCP
      rmSync(join(home, '.codex'), { recursive: true, force: true })
      const makeClaude = extra => JSON.stringify({
        projects: { synthetic: { history: 'y'.repeat(extra) } },
        mcpServers: { dsh_bridge: { command: 'node', args: ['dsh-bridge.mjs'] } },
      })
      for (const kib of [100, 300]) {
        put(join(home, '.claude.json'), makeClaude(kib * 1024))
        const s = runScan({ home, env: {}, pathEntries: [], json: true })
        const claude = s.harnesses.find(h => h.id === 'claude-code')
        assert.equal(claude?.bridgeDetected, true, `.claude.json ${kib} KiB`)
        assert.equal(s.summary.bridgeCoexistence, 1, `.claude.json ${kib} KiB summary`)
      }

      // 5. Files exceeding the 4 MiB hard cap must NOT silently report detected-unconfigured
      const overCapBytes = 4 * 1024 * 1024 + 64 * 1024
      put(join(home, '.codex', 'config.toml'), ' '.repeat(overCapBytes) + ours)
      put(join(home, '.claude.json'), makeClaude(overCapBytes))
      const big = runScan({ home, env: {}, pathEntries: [], lang: 'zh' })
      const bigCodex = big.harnesses.find(h => h.id === 'codex-cli')
      const bigClaude = big.harnesses.find(h => h.id === 'claude-code')
      assert.equal(bigCodex?.status, 'incomplete')
      assert.equal(bigCodex?.truncated, true)
      assert.equal(bigCodex?.nextCommand, null)
      assert.equal(bigClaude?.status, 'incomplete')
      assert.equal(bigClaude?.truncated, true)
      assert.equal(big.summary.incomplete, 2)
      assert.match(big.text, /未查完/)

      const diagBig = JSON.parse(buildDiagBundle({ version: '0.9.16', platform: 'win32', arch: 'x64', nodeVersion: 'v24.24.0', scanResult: big, format: 'json' }))
      assert.equal(diagBig.scan.harnesses.find(h => h.id === 'codex-cli')?.status, 'incomplete')

      // 6. Structured parsers (aider / nullclaw): 300 KiB parses cleanly; >1 MiB reports incomplete
      const aiderPad = '# ' + 'z'.repeat(98) + '\n'
      const aiderEntry = '- name: "openai/deepseek-v4.1-flash-1214"\n  extra_params:\n    api_base: "http://127.0.0.1:18432/v1"\n'
      put(join(home, '.aider.model.settings.yml'), aiderPad.repeat(3100) + aiderEntry)
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'aider')?.status, 'configured')
      put(join(home, '.aider.model.settings.yml'), aiderPad.repeat(11000) + aiderEntry)
      const bigAider = runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'aider')
      assert.equal(bigAider?.status, 'incomplete')
      assert.equal(bigAider?.truncated, true)

      const nullclawObj = { pad: 'n'.repeat(300 * 1024), models: { providers: { anthropic: { base_url: 'http://127.0.0.1:18432' } } } }
      put(join(home, '.nullclaw', 'config.json'), JSON.stringify(nullclawObj))
      assert.equal(runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'nullclaw')?.status, 'configured')
      put(join(home, '.nullclaw', 'config.json'), JSON.stringify({ ...nullclawObj, pad: 'n'.repeat(1100 * 1024) }))
      const bigNullclaw = runScan({ home, env: {}, pathEntries: [], json: true }).harnesses.find(h => h.id === 'nullclaw')
      assert.equal(bigNullclaw?.status, 'incomplete')
      assert.equal(bigNullclaw?.truncated, true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('P1-5: doctor CONFIG_OLD for codex-cli preserves custom port, model and token-env so following it returns updated', async () => {
    const home = makeTemp('sf-p1-5-')
    try {
      for (const [label, extraFlags, envVars] of [
        ['default options', [], { SMART_FLASH_TOKEN: TOKEN }],
        ['custom port + model', ['--port', '19555', '--model', 'deepseek-v4-pro'], { SMART_FLASH_TOKEN: TOKEN }],
        ['custom port + model + token-env', ['--port', '19666', '--model', 'deepseek-v4-pro', '--token-env', 'MY_CODEX_TOK'], { MY_CODEX_TOK: TOKEN }],
      ]) {
        const subHome = join(home, label.replace(/\W+/g, '-'))
        mkdirSync(subHome, { recursive: true })
        const deps = { homedir: subHome, env: envVars, pathEntries: [] }

        const initRes = await runCli(['init', 'codex-cli', '--write', ...extraFlags, '--json'], deps)
        assert.equal(initRes.ok, true, label)
        assert.equal(initRes.write?.status, 'created', label)

        const file = join(subHome, '.codex', 'config.toml')
        writeFileSync(file, readFileSync(file, 'utf8').trimEnd() + '\n' + oldCodexRows.join('\n') + '\n', 'utf8')

        for (const lang of ['en', 'zh']) {
          const doc = await runCli(['doctor', 'codex-cli', '--offline', ...extraFlags, '--lang', lang, '--json'], deps)
          assert.equal(doc.ok, true, `${label} ${lang}`)
          const check = doc.checks.find(c => c.id === 'codex-cli')
          assert.equal(check?.state, 'pass', `${label} ${lang}`)
          assert.equal(check?.code, 'CONFIG_OLD', `${label} ${lang}`)
          const cmd = extractInitCommand(check?.action)
          assert.ok(cmd, `${label} ${lang} missing init command in: ${check?.action}`)
          if (!extraFlags.length) assert.equal(cmd, 'init codex-cli --write', `${label} ${lang}`)
          for (const flag of extraFlags) assert.ok(cmd.includes(flag), `${label} ${lang} missing ${flag} in: ${cmd}`)
          if (lang === 'en') {
            // Following doctor's exact recommended command must succeed with updated, NOT CONFIG_CONFLICT
            const follow = await runCli([...cmd.split(/\s+/), '--json'], deps)
            assert.equal(follow.ok, true, `${label} follow failed: ${follow.error} ${follow.text}`)
            assert.equal(follow.write?.status, 'updated', label)
            const after = await runCli(['doctor', 'codex-cli', '--offline', ...extraFlags, '--json'], deps)
            assert.equal(after.checks.find(c => c.id === 'codex-cli')?.code, 'OK', label)
            // Restore old rows so zh check also sees CONFIG_OLD
            rmSync(file + '.bak', { force: true })
            writeFileSync(file, readFileSync(file, 'utf8').trimEnd() + '\n' + oldCodexRows.join('\n') + '\n', 'utf8')
          }
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('P1-7: diag allowlists all 72 catalog harnesses while redacting unknown custom names to other', async () => {
    assert.equal(HARNESS_IDS.length, 72)
    for (const id of HARNESS_IDS) {
      const jsonOut = buildDiagBundle({
        version: '0.9.16', platform: 'win32', arch: 'x64', nodeVersion: 'v24.24.0', format: 'json',
        scanResult: { harnesses: [{ id, status: 'configured', detected: true }] },
      })
      assertDiagClean(jsonOut)
      const parsed = JSON.parse(jsonOut)
      assert.equal(parsed.scan.harnesses[0].id, id, `catalog harness redacted to other: ${id}`)

      const mdOut = buildDiagBundle({
        version: '0.9.16', platform: 'win32', arch: 'x64', nodeVersion: 'v24.24.0', format: 'markdown',
        scanResult: { harnesses: [{ id, status: 'configured', detected: true }] },
      })
      assertDiagClean(mdOut)
      assert.ok(mdOut.includes(`- ${id} · configured`), `markdown missing ${id}`)
    }

    // Unknown custom names MUST still map to other
    for (const custom of ['my-private-agent', 'alice-corp-cli', 'secret_project_tool', 'custom-wrapper-99']) {
      const jsonOut = buildDiagBundle({
        version: '0.9.16', platform: 'win32', arch: 'x64', nodeVersion: 'v24.24.0', format: 'json',
        scanResult: { harnesses: [{ id: custom, status: 'configured', detected: true }] },
      })
      assertDiagClean(jsonOut)
      assert.equal(jsonOut.includes(custom), false)
      assert.equal(JSON.parse(jsonOut).scan.harnesses[0].id, 'other')
    }

    // End-to-end diag on synthetic home with hermes, pi, qoder (audit C4b)
    const home = makeTemp('sf-p1-7-')
    try {
      const hermesCfg = process.platform === 'win32'
        ? join(home, 'AppData', 'Local', 'hermes', 'config.yaml')
        : join(home, '.hermes', 'config.yaml')
      put(hermesCfg, 'providers:\n  smart_flash:\n    api_mode: "chat_completions"\n')
      put(join(home, '.pi', 'agent', 'models.json'), '{"providers":{"smart-flash":{}}}')
      put(join(home, '.qoder', 'settings.json'), '{}')
      const deps = { homedir: home, env: {}, pathEntries: [], platform: process.platform }
      const diagJson = await runCli(['diag', '--json'], deps)
      assert.equal(diagJson.ok, true)
      const rep = JSON.parse(diagJson.text)
      const ids = rep.scan.harnesses.map(h => h.id)
      for (const expected of ['hermes', 'pi', 'qoder']) assert.ok(ids.includes(expected), 'missing ' + expected)
      assert.equal(ids.includes('other'), false)
      assert.equal(rep.scan.harnesses.find(h => h.id === 'hermes')?.status, 'configured')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('P2-5 boundary preserved: caps still rejects DSH_HOME outside $HOME with CONFIG_UNSAFE', async () => {
    const tmp = makeTemp('sf-p2-5-guard-')
    try {
      const home = join(tmp, 'home'), outsideDsh = join(tmp, 'dsh-outside')
      mkdirSync(home, { recursive: true })
      mkdirSync(outsideDsh, { recursive: true })
      const res = await runCli(['caps', 'list', '--json'], { homedir: home, env: { DSH_HOME: outsideDsh } })
      assert.equal(res.ok, false)
      assert.equal(res.error, 'CONFIG_UNSAFE')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
}
