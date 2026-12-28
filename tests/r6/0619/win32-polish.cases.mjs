import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { listHarnesses, renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { assertDiagClean, redactDiagText } from '../../../scripts/cli/diag-redact.mjs'
import { runCompletion } from '../../../scripts/cli/completion-cmd.mjs'

const MODEL = 'deepseek-v4.1-flash-1214'
const ps51 = (code, opts = {}) => spawnSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-EncodedCommand',
  Buffer.from("$ProgressPreference='SilentlyContinue'\n" + code, 'utf16le').toString('base64'),
], { encoding: 'utf8', windowsHide: true, timeout: 25000, ...opts })

export function registerWin32Polish(test) {
  test('W-1: all pwsh launchers include stock PS 5.1 fallback guard without double quotes', () => {
    const rows = listHarnesses().filter(row => row.shells.includes('pwsh'))
    assert.ok(rows.length >= 10)
    for (const row of rows) for (const wire of row.wires) {
      const { guide } = renderHarnessPlan(row.id, { port: 18432, model: MODEL, wire, shell: 'pwsh' })
      const text = guide.launch ?? guide.snippet
      assert.doesNotMatch(text, /"/)
      assert.match(text, /^\$pwsh = if \(\$PSVersionTable\.PSVersion\.Major -lt 6\) \{ \$PSHOME \+ '\\powershell\.exe' \} else \{ 'pwsh' \}\n& \$pwsh -NoProfile -Command @'\n/m)
      assert.doesNotMatch(text, /Get-Command/)
      assert.ok(text.endsWith("exit $LASTEXITCODE\n'@"), row.id)
    }
  })

  test('W-1: verbatim --shell pwsh launchers execute on stock PS 5.1 without pwsh shim', { skip: process.platform !== 'win32' }, () => {
    const env = { ...process.env, NODE_EXE: process.execPath, SMART_FLASH_TOKEN: 'EPH_WIN32_1',
      AIDER_OPENAI_API_KEY: 'OUT_AI', SMART_FLASH_API_KEY: 'OUT_ZED', ZEROCLAW_providers__models__custom__smart_flash__api_key: 'OUT_ZC' }
    const cases = [['zed', 'SMART_FLASH_API_KEY', 'zed'], ['aider', 'AIDER_OPENAI_API_KEY', 'aider'],
      ['zeroclaw', 'ZEROCLAW_providers__models__custom__smart_flash__api_key', 'zeroclaw']]
    const lines = ['Set-StrictMode -Version Latest', "$ErrorActionPreference='Stop'"]
    for (const [id, key, bin] of cases) {
      const raw = renderHarnessPlan(id, { port: 18432, model: MODEL, shell: 'pwsh' }).guide.launch
      lines.push(raw.replace(new RegExp('(?<=\\n)' + bin + '(?= |\\n)'), `& $env:NODE_EXE -p '''C:${id}:''+process.env.${key}' --`),
        `Write-Output ('P:${id}:' + $env:${key})`)
    }
    const r = ps51(lines.join('\n'), { env })
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
      'C:zed:EPH_WIN32_1', 'P:zed:OUT_ZED', 'C:aider:EPH_WIN32_1', 'P:aider:OUT_AI', 'C:zeroclaw:EPH_WIN32_1', 'P:zeroclaw:OUT_ZC',
    ])
    const codex = renderHarnessPlan('codex-cli', { port: 18432, model: 'flash:1214', shell: 'pwsh' }).guide.launch
      .replace('\ncodex ', "\n& $env:NODE_EXE -p 'JSON.stringify(process.argv.slice(1))' -- codex ")
    const cr = ps51(codex, { env })
    assert.equal(cr.status, 0, cr.stderr)
    assert.deepEqual(JSON.parse(cr.stdout.trim()).slice(0, 7),
      ['codex', '-c', "model_provider='smart_flash'", '-m', 'flash:1214', '-c', "web_search='disabled'"])
    const missing = renderHarnessPlan('zed', { port: 18432, model: MODEL, shell: 'pwsh' }).guide.launch.replace('\nzed\n', "\nWrite-Output 'NO'\n")
    const mr = ps51(missing, { env: { ...env, SMART_FLASH_TOKEN: '' } })
    assert.ok(mr.status !== 0 && !mr.stdout.includes('NO'))
  })

  test('W-2: grok-build clears XAI_API_BASE alongside xAI keys in sh and pwsh', () => {
    for (const shell of ['sh', 'pwsh']) {
      const { launch } = renderHarnessPlan('grok-build', { port: 18432, model: MODEL, shell, tokenEnvVar: 'LOCAL_GW' }).guide
      const lines = launch.split('\n').map(s => s.trim()), start = lines.indexOf('grok')
      for (const key of ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY', 'XAI_API_BASE']) {
        const idx = lines.indexOf(shell === 'sh' ? 'unset ' + key : '$env:' + key + ' = $null')
        assert.ok(idx >= 0 && idx < start, `${shell} missing clear for ${key}`)
        for (const lang of ['en', 'zh'])
          assert.throws(() => renderHarnessPlan('grok-build', { port: 18432, model: MODEL, shell, lang, tokenEnvVar: key }), TypeError)
      }
    }
  })

  test('W-2: grok-build clears XAI_API_BASE in real PS 5.1 child while preserving parent', { skip: process.platform !== 'win32' }, () => {
    const raw = renderHarnessPlan('grok-build', { port: 18432, model: MODEL, shell: 'pwsh' }).guide.launch
    const code = raw.replace(/\n *grok(?=\n)/, "\n& $env:NODE_EXE -e 'console.log(JSON.stringify([process.env.XAI_API_KEY??null,process.env.GROK_CODE_XAI_API_KEY??null,process.env.XAI_API_BASE??null]))' -- ") +
      "\nWrite-Output ('P:' + $env:XAI_API_BASE)"
    const r = ps51(code, { env: { ...process.env, NODE_EXE: process.execPath, SMART_FLASH_TOKEN: 'EPH_1',
      XAI_API_KEY: 'OUT_KEY', GROK_CODE_XAI_API_KEY: 'OUT_GROK', XAI_API_BASE: 'https://api.x.ai/v1' } })
    assert.equal(r.status, 0, r.stderr)
    const [child, parent] = r.stdout.trim().split(/\r?\n/)
    assert.deepEqual(JSON.parse(child), [null, null, null])
    assert.equal(parent, 'P:https://api.x.ai/v1')
  })

  test('W-3: Windows UNC paths are masked to <UNC_PATH> and rejected by assertDiagClean', () => {
    const uncUser = '\\\\fileserver\\Users\\AliceSmith\\AppData\\Roaming\\a.json', uncShare = '\\\\CORP-FS01\\DeptShare\\config.json'
    for (const raw of [uncUser, uncShare, '\\\\10.20.30.40\\dept\\secret.json', JSON.stringify(uncShare), JSON.stringify(uncUser)]) {
      assert.throws(() => assertDiagClean(raw), { message: 'DIAG_REDACTION_FAILED' })
      const masked = redactDiagText(raw)
      assert.equal(redactDiagText(masked), masked)
      assert.doesNotMatch(masked, /fileserver|CORP-FS01|AliceSmith|DeptShare|10\.20\.30\.40/i)
      assert.ok(masked.includes('<UNC_PATH>'), raw)
    }
    assert.equal(redactDiagText(uncUser), '<UNC_PATH>')
    assert.equal(redactDiagText(uncShare), '<UNC_PATH>')
    assert.equal(JSON.parse(redactDiagText(JSON.stringify(uncShare))), '<UNC_PATH>')
    assert.equal(JSON.parse(redactDiagText(JSON.stringify('C:\\Users\\alice\\.dsh\\config'))), String.raw`~\.dsh\config`)
    assert.equal(redactDiagText('http://127.0.0.1:18432/v1'), 'http://127.0.0.1:18432/v1')
  })

  test('completion sync (L-2): 10 subcommands incl. paths/caps/diag, caps flags & zero injection', () => {
    for (const shell of ['bash', 'zsh', 'pwsh', 'fish']) {
      const { ok, text } = runCompletion(shell)
      assert.equal(ok, true); assert.doesNotMatch(text, /[^\x20-\x7e\n]/); assert.equal(text.includes('diag-bundle'), false)
      for (const token of ['init doctor status scan remove probe paths completion diag caps', 'list set clear', 'max-concurrent', 'max-per-window', 'all'])
        assert.ok(text.includes(token), `${shell} missing ${token}`)
      const clean = runCompletion(shell, 'en', [{ id: 'demo', aliases: [] }], [{ id: 'p1', aliases: [], providerIds: [] }]).text
      const dirty = runCompletion(shell, 'en', [{ id: 'demo', aliases: ['x;id', 'a$(b)'] }], [{ id: 'p1', aliases: ["'bad"], providerIds: [] }]).text
      assert.equal(dirty, clean)
    }
  })

  test('completion sync (L-2): PS 5.1 and bash live-complete paths, caps actions, clients and flags', { skip: process.platform !== 'win32' }, () => {
    const probes = [
      ['smart-flash p', ['paths', 'probe']], ['smart-flash paths --j', ['--json']],
      ['smart-flash caps ', ['clear', 'list', 'set']], ['smart-flash caps --m', ['--max-concurrent', '--max-per-window']],
      ['smart-flash caps --a', ['--all']], ['smart-flash caps set --max-concurrent 2 codex-', ['codex-cli']],
      ['smart-flash caps clear junie-', ['junie-cli']], ['smart-flash caps list zerocl', []],
    ]
    const ps = "$ErrorActionPreference='Stop';$e=$null;$a=[Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$null,[ref]$e);if($e.Count){throw $e[0].Message};. $a.GetScriptBlock();" +
      probes.map(([l]) => `Write-Output ('R:' + (([Management.Automation.CommandCompletion]::CompleteInput('${l}',${l.length},$null)).CompletionMatches.CompletionText -join ' '))`).join(';')
    const pr = ps51(ps, { input: runCompletion('pwsh').text })
    assert.equal(pr.status, 0, pr.stderr)
    const pLines = pr.stdout.trim().split(/\r?\n/).map(s => s.slice(2).trim())
    probes.forEach(([q, exp], i) => assert.deepEqual(pLines[i] ? pLines[i].split(' ').sort() : [], exp, q))
    const gitBash = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe')
    if (existsSync(gitBash)) {
      const script = runCompletion('bash').text + '\n'
      assert.equal(spawnSync(gitBash, ['--noprofile', '--norc', '-n'], { input: script, encoding: 'utf8', windowsHide: true }).status, 0)
      const calls = probes.map(([l]) => `COMP_WORDS=('${l.split(' ').join("' '")}')\nCOMP_CWORD=${l.split(' ').length - 1}\n_smart_flash_completions\nprintf 'R:%s\\n' "\${COMPREPLY[*]}"`)
      const br = spawnSync(gitBash, ['--noprofile', '--norc'], { input: script + calls.join('\n'), encoding: 'utf8', windowsHide: true })
      assert.equal(br.status, 0, br.stderr)
      const bLines = br.stdout.trim().split(/\r?\n/).map(s => s.slice(2).trim())
      probes.forEach(([q, exp], i) => assert.deepEqual(bLines[i] ? bLines[i].split(' ').sort() : [], exp, 'bash ' + q))
    }
  })
}

if (import.meta.main) registerWin32Polish((await import('node:test')).test)
