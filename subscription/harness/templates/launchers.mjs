import { validateModel, validateTokenName } from './providers.mjs'

const pwshScalar = value => typeof value === 'number' || typeof value === 'boolean'
  ? String(value) : "'" + String(value).replaceAll("'", "''") + "'"
const pwshJson = obj => '(@{' + Object.entries(obj).map(([k, v]) => pwshScalar(k) + '=' + pwshScalar(v)).join(';') + '} | ConvertTo-Json -Compress)'

// Assign the destination first. The source can itself be a competing key or a setting.
// A setting is a fixed value, a path below the home folder, a JSON map serialized without double quotes in PowerShell,
// or a value to keep if the user has one.
export function launch({ shell, tokenEnv, lang }, command, destination, settings = {}, clear = []) {
  const entries = Object.entries(settings)
  const missing = lang === 'zh' ? '缺少网关令牌' : 'Missing gateway token'
  if (shell === 'pwsh') {
    const ref = '$env:' + tokenEnv
    // Stay in the PowerShell the user is in. Looking for a pwsh that is not there reads every installed module: 5 seconds here, 20 on a GitHub runner.
    return [
      "$pwsh = if ($PSVersionTable.PSVersion.Major -lt 6) { $PSHOME + '\\powershell.exe' } else { 'pwsh' }",
      "& $pwsh -NoProfile -Command @'",
      "$ErrorActionPreference = 'Stop'",
      'if (-not ' + ref + ") { throw '" + missing + "' }",
      ...(destination ? ['$env:' + destination + ' = ' + ref] : []),
      ...clear.map(key => '$env:' + key + ' = $null'),
      ...entries.map(([key, value]) => value.keep ? 'if (-not $env:' + key + ") { $env:" + key + " = '" + value.keep + "' }" : '$env:' + key + ' = ' + (value.home
        ? "Join-Path $HOME '" + value.home + "'"
        : value.json ? pwshJson(value.json) : "'" + value + "'")),
      command,
      'exit $LASTEXITCODE',
      "'@",
    ].join('\n')
  }
  return [
    '(',
    '  export ' + (destination ?? tokenEnv) + '="${' + tokenEnv + ':?' + missing + '}"',
    ...clear.map(key => '  unset ' + key),
    ...entries.map(([key, value]) => '  export ' + key + '=' + (value.home
      ? '"$HOME/' + value.home + '"' : value.keep ? '"${' + key + ':-' + value.keep + '}"'
      : value.json ? "'" + JSON.stringify(value.json) + "'" : "'" + value + "'")),
    '  ' + command,
    ')',
  ].join('\n')
}

// The manual guide in the browser has no access to the machine's PATH. Let the user's PowerShell
// resolve only applications, even if npm installed a .ps1 with the same name.
export function powerShellLaunch(text, resolve = line => line.replace(/^[\w-]+(?= |$)/,
  name => '& (Get-Command ' + name + ' -CommandType Application -TotalCount 1)')) {
  return text.includes('\n') ? text.replace(/(?<=\n)[\w-]+(?: .*)?(?=\nexit \$LASTEXITCODE)/, resolve) : resolve(text)
}

// Use builtins before invoking any program. Ignore empty and relative PATH
// entries without splitting directory names containing spaces or wildcards.
export const shPath = 'p=$PATH:; PATH=; while [ -n "$p" ]; do d=${p%%:*}; p=${p#*:}; ' +
  'case "$d" in /*) PATH=${PATH:+$PATH:}$d ;; esac; done; export PATH=${PATH:-/dev/null}'

const cmdPath = [
  'setlocal EnableDelayedExpansion',
  'set "NoDefaultCurrentDirectoryInExePath=1"',
  'set "_sfRest=!PATH:"=!"',
  'set "PATH="',
  ':sfPath',
  'set "_sfDir="',
  'for /f "tokens=1,* delims=;" %%A in ("!_sfRest!") do (',
  '  set "_sfDir=%%A"',
  '  set "_sfRest=%%B"',
  ')',
  'if not defined _sfDir goto sfDone',
  'if "!_sfDir:~1,2!"==":\\" goto sfAdd',
  'if not "!_sfDir:~0,2!"=="\\\\" goto sfPath',
  ':sfAdd',
  'if defined PATH (set "PATH=!PATH!;!_sfDir!") else set "PATH=!_sfDir!"',
  'goto sfPath',
  ':sfDone',
  'if not defined PATH exit /b 1',
]

const missingToken = env => 'if not defined ' + env + ' (echo Missing gateway token 1>&2 & exit /b 1)'

// Resolve at launch time. A failed run must never retry the same task through the plugin.
const dockerArgs = model => ' run --model smart_flash/' + model
function dockerSh(model, args = '') {
  const run = dockerArgs(model) + args
  return [
    'if command -v docker-agent >/dev/null 2>&1; then exec docker-agent' + run + '; fi',
    'if command -v cagent >/dev/null 2>&1; then exec cagent' + run + '; fi',
    'exec docker agent' + run,
  ]
}

