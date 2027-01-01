import { lstatSync, realpathSync } from 'node:fs'
import { userInfo } from 'node:os'
import { posix, win32 } from 'node:path'
import { openClientCapsStore } from '../../subscription/gateway-client-caps-store.mjs'
import { getHarness } from '../../subscription/harness/templates/catalog.mjs'
import { resolveSmartFlashPaths } from '../xplat-cli-paths.mjs'

export const CAPS_BOUNDS = Object.freeze({ maxConcurrent: 32, maxPerWindow: 600 })

const ACTIONS = new Set(['list', 'set', 'clear'])
const FORBIDDEN_IDS = new Set(['__proto__', 'prototype', 'constructor', 'tostring', 'valueof', 'hasownproperty', '__definegetter__', '__definesetter__', '__lookupgetter__', '__lookupsetter__'])
const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const SET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i, CLEAR_ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i
const BEARER_43_RE = /^[a-zA-Z0-9_-]{43}$/, ASCII_RE = /^[\x20-\x7e]+$/, STORE_DISPLAY = 'gateway/client-caps.v1.json'
const SECRET_RE = /^(?:(?:sk|pk|rk|ak|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_]|oc_sk_|cpk_|(?:syn|cmd)_(?=[a-z0-9._-]*\d)[a-z0-9._-]{8,}|t?tp-(?=[a-z0-9]*\d)[a-z0-9]{16,}|bearer|eyj[\w-]{8}|akia|aiza|[a-f0-9]{32})/i
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
const CHANGED_RE = /Client caps changed/, BUSY_RE = /Client caps store is busy/
const isBusyError = err => err instanceof Error && (BUSY_RE.test(err.message) || CHANGED_RE.test(err.message))
const RETRY_BUDGET_MS = 4000
const ERRORS = {
  INVALID_ACTION: ['Invalid caps action. Use list, set, or clear.', '无效的 caps 子命令。请使用 list、set 或 clear。'],
  INVALID_CLIENT: ['Invalid client ID. Use a known harness name, short alias, or grant UUID.', '无效的客户端标识。请使用已知客户端名、短别名或授权 UUID。'],
  INVALID_BOUNDS: ['Invalid cap bounds. Provide integer max-concurrent (1..32) and/or max-per-window (1..600).', '限流参数超出范围。请提供整数 max-concurrent（1..32）和/或 max-per-window（1..600）。'],
  INVALID_ARGS: ['Invalid caps arguments. See smart-flash caps --help.', 'caps 参数无效，请查看 smart-flash caps --help。'],
  CONFIG_UNSAFE: ['Unsafe cap store path. For safety, smart-flash caps only reads and writes inside $HOME without symlinks or hard links, even when DSH_HOME points outside $HOME.', '限流存储路径不安全。出于安全限制，即使 DSH_HOME 指向主目录外，smart-flash caps 也只读写 $HOME 内的路径，且不允许符号链接或硬链接。'],
  STORE_UNSUPPORTED: [`This version cannot read the format or number of entries in ${STORE_DISPLAY}. The file is unchanged. Use the version that saved it or upgrade Smart Flash.`,
    `当前版本不支持 ${STORE_DISPLAY} 的格式或条目数。原文件已保留。请使用保存它的版本，或升级 Smart Flash。`],
  STORE_CORRUPT: [STORE_DISPLAY + ' is damaged. Repair it or run smart-flash caps clear --all to back it up and reset all limits.', STORE_DISPLAY + ' 格式损坏。请手动修复，或运行 smart-flash caps clear --all 备份原件并重置全部限流。'],
  STORE_FULL: ['Too many client caps (max 64). Clear an existing entry first.', '客户端限流数量已达上限（最多 64 项），请先清除已有条目。'],
  STORE_BUSY: [STORE_DISPLAY + ' is locked by another process. Retry shortly, or remove a stale .lock file if no Smart Flash process is running.', STORE_DISPLAY + ' 正被其他进程锁定。请稍后重试；若没有运行中的 Smart Flash 进程，可删除残留的 .lock 文件。'],
  WRITE_FAILED: ['Could not update ' + STORE_DISPLAY + '. Check permissions and retry.', '无法更新 ' + STORE_DISPLAY + '，请检查目录权限后重试。'],
}

