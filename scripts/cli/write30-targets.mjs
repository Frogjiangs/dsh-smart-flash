import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync,
} from 'node:fs'
import { posix, win32 } from 'node:path'
import { userInfo } from 'node:os'
import { isWrite30 } from '../../subscription/harness/templates/write30-recipes.mjs'
import { MAX_BYTES, Write30Error, extractWrite30Sizes, parseJson, parseToml, parseYamlSeq, planWrite30Patch } from './write30-patch.mjs'

export { MAX_BYTES, Write30Error, extractWrite30Sizes, parseJson, parseToml, parseYamlSeq, planWrite30Patch }

const FORBIDDEN_SEGMENTS = new Set(['.git', '.dsh', 'smart-flash', 'smart flash'])
const requireOk = (ok, code) => { if (!ok) throw new Write30Error(code) }
const safe = ok => requireOk(ok, 'CONFIG_UNSAFE')
const free = ok => requireOk(ok, 'CONFIG_CONFLICT')

export function write30Target(id, opts = {}) {
  requireOk(isWrite30(id), 'WRITE_UNSUPPORTED')
  const env = opts.env ?? process.env, platform = opts.platform ?? process.platform
  const p = platform === 'win32' ? win32 : posix
  const home = opts.homedir ?? userInfo().homedir
  const absolute = value => {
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

  const contain = (targetPath, allowRoot = false) => {
    const resolved = absolute(targetPath)
    const rel = p.relative(root, resolved)
    if (allowRoot && rel === '') {
      if (env.DSH_HOME && p.isAbsolute(env.DSH_HOME)) {
        const sub = p.relative(p.resolve(env.DSH_HOME), resolved)
        safe(p.isAbsolute(sub) || sub.split(p.sep)[0] === '..')
      }
      return [root]
    }
    safe(Boolean(rel) && !p.isAbsolute(rel) && rel.split(p.sep)[0] !== '..')
    const segments = rel.split(p.sep)
    safe(!segments.some(part => FORBIDDEN_SEGMENTS.has(part.toLowerCase())))
    if (env.DSH_HOME && p.isAbsolute(env.DSH_HOME)) {
      const sub = p.relative(p.resolve(env.DSH_HOME), resolved)
      safe(p.isAbsolute(sub) || sub.split(p.sep)[0] === '..')
    }
    const chain = [root]
    for (const part of segments) chain.push(p.join(chain.at(-1), part))
    return chain
  }

  const refuse = (...names) => free(!names.some(name => env[name]))
  // F-09: always use `||` (never `??`) so empty HOME="" on Windows falls back cleanly to USERPROFILE.
  const sameHome = value => free(!value || !p.relative(root, absolute(value)))
  const win = platform === 'win32', mac = platform === 'darwin'
  let directory, name, display, allowRoot = false, guardFiles = []

  if (id === 'zed') {
    refuse('FLATPAK_XDG_CONFIG_HOME')
    if (win) {
      const base = env.APPDATA ? absolute(env.APPDATA) : p.join(root, 'AppData', 'Roaming')
      directory = p.join(base, 'Zed'); display = '%APPDATA%/Zed/'
    } else if (mac) {
      directory = p.join(root, '.config', 'zed'); display = '~/.config/zed/'
    } else {
      const base = env.XDG_CONFIG_HOME ? absolute(env.XDG_CONFIG_HOME) : p.join(root, '.config')
      directory = p.join(base, 'zed'); display = (env.XDG_CONFIG_HOME ? '$XDG_CONFIG_HOME' : '~/.config') + '/zed/'
    }
    name = 'settings.json'
    guardFiles = [p.join(directory, 'global_settings.json')]
  } else if (id === 'openclaw') {
    refuse('OPENCLAW_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'OPENCLAW_PROFILE', 'OPENCLAW_AGENT_DIR')
    free(!/^(?:1|true)$/i.test(env.OPENCLAW_CONFIG_READONLY || ''))
    sameHome(env.HOME || env.USERPROFILE)
    directory = p.join(root, '.openclaw'); name = 'openclaw.json'; display = '~/.openclaw/'
  } else if (id === 'nanobot') {
    refuse('NANOBOT_HOME', 'NANOBOT_CONFIG')
    sameHome(win ? (env.USERPROFILE || env.HOME) : (env.HOME || env.USERPROFILE))
    directory = p.join(root, '.nanobot'); name = 'config.json'; display = '~/.nanobot/'
  } else if (id === 'zeroclaw') {
    refuse('ZEROCLAW_CONFIG_DIR', 'ZEROCLAW_DATA_DIR', 'ZEROCLAW_WORKSPACE')
    sameHome(env.HOME || env.USERPROFILE)
    directory = p.join(root, '.zeroclaw'); name = 'config.toml'; display = '~/.zeroclaw/'
  } else {
    refuse('AIDER_MODEL_SETTINGS_FILE', 'AIDER_OPENAI_API_BASE')
    sameHome(win ? (env.USERPROFILE || env.HOME) : (env.HOME || env.USERPROFILE))
    directory = root; name = '.aider.model.settings.yml'; display = '~/'; allowRoot = true
  }

  const directories = contain(directory, allowRoot)
  const file = p.join(directory, name)
  contain(file, false)
  // F-01: enforce $HOME containment + ancestor directory chains for every guard file too.
  const guardTargets = [...guardFiles, ...(opts.extraGuards ?? [])].map(g => {
    const resolved = absolute(g)
    contain(resolved, false)
    return { file: resolved, directories: contain(p.dirname(resolved), true) }
  })
  return {
    id, root, directories, directory, file, display: display + name,
    competing: [], legacy: [], guards: guardTargets.map(g => g.file), guardTargets,
  }
}

export const inspectWrite30 = file => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const sameFile = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino

function trusted(stat) {
  safe(!stat.isSymbolicLink())
  if (process.platform !== 'win32') safe(stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o022n))
}

function checkDirChain(directories, create = false) {
  let canonical
  const p = process.platform === 'win32' ? win32 : posix
  for (const [i, dir] of directories.entries()) {
    let stat = inspectWrite30(dir)
    if (!stat && i && create) {
      try { mkdirSync(dir, { mode: 0o700 }) } catch (err) { if (err.code !== 'EEXIST') throw err }
      stat = inspectWrite30(dir)
    }
    if (i && !stat) return false
    safe(stat?.isDirectory())
    trusted(stat)
    const resolved = realpathSync.native(dir)
    if (i) {
      safe(!p.relative(resolved, p.join(canonical, p.basename(dir))))
      safe(!inspectWrite30(p.join(dir, '.git')))
    }
    canonical = resolved
  }
  return true
}

function checkFile(stat) {
  safe(stat.isFile() && stat.nlink === 1n)
  trusted(stat)
  requireOk(stat.size <= BigInt(MAX_BYTES), 'CONFIG_INVALID')
}

function readSafeFile(file) {
  const stat = inspectWrite30(file)
  if (!stat) return {}
  checkFile(stat)
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = fstatSync(fd, { bigint: true })
    checkFile(opened)
    requireOk(sameFile(stat, opened), 'CONFIG_CHANGED')
    const buf = Buffer.alloc(Number(opened.size) + 1)
    let len = 0
    while (len < buf.length) { const n = readSync(fd, buf, len, buf.length - len); if (!n) break; len += n }
    const after = fstatSync(fd, { bigint: true })
    requireOk(BigInt(len) === opened.size && opened.ctimeNs === after.ctimeNs, 'CONFIG_CHANGED')
    return { stat: opened, bytes: buf.subarray(0, len) }
  } finally { closeSync(fd) }
}

function guardOverrides(id, bytes) {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^\uFEFF/, '')
  if (id === 'zed') {
    try {
      const lm = parseJson(text, id).root.language_models
      return Boolean(lm?.openai_compatible?.smart_flash || lm?.anthropic_compatible?.smart_flash)
    } catch { return /"smart_flash"\s*:/.test(text) }
  }
  return false
}

export const checkWrite30Directories = (target, create = false) => checkDirChain(target.directories, create)

// F-01: inspect every guard file through ancestor dir verification + O_NOFOLLOW safe reader.
export function checkWrite30Guards(target) {
  for (const guard of target.guardTargets ?? []) {
    if (!checkDirChain(guard.directories, false)) continue
    const { bytes } = readSafeFile(guard.file)
    if (bytes) free(!guardOverrides(target.id, bytes))
  }
}

export function snapshotWrite30(target, file = target.file) {
  const ready = checkWrite30Directories(target, false)
  checkWrite30Guards(target)
  return ready ? readSafeFile(file) : {}
}
