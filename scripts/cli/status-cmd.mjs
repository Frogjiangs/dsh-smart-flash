import { request } from 'node:http'
import { enrichGatewayErrorPayload, formatGatewayErrorHint } from '../../subscription/harness/error-hints.mjs'

const HOST = '127.0.0.1', TIMEOUT_MS = 2000, MAX_BYTES = 1024 * 1024
// The only two routes this command may call. Neither one reaches a provider: the gateway counts tokens itself.
const MODELS = '/v1/models', COUNT = '/v1/messages/count_tokens'
const WIRES = ['chat', 'responses', 'messages', 'gemini']
// Well formed, but never issued.
const WRONG_TOKEN = 'x'.repeat(43)

// Results that are not gateway errors. Every other code takes its text from error-hints.mjs.
const LOCAL = {
  GATEWAY_OFF: ['No gateway answers at 127.0.0.1:{port}. Turn on the local gateway in DSH Settings, then check the port shown there.',
    '127.0.0.1:{port} 上没有网关响应。请在 DSH 设置里开启本机网关，再核对那里显示的端口。'],
  GATEWAY_TIMEOUT: ['The gateway did not answer within two seconds. Try again, or turn it off and on in DSH Settings.',
    '网关在两秒内没有响应。请重试，或在 DSH 设置里关闭后重新开启。'],
  WRONG_SERVICE: ['The program on port {port} does not answer like the Smart Flash gateway. Check the port shown in DSH Settings.',
    '端口 {port} 上的程序不像 Smart Flash 网关。请核对 DSH 设置里显示的端口。'],
  WIRE_NOT_COVERED: ['Skipped because no listed model uses the Messages protocol. The token works for the protocols shown below.',
    '列出的模型都不用 Messages 协议，所以跳过。此令牌可用于下方所列的协议。'],
  AUTH_NOT_ENFORCED: ['A wrong token was accepted. Stop using this port until you know which program is running there.',
    '错误的令牌也被接受。请先停用此端口，查清是哪个程序在运行。'],
}
const LABELS = {
  listener: ['Gateway', '网关'], auth: ['Token', '令牌'], models: ['Models', '模型'], 'count-tokens': ['Token counting', '计算 token 数'],
  'x-api-key': ['x-api-key header', 'x-api-key 请求头'], 'wrong-token': ['Wrong token refused', '拒绝错误令牌'],
}
const STATES = { pass: ['PASS', '通过'], fail: ['FAIL', '失败'], skip: ['SKIP', '跳过'] }

