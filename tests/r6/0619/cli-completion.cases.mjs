import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../../../scripts/smart-flash-cli.mjs'
import { listHarnesses } from '../../../subscription/harness/templates/catalog.mjs'
import { CATALOG_PROFILES_0615 } from '../../../subscription/profiles/catalog-0615.mjs'
import { formats } from '../../../scripts/cli/usage.mjs'
import { runCompletion } from '../../../scripts/cli/completion-cmd.mjs'

function loadGenerator(fixture) {
  const rows = [{ id: 'test.id', aliases: ['safe_alias', ...fixture], providerIds: ['9-provider', ...fixture] },
    ...fixture.map(id => ({ id, aliases: [], providerIds: [] }))]
  return shell => runCompletion(shell, 'en', rows, rows)
}

const signatures = {
  bash: 'complete -F _smart_flash_completions smart-flash',
  zsh: '#compdef smart-flash',
  pwsh: 'Register-ArgumentCompleter -Native -CommandName smart-flash',
  fish: 'complete -c smart-flash',
}
const commands = 'init doctor status scan remove probe paths completion diag caps'
const valid = token => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(token)
const names = rows => rows.flatMap(r => [r.id, ...r.aliases]).filter(valid)
const clients = listHarnesses()
const writable = names(clients.filter(r => Object.hasOwn(formats, r.id)))
const providers = CATALOG_PROFILES_0615.flatMap(p => [p.id, ...p.aliases, ...p.providerIds]).filter(valid)

function execute(bin, args, input) {
  const result = spawnSync(bin, args, { input, encoding: 'utf8', windowsHide: true, timeout: 20000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return result.stdout.trim().split(/\r?\n/)
}

const checks = [
  ['smart-flash ', commands.split(' ')],
  ['smart-flash init ', names(clients)],
  ['smart-flash --lang zh doctor ', names(clients)],
  ['smart-flash remove ', writable],
  ['smart-flash probe ', providers],
  ['smart-flash completion ', ['bash', 'zsh', 'pwsh', 'fish']],
  ['smart-flash init codex-cli --wire ', ['chat', 'responses', 'messages', 'gemini']],
  ['smart-flash init --shell ', ['sh', 'pwsh']],
  ['smart-flash scan --lang ', ['en', 'zh']],
  ['smart-flash doctor codex-', ['codex-cli']],
  ['smart-flash completion p', ['pwsh']],
  ['smart-flash probe --adapter ', providers],
  ['smart-flash init --model demo --shell p', ['pwsh']],
  ['smart-flash --json doctor --offline codex-', ['codex-cli']],
  ['smart-flash scan --lang z', ['zh']],
]
function checkMatches(lines) {
  assert.equal(lines.length, checks.length)
  checks.forEach(([line, expected], i) => assert.deepEqual(lines[i].split(' ').sort(), [...new Set(expected)].sort(), line))
}

export function registerCliCompletion(test) {
  for (const [shell, signature] of Object.entries(signatures)) {
    test(`completion ${shell}: all commands, clients, aliases, providers and enum values`, () => {
      const { ok, text } = runCompletion(shell)
      assert.equal(ok, true)
      assert.ok(text.includes(signature))
      assert.equal(runCompletion(shell, 'zh').text, text)
      assert.doesNotMatch(text, /[^\x20-\x7e\n]/)
      assert.equal(new Set(clients.map(row => row.id)).size, 72)
      const tokens = new Set(text.match(/[a-z0-9][a-z0-9._-]*/g))
      for (const token of [...clients.map(row => row.id), ...names(clients), ...providers]) assert.ok(tokens.has(token), token)
      for (const list of [commands, 'chat responses messages gemini', 'sh pwsh', 'en zh', 'bash zsh pwsh fish', writable.join(' ')])
        assert.ok(text.includes(list), list)
    })
  }

  test('unsafe catalog IDs, aliases and provider IDs cannot change any script', async () => {
    const clean = loadGenerator([])
    const dirty = loadGenerator(['赫尔墨斯', 'x y', 'x\n', 'x;echo', 'x$(id)', 'x`id`', 'x|cat', "x'y", 'x"y',
      'x\\y', 'x#y', 'x&y', 'x*', 'x>', 'X', '-x', '.x', '_x', 'a'.repeat(65), null, 1])
    for (const shell of Object.keys(signatures)) {
      const { text } = dirty(shell)
      assert.equal(text, clean(shell).text)
      assert.ok(text.includes('test.id safe_alias 9-provider'))
    }
  })

  test('missing or unknown shells are rejected in English and Chinese without echoing input', () => {
    for (const shell of [undefined, '', 'sh', 'BASH', 'constructor', '__proto__', 'bash;echo', 'fish\n']) {
      for (const [lang, message] of [['en', /^Unknown completion shell/], ['zh', /^未知的补全 Shell/]]) {
        const result = runCompletion(shell, lang)
        assert.equal(result.ok, false)
        assert.equal(result.error, 'UNKNOWN_SHELL')
        assert.match(result.text, message)
        assert.match(result.text, /bash.*zsh.*pwsh.*fish/)
        assert.doesNotMatch(result.text, /constructor|__proto__|echo|\n/)
      }
    }
  })

  test('CLI routes completion, help and localized errors', async () => {
    for (const shell of Object.keys(signatures)) {
      const result = await runCli(['completion', shell])
      assert.deepEqual(result, { command: 'completion', lang: 'en', ...runCompletion(shell) })
    }
    const help = await runCli(['completion', '--help', '--lang', 'zh'])
    assert.equal(help.ok, true)
    assert.match(help.text, /bash\|zsh\|pwsh\|fish/)
    assert.equal((await runCli(['completion', 'bad', '--lang', 'zh'])).text, runCompletion('bad', 'zh').text)
    assert.equal((await runCli(['completion'])).error, 'UNKNOWN_SHELL')
    assert.equal((await runCli(['completion', 'bash', 'fish'])).error, 'args')
    assert.equal((await runCli(['completion', 'fish', '--write'])).error, 'args')
  })

  test('Windows PowerShell parses and completes native command lines', { skip: process.platform !== 'win32' }, () => {
    const command = `
$ErrorActionPreference = 'Stop'
$tokens = $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0].Message }
. $ast.GetScriptBlock()
foreach ($line in @('${checks.map(([line]) => line).join("','")}')) {
  $result = [System.Management.Automation.CommandCompletion]::CompleteInput($line, $line.Length, $null)
  $result.CompletionMatches.CompletionText -join ' '
}`
    checkMatches(execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], runCompletion('pwsh').text))
  })

  test('bash -n and programmable completion', t => {
    const gitBash = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'bin', 'bash.exe')
    const bash = process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash'
    const script = runCompletion('bash').text + '\n'
    try { execute(bash, ['--noprofile', '--norc', '-n'], script) }
    catch (error) { if (error.code === 'ENOENT') return t.skip('bash unavailable'); throw error }
    const calls = checks.map(([line]) => `COMP_WORDS=('${line.split(' ').join("' '")}')\nCOMP_CWORD=${line.split(' ').length - 1}\n_smart_flash_completions\nprintf '%s\\n' "\${COMPREPLY[*]}"`)
    checkMatches(execute(bash, ['--noprofile', '--norc'], script + calls.join('\n')))
  })
}
