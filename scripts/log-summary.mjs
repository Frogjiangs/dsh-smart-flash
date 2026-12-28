#!/usr/bin/env node
// Smart Flash 本地运行日志汇总（只读，不写任何文件）。
//   node scripts/log-summary.mjs (<logs 目录> | --auto) [--hours 24] [--json] [--fails 10] [--session <会话 id>] [--lang=en]
// <logs 目录> 是 Smart Flash 状态目录下的 logs/（subscription/run-log.ts 写的 run-YYYY-MM-DD.jsonl）。
// --hours 0 看全部；--session 把会话 id 算成日志里的短哈希再筛（日志里没有会话原 id）。
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isMainEntrypoint, resolveSmartFlashPaths } from './xplat-cli-paths.mjs'

/** Same text as run-log.ts SESSION_HASH_PREFIX: the same session gives the same tag. */
export const SESSION_HASH_PREFIX = 'smart-flash/run-log/v1:'
const FILE = /^run-\d{4}-\d{2}-\d{2}\.jsonl$/
export const sessionTag = id => createHash('sha256').update(SESSION_HASH_PREFIX + id).digest('hex').slice(0, 10)

const FAILED = new Set(['fail', 'noline', 'unknown', 'unsent'])

/** Every row of every log file, oldest file first; rows before `since` (epoch ms) and broken lines are skipped. */
export function readRows(dir, { since = -Infinity } = {}) {
  const rows = []
  let names = []
  try { names = readdirSync(dir).filter(n => FILE.test(n)).sort() } catch { return rows }
  for (const name of names) {
    let text = ''
    try { text = readFileSync(join(dir, name), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      if (!row || typeof row !== 'object') continue
      const at = Date.parse(row.t)
      if (!Number.isFinite(at) || at < since) continue
      row.at = at
      rows.push(row)
    }
  }
  return rows.sort((a, b) => a.at - b.at)
}

const median = s => {
  if (!s.length) return null
  s.sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2)
}
const num = v => typeof v === 'number' && Number.isFinite(v) ? v : undefined
const isAux = r => r.aux || r.purpose != null

// Only explicit cache-warm rows identify warms. A merged failure keeps the first row's usage only.
function summarizeWarm(rows) {
  let requests = 0, ok = 0, unsent = 0, complete = 0, cacheHitSamples = 0, inputSamples = 0, reads = 0
  let inputTokens = null, cacheReadTokens = null, outputTokens = null
  const tokens = v => Number.isSafeInteger(v) && v >= 0 ? v : null
  for (const r of rows) {
    const n = num(r.n) ?? 1
    requests += n
    if (r.res === 'noline' || r.res === 'unsent') { unsent += n; continue }
    if (r.res === 'ok') ok += n
    const input = tokens(r.in), read = tokens(r.cr), output = tokens(r.out)
    if (input !== null) inputTokens = (inputTokens ?? 0) + input
    if (read !== null) cacheReadTokens = (cacheReadTokens ?? 0) + read
    if (output !== null) outputTokens = (outputTokens ?? 0) + output
    if (!(input > 0)) continue
    if (output !== null) complete++
    // DSH can omit zero reads. Keep all measured input in the denominator.
    inputSamples++
    if (read !== null && read <= input) { reads += read; cacheHitSamples++ }
  }
  const lowerBound = cacheHitSamples > 0 && cacheHitSamples < inputSamples
  return { requests, ok, unsent, inputTokens, cacheReadTokens, outputTokens, missingSamples: requests - unsent - complete,
    cacheHitSamples, lowerBound, cacheHit: cacheHitSamples ? Math.floor(reads / inputTokens * 1000) / 1000 : null }
}

