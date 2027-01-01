import { userInfo } from 'node:os'
import { posix, win32 } from 'node:path'
import { listHarnesses } from '../../subscription/harness/templates/catalog.mjs'
import { write30Target } from './write30-targets.mjs'

export const WRITE30_PROMOTED = Object.freeze(['zed', 'openclaw', 'nanobot', 'zeroclaw', 'aider'])
export const EOL_IDS = Object.freeze(listHarnesses().filter(row => row.retired).map(row => row.id))
export const SCAN_INTEGRATION_MODES = Object.freeze(['write-25', 'env-launcher', 'bridge-mcp', 'acp', 'eol-legacy'])

const WRITE30_SET = new Set(WRITE30_PROMOTED)
const clean = value => (typeof value === 'string' && value.trim() ? value.trim() : '')

/** Match the writers' account root. Keep the Windows F-09 fallback for an empty HOME. */
export function resolveScanHome({ home, env = process.env, platform = process.platform } = {}) {
  if (clean(home)) return home
  if (platform === 'win32' && env.HOME === '' && clean(env.USERPROFILE)) return env.USERPROFILE
  return userInfo().homedir
}

function makeBases(root, env, platform) {
  const p = platform === 'win32' ? win32 : posix, win = platform === 'win32', mac = platform === 'darwin'
  const pick = (raw, fallback, label) => (clean(raw) ? { dir: clean(raw), label } : fallback)
  const home = { dir: root, label: '~' }
  const xdg = pick(env.XDG_CONFIG_HOME, { dir: p.join(root, '.config'), label: '~/.config' }, '$XDG_CONFIG_HOME')
  const xdgData = pick(env.XDG_DATA_HOME, { dir: p.join(root, '.local', 'share'), label: '~/.local/share' }, '$XDG_DATA_HOME')
  const appData = pick(env.APPDATA, { dir: p.join(root, 'AppData', 'Roaming'), label: '%APPDATA%' }, '%APPDATA%')
  const localData = pick(env.LOCALAPPDATA, { dir: p.join(root, 'AppData', 'Local'), label: '%LOCALAPPDATA%' }, '%LOCALAPPDATA%')
  const macSup = { dir: p.join(root, 'Library', 'Application Support'), label: '~/Library/Application Support' }
  const macPref = { dir: p.join(root, 'Library', 'Preferences'), label: '~/Library/Preferences' }
  const app = win ? appData : mac ? macSup : xdg
  const sub = (base, ...segs) => ({ dir: p.join(base.dir, ...segs), label: [base.label, ...segs].join('/') })
  const at = (base, ...segs) => ({ path: p.join(base.dir, ...segs), display: [base.label, ...segs].join('/') })
  return { p, win, mac, home, xdg, xdgData, appData, localData, macPref, app, sub, at }
}

function write30Probe(id, bins, root, env, platform) {
  const p = platform === 'win32' ? win32 : posix
  const extraFiles = id === 'aider' ? [p.join(root, '.aider.conf.yml')] : []
  const run = useEnv => {
    const t = write30Target(id, { env: useEnv, platform, homedir: root })
    const files = [t.file, ...t.guards, ...extraFiles]
    return {
      bins, files, dirs: id === 'aider' ? [] : [t.directory],
      fileDisplays: files.map(file => posix.join(posix.dirname(t.display), p.basename(file))),
      sharedMcpFiles: [], configDisplay: t.display, unsafeEnv: false, outsideHome: false,
    }
  }
  const fail = (unsafeEnv, outsideHome = false) => ({
    bins, files: [], fileDisplays: [], dirs: [], sharedMcpFiles: [], configDisplay: undefined, unsafeEnv, outsideHome,
  })
  const classifyUnsafe = () => {
    try { run({}); return fail(false, true) } catch { return fail(true, false) }
  }
  try { return run(env) }
  catch (err) {
    if (err?.code === 'CONFIG_UNSAFE') return classifyUnsafe()
    const baseEnv = Object.fromEntries(['XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA']
      .map(k => [k, clean(env[k])]).filter(([, v]) => v))
    try { return run(baseEnv) }
    catch (inner) { return inner?.code === 'CONFIG_UNSAFE' ? classifyUnsafe() : fail(false, false) }
  }
}

