import { existsSync as defaultExistsSync, realpathSync as defaultRealpathSync } from 'node:fs'
import { homedir as defaultHomedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DSH_HOME_DIR_NAME = '.dsh'
export const DSH_HOME_ENV = 'DSH_HOME'

function pathFor(platform) {
  return platform === 'win32' ? win32 : posix
}

function expandTilde(raw, home, pathMod) {
  if (raw === '~') return home
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return pathMod.join(home, raw.slice(2))
  return raw
}

/** Resolve DSH user data root: explicit configured > non-blank $DSH_HOME > ~/.dsh on all 3 OSes. */
export function resolveDshDataDir(opts = {}) {
  const platform = opts.platform ?? process.platform
  const pathMod = pathFor(platform)
  const env = opts.env ?? process.env
  const home = opts.homedir ?? defaultHomedir()
  if (opts.configured !== undefined && !opts.configured.trim()) throw new TypeError('DSH data directory cannot be blank')
  const selected = opts.configured ?? (env[DSH_HOME_ENV]?.trim() || pathMod.join(home, DSH_HOME_DIR_NAME))
  return pathMod.resolve(expandTilde(selected, home, pathMod))
}

/** Standalone configuration is independent of the host's DSH_HOME. */
export function resolveConfigDir(opts = {}) {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const home = opts.homedir ?? defaultHomedir()
  if (platform === 'win32') {
    const roaming = env.APPDATA?.trim() || win32.join(home, 'AppData', 'Roaming')
    return win32.join(roaming, 'Smart Flash')
  }
  if (platform === 'darwin') return posix.join(home, 'Library', 'Application Support', 'Smart Flash')
  const xdg = env.XDG_CONFIG_HOME
  return posix.join(xdg && posix.isAbsolute(xdg) ? xdg : posix.join(home, '.config'), 'smart-flash')
}

export function resolveSmartFlashPaths(opts = {}) {
  const platform = opts.platform ?? process.platform
  const pathMod = pathFor(platform)
  const dshHome = resolveDshDataDir(opts)
  const stateDir = pathMod.join(dshHome, 'state', 'smart-flash-subscriptions')
  return { configDir: resolveConfigDir(opts), dshHome, stateDir, logsDir: pathMod.join(stateDir, 'logs') }
}

/** Return ordered cross-platform candidate paths for the DSH CLI binary. */
export function resolveDshCliCandidates(opts = {}) {
  const platform = opts.platform ?? process.platform
  const p = pathFor(platform)
  const env = opts.env ?? process.env
  const home = opts.homedir ?? defaultHomedir()
  const out = []
  const add = item => { if (item && !out.includes(item)) out.push(item) }
  const pathEntries = (sep, raw) => String(raw ?? '').split(sep).map(s => s.trim()).filter(Boolean)

  if (platform === 'win32') {
    const addBin = dir => {
      add(p.join(dir, 'dsh.cmd'))
      add(p.join(dir, 'dsh.exe'))
    }
    const addInstall = dir => addBin(p.join(dir, 'resources', 'runtime', 'cli', 'bin'))
    if (opts.installDir) addInstall(opts.installDir)
    if (env.LOCALAPPDATA) addInstall(p.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'))
    if (env.ProgramFiles) addInstall(p.join(env.ProgramFiles, 'DeepSeek Harness'))
    for (const dir of pathEntries(';', env.Path || env.PATH)) addBin(dir)
    return out
  }

  if (platform === 'darwin') {
    if (opts.installDir) {
      add(p.join(opts.installDir, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
      add(p.join(opts.installDir, 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
    }
    add('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
    add(p.join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
    for (const dir of pathEntries(':', env.PATH)) add(p.join(dir, 'dsh'))
    return out
  }

  if (opts.installDir) add(p.join(opts.installDir, 'resources', 'runtime', 'cli', 'bin', 'dsh'))
  for (const dir of pathEntries(':', env.PATH)) add(p.join(dir, 'dsh'))
  if (env.APPDIR) add(p.join(env.APPDIR, 'resources', 'runtime', 'cli', 'bin', 'dsh'))
  add(p.join(home, '.local', 'bin', 'dsh'))
  add(p.join(home, 'Applications', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh'))
  add('/opt/DeepSeek Harness/resources/runtime/cli/bin/dsh')
  add('/opt/deepseek-harness/resources/runtime/cli/bin/dsh')
  add('/usr/local/bin/dsh')
  add('/usr/bin/dsh')
  return out
}

export function resolveDshCliPath(opts = {}) {
  const exists = opts.existsSync ?? defaultExistsSync
  return resolveDshCliCandidates(opts).find(candidate => {
    try { return Boolean(exists(candidate)) } catch { return false }
  })
}

/** Resolve DSH host app package dir across flat, Windows/Linux resources/, and macOS .app layouts. */
export function resolveDshAppDir(installDir, opts = {}) {
  if (!installDir?.trim()) return undefined
  const platform = opts.platform ?? process.platform
  const p = pathFor(platform)
  const exists = opts.existsSync ?? defaultExistsSync
  const abs = p.resolve(installDir)
  const candidates = [abs, p.join(abs, 'resources', 'app', 'dsh'), p.join(abs, 'Contents', 'Resources', 'app', 'dsh')]
  return candidates.find(dir => { try { return Boolean(exists(p.join(dir, 'package.json'))) } catch { return false } })
}

/** Symlink-safe & Windows-case-safe CLI entrypoint check (fixes log-summary.mjs:262 on macOS/Linux). */
export function isMainEntrypoint(metaUrl, argv1 = process.argv[1], opts = {}) {
  if (!metaUrl || !argv1) return false
  const platform = opts.platform ?? process.platform
  const p = pathFor(platform)
  const real = opts.realpathSync ?? defaultRealpathSync
  const canon = target => { try { return real(target) } catch { return p.resolve(target) } }
  const entryPath = metaUrl.startsWith('file:') ? fileURLToPath(metaUrl, { windows: platform === 'win32' }) : metaUrl
  const a = canon(argv1)
  const b = canon(entryPath)
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}
