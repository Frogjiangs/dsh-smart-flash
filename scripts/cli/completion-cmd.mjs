import { listHarnesses } from '../../subscription/harness/templates/catalog.mjs'
import { CATALOG_PROFILES_0615 } from '../../subscription/profiles/catalog-0615.mjs'
import { formats } from './usage.mjs'

const valid = s => typeof s === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(s)
const words = tokens => [...new Set(tokens.filter(valid))].join(' ')
const valueFlags = [
  'lang', 'wire', 'shell', 'adapter', 'port', 'model', 'token-env', 'key-env', 'timeout-ms',
  'category', 'opencode-version', 'context-window', 'max-output-tokens', 'max-concurrent', 'max-per-window',
].filter(valid)

export function runCompletion(shell, lang = 'en', rows = listHarnesses(), profiles = CATALOG_PROFILES_0615) {
  const render = { bash, zsh, pwsh, fish }
  const shells = Object.keys(render)
  if (!shells.includes(shell)) {
    const text = lang === 'zh' ? '未知的补全 Shell。请选择 bash、zsh、pwsh 或 fish。'
      : 'Unknown completion shell. Choose bash, zsh, pwsh or fish.'
    return { ok: false, error: 'UNKNOWN_SHELL', text }
  }
  const names = list => words(list.flatMap(row => [row.id, ...row.aliases]))
  const text = render[shell]({
    commands: words(['init', 'doctor', 'status', 'scan', 'remove', 'probe', 'paths', 'completion', 'diag', 'caps']),
    caps: words(['list', 'set', 'clear']), clients: names(rows),
    writable: names(rows.filter(row => Object.hasOwn(formats, row.id))),
    providers: words(profiles.flatMap(p => [p.id, ...p.aliases, ...p.providerIds])),
    wire: words(['chat', 'responses', 'messages', 'gemini']), shell: words(['sh', 'pwsh']),
    lang: words(['en', 'zh']), shells: words(shells),
  })
  return { ok: true, text }
}

function bash(v) {
  return `_smart_flash_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" cmd= sub= pending= used= choices= arg i
  for ((i=1; i<COMP_CWORD; i++)); do
    arg="\${COMP_WORDS[i]}"
    if [[ $pending ]]; then [[ $pending == --adapter ]] && used=1; pending=; continue; fi
    case $arg in
      --${valueFlags.join('|--')}) pending=$arg ;;
      --list|--format-sample|--adapter=*) used=1 ;;
      -*) ;;
      *) if [[ ! $cmd ]]; then cmd=$arg; elif [[ $cmd == caps && ! $sub ]]; then sub=$arg; else used=1; fi ;;
    esac
  done
  if [[ $pending ]]; then
    case $pending in
      --lang) choices='${v.lang}' ;;
      --wire) choices='${v.wire}' ;;
      --shell) choices='${v.shell}' ;;
      --adapter) choices='${v.providers}' ;;
    esac
  elif [[ $cur == -* ]]; then
    choices='--help --json --lang'
    case $cmd in
      init) choices+=' --wire --shell' ;;
      doctor) choices+=' --wire' ;;
      probe) [[ $used ]] || choices+=' --adapter' ;;
      caps) choices+=' --max-concurrent --max-per-window --all' ;;
    esac
  elif [[ ! $used ]]; then
    case $cmd in
      '') choices='${v.commands}' ;;
      init|doctor) choices='${v.clients}' ;;
      remove) choices='${v.writable}' ;;
      probe) choices='${v.providers}' ;;
      completion) choices='${v.shells}' ;;
      caps) if [[ ! $sub ]]; then choices='${v.caps}'; elif [[ $sub == set || $sub == clear ]]; then choices='${v.clients}'; fi ;;
    esac
  fi
  COMPREPLY=( $(compgen -W "$choices" -- "$cur") )
}
complete -F _smart_flash_completions smart-flash`
}

function zsh(v) {
  return `#compdef smart-flash
_smart_flash_completions() {
  local context state state_descr
  local -A opt_args
  local -a line targets opts
  (( \${words[(I)(init|doctor)]} )) && opts+=('--wire=:wire:(${v.wire})')
  (( \${words[(I)init]} )) && opts+=('--shell=:shell:(${v.shell})')
  (( \${words[(I)probe]} )) && opts+=('--adapter=:provider:(${v.providers})')
  (( \${words[(I)caps]} )) && opts+=('--max-concurrent=:limit:' '--max-per-window=:limit:' '--all')
  _arguments "\${opts[@]}" '--help' '--json' '--lang=:language:(${v.lang})' \\
    '1:command:(${v.commands})' '2:argument:->target' '3:client:->client' && return
  case $state in
    target) case $line[1] in
      init|doctor) targets=(${v.clients}) ;; remove) targets=(${v.writable}) ;;
      probe) targets=(${v.providers}) ;; completion) targets=(${v.shells}) ;; caps) targets=(${v.caps}) ;;
      *) return 1 ;;
    esac ;;
    client) [[ $line[1] == caps && ( $line[2] == set || $line[2] == clear ) ]] || return 1; targets=(${v.clients}) ;;
    *) return 1 ;;
  esac
  _describe 'argument' targets
}
if [[ $funcstack[1] == _smart-flash ]]; then
  _smart_flash_completions "$@"
else
  compdef _smart_flash_completions smart-flash
fi`
}