/** Per account: successes, failures, cancels, handovers, official requests, median first-token and total times. */
export function summarize(rows, { fails = 10, events = 10 } = {}) {
  const accounts = new Map()
  const failCodes = {}
  const warm = []
  let drops = 0, auxiliary = 0, auxiliaryFailed = 0, unknownAuxiliary = 0
  for (const r of rows) {
    const n = num(r.n) ?? 1
    if (r.k === 'drop') drops += num(r.n) ?? 0
    if (r.k === 'fail') {
      if (isAux(r)) { auxiliaryFailed += n; continue }
      const code = r.code ?? r.raw ?? '?'
      failCodes[code] = (failCodes[code] ?? 0) + n
    }
    if (r.k !== 'req') continue
    const key = `${r.route ?? ''}|${r.ep ?? ''}`
    let a = accounts.get(key)
    if (!a) {
      a = { route: r.route, ep: r.ep, acct: r.acct, ok: 0, fail: 0, cancel: 0, other: 0, hop: 0, official: 0, aux: 0,
        ttft: [], total: [], wait: [], input: 0, cacheRead: 0, output: 0 }
      accounts.set(key, a)
    }
    if (r.acct) a.acct = r.acct
    if (r.off) a.official += n
    if (isAux(r)) {
      a.aux += n
      auxiliary += n
      if (r.purpose === 'cache-warm') warm.push(r)
      else if (r.purpose == null) unknownAuxiliary += n
      continue
    }
    if (num(r.hop)) a.hop += n
    if (num(r.waitMs) !== undefined) a.wait.push(r.waitMs)
    if (r.res === 'ok') {
      a.ok += n
      if (num(r.ttftMs) !== undefined) a.ttft.push(r.ttftMs)
      if (num(r.totalMs) !== undefined) a.total.push(r.totalMs)
      a.input += num(r.in) ?? 0
      a.cacheRead += num(r.cr) ?? 0
      a.output += num(r.out) ?? 0
    } else if (r.res === 'cancel') a.cancel += n
    else if (r.res === 'fail' || r.res === 'noline') a.fail += n
    else a.other += n
  }
  const list = [...accounts.values()].map(a => ({
    route: a.route ?? null, ep: a.ep ?? null, acct: a.acct ?? null,
    ok: a.ok, fail: a.fail, cancel: a.cancel, other: a.other, handover: a.hop, official: a.official, auxiliary: a.aux,
    ttftMedianMs: median(a.ttft), totalMedianMs: median(a.total), waitMedianMs: median(a.wait),
    inputTokens: a.input, cacheReadTokens: a.cacheRead, outputTokens: a.output,
    cacheHit: a.input > 0 ? Math.round(a.cacheRead / a.input * 1000) / 1000 : null,
  })).sort((x, y) => (y.ok + y.fail + y.cancel + y.other) - (x.ok + x.fail + x.cancel + x.other))
  const latest = (limit, match) => rows.filter(match).slice(-limit).reverse().map(({ at: _at, ...r }) => r)
  const failures = latest(fails, r => !isAux(r) && (r.k === 'fail' || (r.k === 'req' && FAILED.has(r.res))))
  const recent = latest(events, r => typeof r.k === 'string' && Object.hasOwn(KIND, r.k))
  const total = list.reduce((s, a) => s + a.ok + a.fail + a.cancel + a.other, 0)
  const ok = list.reduce((s, a) => s + a.ok, 0)
  return {
    from: rows[0]?.t ?? null, to: rows.at(-1)?.t ?? null, rows: rows.length,
    requests: total, ok, successRate: total ? Math.round(ok / total * 1000) / 1000 : null,
    auxiliary, auxiliaryFailed, unknownAuxiliary, cacheWarm: warm.length || !unknownAuxiliary ? summarizeWarm(warm) : null,
    official: list.reduce((s, a) => s + a.official, 0), handover: list.reduce((s, a) => s + a.handover, 0),
    failedSteps: Object.values(failCodes).reduce((s, n) => s + n, 0), failCodes, drops,
    accounts: list, failures, events: recent,
  }
}