export function dockerLaunch(options) {
  const { shell, model } = options
  if (shell !== 'pwsh') return launch(options, [shPath, ...dockerSh(model)].join('\n  '))
  return launch(options, [
    '$sep = [IO.Path]::PathSeparator',
    "$env:PATH = ((($env:PATH -split $sep).ForEach({ $_.Trim([char]34) })) -match '^(?:[a-z]:[\\\\/]|\\\\\\\\|/)') -join $sep",
    "if (!$env:PATH) { throw 'Check PATH' }",
    // Only the private launch shell is affected. A missing standalone agent
    // should fall back to Docker without scanning every PowerShell module.
    "$PSModuleAutoLoadingPreference = 'None'",
    '$cmd = $ExecutionContext.InvokeCommand',
    '$app = [System.Management.Automation.CommandTypes]::Application',
    "$agent = $cmd.GetCommand('docker-agent', $app)",
    "if (!$agent) { $agent = $cmd.GetCommand('cagent', $app) }",
    '$prefix = @()',
    "if (!$agent) { $agent = $cmd.GetCommand('docker', $app); $prefix = @('agent') }",
    '& $agent @prefix' + dockerArgs(model),
  ].join('\n'))
}

function dockerScript(model, env, windows) {
  if (!windows) return ['#!/bin/sh', 'set -e', shPath, ': "${' + env + ':?Missing gateway token}"',
    ...dockerSh(model, ' "$@"'), ''].join('\n')
  // FOR expands its variables before delayed expansion, which would strip literal ! from a directory.
  const path = cmdPath.map(line => line.replace('EnableDelayedExpansion', 'DisableDelayedExpansion').replaceAll('!', '%'))
  return ['@echo off', ...path, missingToken(env),
    'set "_sfAgent=docker agent"',
    ...['cagent', 'docker-agent'].map(name =>
      'for %%I in (' + ['exe', 'cmd', 'bat', 'com'].map(ext => name + '.' + ext).join(' ') +
      ') do if not "%%~$PATH:I"=="" set "_sfAgent=' + name + '"'),
    'set _sfArgs=%*', 'call %%_sfAgent%%' + dockerArgs(model) + ' %%_sfArgs%%', ''].join('\r\n')
}

// VS Code takes the token once by hand. Put it on the clipboard without naming it on any command line, then open the editor.
function editorLaunch(env, windows) {
  const failed = 'Clipboard unavailable. Paste the value of ' + env + ' when VS Code asks for the API key.'
  if (windows) return ['@echo off', ...cmdPath, 'setlocal DisableDelayedExpansion', missingToken(env),
    'call powershell -NoProfile -Command "Set-Clipboard -Value $env:' + env + '" || echo ' + failed + ' 1>&2', 'code %*', ''].join('\r\n')
  return ['#!/bin/sh', 'set -e', shPath, ': "${' + env + ':?Missing gateway token}"',
    'printf %s "$' + env + '" | { pbcopy || wl-copy || xclip -selection clipboard; } >/dev/null 2>&1 || echo "' + failed + '" >&2',
    'unset ' + env, 'exec code "$@"', ''].join('\n')
}

// In these three the user can give every agent and background task a model of its own, and that one beats the model option.
// Then whole conversations, titles and guesses of the next message would go to another service of the user. Only this variable
// reaches them all: our model everywhere, and no other provider in this run.
const inline = {
  opencode: ['OPENCODE', 'build plan general explore title summary compaction'],
  'kilo-code': ['KILO', 'code build plan ask debug orchestrator general explore title summary compaction'],
  'mimo-code': ['MIMOCODE', 'build plan general explore title summary compaction checkpoint-writer distill dream'],
}

// Settings the user passes the same way stay. Ours come last and win.
function inlineSettings(id, model, windows) {
  const name = inline[id][0] + '_CONFIG_CONTENT', ref = 'smart_flash/' + model
  const agents = Object.fromEntries(inline[id][1].split(' ').map(agent => [agent, { model: ref }]))
  const use = (resource, effect) => ({ action: 'provider.use', resource, effect })
  const chosen = JSON.stringify(id === 'opencode' ? { model: ref, agents, policies: [use('*', 'deny'), use('smart_flash', 'allow')] }
    : { model: ref, small_model: ref, ...(id === 'kilo-code' && { memory_model: ref }), agent: agents, enabled_providers: ['smart_flash'] }).slice(1)
  if (windows) return ['setlocal EnableDelayedExpansion', 'set "_sfC={"',
    'if defined ' + name + ' set "_sfC=!' + name + ':~0,-1!"',
    'if not "!_sfC:~-1!"=="{" if not "!_sfC:~-1!"=="," set "_sfC=!_sfC!,"',
    'set "' + name + '=!_sfC!' + chosen + '"', 'setlocal DisableDelayedExpansion']
  return ['c=${' + name + '%\\}*}', "case $c in ''|*[{,]) ;; *) c=$c, ;; esac",
    'export ' + name + '="${c:-{}' + chosen.replaceAll('"', '\\"') + '"']
}