function pwsh(v) {
  return `Register-ArgumentCompleter -Native -CommandName smart-flash -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $cmd = $sub = $pending = $null
  $used = $false
  foreach ($part in $commandAst.CommandElements | Select-Object -Skip 1) {
    if ($part.Extent.EndOffset -ge $cursorPosition) { break }
    $item = $part.Extent.Text
    if ($pending) { if ($pending -eq '--adapter') { $used = $true }; $pending = $null; continue }
    if ($item -in '--${valueFlags.join("','--")}') { $pending = $item }
    elseif ($item -in '--list','--format-sample' -or $item -like '--adapter=*') { $used = $true }
    elseif (!$item.StartsWith('-')) { if (!$cmd) { $cmd = $item } elseif ($cmd -eq 'caps' -and !$sub) { $sub = $item } else { $used = $true } }
  }
  $choices = if ($pending) {
    switch ($pending) {
      '--lang' { '${v.lang}' }
      '--wire' { '${v.wire}' }
      '--shell' { '${v.shell}' }
      '--adapter' { '${v.providers}' }
    }
  } elseif ($wordToComplete -like '-*') {
    '--help --json --lang'
    if ($cmd -eq 'init') { '--wire --shell' }
    if ($cmd -eq 'doctor') { '--wire' }
    if ($cmd -eq 'probe' -and !$used) { '--adapter' }
    if ($cmd -eq 'caps') { '--max-concurrent --max-per-window --all' }
  } elseif (!$used) {
    if (!$cmd) { '${v.commands}' }
    elseif ($cmd -in 'init','doctor') { '${v.clients}' }
    elseif ($cmd -eq 'remove') { '${v.writable}' }
    elseif ($cmd -eq 'probe') { '${v.providers}' }
    elseif ($cmd -eq 'completion') { '${v.shells}' }
    elseif ($cmd -eq 'caps') { if (!$sub) { '${v.caps}' } elseif ($sub -in 'set','clear') { '${v.clients}' } }
  }
  foreach ($word in ($choices -split ' ')) {
    if ($word -and $word.StartsWith($wordToComplete, [StringComparison]::OrdinalIgnoreCase)) {
      [System.Management.Automation.CompletionResult]::new($word, $word, 'ParameterValue', $word)
    }
  }
}`
}

function fish(v) {
  return `function __smart_flash_at
    set -l expected $argv
    set -l args (commandline -opc)
    argparse -i 'list' 'format-sample' '${valueFlags.join("=' '")}=' -- $args[2..-1]
    or return 1
    set -q _flag_list; or set -q _flag_format_sample; or set -q _flag_adapter; and return 1
    if not set -q expected[1]
        test (count $argv) -eq 0
    else if test "$expected[1]" = caps-client
        test (count $argv) -eq 2; and test "$argv[1]" = caps; and contains -- $argv[2] set clear
    else
        test (count $argv) -eq 1; and contains -- $argv[1] $expected
    end
end
complete -c smart-flash -f
complete -c smart-flash -n __smart_flash_at -a '${v.commands}'
complete -c smart-flash -n '__smart_flash_at init doctor' -a '${v.clients}'
complete -c smart-flash -n '__smart_flash_at remove' -a '${v.writable}'
complete -c smart-flash -n '__smart_flash_at probe' -a '${v.providers}'
complete -c smart-flash -n '__smart_flash_at completion' -a '${v.shells}'
complete -c smart-flash -n '__smart_flash_at caps' -a '${v.caps}'
complete -c smart-flash -n '__smart_flash_at caps-client' -a '${v.clients}'
complete -c smart-flash -l lang -x -a '${v.lang}'
complete -c smart-flash -n '__fish_seen_subcommand_from init doctor' -l wire -x -a '${v.wire}'
complete -c smart-flash -n '__fish_seen_subcommand_from init' -l shell -x -a '${v.shell}'
complete -c smart-flash -n '__fish_seen_subcommand_from probe' -l adapter -x -a '${v.providers}'
complete -c smart-flash -n '__fish_seen_subcommand_from caps' -l max-concurrent -x
complete -c smart-flash -n '__fish_seen_subcommand_from caps' -l max-per-window -x
complete -c smart-flash -n '__fish_seen_subcommand_from caps' -l all`
}