const clean = v => (typeof v === 'string' && v.trim() ? v.trim() : '')
const colWidth = s => [...s].reduce((sum, ch) => sum + (ch > '\u2e80' ? 2 : 1), 0)
const buildTable = rows => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => colWidth(r[i]))))
  return rows.map(r => r.map((cell, i) => cell + ' '.repeat(widths[i] - colWidth(cell))).join('  ').trimEnd())
}
const resolveHome = ({ home, env, platform }) => clean(home) ||
  (platform === 'win32' ? clean(env.USERPROFILE) || clean(env.HOME) : clean(env.HOME) || clean(env.USERPROFILE)) || userInfo().homedir

function isSafeAbs(p, value) {
  if (typeof value !== 'string' || !value || !p.isAbsolute(value) || /[\x00-\x1f]/.test(value)) return false
  if (p === win32 && (!/^[a-z]:[\\/]/i.test(value) || /[<>:"|?*]/.test(value.slice(2)) ||
    value.split(/[\\/]/).some(part => /[. ]$/.test(part)))) return false
  return !value.split(/[\\/]/).some(part => part === '.' || part === '..')
}

function resolveSafeStore({ storePath, home, env, platform }) {
  const p = platform === 'win32' ? win32 : posix, effectiveEnv = env ?? (home !== undefined ? {} : process.env)
  const root = resolveHome({ home, env: effectiveEnv, platform })
  if (!isSafeAbs(p, root)) return null
  const rHome = p.resolve(root), homeStat = rHome !== p.parse(rHome).root ? lstatSync(rHome, { bigint: true, throwIfNoEntry: false }) : undefined
  if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory()) return null
  let target
  if (storePath !== undefined) { if (!isSafeAbs(p, storePath)) return null; target = p.resolve(storePath) }
  else {
    const rawDsh = clean(effectiveEnv.DSH_HOME)
    if (rawDsh && (/[\x00-\x1f]/.test(rawDsh) || rawDsh.split(/[\\/]/).some(s => s === '..'))) return null
    target = resolveSmartFlashPaths({ platform, env: effectiveEnv, homedir: rHome }).stateDir
    if (!isSafeAbs(p, target)) return null
  }
  const rel = p.relative(rHome, target)
  if (p.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + p.sep)) return null
  const rawSegs = rel ? rel.split(p.sep) : [], eq = (a, b) => (platform === 'win32' ? a.toLowerCase() === b : a === b)
  if (rawSegs.some(s => s.toLowerCase() === '.git')) return null
  const isFilePath = rawSegs.length >= 2 && eq(rawSegs.at(-2), 'gateway') && eq(rawSegs.at(-1), 'client-caps.v1.json')
  if (!isFilePath && target.toLowerCase().endsWith('.json')) return null
  const storeRoot = isFilePath ? p.dirname(p.dirname(target)) : target
  const fullSegs = isFilePath ? rawSegs : [...rawSegs, 'gateway', 'client-caps.v1.json']
  let cur = rHome, canonical = realpathSync.native(rHome)
  for (let i = 0; i < fullSegs.length; i++) {
    cur = p.join(cur, fullSegs[i])
    const st = lstatSync(cur, { bigint: true, throwIfNoEntry: false })
    if (!st) break
    if (st.isSymbolicLink()) return null
    if (i < fullSegs.length - 1) {
      if (!st.isDirectory()) return null
      const resolved = realpathSync.native(cur)
      if (p.relative(resolved, p.join(canonical, p.basename(cur))) !== '') return null
      canonical = resolved
    } else if (!st.isFile() || st.nlink !== 1n || (process.platform !== 'win32' && st.uid !== BigInt(process.getuid()))) return null
  }
  return { storeRoot, storeFile: p.join(storeRoot, 'gateway', 'client-caps.v1.json') }
}

function normalizeClient(raw, resolver, forClear, existingCheck) {
  if (typeof raw !== 'string' || !raw || raw.length > 64 || /[\s\x00-\x1f/\\]/.test(raw) || raw.includes('..') || FORBIDDEN_IDS.has(raw.toLowerCase())) return null
  const hit = resolver ? resolver(raw) : undefined, id = (typeof hit === 'string' ? hit : hit?.id) ?? raw
  if (typeof id !== 'string' || !id || id.includes('..') || FORBIDDEN_IDS.has(id.toLowerCase()) || BEARER_43_RE.test(id)) return null
  if (!UUID_RE.test(id) && (!(forClear ? CLEAR_ID_RE : SET_ID_RE).test(id) || (SECRET_RE.test(id) && !(forClear && existingCheck?.(id))))) return null
  return { id, raw, aliasNormalized: id !== raw }
}