function buildProbeSpecs(root, env, platform) {
  const { win, mac, home, xdg, xdgData, appData, localData, macPref, app, sub, at } = makeBases(root, env, platform)
  const codexBase = clean(env.CODEX_HOME) ? { dir: clean(env.CODEX_HOME), label: '$CODEX_HOME' } : sub(home, '.codex')
  const hermesBase = clean(env.HERMES_HOME) ? { dir: clean(env.HERMES_HOME), label: '$HERMES_HOME' }
    : win ? sub(localData, 'hermes') : sub(home, '.hermes')
  const gooseBase = win ? sub(appData, 'Block', 'goose', 'config') : sub(xdg, 'goose')
  const nanoBase = sub(win ? appData : mac ? macPref : xdg, 'nanocoder')
  const nvimData = win ? sub(localData, 'nvim-data') : sub(xdgData, 'nvim')
  const pack = (bins, files = [], dirs = [], sharedMcp = []) => ({
    bins, files: files.map(x => x.path), fileDisplays: files.map(x => x.display),
    dirs: dirs.map(x => x.path),
    sharedMcpFiles: sharedMcp.map(x => x.path), configDisplay: files[0]?.display ?? dirs[0]?.display, unsafeEnv: false, outsideHome: false,
  })
  const baseFile = (bins, base, file) => pack(bins, [at(base, file)], [at(base)])
  const dot = (bins, folder, file) => baseFile(bins, sub(home, folder), file)
  const mcphub = at(xdg, 'mcphub', 'servers.json'), junieMcp = at(home, '.junie', 'mcp', 'mcp.json')
  const w30 = (id, bins) => write30Probe(id, bins, root, env, platform)
  return {
    'claude-code': pack(['claude'], [at(home, '.claude', 'settings.json'), at(home, '.claude.json')], [at(home, '.claude')]),
    'codex-cli': baseFile(['codex'], codexBase, 'config.toml'),
    'gemini-cli': pack(['gemini'], [at(home, '.gemini', 'settings.json')]),
    opencode: pack(['opencode'], ['opencode.json', 'opencode.jsonc', 'config.json'].map(f => at(xdg, 'opencode', f)), [at(xdg, 'opencode')]),
    crush: pack(['crush'], [at(xdg, 'crush', 'crush.json'), at(xdg, 'crush', 'crushrc'), at(win ? localData : xdgData, 'crush', 'crush.json')], [at(xdg, 'crush')]),
    goose: pack(['goose'], [at(gooseBase, 'custom_providers', 'smart_flash.json'), at(gooseBase, 'config.yaml')], [at(gooseBase)]),
    aider: w30('aider', ['aider']),
    'qwen-code': dot(['qwen'], '.qwen', 'settings.json'),
    droid: pack(['droid'], [at(home, '.factory', 'settings.json'), at(home, '.factory', 'settings.local.json')], [at(home, '.factory')]),
    pi: pack(['pi'], [at(home, '.pi', 'agent', 'models.json'), at(home, '.pi', 'agent', 'mcp.json')], [at(home, '.pi', 'agent')]),
    openhands: dot(['openhands'], '.openhands', 'config.toml'),
    plandex: pack(['plandex'], [], [at(home, '.plandex-home'), at(home, '.plandex')]),
    'mistral-vibe': pack(['vibe'], [at(home, '.vibe', 'config.d', 'smart-flash.toml'), at(home, '.vibe', 'config.toml')], [at(home, '.vibe')]),
    hermes: baseFile(['hermes'], hermesBase, 'config.yaml'),
    'oh-my-pi': pack(['omp'], ['models.yml', 'models.yaml', 'models.json'].map(f => at(home, '.omp', 'agent', f)), [at(home, '.omp', 'agent')]),
    'kimi-cli': pack(['kimi', 'kimi-code'], [at(home, '.kimi-code', 'config.toml'), at(home, '.kimi', 'config.toml')], [at(home, '.kimi-code')]),
    forgecode: pack(['forge', 'forgecode'], [at(home, 'forge.yaml')], [at(home, '.forge'), at(xdg, 'forge')]),
    'letta-code': dot(['letta'], '.letta', 'settings.json'),
    codebuddy: pack(['codebuddy'], [at(home, '.codebuddy', 'models.json'), at(home, '.codebuddy', 'mcp.json')], [at(home, '.codebuddy')]),
    iflow: dot(['iflow'], '.iflow', 'settings.json'),
    'junie-cli': pack(['junie'], [at(home, '.junie', 'models', 'smart-flash.json')], [at(home, '.junie', 'models')], [junieMcp]),
    'command-code': dot(['command-code'], '.commandcode', 'providers.json'),
    'mimo-code': pack(['mimo', 'mimocode', 'mimo-code'], [at(xdg, 'mimocode', 'mimocode.jsonc'), at(xdg, 'mimocode', 'mimocode.json'), at(xdg, 'mimocode', 'config.json'), at(home, '.mimocode', 'mimocode.jsonc'), at(home, '.mimocode', 'mimocode.json')], [at(xdg, 'mimocode'), at(home, '.mimocode')]),
    'grok-build': dot(['grok'], '.grok', 'config.toml'),
    codewhale: pack(['codewhale'], [at(home, '.codewhale', 'config.toml'), at(home, '.deepseek', 'config.toml')], [at(home, '.codewhale')]),
    nanocoder: baseFile(['nanocoder'], nanoBase, 'agents.config.json'),
    cline: pack(['cline'], [at(home, '.cline', 'data-smart-flash', 'settings', 'providers.json')], [at(home, '.cline')], [at(app, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json')]),
    'open-interpreter': dot(['interpreter'], '.openinterpreter', 'config.toml'),
    deepagents: dot(['dcode', 'deepagents-code'], '.deepagents', 'config.toml'),
    jcode: dot(['jcode'], '.jcode', 'config.toml'),
    openclaude: pack(['openclaude'], [at(home, '.openclaude', 'settings.json'), at(home, '.openclaude.json')], [at(home, '.openclaude')]),
    'gajae-code': pack(['gjc', 'gajae-code'], [at(home, '.gjc', 'agent', 'models.yml'), at(home, '.gjc', 'agent', 'config.yml')], [at(home, '.gjc', 'agent')]),
    'docker-agent': baseFile(['docker-agent', 'cagent'], sub(home, '.config', 'cagent'), 'config.yaml'),
    octofriend: pack(['octo', 'octofriend'], [at(home, '.config', 'octofriend', 'octofriend.json5')], [at(home, '.config', 'octofriend')]),
    'mini-swe-agent': pack(['mini', 'mini-extra'], [at(home, '.config', 'mini-swe-agent', 'smart-flash.yaml'), at(home, '.config', 'mini-swe-agent', '.env')], [at(home, '.config', 'mini-swe-agent')]),
    'roo-code': pack([], [], [at(home, '.roo'), at(app, 'Code', 'User', 'globalStorage', 'rooveterinaryinc.roo-cline')]),
    'zoo-code': pack([], [], [at(app, 'Code', 'User', 'globalStorage', 'zoo-code-org.zoo-code')]),
    'kilo-code': pack(['kilo', 'kilocode'], ['kilo.json', 'kilo.jsonc', 'config.json'].map(f => at(xdg, 'kilo', f)), [at(xdg, 'kilo'), at(home, '.kilo'), at(home, '.kilocode')]),
    continue: dot([], '.continue', 'config.yaml'),
    'copilot-byok': pack(['code'], [at(app, 'Code', 'User', 'chatLanguageModels.json')], [at(app, 'Code', 'User')], [at(app, 'Code', 'User', 'mcp.json')]),
    'jetbrains-ai': pack([], [], [at(app, 'JetBrains')], [junieMcp]),
    'avante-nvim': pack([], [], [at(nvimData, 'lazy', 'avante.nvim')], [mcphub]),
    'codecompanion-nvim': pack([], [], [at(nvimData, 'lazy', 'codecompanion.nvim')], [mcphub]),
    gptel: pack([], [], [at(home, '.emacs.d', 'elpa', 'gptel'), at(xdg, 'emacs', 'elpa', 'gptel'), at(home, '.emacs.d', 'straight', 'repos', 'gptel')]),
    zed: w30('zed', ['zed', 'zeditor']),
    void: pack(['void'], [at(app, 'Void', 'User', 'settings.json'), at(home, '.void', 'mcp.json'), at(home, '.void', 'mcp_servers.json')], [at(app, 'Void'), at(home, '.void')]),
    trae: pack(['trae'], [at(app, 'Trae', 'User', 'mcp.json')], [at(app, 'Trae')]),
    't3-code': pack(['t3', 't3-code'], [], [at(home, '.t3'), at(app, 'T3 Code')]),
    qoder: dot(['qoder', 'qodercli'], '.qoder', 'settings.json'),
    toad: pack(['toad'], [], [at(xdg, 'toad')]),
    warp: dot(['warp', 'warp-cli'], '.warp', '.mcp.json'),
    openclaw: w30('openclaw', ['openclaw']),
    generic: pack([]),
    nanoclaw: dot(['nanoclaw'], '.nanoclaw', 'config.json'),
    zeroclaw: w30('zeroclaw', ['zeroclaw']),
    'cherry-studio': pack([], [], [at(app, 'CherryStudio')]),
    nanobot: w30('nanobot', ['nanobot']),
    picoclaw: dot(['picoclaw'], '.picoclaw', 'config.json'),
    ironclaw: dot(['ironclaw'], '.ironclaw', 'config.toml'),
    nullclaw: dot(['nullclaw'], '.nullclaw', 'config.json'),
    qwenpaw: dot(['qwenpaw', 'copaw'], '.qwenpaw', 'config.json'),
    workbuddy: dot(['workbuddy'], '.workbuddy', 'models.json'),
    amp: baseFile(['amp'], sub(xdg, 'amp'), 'settings.json'),
    augment: dot(['auggie'], '.augment', 'settings.json'),
    cursor: dot(['cursor'], '.cursor', 'mcp.json'),
    windsurf: baseFile(['windsurf'], sub(home, '.codeium', 'windsurf'), 'mcp_config.json'),
    kiro: pack(['kiro', 'kiro-cli'], [at(home, '.kiro', 'settings', 'mcp.json')], [at(home, '.kiro')]),
    antigravity: baseFile(['agy', 'antigravity'], sub(home, '.gemini', 'config'), 'mcp_config.json'),
    'copilot-cli': dot(['copilot'], '.copilot', 'mcp-config.json'),
    'rovo-dev': dot(['acli', 'rovodev'], '.rovodev', 'mcp.json'),
    'amazon-q': baseFile(['qchat', 'amazon-q'], sub(home, '.aws', 'amazonq'), 'mcp.json'),
    'claude-desktop': baseFile([], sub(app, 'Claude'), 'claude_desktop_config.json'),
  }
}

const classifyMode = row => row.retired ? 'eol-legacy'
  : (row.patch || WRITE30_SET.has(row.id)) ? 'write-25'
    : row.transport === 'bridge-mcp' ? 'bridge-mcp'
      : row.transport === 'acp' ? 'acp' : 'env-launcher'

const nextCommandFor = (id, mode) => mode === 'write-25' ? 'smart-flash init ' + id + ' --write'
  : mode === 'bridge-mcp' ? 'dsh-bridge init ' + id : 'smart-flash init ' + id

/** Build deterministic read-only probes for every canonical harness. Pure; touches zero disk. */
export function buildScanCatalog({ home, env, platform = process.platform, lang = 'en' } = {}) {
  const effectiveEnv = env ?? (home !== undefined ? {} : process.env)
  const root = resolveScanHome({ home, env: effectiveEnv, platform })
  const specs = buildProbeSpecs(root, effectiveEnv, platform)
  return Object.freeze(listHarnesses({ lang: lang === 'zh' ? 'zh' : 'en' }).map(row => {
    const spec = specs[row.id]
    if (!spec) throw new Error('Missing scan probe definition for harness: ' + row.id)
    const mode = classifyMode(row)
    return Object.freeze({
      id: row.id, label: row.label, category: row.category, mode, eol: mode === 'eol-legacy',
      bins: Object.freeze([...spec.bins]), files: Object.freeze([...spec.files]),
      fileDisplays: Object.freeze(spec.fileDisplays),
      dirs: Object.freeze([...spec.dirs]), sharedMcpFiles: Object.freeze([...spec.sharedMcpFiles]),
      ...(spec.configDisplay && { configDisplay: spec.configDisplay }),
      unsafeEnv: Boolean(spec.unsafeEnv), outsideHome: Boolean(spec.outsideHome), nextCommand: nextCommandFor(row.id, mode),
    })
  }))
}

export const getScanProbe = (id, opts = {}) => buildScanCatalog(opts).find(entry => entry.id === id)
