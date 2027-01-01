import { HARNESS_IDS } from '../../subscription/harness/templates/catalog.mjs'
import { assertDiagClean, redactDiagText } from './diag-redact.mjs'

// Only public vocabulary and counters cross the boundary. Even a well-formed
// custom client, model or harness ID could be a username or a piece of a prompt.
const LEGACY_HARNESSES = ['codex', 'claude', 'gemini', 'cursor-cli', 'copilot', 'github-copilot', 'vscode']
const HARNESSES = [...new Set([...HARNESS_IDS, ...LEGACY_HARNESSES])]
const DETECTED = ['configured', 'detected-unconfigured', 'unsafe-link', 'eol', 'unreadable', 'incomplete']
const SCAN_STATUSES = [...DETECTED, 'outside-home']
const CHECKS = ['listener', 'auth', 'models', 'count-tokens', 'x-api-key', 'wrong-token']
const WIRES = ['chat', 'responses', 'messages', 'gemini']
const LIVE_WIRES = ['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini-generate', 'unknown']
const ERRORS = [
  'INVALID_MAX_TOKENS', 'INVALID_THINKING_BUDGET', 'UNSUPPORTED_BETA', 'UNAUTHORIZED', 'INVALID_HOST',
  'MODEL_NOT_ALLOWED', 'NO_SUBSCRIPTION_ROUTE', 'UPSTREAM_UNAVAILABLE', 'OWNER_LOCKED', 'RATE_LIMITED',
  'REQUEST_TOO_LARGE', 'GATEWAY_OFF', 'GATEWAY_TIMEOUT', 'WRONG_SERVICE', 'WIRE_NOT_COVERED',
  'AUTH_NOT_ENFORCED', 'TOKEN_INVALID', 'TOKEN_MISSING', 'NO_MODELS',
]
const rows = value => Array.isArray(value) ? value : []
const pick = (list, value, fallback = 'unknown') => list.includes(value) ? value : fallback
const count = (value, fallback = 0) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
const release = (value, privacy) => typeof value === 'string' && /^v?\d{1,4}(?:\.\d{1,4}){0,2}$/.test(value)
  ? redactDiagText(value, privacy) : 'unknown'

function scanSummary(scan) {
  if (!scan) return null
  const source = rows(scan.harnesses), s = scan.summary ?? {}
  const number = status => source.filter(row => row?.status === status).length
  const found = source.filter(row => row?.detected === true || (row?.detected !== false && DETECTED.includes(row?.status)))
  const unreadable = count(s.unreadable, number('unreadable'))
  const incomplete = count(s.incomplete, number('incomplete'))
  const outsideHome = count(s.outsideHome, number('outside-home'))
  const summary = {
    total: count(s.total, source.length), detected: count(s.detected, found.length),
    configured: count(s.configured, number('configured')), unconfigured: count(s.unconfigured, number('detected-unconfigured')),
    unsafeLinks: count(s.unsafeLinks, number('unsafe-link')), eol: count(s.eol, number('eol')),
    bridgeCoexistence: count(s.bridgeCoexistence, found.filter(row => row.bridgeDetected === true).length),
    ...(unreadable ? { unreadable } : {}),
    ...(incomplete ? { incomplete } : {}),
    ...(outsideHome ? { outsideHome } : {}),
  }
  const harnesses = found.slice(0, 20).map(row => ({
    id: pick(HARNESSES, row.id, 'other'), status: pick(SCAN_STATUSES, row.status), bridgeDetected: row.bridgeDetected === true,
  }))
  return { summary, harnesses, omitted: found.length - harnesses.length }
}

function statusSummary(status) {
  if (!status) return null
  const models = rows(status.models)
  const checks = rows(status.checks).slice(0, 6).map(row => ({
    id: pick(CHECKS, row?.id), state: pick(['pass', 'fail', 'skip'], row?.state),
    code: row?.code === 'OK' ? 'OK' : pick(ERRORS, row?.code, 'UNKNOWN'),
  }))
  const error = status.error ?? checks.find(row => row.state === 'fail')?.code
  return {
    ok: typeof status.ok === 'boolean' ? status.ok : null, error: error ? pick(ERRORS, error, 'UNKNOWN') : null,
    modelCount: models.length, wires: WIRES.filter(wire => models.some(row => rows(row?.wires).includes(wire))), checks,
  }
}

function telemetrySummary(snapshot) {
  if (!snapshot) return null
  const clients = rows(snapshot.clients)
  const sum = key => clients.reduce((total, row) => Math.min(Number.MAX_SAFE_INTEGER, total + count(row?.[key])), 0)
  return {
    totalActive: count(snapshot.totalActive, sum('activeCount')), clientCount: clients.length,
    okCount: sum('okCount'), errCount: sum('errCount'),
    wires: LIVE_WIRES.filter(wire => clients.some(row => row?.wire === wire)),
    recentErrors: rows(snapshot.recentErrors).slice(0, 16).map(row => pick(ERRORS, row?.errorCode, 'UNKNOWN')),
  }
}