/** JSON text a start script writes beside itself on launch, if any. */
export function besideText(id, model, beside) {
  if (beside) return beside
  if (!['qwen-code', 'oh-my-pi'].includes(id)) return undefined
  const ref = 'smart-flash/' + model, roles = 'smol slow vision plan commit tiny memory task advisor widget'.split(' ')
  const each = (names, value) => Object.fromEntries(names.map(name => [name, value]))
  return JSON.stringify(id === 'qwen-code' ? { ...each(['fastModel', 'compactionModel', 'advisorModel', 'visionModel', 'modelFallbacks'], '') }
    : { modelRoles: each(roles, ref), retry: { fallbackChains: each(['default', ...roles], []) } })
}

// These take one more settings file for a single run. The start file writes it beside itself, and it goes when the tool is disconnected.
// Qwen Code: "" is the model of the conversation. Settings of an organization stay in force, so ours are left out then.
function besideSettings(id, model, windows, beside) {
  const text = besideText(id, model, beside)
  if (!text) return []
  // Aider has a name for every option. Keep a user-specified or edited file untouched, create only when absent, and verify content before exporting.
  if (beside) {
    if (windows) {
      const esc = text.replaceAll('"', '\\"'), len = text.length + 2
      return [
        'if not defined AIDER_MODEL_METADATA_FILE (dir /a "%~f0.json" >nul 2>&1 || >"%~f0.json" echo ' + text + ')',
        'if not defined AIDER_MODEL_METADATA_FILE for %%F in ("%~f0.json") do if "%%~zF"=="' + len +
          '" (echo %%~aF| findstr /i "[dl]" >nul || (findstr /l /x /c:"' + esc + '" "%~f0.json" >nul && (findstr /v /l /x /c:"' + esc + '" "%~f0.json" >nul || set "AIDER_MODEL_METADATA_FILE=%~f0.json")))',
      ]
    }
    return [
      '[ -n "${AIDER_MODEL_METADATA_FILE-}" ] || { _sfJ=\'' + text + '\'; [ -e "$0.json" ] || [ -L "$0.json" ] || (set -C; printf \'%s\\n\' "$_sfJ" > "$0.json") 2>/dev/null || :; [ -f "$0.json" ] && [ ! -L "$0.json" ] && [ "$(cat "$0.json"; printf x)" = "$(printf \'%s\\nx\' "$_sfJ")" ] && export AIDER_MODEL_METADATA_FILE="$0.json" || :; unset _sfJ; }',
    ]
  }
  if (windows) return ['>"%~f0.json" echo ' + text, ...id === 'qwen-code'
    ? ['if not defined QWEN_CODE_SYSTEM_SETTINGS_PATH if not exist "%ProgramData%\\qwen-code\\settings.json" set "QWEN_CODE_SYSTEM_SETTINGS_PATH=%~f0.json"']
    : ['if defined PI_CONFIG_FILES (set "PI_CONFIG_FILES=%PI_CONFIG_FILES%;%~f0.json") else set "PI_CONFIG_FILES=%~f0.json"']]
  return ["printf '%s\\n' '" + text + "' > \"$0.json\"", id === 'qwen-code'
    ? '[ -n "${QWEN_CODE_SYSTEM_SETTINGS_PATH-}" ] || [ -e /etc/qwen-code/settings.json ] || [ -e "/Library/Application Support/QwenCode/settings.json" ] || export QWEN_CODE_SYSTEM_SETTINGS_PATH="$0.json"'
    : 'export PI_CONFIG_FILES="${PI_CONFIG_FILES:+$PI_CONFIG_FILES:}$0.json"']
}

