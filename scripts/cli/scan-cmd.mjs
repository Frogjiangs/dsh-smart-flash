import {
  accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync,
} from 'node:fs'
import { posix, win32 } from 'node:path'
import { parseYamlSeq } from './write30-parse.mjs'
import { buildScanCatalog, resolveScanHome } from './scan-catalog.mjs'

export const MAX_SCAN_BYTES = 256 * 1024

const FORBIDDEN = new Set(['.git', '.dsh', 'smart-flash', 'smart flash'])
const SF_RE = /(?<![\w-])(?:smart[_-]flash|Smart Flash|SmartFlash|SMART_FLASH_TOKEN)(?![\w-])/
const BRIDGE_RE = /(?<![\w-])dsh[_-]bridge(?:\.mjs)?(?![\w-])/i
const STATUS_LABELS = {
  configured: ['configured', '已配置'], 'detected-unconfigured': ['detected', '已检测'],
  'unsafe-link': ['unsafe-link', '不安全链接'], eol: ['eol', '已停用'], 'not-detected': ['not-detected', '未检测到'],
}
function isSafeAbs(p, value) {
  if (typeof value !== 'string' || !value || !p.isAbsolute(value) || /[\x00-\x1f]/.test(value)) return false
  if (p === win32 && (!/^[a-z]:[\\/]/i.test(value) || /[<>:"|?*]/.test(value.slice(2)) ||
    value.split(/[\\/]/).some(part => /[. ]$/.test(part)))) return false
  return !value.split(/[\\/]/).some(part => part === '.' || part === '..')
}
function containChain(p, root, target) {
  if (!isSafeAbs(p, root) || !isSafeAbs(p, target)) return null
  const rRoot = p.resolve(root), rTarget = p.resolve(target)
  if (rRoot === p.parse(rRoot).root) return null
  const rel = p.relative(rRoot, rTarget), segs = rel.split(p.sep)
  if (!rel || p.isAbsolute(rel) || segs[0] === '..' || segs.some(part => FORBIDDEN.has(part.toLowerCase()))) return null
  return segs.reduce((chain, part) => (chain.push(p.join(chain.at(-1), part)), chain), [rRoot])
}

// npm puts a .ps1 beside its .cmd. Stock Windows PowerShell picks the script first and then refuses to run it.
// Follow PATH order without executing anything or copying machine-specific paths into a command.
export function windowsCommand(command, directories) {
  const name = command.match(/^[\w-]+(?= |$)/)?.[0]
  if (!name) return command
  let script = false
  for (const dir of directories) {
    if (!isSafeAbs(win32, dir)) continue
    const has = ext => {
      try { return statSync(win32.join(dir, name + ext), { throwIfNoEntry: false })?.isFile() }
      catch { return false }
    }
    script ||= has('.ps1')
    if (has('.exe')) return script ? name + '.exe' + command.slice(name.length) : command
    if (has('.cmd')) return name + '.cmd' + command.slice(name.length)
    if (has('.bat')) return name + '.bat' + command.slice(name.length)
  }
  return command
}

function createBinChecker(pathEntries, env, platform) {
  const p = platform === 'win32' ? win32 : posix, win = platform === 'win32'
  const rawPath = env.PATH ?? env.Path ?? ''
  const dirs = pathEntries !== undefined ? [...pathEntries].filter(Boolean)
    : typeof rawPath === 'string' && rawPath ? rawPath.split(win ? ';' : ':').map(s => s.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean) : []
  const exts = win ? [...new Set((env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.trim().toLowerCase()).filter(Boolean))] : ['']
  const cache = new Map()
  return name => {
    if (cache.has(name)) return cache.get(name)
    const names = win ? (name.includes('.') ? [name, ...exts.map(e => name + e)] : exts.map(e => name + e)) : [name]
    let found = false
    outer: for (const dir of dirs) {
      if ((name === 'docker-agent' || name === 'cagent') && !isSafeAbs(p, dir)) continue
      for (const item of names) {
        const cand = p.join(dir, item)
        try {
          if (!statSync(cand, { throwIfNoEntry: false })?.isFile()) continue
          accessSync(cand, constants.X_OK)
        } catch { continue }
        found = true
        break outer
      }
    }
    cache.set(name, found)
    return found
  }
}

function inspectContained(p, root, canRoot, target, wantDir) {
  const chain = containChain(p, root, target)
  if (!chain) return { kind: 'unsafe-link' }
  if (!canRoot) return { kind: 'absent' }
  let canonical = canRoot
  for (let i = 1; i < chain.length; i++) {
    const entry = chain[i], last = i === chain.length - 1
    const st = lstatSync(entry, { bigint: true, throwIfNoEntry: false })
    if (!st) return { kind: 'absent' }
    if (st.isSymbolicLink()) return { kind: 'unsafe-link' }
    if (!last || wantDir) {
      if (!st.isDirectory()) return { kind: 'absent' }
      const resolved = realpathSync.native(entry)
      if (p.relative(resolved, p.join(canonical, p.basename(entry))) !== '') return { kind: 'unsafe-link' }
      canonical = resolved
      if (last) return { kind: 'dir' }
    } else {
      if (!st.isFile()) return { kind: 'absent' }
      return st.nlink === 1n ? { kind: 'file', stat: st, path: entry } : { kind: 'unsafe-link' }
    }
  }
  return { kind: 'absent' }
}

function isNullclawSf(text) {
  try {
    const root = JSON.parse(text.replace(/^\uFEFF/, ''))
    const entry = root?.models?.providers?.anthropic
    return Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry) &&
      Object.keys(entry).length === 1 && typeof entry.base_url === 'string' &&
      /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(entry.base_url)
  } catch { return false }
}