function parseBound(raw, max) {
  if (raw === undefined) return { ok: true, value: undefined }
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN)
  return Number.isInteger(n) && n >= 1 && n <= max ? { ok: true, value: n } : { ok: false }
}

function withFreshStore(storeRoot, step) {
  const deadline = Date.now() + RETRY_BUDGET_MS
  for (let attempt = 0; ; attempt++) {
    const left = Math.max(0, deadline - Date.now())
    const store = openClientCapsStore(storeRoot, { waitMs: Math.min(3000, left) })
    if (store.unsupported) return { error: 'STORE_UNSUPPORTED' }
    try { return step(store) }
    catch (err) {
      if (!(err instanceof Error) || !CHANGED_RE.test(err.message) || Date.now() >= deadline || attempt >= 30) throw err
      Atomics.wait(sleepBuf, 0, 0, Math.min(Math.max(1, deadline - Date.now()), 5 + Math.floor(Math.random() * 20)))
    }
  }
}

export function formatCapsTable(result, lang = 'en') {
  const zh = lang === 'zh', inf = zh ? '不限' : 'uncapped'
  const head = (zh ? `Smart Flash 客户端公平限流（只读）· 已配置 ${result.caps.length} 项` : `Smart Flash client fairness caps (read-only) · ${result.caps.length} configured`) +
    (result.unreadable ? (zh ? ' · 存储文件损坏' : ' · unreadable store') : '')
  const body = result.unreadable
    ? (zh ? [`警告：${STORE_DISPLAY} 读取不完整，部分限流可能未生效。`, '请手动修复文件，或运行 smart-flash caps clear --all 备份原件并重置全部限流。']
      : [`Warning: Some limits in ${STORE_DISPLAY} could not be read.`, 'Repair the file, or run smart-flash caps clear --all to back it up and reset all limits.'])
    : result.caps.length ? buildTable([
      zh ? ['客户端', '最大并发', '窗口上限'] : ['Client', 'Max Concurrent', 'Max / Window'],
      ...result.caps.map(c => [c.client, c.maxConcurrent === null ? inf : String(c.maxConcurrent), c.maxPerWindow === null ? inf : String(c.maxPerWindow)]),
    ]) : [zh ? '当前未配置任何客户端独立限流规则。' : 'No explicit per-client caps configured.']
  return [head, '', ...body, '', zh ? '未配置的客户端默认不限流。' : 'Unconfigured clients are uncapped by default.'].join('\n')
}