const ZH = {
  configured: '已配置', 'detected-unconfigured': '未配置', 'unsafe-link': '不安全链接',
  unreadable: '不可读', incomplete: '未查完', 'outside-home': '主目录外', eol: '已停用',
  other: '其他', unknown: '未知', pass: '通过', fail: '失败', skip: '跳过',
}

const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`

function markdown({ version, platform, arch, nodeVersion, scan, status, telemetry, lang }) {
  const zh = lang === 'zh', label = word => zh ? ZH[word] ?? word : word
  const missing = zh ? '未采集' : 'Not collected'
  const lines = [`## Smart Flash ${version} · ${zh ? '诊断摘要' : 'Diagnostics'}`,
    `- ${platform} / ${arch} · Node.js ${nodeVersion}`, '', zh ? '### 客户端' : '### Harnesses']
  if (!scan) lines.push(missing)
  else {
    const s = scan.summary
    lines.push(zh ? `- 检测到 ${s.detected}/${s.total} · 已配置 ${s.configured} · 未配置 ${s.unconfigured}`
      : `- ${s.detected}/${s.total} detected · ${s.configured} configured · ${s.unconfigured} unconfigured`)
    const extras = [
      s.unreadable ? (zh ? `不可读 ${s.unreadable}` : `${s.unreadable} unreadable`) : '',
      s.incomplete ? (zh ? `未查完 ${s.incomplete}` : `${s.incomplete} incomplete`) : '',
      s.outsideHome ? (zh ? `主目录外 ${s.outsideHome}` : `${s.outsideHome} outside $HOME`) : '',
    ].filter(Boolean)
    lines.push((zh ? `- 不安全链接 ${s.unsafeLinks} · 已停用 ${s.eol} · Bridge 共存 ${s.bridgeCoexistence}`
      : `- ${plural(s.unsafeLinks, 'unsafe link')} · ${s.eol} EOL · ${s.bridgeCoexistence} with Bridge`)
      + (extras.length ? ' · ' + extras.join(' · ') : ''))
    for (const row of scan.harnesses) {
      lines.push(`- ${label(row.id)} · ${label(row.status)}${row.bridgeDetected ? ' · Bridge' : ''}`)
    }
    if (scan.omitted) lines.push(zh ? `- 另有 ${scan.omitted} 项` : `- ${scan.omitted} more`)
  }
  lines.push('', zh ? '### 本机网关' : '### Local gateway')
  if (!status) lines.push(missing)
  else {
    const state = status.error === 'GATEWAY_OFF' ? (zh ? '离线' : 'offline')
      : label(status.ok === true ? 'pass' : status.ok === false ? 'fail' : 'unknown')
    const models = zh ? `${status.modelCount} 个模型` : plural(status.modelCount, 'model')
    lines.push(`- ${state}${status.error ? ' · ' + status.error : ''}`,
      `- ${models}${status.wires.length ? ' · ' + status.wires.join(', ') : ''}`)
    for (const row of status.checks) lines.push(`- ${row.id} · ${label(row.state)} · ${row.code}`)
  }
  lines.push('', zh ? '### 遥测' : '### Telemetry')
  if (!telemetry) lines.push(missing)
  else {
    const t = telemetry
    lines.push(zh ? `- 客户端 ${t.clientCount} · 活跃请求 ${t.totalActive} · 成功 ${t.okCount} · 失败 ${t.errCount}`
      : `- ${plural(t.clientCount, 'client')} · ${t.totalActive} active · ${t.okCount} successful · ${t.errCount} failed`)
    if (t.wires.length) lines.push('- ' + t.wires.join(', '))
    if (t.recentErrors.length) lines.push((zh ? '- 最近错误 · ' : '- Recent errors · ') + t.recentErrors.join(', '))
  }
  return lines.join('\n')
}

export function buildDiagBundle({
  version, platform, arch, nodeVersion, scanResult, statusResult, telemetrySnapshot,
  lang = 'en', format = 'markdown', home, username,
} = {}) {
  const json = format === 'json', privacy = { home, username }
  // Versions are the only input strings that can appear without an exact vocabulary match.
  const versionPrivacy = json ? privacy : undefined
  const report = {
    version: release(version, versionPrivacy), lang: lang === 'zh' ? 'zh' : 'en',
    platform: pick(['win32', 'linux', 'darwin', 'freebsd', 'openbsd', 'aix', 'sunos', 'android'], platform ?? scanResult?.platform),
    arch: pick(['x64', 'arm64', 'ia32', 'arm', 'ppc64', 's390x', 'riscv64', 'loong64'], arch),
    nodeVersion: release(nodeVersion, versionPrivacy),
    scan: scanSummary(scanResult), status: statusSummary(statusResult), telemetry: telemetrySummary(telemetrySnapshot),
  }
  if (!json) return redactDiagText(markdown(report), privacy)
  const result = JSON.stringify(report)
  assertDiagClean(result)
  return result
}