// Start files of earlier releases whose command has changed since. The upgrade replaces only a file with exactly these bytes.
export function previousLaunch(body) {
  const model = /smart_flash\/([\w.:+/-]+)/.exec(body)?.[1]
  return body.replace(/^set _sfArgs=%\*\r\ncall (.*) %%_sfArgs%%/m, (_, command) => command.replaceAll('%%', '%') + ' %*')
    .replace(/setlocal EnableDelayedExpansion\r\nset "_sfC=\{"[^]*?setlocal DisableDelayedExpansion\r\n/, '')
    .replace(/^(?:c=\$\{(?:OPENCODE|KILO|MIMOCODE)_|case \$c|(?:export |set "|if not defined )(?:(?:OPENCODE|KILO|MIMOCODE)_CONFIG_CONTENT|GROK_\w+_MODEL|PI_(?:SMOL|SLOW|PLAN)_MODEL|LM_API_KEY|CODEBUDDY_DISABLE_SHELL_SNAPSHOT|KIMI_MODEL_MAX_CONTEXT_SIZE|CLAUDE_CODE_(?:PROVIDER_MANAGED_BY_HOST|SUBAGENT_MODEL|SUBAGENT_MODEL_FORCE|AUTO_MODE_MODEL|DISABLE_1M_CONTEXT|DISABLE_MODEL_ACCESS_FALLBACK|DISABLE_AGENT_PROGRESS_SUMMARIES|SUBPROCESS_ENV_SCRUB)|ANTHROPIC_DEFAULT_FABLE_MODEL|VIBE_ACTIVE_MODEL|COPILOT_PROVIDER_VISION|ZEROCLAW_(?:agents|risk_profiles)__)).*\r?\n/gm, '')
    .replace(/^(?:printf '%s\\n' '\{|>"%~f0\.json"|\[ -n "\$\{(?:QWEN_|AIDER_MODEL_METADATA_FILE)|if not defined (?:QWEN_|AIDER_MODEL_METADATA_FILE)|if defined PI_CONFIG|export PI_CONFIG).*\r?\n/gm, '')
    .replace(/^(?:unset |set ")(?:(?:DEEPSEEK|CODEWHALE)_(?:BASE_URL|MODEL)|ANTHROPIC_DEFAULT_MODEL|CLAUDE_CODE_WEB_SEARCH_MODEL)(?:=")?\r?\n/gm, '').replace(/^(exec )?grok(?= (?:%|"))/m, '$& --model smart-flash')
    .replace(/\bAIDER_(?=OPENAI_)/g, '').replace(/ --editor-model \S+ --set-env \S+/, '')
    .replace('opencode --standalone', 'opencode --model smart_flash/' + model)
    .replace(/^(exec )?vibe(?= )/m, '$&' + ' --model smart-flash')
    .replace('agent -a smart_flash', 'agent -a assistant')
    .replace(/^(?:features\.view_image = (?:true|false)|agents\.default_subagent_model = "[^"]*")\r?\n/gm, '')
    .replace(/\n\[shell_environment_policy\.set\]\n\w+ = ""\n$/, '')
}

// These accept one task per run and quit without it. Their full-screen views have no option for the model.
export const needsTask = id => ['crush', 'droid', 'codewhale', 'openclaw'].includes(id)

// OpenClaude 0.40 prompts before trusting an API key in a new interactive
// profile, but requires a key in CI. Leave CI intact for the user's commands.
const openClaudeCI = 'case "${CI-}" in 1|[Tt][Rr][Uu][Ee]|[Yy][Ee][Ss]|[Oo][Nn]) export ANTHROPIC_API_KEY="${ANTHROPIC_AUTH_TOKEN}"; unset ANTHROPIC_AUTH_TOKEN ;; esac'
const openClaudeCIPwsh = "if ($env:CI -match '^(1|true|yes|on)$') { $env:ANTHROPIC_API_KEY = $env:ANTHROPIC_AUTH_TOKEN; $env:ANTHROPIC_AUTH_TOKEN = $null }"

// The panel owns the wrapper file. The CLI still renders the same stand-alone guides.
export function panelLaunch(id, { launch: startup, snippet, beside }, model, env, windows) {
  validateModel(model, 'en')
  validateTokenName(env, 'en')
  if (id === 'copilot-byok') return { script: editorLaunch(env, windows) }
  if (id === 'docker-agent') return { script: dockerScript(model, env, windows) }
  // /model edits the profile. A profile specified after "exec" can even replace it entirely.
  if (id === 'codex-cli') return { command: 'codex -p smart-flash -m ' + model +
    ' -c model_provider=smart_flash -c shell_environment_policy.set.' + env + '=' }
  const fallback = {
    pi: 'pi --provider smart-flash --model ' + model,
    // Titles and other small tasks have models of their own.
    'oh-my-pi': ['SMOL', 'SLOW', 'PLAN'].map(role => 'export PI_' + role + "_MODEL='smart-flash/" + model + "'\n").join('') + 'omp --model smart-flash/' + model,
    // A private server. The shared one keeps the settings and keys it started with.
    opencode: 'opencode --standalone',
    continue: 'cn --config ~/.continue/config.yaml',
    'kilo-code': 'kilo --model smart_flash/' + model,
    'mimo-code': 'mimo --model smart_flash/' + model,
    'command-code': 'command-code --local-only --model smart-flash/' + model,
    crush: 'crush run --model smart-flash/' + model,
    'mistral-vibe': "export VIBE_ACTIVE_MODEL='smart-flash'\nvibe",
    nanocoder: 'nanocoder --provider "Smart Flash" --model ' + model,
    nanobot: "export NANOBOT_AGENTS__DEFAULTS__MODEL_PRESET='smart_flash'\nnanobot agent",
  }
  const text = startup || fallback[id] || snippet
  if (['nanocoder', 'junie-cli', 'droid'].includes(id)) return { command: text }
  // Use the sh recipe for both platforms so destinations, overrides and cleared keys have one source.
  const lines = text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#') && line !== '(' && line !== ')')
  let command = lines.pop()
  // The start file already checks its token. Keep the same preamble as earlier versions of these tools.
  if (['codebuddy', 'codewhale', 'hermes'].includes(id) && lines[0]?.startsWith('export ' + env + '=')) lines.shift()
  // One server per run. The shared one keeps the provider and the keys of whoever started it. Without a client it quits after five minutes.
  if (id === 'jcode') command = 'jcode --socket "' + (windows ? '%TEMP%\\sf-jcode-%RANDOM%%RANDOM%' : '${TMPDIR:-/tmp}/sf-jcode-$$') + '.sock"' + command.slice(5)
  const select = inline[id] ? inlineSettings(id, model, windows) : besideSettings(id, model, windows, beside)
  if (id === 'codewhale') command = command.replace(/ task$/, '')
  if (!windows) {
    return { script: ['#!/bin/sh', 'set -e', shPath, ': "${' + env + ':?Missing gateway token}"', ...lines, ...select, 'exec ' + command + ' "$@"', ''].join('\n') }
  }
  const batch = ['@echo off', ...cmdPath, 'setlocal DisableDelayedExpansion', missingToken(env)]
  for (const line of lines) {
    const clear = /^unset (\w+)$/.exec(line)
    const assign = /^export (\w+)=(?:'([^']*)'|"\$\{(\w+):\?[^"]*\}")$/.exec(line)
    const home = /^export (\w+)="\$HOME\/([\w./-]+)"$/.exec(line)
    const keep = /^export (\w+)="\$\{\1:-(\w+)\}"$/.exec(line)
    if (id === 'openclaude' && line === openClaudeCI) batch.push('setlocal EnableDelayedExpansion',
      'for %%C in (1 true yes on) do if /i "!CI!"=="%%C" (set "ANTHROPIC_API_KEY=!ANTHROPIC_AUTH_TOKEN!" & set "ANTHROPIC_AUTH_TOKEN=")',
      'setlocal DisableDelayedExpansion')
    else if (keep) batch.push('if not defined ' + keep[1] + ' set "' + keep[1] + '=' + keep[2] + '"')
    else if (clear) batch.push('set "' + clear[1] + '="')
    else if (home) batch.push('set "' + home[1] + '=%USERPROFILE%\\' + home[2].replaceAll('/', '\\') + '"')
    else if (assign) batch.push('set "' + assign[1] + '=' + (assign[2] ?? '%' + assign[3] + '%') + '"')
    else throw Error('Unknown launch setting')
  }
  if (id === 'continue') command = 'cn --config "%USERPROFILE%\\.continue\\config.yaml"'
  else if (id === 'mini-swe-agent') command = 'mini -c mini.yaml -c "%USERPROFILE%\\.config\\mini-swe-agent\\smart-flash.yaml"'
  else if (id === 'generic') command = command.replaceAll('"', "'").replace("-c '", '-c "').replace(/'$/, '"')
  else command = command.replaceAll("'", '"')
  // Programs from npm are batch files whose last line ends every setlocal, and with it all of the above, unless CALL opens them.
  // CALL reads its line twice, so the arguments go through a variable.
  return { script: [...batch, ...select, 'set _sfArgs=%*', 'call ' + command.replaceAll('%', '%%') + ' %%_sfArgs%%', ''].join('\r\n') }
}

// Inside a single-quoted shell argument, use doubled apostrophes for TOML/Python
// literals on PowerShell. Windows PowerShell 5.1 drops embedded native double quotes.
function stringLiteral(shell, value) {
  return shell === 'pwsh' ? `''${value}''` : `"${value}"`
}

function checkWindow(value, lang) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
    throw new RangeError(lang === 'zh' ? '上下文窗口无效。' : 'Invalid context window')
  }
}

function gatewayPort(port, base, lang) {
  if (base === undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new RangeError(lang === 'zh' ? '端口无效。' : 'Invalid port')
  }
  const match = typeof base === 'string' ? /^http:\/\/127\.0\.0\.1:(\d{1,5})(?:\/v1)?$/.exec(base) : null
  if (base !== undefined && (!match || Number(match[1]) < 1 || Number(match[1]) > 65535)) {
    throw new RangeError(lang === 'zh' ? '基础地址无效。' : 'Invalid base URL')
  }
  return match ? Number(match[1]) : port
}

export function renderCodexLaunch({
  shell = 'sh', tokenEnvVar = 'SMART_FLASH_TOKEN', tokenEnv = tokenEnvVar, lang = 'en', model, knownWindow,
  port = 18432, base, images,
} = {}) {
  if (!['sh', 'pwsh'].includes(shell)) throw new RangeError(lang === 'zh' ? '命令行无效。' : 'Invalid client shell')
  validateTokenName(tokenEnv, lang)
  if (model !== undefined) validateModel(model, lang)
  checkWindow(knownWindow, lang)
  const select = model === undefined ? '' : " -m '" + model + "'"
  // The search tool of Codex runs at OpenAI. Only change this invocation.
  const provider = ` -c 'model_provider=${stringLiteral(shell, 'smart_flash')}'`
  const search = ` -c 'web_search=${stringLiteral(shell, 'disabled')}'`
  const viewImage = ' -c features.view_image=' + (images === true ? 'true' : 'false')
  const subagent = model === undefined ? '' : ` -c 'agents.default_subagent_model=${stringLiteral(shell, model)}'`
  // With its own GPT models in the list, the full screen of Codex turns goals off.
  const local = ' -c model_providers.smart_flash.model_catalog_url=http://127.0.0.1:' + gatewayPort(port, base, lang) + '/v1/models' +
    // An empty value keeps the token out of the commands Codex runs and out of its shell snapshots.
    ' -c shell_environment_policy.set.' + tokenEnv + '=' +
    viewImage + subagent +
    (knownWindow ? ' -c model_context_window=' + knownWindow : '')
  return launch({ shell, tokenEnv, lang }, 'codex' + provider + select + search + local)
}

const grokClear = ['XAI_API_KEY', 'GROK_CODE_XAI_API_KEY', 'XAI_API_BASE']
const googleClear = ['GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GEMINI_API_BASE_URL', 'GEMINI_CLI_CUSTOM_HEADERS']

export function renderAgentLaunch(options) {
  const { id, wire, base, model, knownWindow, maxOutputTokens } = options
  switch (id) {
    case 'claude-code':
      return launch(options, 'claude', 'ANTHROPIC_AUTH_TOKEN', {
        ANTHROPIC_BASE_URL: base,
        ANTHROPIC_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: model,
        // Sub-agents also follow the model named in the terminal or in the agent's own file. Only ours can answer here.
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1',
        CLAUDE_CODE_AUTO_MODE_MODEL: model,
        // Otherwise an address or a key under "env" in the user's settings.json replaces the ones above.
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: '1',
        CLAUDE_CODE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1',
        CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
        DISABLE_INTERLEAVED_THINKING: '1',
        // For a name it does not know Claude Code assumes 1M of context and asks for 32000 output tokens. The first number makes
        // it compact in time. The second is needed only below 32000, because output takes room from the conversation.
        ...(knownWindow && { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(knownWindow) }),
        ...(knownWindow && knownWindow < 1_000_000 && { CLAUDE_CODE_DISABLE_1M_CONTEXT: '1' }),
        ...(maxOutputTokens < 32000 && { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxOutputTokens) }),
      }, ['ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_DEFAULT_MODEL', 'CLAUDE_CODE_WEB_SEARCH_MODEL'])
    case 'gemini-cli':
      return launch(options, "gemini --model '" + model + "'", 'GEMINI_API_KEY', {
        GEMINI_CLI_AUTH_OVERRIDE: 'gemini-api-key',
        GOOGLE_GEMINI_BASE_URL: base, GEMINI_API_KEY_AUTH_MECHANISM: 'x-goog-api-key',
        GOOGLE_GENAI_API_VERSION: 'v1beta', GEMINI_GENAI_API_VERSION: 'v1beta',
      }, googleClear)
    case 'aider':
      // Aider reads .aider.conf.yml before the usual OPENAI names, but after these.
      // It also reads .env files, over the variables of the terminal. --set-env comes after those.
      return launch(options, 'aider --model openai/' + model + ' --weak-model openai/' + model + ' --editor-model openai/' + model + ' --set-env OPENAI_BASE_URL=' + base,
        'AIDER_OPENAI_API_KEY', { AIDER_OPENAI_API_BASE: base, OPENAI_BASE_URL: base })
    case 'kimi-cli':
      return launch(options, 'kimi', 'KIMI_MODEL_API_KEY', {
        KIMI_MODEL_NAME: model, KIMI_MODEL_BASE_URL: base,
        // The default type is kimi, whose thinking fields the gateway rejects.
        KIMI_MODEL_PROVIDER_TYPE: 'openai',
        ...(knownWindow && { KIMI_MODEL_MAX_CONTEXT_SIZE: String(knownWindow) }),
        ...(maxOutputTokens && { KIMI_MODEL_MAX_OUTPUT_SIZE: String(maxOutputTokens) }),
      })
    case 'grok-build':
      // Grok can use inherited xAI keys or base overrides even with a local model.
      if (grokClear.includes(options.tokenEnv.toUpperCase())) {
        throw new TypeError(options.lang === 'zh' ? '请用独立的环境变量保存网关令牌。' : 'Use a separate environment variable for the gateway token.')
      }
      // Titles, pictures, searches and suggestions may have a model of their own in config.toml. The option --model would become
      // the user's default there, and stay so after disconnecting.
      return launch(options, 'grok', undefined, Object.fromEntries(['DEFAULT', 'SESSION_SUMMARY', 'IMAGE_DESCRIPTION', 'WEB_SEARCH', 'PROMPT_SUGGESTIONS', 'SUGGESTIONS_AI']
        .map(task => ['GROK_' + task + '_MODEL', 'smart-flash'])), grokClear)
    case 'openhands':
      return launch(options, 'openhands --override-with-envs', 'LLM_API_KEY', {
        LLM_BASE_URL: base, LLM_MODEL: 'openai/' + model,
      }, ['OPENAI_API_KEY'])
    case 'cline':
      // Cline normally joins a background process that keeps the provider and the key it was started with, often those of the user.
      // With a data folder of its own it does not. The servers and choices the user already has stay in use.
      return launch(options, 'cline --provider openai-compatible --model ' + model, 'OPENAI_API_KEY', {
        CLINE_SANDBOX: '1', CLINE_SANDBOX_DATA_DIR: { home: '.cline/data-smart-flash' },
        CLINE_MCP_SETTINGS_PATH: { home: '.cline/data/settings/cline_mcp_settings.json' },
        CLINE_GLOBAL_SETTINGS_PATH: { home: '.cline/data/settings/global-settings.json' },
      }, ['CLINE_DIR', 'CLINE_DATA_DIR', 'CLINE_PROVIDER_SETTINGS_PATH'])
    case 'copilot-cli': return renderCopilotLaunch(options)
    case 'openclaude': {
      const common = {
        OPENCLAUDE_DISABLE_TERMINAL_TITLE: '1',
        OPENCLAUDE_DISABLE_AGENT_PROGRESS_SUMMARIES: '1',
        OPENCLAUDE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        ENABLE_TOOL_SEARCH: '0',
      }
      if (wire === 'chat' || wire === 'responses') {
        return launch(options, 'openclaude', 'OPENAI_API_KEY', {
          OPENCLAUDE_USE_OPENAI: '1', OPENAI_BASE_URL: base, OPENAI_MODEL: model,
          ...(wire === 'responses' && { OPENAI_API_FORMAT: 'responses' }),
          ...(knownWindow && { OPENCLAUDE_OPENAI_CONTEXT_WINDOWS: { json: { [model]: knownWindow } } }),
          ...(maxOutputTokens && { OPENCLAUDE_OPENAI_MAX_OUTPUT_TOKENS: { json: { [model]: maxOutputTokens } } }),
          ...common,
        }, ['OPENCLAUDE_USE_GEMINI', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', ...(wire === 'chat' ? ['OPENAI_API_FORMAT'] : [])])
      }
      if (wire !== 'messages') throw new RangeError('UNSUPPORTED_WIRE')
      const ci = options.shell === 'pwsh' ? openClaudeCIPwsh : openClaudeCI
      return launch(options, ci + '\nopenclaude', 'ANTHROPIC_AUTH_TOKEN', {
        ANTHROPIC_BASE_URL: base, ANTHROPIC_MODEL: model,
        ...(knownWindow && { OPENCLAUDE_MAX_CONTEXT_TOKENS: String(knownWindow) }),
        ...(maxOutputTokens && { OPENCLAUDE_MAX_OUTPUT_TOKENS: String(maxOutputTokens) }),
        ...common,
      }, ['ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'OPENCLAUDE_USE_OPENAI', 'OPENCLAUDE_USE_GEMINI'])
    }
    case 'ironclaw':
      if (wire === 'messages') {
        return launch(options, 'ironclaw', 'ANTHROPIC_API_KEY', {
          LLM_BACKEND: 'anthropic', ANTHROPIC_BASE_URL: base, ANTHROPIC_MODEL: model, ANTHROPIC_CACHE_RETENTION: 'none',
        }, ['ANTHROPIC_AUTH_TOKEN', 'LLM_API_KEY', 'LLM_BASE_URL'])
      }
      return launch(options, 'ironclaw', 'LLM_API_KEY', {
        LLM_BACKEND: 'openai_compatible', LLM_BASE_URL: base, LLM_MODEL: model, LLM_REQUEST_TIMEOUT_SECS: '180',
      }, ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY'])
  }
}

// Start an interactive SDK session without making an inference request.
export function renderSdkLaunch(options) {
  const { wire, shell, tokenEnv, endpoint, base, model } = options
  const ref = shell === 'pwsh' ? '$env:' + tokenEnv : '${' + tokenEnv + '}'
  const httpOptions = `{${stringLiteral(shell, 'api_version')}:${stringLiteral(shell, 'v1beta')}}`
  const [label, header, key, settings, clear, init, method] = {
    chat: ['OpenAI Chat', 'Authorization: Bearer ', 'OPENAI_API_KEY', { OPENAI_BASE_URL: base }, [],
      'from openai import OpenAI; client = OpenAI()', 'chat.completions.create'],
    responses: ['OpenAI Responses', 'Authorization: Bearer ', 'OPENAI_API_KEY', { OPENAI_BASE_URL: base }, [],
      'from openai import OpenAI; client = OpenAI()', 'responses.create'],
    messages: ['Anthropic Messages', 'x-api-key: ', 'ANTHROPIC_API_KEY', { ANTHROPIC_BASE_URL: base },
      ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS'], 'from anthropic import Anthropic; client = Anthropic()', 'messages.create'],
    gemini: ['Google Gemini', 'x-goog-api-key: ', 'GEMINI_API_KEY', { GOOGLE_GEMINI_BASE_URL: base }, googleClear,
      `from google import genai; client = genai.Client(http_options=${httpOptions})`, 'models.generate_content'],
  }[wire]
  const command = `python -i -c '${init}; model = ${stringLiteral(shell, model)}; generate = client.${method}'`
  return ['# ' + label + ' POST ' + endpoint, '# ' + header + ref,
    launch(options, command, key, settings, clear)].join('\n')
}

export const COPILOT_CLEAR = Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN', 'COPILOT_GITHUB_TOKEN'])

// Copilot CLI BYOK runs zero-disk on chat, responses, and messages when ambient GitHub tokens are cleared.
// COPILOT_PROVIDER_TYPE=google targets /interactions (incompatible with :generateContent).
export function renderCopilotLaunch({
  shell = 'sh', wire = 'chat', port = 18432, base, model = 'deepseek-v4.1-flash-1214',
  tokenEnvVar = 'SMART_FLASH_TOKEN', tokenEnv = tokenEnvVar, knownWindow, maxOutputTokens, images, lang = 'en',
} = {}) {
  if (!['sh', 'pwsh'].includes(shell)) throw new RangeError(lang === 'zh' ? '命令行无效。' : 'Invalid client shell')
  if (!['chat', 'responses', 'messages'].includes(wire)) {
    const msg = lang === 'zh'
      ? 'Copilot CLI BYOK 仅支持 chat、responses、messages（COPILOT_PROVIDER_TYPE=google 使用 /interactions，不兼容 :generateContent）。'
      : 'Copilot CLI BYOK supports chat, responses, and messages only (COPILOT_PROVIDER_TYPE=google uses /interactions, incompatible with :generateContent).'
    throw Object.assign(new RangeError('UNSUPPORTED_WIRE: ' + msg), { code: 'UNSUPPORTED_WIRE' })
  }
  validateTokenName(tokenEnv, lang)
  validateModel(model, lang)
  checkWindow(knownWindow, lang)
  if (COPILOT_CLEAR.includes(tokenEnv.toUpperCase())) {
    throw new TypeError(lang === 'zh' ? '请用独立的环境变量保存网关令牌。' : 'Use a separate environment variable for the gateway token.')
  }
  gatewayPort(port, base, lang)
  if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)) {
    throw new RangeError(lang === 'zh' ? '输出上限无效。' : 'Invalid output limit')
  }
  const origin = 'http://127.0.0.1:' + port
  const resolvedBase = base ?? (wire === 'messages' ? origin : origin + '/v1')
  const settings = {
    COPILOT_OFFLINE: 'true',
    COPILOT_PROVIDER_BASE_URL: resolvedBase,
    COPILOT_PROVIDER_TYPE: wire === 'messages' ? 'anthropic' : 'openai',
    ...(wire !== 'messages' && { COPILOT_PROVIDER_WIRE_API: wire === 'chat' ? 'completions' : 'responses' }),
    COPILOT_MODEL: model,
    ...(knownWindow && { COPILOT_PROVIDER_MAX_PROMPT_TOKENS: String(knownWindow - (maxOutputTokens ?? 0)) }),
    ...(maxOutputTokens !== undefined && { COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: String(maxOutputTokens) }),
    // Without it Copilot leaves out the pictures its own tools return.
    ...(images === true && { COPILOT_PROVIDER_VISION: 'true' }),
  }
  return launch({ shell, tokenEnv, lang }, 'copilot', 'COPILOT_PROVIDER_API_KEY', settings, [...COPILOT_CLEAR])
}
