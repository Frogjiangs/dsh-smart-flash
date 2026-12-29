import { requireOption } from './usage.mjs'

// Checked against official docs and source on 2026-12-28. Nothing here touches the disk.
export function communityTarget(id, { p, root, env, platform, absolute }) {
  const windows = platform === 'win32'
  const home = { at: root, label: '~' }
  const xdg = () => env.XDG_CONFIG_HOME
    ? { at: absolute(env.XDG_CONFIG_HOME), label: '$XDG_CONFIG_HOME' }
    : { at: p.join(root, '.config'), label: '~/.config' }
  const roaming = () => ({
    at: env.APPDATA ? absolute(env.APPDATA) : p.join(root, 'AppData', 'Roaming'), label: '%APPDATA%',
  })
  const target = (base, folders, name, extra) => ({
    directory: p.join(base.at, ...folders), name, display: [base.label, ...folders].join('/') + '/', ...extra,
  })
  const free = ok => requireOption(ok, 'CONFIG_CONFLICT')
  const refuse = (...names) => free(!names.some(name => env[name]))
  // Command Code and Codewhale read HOME before USERPROFILE, even on Windows.
  const sameHome = value => free(value === undefined || !p.relative(root, absolute(value)))

  switch (id) {
    case 'goose':
      refuse('GOOSE_PATH_ROOT')
      return windows ? target(roaming(), ['Block', 'goose', 'config', 'custom_providers'], 'smart_flash.json')
        : target(xdg(), ['goose', 'custom_providers'], 'smart_flash.json')
    case 'mistral-vibe':
      refuse('VIBE_HOME', 'VIBE_PROVIDERS', 'VIBE_MODELS')
      return target(home, ['.vibe', 'config.d'], 'smart-flash.toml', {
        guardFiles: [p.join(root, '.vibe', 'config.toml')],
      })
    case 'junie-cli':
      refuse('JUNIE_HOME')
      free(/^true$/i.test(env.JUNIE_MODEL_DEFAULT_LOCATIONS || 'true'))
      return target(home, ['.junie', 'models'], 'smart-flash.json')
    case 'kilo-code': {
      refuse('KILO_CONFIG', 'KILO_CONFIG_DIR', 'KILO_CONFIG_CONTENT')
      const base = xdg(), legacy = ['opencode.json', 'opencode.jsonc']
      return target(base, ['kilo'], 'kilo.json', {
        alternatives: ['kilo.jsonc'],
        competing: legacy.map(file => p.join(base.at, 'kilo', file)),
        // Kilo merges config.json first and the home folders last.
        guardFiles: [p.join(base.at, 'kilo', 'config.json'), ...['.kilocode', '.kilo'].flatMap(folder =>
          ['kilo.json', 'kilo.jsonc', ...legacy].map(file => p.join(root, folder, file)))],
      })
    }
    case 'command-code':
      sameHome(env.HOME || env.USERPROFILE)
      return target(home, ['.commandcode'], 'providers.json')
    case 'crush': {
      refuse('CRUSH_GLOBAL_CONFIG', 'CRUSH_GLOBAL_DATA')
      const base = xdg()
      const data = env.XDG_DATA_HOME ? absolute(env.XDG_DATA_HOME)
        : !windows ? p.join(root, '.local', 'share')
          : env.LOCALAPPDATA ? absolute(env.LOCALAPPDATA) : p.join(root, 'AppData', 'Local')
      return target(base, ['crush'], 'crush.json', {
        competing: [p.join(base.at, 'crush', 'crushrc')],
        // Crush saves its own choices here and merges them over crush.json.
        guardFiles: [p.join(data, 'crush', 'crush.json')],
      })
    }
    case 'mimo-code':
      refuse('MIMOCODE_HOME', 'MIMOCODE_CONFIG_DIR', 'MIMOCODE_CONFIG', 'MIMOCODE_CONFIG_CONTENT')
      free(!/^(?:true|1)$/i.test(env.MIMOCODE_MIMO_ONLY ?? ''))
      return target(xdg(), ['mimocode'], 'mimocode.jsonc', {
        alternatives: ['mimocode.json', 'config.json'],
        guardFiles: ['mimocode.json', 'mimocode.jsonc'].map(file => p.join(root, '.mimocode', file)),
      })
    case 'kimi-cli':
      refuse('KIMI_CODE_HOME')
      return target(home, ['.kimi-code'], 'config.toml')
    case 'codewhale':
      refuse('CODEWHALE_HOME', 'CODEWHALE_CONFIG_PATH', 'DEEPSEEK_CONFIG_PATH')
      sameHome(env.HOME || env.USERPROFILE)
      return target(home, ['.codewhale'], 'config.toml', {
        guardFiles: [p.join(root, '.deepseek', 'config.toml')],
      })
    case 'qwen-code':
      refuse('QWEN_HOME')
      return target(home, ['.qwen'], 'settings.json')
    case 'droid':
      return target(home, ['.factory'], 'settings.json', {
        guardFiles: [p.join(root, '.factory', 'settings.local.json')],
      })
    case 'codebuddy':
      refuse('CODEBUDDY_CONFIG_DIR')
      return target(home, ['.codebuddy'], 'models.json')
    case 'nanocoder': {
      refuse('NANOCODER_CONFIG_DIR', 'NANOCODER_PROVIDERS', 'NANOCODER_PROVIDERS_FILE')
      const mac = platform === 'darwin'
      // Nanocoder treats an empty base as the current directory instead of unset.
      free(mac || env[windows ? 'APPDATA' : 'XDG_CONFIG_HOME'] !== '')
      const base = windows ? roaming()
        : mac ? { at: p.join(root, 'Library', 'Preferences'), label: '~/Library/Preferences' } : xdg()
      return target(base, ['nanocoder'], 'agents.config.json')
    }
    case 'cline':
      refuse('CLINE_DIR', 'CLINE_DATA_DIR', 'CLINE_PROVIDER_SETTINGS_PATH')
      return target(home, ['.cline', 'data-smart-flash', 'settings'], 'providers.json')
    case 'copilot-byok': {
      refuse('VSCODE_PORTABLE', 'VSCODE_APPDATA')
      const base = windows ? roaming() : platform === 'darwin'
        ? { at: p.join(root, 'Library', 'Application Support'), label: '~/Library/Application Support' } : xdg()
      return target(base, ['Code', 'User'], 'chatLanguageModels.json')
    }
    case 'open-interpreter':
      refuse('INTERPRETER_HOME')
      return target(home, ['.openinterpreter'], 'config.toml')
    case 'deepagents':
      refuse('DEEPAGENTS_HOME')
      return target(home, ['.deepagents'], 'config.toml')
    case 'jcode':
      refuse('JCODE_HOME')
      return target(home, ['.jcode'], 'config.toml')
    case 'gajae-code':
      refuse('GJC_HOME', 'GJC_CONFIG_DIR', 'GJC_AGENT_DIR', 'GJC_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'PI_CODING_AGENT_DIR')
      sameHome((windows ? env.USERPROFILE : env.HOME) || undefined)
      return target(home, ['.gjc', 'agent'], 'models.yml')
    case 'docker-agent':
      refuse('DOCKER_AGENT_CONFIG_DIR', 'CAGENT_CONFIG_DIR')
      return target(home, ['.config', 'cagent'], 'config.yaml')
    case 'octofriend':
      return target(home, ['.config', 'octofriend'], 'octofriend.json5')
    case 'mini-swe-agent':
      refuse('MSWEA_MINI_CONFIG_PATH')
      return target(home, ['.config', 'mini-swe-agent'], 'smart-flash.yaml')
    case 'nullclaw':
      refuse('NULLCLAW_HOME', 'NULLCLAW_CONFIG')
      return target(home, ['.nullclaw'], 'config.json')
    default:
      return requireOption(false, 'WRITE_UNSUPPORTED')
  }
}