function scanMarkers(file, expectedStat, id) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = fstatSync(fd, { bigint: true })
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== expectedStat.dev || opened.ino !== expectedStat.ino) {
      return { unsafe: true, sf: false, bridge: false }
    }
    const cap = Number(opened.size < BigInt(MAX_SCAN_BYTES) ? opened.size : BigInt(MAX_SCAN_BYTES))
    const buf = Buffer.alloc(cap)
    let off = 0
    while (off < cap) { const n = readSync(fd, buf, off, cap - off); if (!n) break; off += n }
    const text = buf.subarray(0, off).toString('utf8')
    const sf = id === 'aider'
      ? parseYamlSeq(text).root.some(item => typeof item?.name === 'string' && /^openai\/\S+/.test(item.name) &&
        /^http:\/\/127\.0\.0\.1:\d{1,5}(?:\/v1)?$/.test(item.extra_params?.api_base))
      : SF_RE.test(text)
        || (id === 'cline' && /"baseUrl":\s*"http:\/\/127\.0\.0\.1:/.test(text))
        || (id === 'mini-swe-agent' && /api_base:\s*"http:\/\/127\.0\.0\.1:/.test(text))
        || (id === 'nullclaw' && isNullclawSf(text))
    return { unsafe: false, sf, bridge: BRIDGE_RE.test(text) }
  } catch (err) {
    return { unsafe: err?.code === 'ELOOP', sf: false, bridge: false }
  } finally { if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ } }
}

const colWidth = text => [...text].reduce((sum, ch) => sum + (ch > '\u2e80' ? 2 : 1), 0)
const buildTable = rows => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => colWidth(r[i]))))
  return rows.map(r => r.map((cell, i) => cell + ' '.repeat(widths[i] - colWidth(cell))).join('  ').trimEnd())
}

export function formatScanTable(result, lang = 'en') {
  const zh = lang === 'zh', at = zh ? 1 : 0, s = result.summary
  const extras = [
    s.unsafeLinks ? (zh ? `不安全链接 ${s.unsafeLinks}` : `${s.unsafeLinks} unsafe-link`) : '',
    s.eol ? (zh ? `已停用 ${s.eol}` : `${s.eol} EOL`) : '',
    s.bridgeCoexistence ? (zh ? `Bridge ${s.bridgeCoexistence}` : `${s.bridgeCoexistence} Bridge`) : '',
  ].filter(Boolean)
  const head = (zh ? `Smart Flash 扫描（只读）· 已检测 ${s.detected}/${s.total} · 已配置 ${s.configured}`
    : `Smart Flash scan (read-only) · ${s.detected}/${s.total} detected · ${s.configured} configured`
  ) + (extras.length ? ' · ' + extras.join(' · ') : '')
  const nextCell = item => item.status === 'unsafe-link' ? (zh ? '检查 $HOME 外链接' : 'Inspect link outside $HOME')
    : item.status === 'eol' ? (zh ? '已停用 · ' : 'EOL · ') + (item.nextCommand ?? '')
      : item.status === 'configured' ? (item.nextCommand ?? (zh ? '已完成配置' : 'Already configured')) : (item.nextCommand ?? '-')
  const body = result.harnesses.length ? buildTable([
    zh ? ['客户端', '状态', 'Bridge', '下一步'] : ['Harness', 'Status', 'Bridge', 'Next'],
    ...result.harnesses.map(item => [item.id, STATUS_LABELS[item.status][at], item.bridgeDetected ? (zh ? '是' : 'yes') : '-', nextCell(item)]),
  ]) : [zh ? '未检测到已安装的客户端。运行 smart-flash scan --all 查看全部 ' + result.summary.total + ' 个。'
    : 'No supported harnesses detected. Run smart-flash scan --all to list all ' + result.summary.total + '.']
  const foot = zh ? '只读扫描。未修改文件，未执行程序，未发起网络请求。'
    : 'Read-only scan. Zero files modified, zero binaries executed, zero network calls.'
  return [head, '', ...body, '', foot].join('\n')
}

