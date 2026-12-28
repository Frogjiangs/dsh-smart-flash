import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
} from 'node:fs'
import { posix, win32 } from 'node:path'
import { userInfo } from 'node:os'
import { maxBytes } from './config-patch.mjs'
import { isWrite30 } from '../../subscription/harness/templates/write30-recipes.mjs'
import { checkWrite30Directories, snapshotWrite30, write30Target } from './write30-targets.mjs'
import { formats, requireOption, withWriteErrors } from './usage.mjs'
import { isCommunity } from '../../subscription/harness/templates/community-plan.mjs'
import { communityLocation, overridesEntry } from './community-write.mjs'
import { blockingFiles } from './doctor-skip-policy.mjs'

function safe(ok) { requireOption(ok, 'CONFIG_UNSAFE') }

function containedSegments(p, root, dir, dshHome) {
  const relative = p.relative(root, dir)
  safe(relative && !p.isAbsolute(relative) && relative.split(p.sep)[0] !== '..')
  const segments = relative.split(p.sep)
  safe(!segments.some(part => ['.git', '.dsh', 'smart-flash', 'smart flash'].includes(part.toLowerCase())))
  if (dshHome && p.isAbsolute(dshHome)) {
    const sub = p.relative(dshHome, dir)
    safe(p.isAbsolute(sub) || sub.split(p.sep)[0] === '..')
  }
  return segments
}

function buildDirectories(p, root, segments) {
  const directories = [root]
  for (const part of segments) directories.push(p.join(directories.at(-1), part))
  return directories
}

export function configTarget(id, opts = {}, previousCline = false) {
  requireOption(Object.hasOwn(formats, id), 'WRITE_UNSUPPORTED')
  if (isWrite30(id)) return withWriteErrors(() => write30Target(id, opts))
  const env = opts.env ?? process.env, platform = opts.platform ?? process.platform
  const p = platform === 'win32' ? win32 : posix
  const home = opts.homedir ?? userInfo().homedir
  function absolute(value) {
    safe(typeof value === 'string' && p.isAbsolute(value) && !/[\x00-\x1f]/.test(value))
    if (p === win32) {
      safe(/^[a-z]:[\\/]/i.test(value) && !/[<>:"|?*]/.test(value.slice(2)))
      safe(!value.split(/[\\/]/).some(part => /[. ]$/.test(part)))
    }
    safe(!value.split(/[\\/]/).some(part => part === '.' || part === '..'))
    return p.resolve(value)
  }
  const root = absolute(home)
  safe(root !== p.parse(root).root)
  const safeInspect = file => containedSegments(p, root, p.dirname(file), env.DSH_HOME) && inspect(file)
  let directory, name, display, others = {}
  if (isCommunity(id)) {
    ({ directory, name, display, ...others } = communityLocation(id, { p, root, env, platform, absolute }, safeInspect))
    if (id === 'cline' && previousCline) {
      directory = p.join(root, '.cline', 'data', 'settings')
      name = 'smart-flash.json'
      display = '~/.cline/data/settings/'
    }
  } else if (id === 'opencode') {
    requireOption(!env.OPENCODE_CONFIG && !env.OPENCODE_CONFIG_DIR && !env.OPENCODE_CONFIG_CONTENT, 'CONFIG_CONFLICT')
    const base = env.XDG_CONFIG_HOME ? absolute(env.XDG_CONFIG_HOME) : p.join(root, '.config')
    directory = p.join(base, 'opencode')
    name = 'opencode.json'
    display = (env.XDG_CONFIG_HOME ? '$XDG_CONFIG_HOME' : '~/.config') + '/opencode/'
  } else if (id === 'codex-cli') {
    directory = env.CODEX_HOME ? absolute(env.CODEX_HOME) : p.join(root, '.codex')
    name = 'config.toml'
    display = env.CODEX_HOME ? '$CODEX_HOME/' : '~/.codex/'
  } else if (id === 'hermes') {
    requireOption(!env.HERMES_DATA_DIR_SUFFIX, 'CONFIG_CONFLICT')
    const windows = platform === 'win32'
    const local = windows && env.LOCALAPPDATA?.trim()
    directory = env.HERMES_HOME ? absolute(env.HERMES_HOME)
      : windows ? p.join(local ? absolute(local) : p.join(root, 'AppData', 'Local'), 'hermes') : p.join(root, '.hermes')
    name = 'config.yaml'
    display = env.HERMES_HOME ? '$HERMES_HOME/' : windows ? '%LOCALAPPDATA%/hermes/' : '~/.hermes/'
  } else if (id === 'oh-my-pi') {
    requireOption(!env.PI_CODING_AGENT_DIR && !env.PI_CONFIG_DIR && !env.OMP_PROFILE, 'CONFIG_CONFLICT')
    directory = p.join(root, '.omp', 'agent')
    name = 'models.yml'
    display = '~/.omp/agent/'
  } else if (id === 'pi') {
    requireOption(!env.PI_CODING_AGENT_DIR, 'CONFIG_CONFLICT')
    directory = p.join(root, '.pi', 'agent')
    name = 'models.json'
    display = '~/.pi/agent/'
  } else {
    requireOption(!env.CONTINUE_GLOBAL_DIR, 'CONFIG_CONFLICT')
    directory = p.join(root, '.continue')
    name = 'config.yaml'
    display = '~/.continue/'
  }
  const directories = buildDirectories(p, root, containedSegments(p, root, directory, env.DSH_HOME))
  const alternatives = id === 'opencode' ? ['opencode.jsonc', 'config.json'] : id === 'oh-my-pi' ? ['models.yaml'] : []
  const competing = alternatives.map(file => p.join(directory, file))
  // Oh My Pi keeps models.json after migrating it to models.yml and no longer reads it.
  const legacy = id === 'oh-my-pi' ? [p.join(directory, 'models.json')] : []
  const result = {
    id, directories, directory, file: p.join(directory, name), display: display + name,
    competing, legacy, guards: [], ...others,
  }
  for (const extra of [...result.competing, ...result.legacy, ...result.guards]) {
    containedSegments(p, root, p.dirname(extra))
  }
  return result
}

export function inspect(file) {
  return lstatSync(file, { bigint: true, throwIfNoEntry: false })
}

function trusted(stat) {
  safe(!stat.isSymbolicLink())
  if (process.platform !== 'win32') safe(stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o022n))
}

function checkFile(stat, sizeError = 'CONFIG_INVALID') {
  safe(stat.isFile() && stat.nlink === 1n)
  trusted(stat)
  requireOption(stat.size <= BigInt(maxBytes), sizeError)
}

function readChecked(file, sizeError = 'CONFIG_INVALID') {
  const stat = inspect(file)
  if (!stat) return {}
  checkFile(stat, sizeError)
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd, { bigint: true })
    checkFile(opened, sizeError)
    requireOption(sameFile(stat, opened), 'CONFIG_CHANGED')
    const data = Buffer.alloc(Number(opened.size) + 1)
    let length = 0
    while (length < data.length) {
      const n = readSync(fd, data, length, data.length - length)
      if (!n) break
      length += n
    }
    const after = fstatSync(fd, { bigint: true })
    requireOption(BigInt(length) === opened.size && opened.ctimeNs === after.ctimeNs, 'CONFIG_CHANGED')
    return { stat: opened, bytes: data.subarray(0, length) }
  } finally { closeSync(fd) }
}