export function runCaps({
  action, client, maxConcurrent, maxPerWindow, all = false, json = false, lang = 'en',
  storePath, resolveHarness, home, env, platform = process.platform,
} = {}) {
  const zh = lang === 'zh', outLang = zh ? 'zh' : 'en', inf = zh ? '不限' : 'uncapped'
  const fail = code => ({ ok: false, action: ACTIONS.has(action) ? action : null, lang: outLang, error: code, text: ERRORS[code][zh ? 1 : 0] })
  const out = (res, text) => (json ? res : { ...res, text })
  if (!ACTIONS.has(action)) return fail('INVALID_ACTION')
  if ((action === 'list' && (client !== undefined || maxConcurrent !== undefined || maxPerWindow !== undefined || all)) || (action === 'set' && all) ||
    (action === 'clear' && (maxConcurrent !== undefined || maxPerWindow !== undefined || Boolean(all) === (client !== undefined)))) return fail('INVALID_ARGS')
  const loc = resolveSafeStore({ storePath, home, env, platform })
  if (!loc) return fail('CONFIG_UNSAFE')
  const resolver = resolveHarness ?? (id => getHarness(id, outLang))
  const aliasMeta = n => n.aliasNormalized ? { aliasNormalized: true, ...((zh || ASCII_RE.test(n.raw)) && { normalizedFrom: n.raw }) } : {}
  if (action === 'list') {
    let store; try { store = openClientCapsStore(loc.storeRoot) } catch { return fail('WRITE_FAILED') }
    if (store.unsupported) return fail('STORE_UNSUPPORTED')
    const snap = store.snapshot(), caps = Object.keys(snap).sort().map(id => ({ client: id, maxConcurrent: snap[id].maxConcurrent ?? null, maxPerWindow: snap[id].maxPerWindow ?? null }))
    const res = { ok: true, action: 'list', lang: outLang, readOnly: true, defaultPolicy: 'uncapped', unreadable: store.unreadable, caps }
    return out(res, formatCapsTable(res, outLang))
  }
  if (action === 'set') {
    const norm = normalizeClient(client, resolver, false), mc = parseBound(maxConcurrent, CAPS_BOUNDS.maxConcurrent), mw = parseBound(maxPerWindow, CAPS_BOUNDS.maxPerWindow)
    if (!norm) return fail('INVALID_CLIENT')
    if (!mc.ok || !mw.ok || (mc.value === undefined && mw.value === undefined)) return fail('INVALID_BOUNDS')
    try {
      const done = withFreshStore(loc.storeRoot, store => {
        if (store.unreadable) return { error: 'STORE_CORRUPT' }
        return { merged: store.setClientCap(norm.id, { ...(mc.value !== undefined && { maxConcurrent: mc.value }), ...(mw.value !== undefined && { maxPerWindow: mw.value }) }) }
      })
      if (done.error) return fail(done.error)
      const { merged } = done
      const cap = { maxConcurrent: merged.maxConcurrent ?? null, maxPerWindow: merged.maxPerWindow ?? null }, meta = aliasMeta(norm)
      const from = meta.normalizedFrom ? (zh ? `（来自 ${meta.normalizedFrom}）` : ` (from ${meta.normalizedFrom})`) : ''
      const text = zh ? `已保存限流 · ${norm.id}${from} · 最大并发=${cap.maxConcurrent ?? inf} · 窗口上限=${cap.maxPerWindow ?? inf} · 重启网关后生效`
        : `Cap saved · ${norm.id}${from} · max-concurrent=${cap.maxConcurrent ?? inf} · max-per-window=${cap.maxPerWindow ?? inf} · Restart the gateway to apply this cap.`
      return out({ ok: true, action: 'set', lang: outLang, client: norm.id, ...meta, cap }, text)
    } catch (err) {
      return fail(err instanceof RangeError && /Too many/.test(err.message) ? 'STORE_FULL'
        : isBusyError(err) ? 'STORE_BUSY' : 'WRITE_FAILED')
    }
  }
  if (all) {
    let recovered = false, cleared = []
    try {
      const done = withFreshStore(loc.storeRoot, store => {
        if (store.unreadable) { store.resetDamaged(); return { recovered: true, cleared: [] } }
        return { recovered: false, cleared: store.clearAll() }
      })
      if (done.error) return fail(done.error)
      recovered = done.recovered; cleared = done.cleared
    } catch (err) { return fail(isBusyError(err) ? 'STORE_BUSY' : 'WRITE_FAILED') }
    const changed = recovered || cleared.length > 0
    const text = recovered ? (zh ? `已重置全部限流。原文件已备份到 ${STORE_DISPLAY} 同目录的 .bak 文件中。` : `Client limits reset. A .bak copy of the original is next to ${STORE_DISPLAY}.`)
      : changed ? (zh ? `已清除 ${cleared.length} 项客户端限流 · 所有客户端默认不限流。` : `Cleared ${cleared.length} client cap(s) · all clients uncapped by default.`)
        : (zh ? '当前未配置客户端限流 · 未做任何更改。' : 'No client caps configured · nothing changed.')
    return out({ ok: true, action: 'clear', lang: outLang, all: true, cleared, changed, ...(recovered && { recovered: true }) }, text)
  }
  let initialStore; try { initialStore = openClientCapsStore(loc.storeRoot) } catch { return fail('WRITE_FAILED') }
  if (initialStore.unsupported) return fail('STORE_UNSUPPORTED')
  const norm = normalizeClient(client, resolver, true, id => !initialStore.unreadable && initialStore.capFor(id) !== undefined)
  if (!norm) return fail('INVALID_CLIENT')
  let changed = false
  try {
    const done = withFreshStore(loc.storeRoot, store => store.unreadable ? { error: 'STORE_CORRUPT' } : { changed: store.clearClient(norm.id) })
    if (done.error) return fail(done.error)
    changed = done.changed
  } catch (err) { return fail(isBusyError(err) ? 'STORE_BUSY' : 'WRITE_FAILED') }
  const text = changed ? (zh ? `已清除限流 · ${norm.id} · 已恢复默认不限流。` : `Cap cleared · ${norm.id} · now uncapped by default.`)
    : (zh ? `未配置限流 · ${norm.id} · 未做任何更改。` : `Cap already absent · ${norm.id} · nothing changed.`)
  return out({ ok: true, action: 'clear', lang: outLang, all: false, client: norm.id, ...aliasMeta(norm), cleared: changed ? [norm.id] : [], changed }, text)
}