export function runScan({ all = false, json = false, lang = 'en', env, home, platform = process.platform, pathEntries } = {}) {
  const zh = lang === 'zh', p = platform === 'win32' ? win32 : posix
  const effectiveEnv = env ?? (home !== undefined ? {} : process.env)
  const root = resolveScanHome({ home, env: effectiveEnv, platform })
  const rootValid = isSafeAbs(p, root) && p.resolve(root) !== p.parse(p.resolve(root)).root
  const rootStat = rootValid ? lstatSync(root, { bigint: true, throwIfNoEntry: false }) : undefined
  const homeUnsafe = !rootValid || Boolean(rootStat?.isSymbolicLink())
  const canRoot = !homeUnsafe && rootStat?.isDirectory() ? realpathSync.native(root) : null
  const hasBin = createBinChecker(pathEntries, effectiveEnv, platform)
  const evaluated = buildScanCatalog({ home: root, env: effectiveEnv, platform, lang: zh ? 'zh' : 'en' }).map(probe => {
    const byPath = probe.bins.some(hasBin)
    let byConfig = false, byDir = false, unsafe = probe.unsafeEnv, sf = false, bridge = false
    let firstDisplay, matchedDisplay
    for (const [i, file] of probe.files.entries()) {
      const r = homeUnsafe ? { kind: 'unsafe-link' } : inspectContained(p, root, canRoot, file, false)
      if (r.kind === 'unsafe-link') unsafe = true
      else if (r.kind === 'file') {
        byConfig = true
        const m = scanMarkers(r.path, r.stat, probe.id)
        if (m.unsafe) { unsafe = true; continue }
        firstDisplay ??= probe.fileDisplays[i]
        if (probe.mode === 'bridge-mcp' ? m.bridge : m.sf) matchedDisplay ??= probe.fileDisplays[i]
        sf ||= m.sf; bridge ||= m.bridge
      }
    }
    for (const dir of probe.dirs) {
      const r = homeUnsafe ? { kind: 'unsafe-link' } : inspectContained(p, root, canRoot, dir, true)
      if (r.kind === 'unsafe-link') unsafe = true; else if (r.kind === 'dir') byDir = true
    }
    const detected = byPath || byConfig || byDir || unsafe
    if (detected && !unsafe) {
      for (const file of probe.sharedMcpFiles) {
        const r = inspectContained(p, root, canRoot, file, false)
        if (r.kind === 'file') { const m = scanMarkers(r.path, r.stat, probe.id); if (!m.unsafe) bridge ||= m.bridge }
      }
    }
    const configDisplay = matchedDisplay ?? firstDisplay ?? probe.configDisplay
    const bridgeDetected = unsafe ? false : bridge
    const status = unsafe ? 'unsafe-link' : !detected ? 'not-detected' : probe.eol ? 'eol'
      : (probe.mode === 'bridge-mcp' ? bridgeDetected : sf) ? 'configured' : 'detected-unconfigured'
    const detectedBy = [...(byPath ? ['path'] : []), ...(byConfig ? ['config'] : byDir ? ['dir'] : []), ...(unsafe ? ['link'] : [])]
    const nextCommand = status === 'unsafe-link' ? null
      : status === 'configured' ? (probe.mode === 'write-25' ? 'smart-flash doctor ' + probe.id + ' --offline' : null) : probe.nextCommand
    return {
      id: probe.id, label: probe.label, category: probe.category, mode: probe.mode, status, detected, detectedBy,
      bridgeDetected, eol: probe.eol, ...(configDisplay && { configDisplay }), nextCommand,
    }
  })
  const count = fn => evaluated.filter(fn).length
  const summary = {
    total: evaluated.length, detected: count(h => h.detected), configured: count(h => h.status === 'configured'),
    unconfigured: count(h => h.status === 'detected-unconfigured'), unsafeLinks: count(h => h.status === 'unsafe-link'),
    eol: count(h => h.status === 'eol'), bridgeCoexistence: count(h => h.bridgeDetected),
  }
  const result = { ok: true, readOnly: true, platform, all: Boolean(all), summary, harnesses: all ? evaluated : evaluated.filter(h => h.detected) }
  return json ? result : { ...result, text: formatScanTable(result, zh ? 'zh' : 'en') }
}