/** Node's own fetch can follow NODE_USE_ENV_PROXY to a proxy. A direct socket keeps the token on this machine. */
function loopbackFetch(url, { method, headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, signal, agent: false, family: 4 }, res => {
      const chunks = []
      let size = 0
      res.on('error', reject)
      res.on('data', chunk => {
        size += chunk.length
        if (size > MAX_BYTES) res.destroy(new Error('limit'))
        else chunks.push(chunk)
      })
      res.on('end', () => resolve({ status: res.statusCode, text: async () => Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(body)
  })
}

function failureCode(error) {
  const names = [error?.name, error?.code, error?.cause?.name, error?.cause?.code]
  const has = list => list.some(name => names.includes(name))
  if (has(['ECONNREFUSED', 'ECONNRESET'])) return 'GATEWAY_OFF'
  return has(['TimeoutError', 'AbortError', 'ABORT_ERR']) ? 'GATEWAY_TIMEOUT' : 'WRONG_SERVICE'
}

const positive = value => Number.isSafeInteger(value) && value > 0
const validModelId = id => typeof id === 'string' && /^[a-z0-9][a-z0-9.:_+/-]{0,127}$/i.test(id) &&
  id.split('/').every(seg => seg && seg !== '.' && seg !== '..')
// A misconfigured server can return a credential in place of a public model ID.
// Match high-confidence secret prefixes at any non-alphanumeric boundary while allowing -hf-/-ak- in model names.
const SECRET_PREFIX_RE = /(?:^|[^a-z0-9])(?:(?:sk|tp|pk|rk|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|xai|whsec|npm)[-_]|(?:hf|ak|cpk)_|oc_sk_|(?:syn|cmd|oc)_(?=[a-z._-]*\d)|(?:akia|asia)[a-z0-9]{8,})|bearer|eyj[\w-]{8}|akia|aiza/i
const SEGMENT_ACCESS_KEY_RE = /^ak-[a-z0-9._-]{16,}$/i
const CLEAN_LOWER_MODEL_RE = /^(?:[a-z0-9]+(?:-[a-z0-9]+)+|[a-z0-9]+(?:_[a-z0-9]+)+)$/
// Human-readable model name parts (words, versions, quant/size specs) without random alternating case.
const HUMAN_MODEL_PART_RE = /^(?:\d{1,8}|[a-z]{2,16}\d{0,4}|[a-z]\d{1,4}|\d{1,4}[a-z]{1,2}|[a-z]\d{1,3}[a-z]|[A-Z][a-z]{1,15}\d{0,4}|[A-Z][a-z]{2,10}(?:[A-Z][a-z]{2,10}|[A-Z]{2,3})\d{0,2}|[A-Z]{2,6}\d{0,4}|[A-Z]\d{1,4}|\d{1,4}[A-Z]{1,2}|[A-Z]\d{1,3}[A-Z]\d{0,2})$/
const HUMAN_WORD_PART_RE = /^(?:[A-Z][a-z]{2,15}\d{0,2}|[a-z]{3,16}\d{0,2}|[A-Z][a-z]{2,10}(?:[A-Z][a-z]{2,10}|[A-Z]{2,3})\d{0,2})$/
const CLEAN_PATH_SEG_RE = /^(?:[a-z0-9]{1,31}|[A-Z][a-z]{1,23}\d{0,4}|[A-Z][a-z]{2,10}(?:[A-Z][a-z]{2,10}|[A-Z]{2,3})\d{0,2}|[A-Z]{2,6}\d{0,2}|[A-Z]\d{1,4}|\d{1,4}[A-Z]{1,2}|[A-Z]\d{1,3}[A-Z]\d{0,2})$/
const BASE64_RUN_RE = /[A-Za-z0-9+/]{40,}/g
function isStructuredModelSegment(seg) {
  if (CLEAN_LOWER_MODEL_RE.test(seg)) return true
  const sep = seg.includes('-') ? (seg.includes('_') ? '' : '-') : (seg.includes('_') ? '_' : '')
  if (!sep || seg.includes('+')) return false
  const parts = seg.split(sep)
  if (parts.length < 5 || seg.length - (parts.length - 1) < parts.length * 3) return false
  let words = 0
  for (const part of parts) {
    if (!HUMAN_MODEL_PART_RE.test(part)) return false
    if (HUMAN_WORD_PART_RE.test(part)) words++
  }
  return words >= 2
}
function isSuspiciousBase64Run(run) {
  if (run.includes('+') || !run.includes('/')) return true
  const parts = run.split('/')
  if (run.length - (parts.length - 1) < parts.length * 3) return true
  return !parts.every(part => CLEAN_PATH_SEG_RE.test(part)) || !parts.some(part => /[a-z]{3}/i.test(part))
}
function isOpaqueTokenSegment(seg) {
  if (/[a-z0-9]{32,}/i.test(seg)) return true
  return seg.length >= 40 && /^[A-Za-z0-9_+-]+$/.test(seg) && !isStructuredModelSegment(seg)
}
function isSecretModel(id, token) {
  if (token && id.includes(token)) return true
  if (SECRET_PREFIX_RE.test(id)) return true
  for (const [run] of id.matchAll(BASE64_RUN_RE)) if (isSuspiciousBase64Run(run)) return true
  return id.split(/[/:.]/).some(seg => SEGMENT_ACCESS_KEY_RE.test(seg) || isOpaqueTokenSegment(seg))
}
function publicModel(row, token) {
  if (!validModelId(row?.id)) return { kind: 'invalid' }
  if (isSecretModel(row.id, token)) return { kind: 'secret' }
  const wires = row.capabilities?.wires
  return {
    kind: 'ok',
    model: {
      id: row.id, ...(Array.isArray(wires) && { wires: WIRES.filter(wire => wires.includes(wire)) }),
      ...(positive(row.context_window) && { contextWindow: row.context_window }),
      ...(positive(row.max_output_tokens) && { maxOutputTokens: row.max_output_tokens }),
    },
  }
}
function readModels({ status, data }, token) {
  if (status !== 200 || data?.object !== 'list' || !Array.isArray(data.data)) return
  const models = []
  let filtered = 0
  for (const row of data.data) {
    const parsed = publicModel(row, token)
    if (parsed.kind === 'invalid') return
    if (parsed.kind === 'secret') { filtered++; continue }
    models.push(parsed.model)
  }
  if (data.data.length > 0 && models.length === 0) return
  return { models, filtered }
}

// CJK characters take two columns in a terminal.
const width = text => [...text].reduce((sum, char) => sum + (char > '\u2e80' ? 2 : 1), 0)
function table(rows) {
  const columns = rows[0].map((_, i) => Math.max(...rows.map(row => width(row[i]))))
  return rows.map(row => row.map((cell, i) => cell + ' '.repeat(columns[i] - width(cell))).join('  ').trimEnd())
}

function render({ baseUrl, models, checks }, zh) {
  const at = zh ? 1 : 0, lines = [(zh ? '本机网关状态' : 'Local gateway status') + ' · ' + baseUrl, '']
  const heads = table(checks.map(({ id, state, code }) => [STATES[state][at], LABELS[id][at], code]))
  checks.forEach(({ action, command }, i) => {
    lines.push(heads[i])
    if (action) lines.push('      ' + action)
    if (command) lines.push('      ' + (zh ? '运行：' : 'Run: ') + command)
  })
  if (models.length) {
    const unknown = zh ? '未提供' : 'not given'
    lines.push('', ...table([zh ? ['模型', '协议', '上下文', '最大输出'] : ['Model', 'Protocols', 'Context', 'Max output'],
      ...models.map(m => [m.id, m.wires?.join(', ') || unknown, String(m.contextWindow ?? unknown), String(m.maxOutputTokens ?? unknown)])]))
  }
  return [...lines, '', zh ? '只读检查。没有调用模型，也没有消耗额度。' : 'Read-only check. No model was called and no quota was used.'].join('\n')
}

export async function runStatus({
  port, token, lang = 'en', json = false, probeWires = false, fetchImpl = loopbackFetch, host = HOST, tokenEnvVar,
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid port')
  const zh = lang === 'zh', baseUrl = 'http://' + HOST + ':' + port
  const context = { lang: zh ? 'zh' : 'en', port, tokenEnv: tokenEnvVar }
  const checks = []
  let models = [], stage = 'listener'

  function check(state, code = 'OK', { hint = LOCAL[code]?.[zh ? 1 : 0].replace('{port}', port), command } = {}) {
    // Never answer a status problem with this same command.
    if (command?.startsWith('smart-flash status')) command = undefined
    checks.push({ id: stage, state, code, ...(hint && { action: hint }), ...(command && { command }) })
    return state === 'pass'
  }
  // Only fixed text and a known code are kept from a refused reply.
  function refused({ status, data }) {
    const known = enrichGatewayErrorPayload(data, { ...context, status })
    return known.code === 'UNKNOWN' ? check('fail', 'WRONG_SERVICE') : check('fail', known.code, known)
  }
  async function call(path, headers, body) {
    const response = await fetchImpl(baseUrl + path, {
      method: body ? 'POST' : 'GET', headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    const text = await response.text()
    let data
    try { data = JSON.parse(text) } catch { /* Not a gateway reply. The caller reports it. */ }
    return { status: response.status, data }
  }

  async function connect() {
    if (host !== HOST) return check('fail', 'INVALID_HOST', formatGatewayErrorHint('INVALID_HOST', context))
    // Ask without a token first, so an unrelated program on this port never receives it.
    const first = await call(MODELS)
    if (first.data?.error?.code === 'INVALID_HOST') return refused(first)
    if (first.status !== 401 || first.data?.error?.code !== 'UNAUTHORIZED') return check('fail', 'WRONG_SERVICE')
    check('pass')
    stage = 'auth'
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return check('fail', token ? 'TOKEN_INVALID' : 'TOKEN_MISSING', formatGatewayErrorHint('UNAUTHORIZED', context))
    }
    const listed = await call(MODELS, { authorization: 'Bearer ' + token })
    if (listed.status !== 200) return refused(listed)
    check('pass')
    stage = 'models'
    const parsed = readModels(listed, token)
    if (!parsed) return check('fail', 'WRONG_SERVICE')
    models = parsed.models
    if (!models.length) return check('fail', 'NO_MODELS', formatGatewayErrorHint('NO_SUBSCRIPTION_ROUTE', context))
    const filteredHint = parsed.filtered
      ? (zh ? `已过滤 ${parsed.filtered} 个疑似密钥的模型条目。`
        : `Filtered ${parsed.filtered} credential-like model ${parsed.filtered === 1 ? 'entry' : 'entries'}.`)
      : undefined
    return check('pass', 'OK', { hint: filteredHint })
  }

  async function probe() {
    stage = 'count-tokens'
    const target = models.find(model => !model.wires || model.wires.includes('messages'))
    if (!target) check('skip', 'WIRE_NOT_COVERED')
    else {
      const counted = await call(COUNT, { authorization: 'Bearer ' + token, 'anthropic-version': '2023-06-01' },
        { model: target.id, messages: [{ role: 'user', content: 'ping' }] })
      if (counted.status !== 200) refused(counted)
      else positive(counted.data?.input_tokens) ? check('pass') : check('fail', 'WRONG_SERVICE')
    }
    stage = 'x-api-key'
    const parity = await call(MODELS, { 'x-api-key': token })
    if (parity.status !== 200) refused(parity)
    else readModels(parity, token) ? check('pass') : check('fail', 'WRONG_SERVICE')
    stage = 'wrong-token'
    for (const headers of [{ authorization: 'Bearer ' + WRONG_TOKEN }, { 'x-api-key': WRONG_TOKEN }]) {
      const { status } = await call(MODELS, headers)
      if (status !== 401) return check('fail', status < 300 ? 'AUTH_NOT_ENFORCED' : 'WRONG_SERVICE')
    }
    check('pass')
  }

  // Thrown text can quote a header, so only its kind is reported.
  try { if (await connect() && probeWires) await probe() } catch (error) { check('fail', failureCode(error)) }
  const error = checks.find(item => item.state === 'fail')?.code
  const result = { ok: !error, ...(error && { error }), baseUrl, models, checks }
  return json ? result : { ...result, text: render(result, zh) }
}