const cjk = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/
const width = s => [...String(s)].reduce((w, c) => w + (cjk.test(c) ? 2 : 1), 0)
const pad = (s, w) => String(s) + ' '.repeat(Math.max(0, w - width(s)))
const ms = v => v === null || v === undefined ? '—' : v >= 10_000 ? `${Math.round(v / 1000)}s` : v >= 1000 ? `${(v / 1000).toFixed(1)}s` : `${v}ms`
const pct = v => v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`
const when = t => typeof t === 'string' ? t.slice(5, 19).replace('T', ' ') : '—'
const table = (head, rows) => {
  const w = head.map((h, i) => Math.max(width(h), ...rows.map(r => width(r[i]))))
  return [head, ...rows].map(r => r.map((c, i) => pad(c, w[i])).join('  ').trimEnd()).join('\n')
}
const RES = { ok: '完成', fail: '失败', cancel: '撤销', unsent: '没发出', unknown: '不明', noline: '没线路' }
const KIND = { line: '线路', cmd: '操作', diff: '差异', start: '启动', stop: '停止' }

const RES_EN = { ok: 'Completed', fail: 'Failed', cancel: 'Canceled', unsent: 'Unsent', unknown: 'Unknown', noline: 'No route' }
const KIND_EN = { line: 'Route', cmd: 'Command', diff: 'Change', start: 'Start', stop: 'Stop' }

// The run log stores a closed set of Chinese line reasons. Keep this standalone CLI free of UI dependencies.
const REASON_EN = new Map([
  ['密钥无效：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复', 'Invalid key. Check the key in DSH Settings → Models. Routing resumes automatically after the fix.'],
  ['登录已过期：请在 DSH 左下角「更多 → 登录」登录 DeepSeek，之后自动恢复', 'Sign-in expired. Sign in to DeepSeek via More → Sign in in DSH to resume routing.'],
  ['没权限：请确认这个账号开通了订阅，处理后点右上角「刷新用量」', 'Access denied. Check the subscription, then select Refresh usage.'],
  ['没权限：请到 OpenCode 控制台的 Settings › Privacy › Regions 选上 Global，处理后点右上角「刷新用量」', 'Access denied. Enable Global under Settings › Privacy › Regions in OpenCode, then select Refresh usage.'],
  ['找不到模型：请到 DSH「设置 → 模型」核对模型名，改好后自动恢复', 'Model not found. Check the name in DSH Settings → Models. Routing resumes automatically after the fix.'],
  ['额度用完', 'Quota exhausted'], ['被限流', 'Rate limited'], ['余额不足', 'Insufficient balance'], ['刚出错', 'Recent error'],
  ['官方余额不足', 'Insufficient official balance'], ['DSH 中没有这个供应商', 'Provider missing in DSH'], ['[文本]', '[text]'],
])
const defaultLocale = () => process.env.SMART_FLASH_LOCALE?.trim() || process.env.DSH_LOCALE?.trim()
const isEnglish = locale => /^en(?:[-_]|$)/i.test(String(locale ?? '').trim())

/** Format the console report without changing the structured summary or user-supplied names. */
export function render(s, locale = defaultLocale()) {
  const en = isEnglish(locale)
  const t = (zh, english) => en ? english : zh
  const reason = value => en ? REASON_EN.get(value) ?? value : value
  // Log rows carry endpoint IDs, but no marker for generated key names.
  const account = ({ route, ep, acct }) => {
    if (!en || ep !== `${route}-1`) return acct
    if (route === 'deepseek-api' && acct === 'DeepSeek 官方余额') return 'DeepSeek official balance'
    if (['go', 'ollama', 'official'].includes(route) && acct === '接入点 1') return 'Endpoint 1'
    return acct
  }
  const out = []
  out.push(t(
    `时段 ${when(s.from)} → ${when(s.to)}，共 ${s.rows} 行；主请求 ${s.requests} 次，完成 ${s.ok}（${pct(s.successRate)}），`
      + `换线 ${s.handover}，走官方 ${s.official}，报错给用户 ${s.failedSteps}${s.drops ? `，日志丢了 ${s.drops} 行` : ''}`,
    `Period ${when(s.from)} → ${when(s.to)} · Log rows: ${s.rows} · Main requests: ${s.requests} · Completed: ${s.ok} (${pct(s.successRate)})`
      + ` · Route switches: ${s.handover} · Official: ${s.official} · User-visible errors: ${s.failedSteps}${s.drops ? ` · Dropped rows: ${s.drops}` : ''}`))
  if (s.auxiliary || s.auxiliaryFailed) {
    out.push(t(
      `辅助请求 ${s.auxiliary} 次，报错 ${s.auxiliaryFailed} 次` + (s.unknownAuxiliary ? `，其中 ${s.unknownAuxiliary} 次用途不明，无法判断是否保温` : ''),
      `Auxiliary requests: ${s.auxiliary} · Errors: ${s.auxiliaryFailed}` + (s.unknownAuxiliary ? ` · Unknown purpose: ${s.unknownAuxiliary} (cache warming unconfirmed)` : '')))
    const w = s.cacheWarm
    if (w?.requests) {
      const hit = w.lowerBound ? t('至少 ', 'at least ') + Math.floor(w.cacheHit * 100) + '%' : t(' ', '') + pct(w.cacheHit)
      out.push(t(
        `已标记的保温尝试 ${w.requests} 次，完成 ${w.ok} 次，未发出 ${w.unsent} 次，用量缺项 ${w.missingSamples} 次`,
        `Tagged cache-warming attempts: ${w.requests} · Completed: ${w.ok} · Unsent: ${w.unsent} · Incomplete usage: ${w.missingSamples}`),
      t(`已记录的保温用量（token） 输入 ${w.inputTokens ?? '—'}，缓存读 ${w.cacheReadTokens ?? '—'}，输出 ${w.outputTokens ?? '—'}，缓存命中${hit}（${w.cacheHitSamples} 次报告缓存读）`,
        `Cache-warming tokens · Input: ${w.inputTokens ?? '—'} · Cache reads: ${w.cacheReadTokens ?? '—'} · Output: ${w.outputTokens ?? '—'} · Cache hit rate: ${hit} (samples reporting reads: ${w.cacheHitSamples})`))
    }
  }
  if (s.accounts.length) {
    out.push('', table(t(
      ['账号', '线路', '完成', '失败', '撤销', '其他', '换线', '官方', '辅助', '首字中位', '总用时中位', '缓存命中'],
      ['Account', 'Route', 'Completed', 'Failed', 'Canceled', 'Other', 'Switches', 'Official', 'Aux', 'Median TTFT', 'Median total', 'Cache hit']),
      s.accounts.map(a => [account(a) ?? t('（没拿到线路）', '(no route)'), a.ep ?? a.route ?? '—', a.ok, a.fail, a.cancel, a.other, a.handover, a.official, a.auxiliary,
        ms(a.ttftMedianMs), ms(a.totalMedianMs), pct(a.cacheHit)])))
  }
  const codes = Object.entries(s.failCodes).sort((a, b) => b[1] - a[1])
  if (codes.length) out.push('', t('报错给用户的分类：', 'User-visible errors by code: ') + codes.map(([c, n]) => `${c}×${n}`).join(t('，', ', ')))
  if (s.failures.length) {
    out.push('', t(`最近 ${s.failures.length} 条失败：`, `Recent failures (${s.failures.length}):`), table(
      t(['时间', '会话', '账号', '结果', '原因', '次数'], ['Time', 'Session', 'Account', 'Result', 'Reason', 'Count']),
      s.failures.map(r => [when(r.t), r.s ?? '—', r.k === 'fail' ? t('（整步报错）', '(step error)') : account(r) ?? r.ep ?? '—',
        r.k === 'fail' ? t('报错', 'Error') : t(RES, RES_EN)[r.res] ?? r.res, reason(r.why ?? r.code ?? r.raw ?? '—'), r.n ?? 1])))
  }
  if (s.events.length) {
    const note = value => value ? t(`（${value}）`, ` (${value})`) : ''
    out.push('', t(`最近 ${s.events.length} 条事件：`, `Recent events (${s.events.length}):`), table(t(['时间', '类别', '内容'], ['Time', 'Type', 'Details']),
      s.events.map(r => [when(r.t), t(KIND, KIND_EN)[r.k] ?? r.k,
        r.k === 'line' ? `${account(r) ?? r.ep} ${r.from ?? '?'}→${r.to}${note(reason(r.why))}`
          : r.k === 'cmd' ? `${r.name}${r.v === undefined ? '' : `=${reason(r.v)}`}${note(r.by)}${r.n > 1 ? ` ×${r.n}` : ''}`
            : r.k === 'diff' ? `${r.kind} ${r.line ?? ''} ${r.code ?? ''}${r.n > 1 ? ` ×${r.n}` : ''}`.trim()
              : r.k === 'start' ? t('版本 ', 'Version ') + (r.v ?? '?') : ''])))
  }
  if (!s.rows) out.push('', t('这段时间没有日志。', 'No logs for this period.'))
  return out.join('\n')
}

function takeLang(args) {
  const eq = args.findIndex(arg => arg.startsWith('--lang='))
  if (eq >= 0) return args.splice(eq, 1)[0].slice(7)
  const sp = args.indexOf('--lang')
  if (sp >= 0) {
    const next = args[sp + 1]
    if (next !== undefined && !next.startsWith('-')) return args.splice(sp, 2)[1]
    args.splice(sp, 1)
    return ''
  }
  return defaultLocale()
}

function main(argv) {
  const args = [...argv]
  const locale = takeLang(args)
  const usage = isEnglish(locale)
    ? 'Usage: node log-summary.mjs (<logs directory> | --auto) [--hours 24] [--json] [--fails 10] [--session <session ID>] [--lang=en]'
    : '用法：node log-summary.mjs (<logs 目录> | --auto) [--hours 24] [--json] [--fails 10] [--session <会话 id>] [--lang=en]'
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage)
    return 0
  }
  const flag = name => {
    const i = args.indexOf(name)
    if (i < 0) return undefined
    const [, v] = args.splice(i, 2)
    return v
  }
  const json = args.includes('--json')
  if (json) args.splice(args.indexOf('--json'), 1)
  const hours = Number(flag('--hours') ?? 24)
  const fails = Number(flag('--fails') ?? 10)
  const session = flag('--session')
  const auto = args.includes('--auto')
  const dir = auto ? resolveSmartFlashPaths().logsDir : args[0]
  if (args.length !== 1 || !dir?.trim() || !Number.isFinite(hours) || hours < 0 || !Number.isFinite(fails) || fails < 0) {
    console.error(usage)
    return 2
  }
  const since = hours > 0 ? Date.now() - hours * 3_600_000 : -Infinity
  let rows = readRows(resolve(dir), { since })
  if (session !== undefined) {
    const tag = sessionTag(session)
    rows = rows.filter(r => r.s === tag)
  }
  const summary = summarize(rows, { fails })
  console.log(json ? JSON.stringify(summary, null, 2) : render(summary, locale))
  return 0
}

if (import.meta.main ?? isMainEntrypoint(import.meta.url)) process.exitCode = main(process.argv.slice(2))