// These files can live outside the client directory, so check them before it exists.
function checkOthers(target, ready) {
  const p = process.platform === 'win32' ? win32 : posix
  const root = target.directories[0]
  const checked = new Map([[target.directory, ready]])
  function dirReady(file) {
    const dir = p.dirname(file)
    if (checked.has(dir)) return checked.get(dir)
    const dirs = buildDirectories(p, root, containedSegments(p, root, dir))
    const ok = checkDirectories({ directories: dirs })
    checked.set(dir, ok)
    return ok
  }
  const targetExists = () => ready && inspect(target.file)
  for (const other of blockingFiles(target, targetExists)) {
    if (!dirReady(other)) continue
    const stat = inspect(other)
    if (!stat) continue
    safe(!stat.isSymbolicLink())
    requireOption(false, 'CONFIG_CONFLICT')
  }
  for (const guard of target.guards ?? []) {
    if (!dirReady(guard)) continue
    const { bytes } = readChecked(guard, 'CONFIG_CONFLICT')
    if (bytes) requireOption(!overridesEntry(target.id, bytes.toString('utf8')), 'CONFIG_CONFLICT')
  }
}

export function checkDirectories(target, create = false) {
  if (isWrite30(target.id)) return withWriteErrors(() => checkWrite30Directories(target, create))
  let canonical
  for (const [i, dir] of target.directories.entries()) {
    let stat = inspect(dir)
    if (!stat && i && create) {
      try { mkdirSync(dir, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
      stat = inspect(dir)
    }
    if (i && !stat) return false
    safe(stat?.isDirectory())
    trusted(stat)
    const resolved = realpathSync.native(dir)
    // On macOS the trusted root may itself be below /var -> /private/var.
    if (i) {
      const p = process.platform === 'win32' ? win32 : posix
      safe(!p.relative(resolved, p.join(canonical, p.basename(dir))))
      safe(!inspect(p.join(dir, '.git')))
    }
    canonical = resolved
  }
  return true
}

export function sameFile(a, b) {
  return a?.dev === b?.dev && a?.ino === b?.ino
}

// Bound the read even if another writer grows the file after the initial stat.
export function snapshot(target, file = target.file) {
  if (isWrite30(target.id)) return withWriteErrors(() => snapshotWrite30(target, file))
  const ready = checkDirectories(target)
  checkOthers(target, ready)
  const p = process.platform === 'win32' ? win32 : posix
  if (p.dirname(file) === target.directory) {
    if (!ready) return {}
  } else {
    const dirs = buildDirectories(p, target.directories[0], containedSegments(p, target.directories[0], p.dirname(file)))
    if (!checkDirectories({ directories: dirs })) return {}
  }
  return readChecked(file, 'CONFIG_INVALID')
}
