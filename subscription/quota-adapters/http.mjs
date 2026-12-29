import { STEPFUN_ACCOUNT_TARGET } from './stepfun-account.mjs'
import { ZENMUX_TARGETS } from './zenmux.mjs'
import { validateQuotaCredential } from './credential-kind.mjs'
import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { MeterFailure, parseRetryAfter, readHeader, validateCredentialPrefix } from './window.mjs'
export { readingToMeterReasonCode, validateCredentialPrefix } from './window.mjs'

/** @satisfies {import('./types.mjs').OperationTable} */
const products = {
  go: { variant: 'default', bases: ['https://opencode.ai/inference/go/openai/v1'],
    endpoints: { usage: 'https://opencode.ai/inference/go/v1/usage' } },
  ollama: { variant: 'default', bases: ['https://ollama.com/v1'],
    endpoints: { balance: 'https://ollama.com/api/balance' } },
  deepseek: { variant: 'default', bases: ['https://api.deepseek.com', 'https://api.deepseek.com/v1'],
    endpoints: { balance: 'https://api.deepseek.com/user/balance' } },
  'command-code': { variant: 'default', bases: ['https://api.commandcode.ai/provider/v1'],
    endpoints: {
      credits: 'https://api.commandcode.ai/alpha/billing/credits',
      subscriptions: 'https://api.commandcode.ai/alpha/billing/subscriptions',
      summary: 'https://api.commandcode.ai/alpha/usage/summary',
    } },
  synthetic: { variant: 'default', bases: ['https://api.synthetic.new/v1', 'https://api.synthetic.new/openai/v1'],
    endpoints: { quotas: 'https://api.synthetic.new/v2/quotas' } },
  nanogpt: { variant: 'subscription-only', bases: ['https://api.nano-gpt.com/api/v1'],
    endpoints: { usage: 'https://api.nano-gpt.com/api/subscription/v1/usage' } },
  mimo: { variant: 'cn-personal',
    bases: [
      'https://token-plan-cn.xiaomimimo.com/v1',
      'https://token-plan-sgp.xiaomimimo.com/v1',
      'https://token-plan-ams.xiaomimimo.com/v1',
    ],
    endpoints: { 'token-plan': 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan' },
    variants: {
      'cn-personal': { bases: ['https://token-plan-cn.xiaomimimo.com/v1'],
        endpoints: { 'token-plan': 'https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan' } },
      'sgp-personal': { bases: ['https://token-plan-sgp.xiaomimimo.com/v1'],
        endpoints: { 'token-plan': 'https://token-plan-sgp.xiaomimimo.com/v1/platform/token_plan' } },
      'ams-personal': { bases: ['https://token-plan-ams.xiaomimimo.com/v1'],
        endpoints: { 'token-plan': 'https://token-plan-ams.xiaomimimo.com/v1/platform/token_plan' } },
    } },
  // Both regions use the same key format. A region accepts only its own base and endpoint.
  minimax: { variant: 'cn', bases: ['https://api.minimax.cn/v1', 'https://api.minimax.io/v1'],
    endpoints: { remains: 'https://api.minimax.cn/backend/account/token_plan/remains_percent' },
    variants: {
      cn: { bases: ['https://api.minimax.cn/v1'],
        endpoints: { remains: 'https://api.minimax.cn/backend/account/token_plan/remains_percent' } },
      global: { bases: ['https://api.minimax.io/v1'],
        endpoints: { remains: 'https://api.minimax.io/backend/account/token_plan/remains_percent' } },
    } },
  kimi: { variant: 'cn', bases: ['https://api.kimi.com/coding/v1', 'https://api.kimi.ai/coding/v1'],
    endpoints: { usages: 'https://api.kimi.com/coding/v1/usages' },
    variants: {
      cn: { bases: ['https://api.kimi.com/coding/v1'], endpoints: { usages: 'https://api.kimi.com/coding/v1/usages' } },
      global: { bases: ['https://api.kimi.ai/coding/v1'], endpoints: { usages: 'https://api.kimi.ai/coding/v1/usages' } },
    } },
  'stepfun-account': { variant: 'global', bases: [STEPFUN_ACCOUNT_TARGET.baseURL],
    endpoints: { accounts: STEPFUN_ACCOUNT_TARGET.endpoint } },
  zenmux: { variant: 'default', bases: [ZENMUX_TARGETS.default.baseURL],
    endpoints: { detail: ZENMUX_TARGETS.default.endpoint } },
  stepfun: { variant: 'cn', bases: ['https://api.stepfun.com/step_plan/v1'],
    endpoints: { usage: 'https://api.stepfun.com/step_plan/v1/usage' } },
  chutes: { variant: 'default', bases: ['https://llm.chutes.ai/v1'],
    endpoints: {
      usage: ['https://api.chutes.ai', 'users', 'me', 'subscription_usage'].join('/'),
      me: ['https://api.chutes.ai', 'users', 'me'].join('/'),
    } },
  venice: { variant: 'default', bases: ['https://api.venice.ai/api/v1'],
    endpoints: { 'rate-limits': 'https://api.venice.ai/api/v1/api_keys/rate_limits' } },
}
for (const product of Object.values(products)) {
  for (const region of Object.values(product.variants ?? {})) {
    Object.freeze(region.bases)
    Object.freeze(region.endpoints)
    Object.freeze(region)
  }
  Object.freeze(product.variants)
  Object.freeze(product.bases)
  Object.freeze(product.endpoints)
  Object.freeze(product)
}
/** @type {import('./types.mjs').OperationTable} */
export const QUOTA_TARGETS = Object.freeze(Object.assign(Object.create(null), products))

export function normalizeExactBase(raw) {
  if (typeof raw !== 'string' || /[\x00-\x20\x7f\\%?#]|(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) return
  try {
    const url = new URL(raw)
    const base = url.origin + (url.pathname === '/' ? '' : url.pathname)
    if (url.protocol === 'https:' && raw === base) return base
  } catch {}
}

/** The bases and endpoints of one variant, or undefined if the product does not have it. */
export function targetScope(product, variant) {
  if (!product?.variants) return variant === product?.variant ? product : undefined
  return typeof variant === 'string' && Object.hasOwn(product.variants, variant) ? product.variants[variant] : undefined
}

export function approvedTarget(binding, operation) {
  if (binding == null) return
  const { adapterId, variant, baseURL, url } = binding
  if (typeof adapterId !== 'string' || !Object.hasOwn(QUOTA_TARGETS, adapterId)) return
  const scope = targetScope(QUOTA_TARGETS[adapterId], variant)
  if (!scope?.bases.includes(normalizeExactBase(baseURL))) return
  if (typeof operation !== 'string' || !Object.hasOwn(scope.endpoints, operation)) return
  const literal = scope.endpoints[operation]
  if (url === undefined || url === literal) return literal
}

const paths = new Set([
  'body', 'active', 'state', 'allowOverage', 'degraded', 'limits', 'routing', 'routing.recommendedMode',
  'routing.subscriptionQuotaAvailable', 'routing.paidSpendPolicyAllowsBalance',
  'period', 'period.currentPeriodEnd', 'period.start_at', 'period.end_at', 'object', 'plan_code',
  'auto_renew', 'claw_enabled', 'quota', 'quota.total_credits', 'quota.used_credits', 'quota.remaining_credits',
])
for (const field of ['dailyInputTokens', 'weeklyInputTokens']) {
  paths.add(field)
  paths.add('limits.' + field)
  for (const key of ['used', 'remaining', 'percentUsed', 'resetAt', 'degraded']) paths.add(field + '.' + key)
}
const tags = new Set(['missing', 'null', 'array', 'object', 'string', 'boolean', 'number', 'other',
  'integer', 'positive-integer', 'fraction', 'utc', 'iso', 'timestamp-ms', 'consistent', 'json', 'invalid'])

export function createDiffCollector() {
  const entries = []
  return Object.freeze({
    diff(path, expected, actual) {
      if (paths.has(path) && tags.has(expected) && tags.has(actual) && entries.length < 32)
        entries.push(Object.freeze({ path, expected, actual }))
    },
    snapshot: () => Object.freeze(entries.slice()),
  })
}

const reserved = new BlockList()
for (const cidr of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
  '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [ip, bits] = cidr.split('/')
  reserved.addSubnet(ip, Number(bits), isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}

export function isPublicAddress(ip) {
  if (typeof ip !== 'string' || ip.includes('%')) return false
  if (isIP(ip) === 4) return !reserved.check(ip, 'ipv4')
  // Only global unicast 2000::/3. Excludes mapped IPv4, NAT64, ULA and link-local.
  return isIP(ip) === 6 && /^[23][0-9a-f]{3}:/i.test(ip) && !reserved.check(ip, 'ipv6')
}

// Dial the checked address directly. Host, SNI and certificate verification use the original name.
function transport(options) {
  const { address, servername, path, headers, signal } = options
  return new Promise((resolve, reject) => {
    let settled = false
    const req = request({ hostname: address, port: 443, servername, method: 'GET', path, headers,
      signal, agent: false, rejectUnauthorized: true }, res => {
      if (settled) return res.destroy()
      settled = true
      resolve({ status: res.statusCode, headers: res.headers, body: res, req })
    })
    req.on('error', error => {
      if (settled) return
      settled = true
      req.destroy()
      reject(error)
    })
    req.end()
  })
}

const MAX_BYTES = 256 * 1024
const tooLarge = () => new MeterFailure('schema', 'RESPONSE_TOO_LARGE')
const invalid = () => new MeterFailure('schema', 'INVALID_RESPONSE')
async function stopBody(body, reader, req) {
  req?.destroy()
  if (reader) await reader.cancel()
  else if (body?.destroy) body.destroy()
  else await body?.cancel?.()
}

async function* webChunks(reader) {
  while (true) {
    const { value, done } = await reader.read()
    if (done) return
    yield value
  }
}

function statusFailure(status, headers, now) {
  if (status >= 300 && status < 400) return new MeterFailure('forbidden', 'REDIRECT_BLOCKED')
  if (status === 401) return new MeterFailure('auth', 'AUTH_INVALID')
  if (status === 402) return new MeterFailure('forbidden', 'BILLING_DENIED')
  if (status === 403) return new MeterFailure('forbidden', 'FORBIDDEN')
  if (status === 404) return new MeterFailure('unsupported', 'QUOTA_UNAVAILABLE')
  if (status === 429) return new MeterFailure('rate', 'RATE_LIMITED', parseRetryAfter(headers, now))
  return new MeterFailure('transient', 'QUOTA_UNAVAILABLE', parseRetryAfter(headers, now), status)
}

export async function readQuotaResponse({ status, headers, body, redirected, req }, signal, now, diff) {
  let reader, stopped = false
  const cancel = () => {
    if (stopped) return
    stopped = true
    stopBody(body, reader, req).catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (redirected || status !== 200) throw statusFailure(redirected ? 302 : status, headers, now)
    const encoding = readHeader(headers, 'content-encoding')
    if (encoding !== undefined && encoding !== 'identity') throw invalid()
    const declared = readHeader(headers, 'content-length')
    if (declared === null || (declared !== undefined && !/^\d+$/.test(declared))) throw invalid()
    if (Number(declared) > MAX_BYTES) throw tooLarge()
    if (!body) throw invalid()
    const chunks = []
    let size = 0
    reader = body.getReader?.()
    for await (const chunk of reader ? webChunks(reader) : body) {
      signal.throwIfAborted()
      if (!(chunk instanceof Uint8Array)) throw invalid()
      size += chunk.byteLength
      if (size > MAX_BYTES) throw tooLarge()
      if (chunk.byteLength) chunks.push(chunk)
    }
    signal.throwIfAborted()
    if (declared != null && Number(declared) !== size) throw invalid()
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
    } catch {
      diff?.('body', 'json', 'invalid')
      throw invalid()
    }
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader?.releaseLock()
  }
}

/** One getter per verified binding and refresh. A fake must supply both I/O functions. */
export function createQuotaGet(binding, io = { lookup, transport }) {
  const deadline = AbortSignal.timeout(8000)
  const refresh = binding?.signal ? AbortSignal.any([binding.signal, deadline]) : deadline
  const denied = () => new MeterFailure('forbidden', 'UNAPPROVED_PROVIDER_TARGET')
  async function execute(operation, signal) {
    signal.throwIfAborted()
    const url = approvedTarget(binding, operation)
    if (!url) throw denied()
    const { hostname: servername, pathname: path } = new URL(url)
    const token = binding.token
    const kind = binding.adapterId === 'mimo' ? 'bearer-tp' : binding.adapterId === 'minimax' ? 'bearer-sk-cp'
      : binding.adapterId === 'kimi' ? 'bearer-sk-kimi' : 'bearer'
    if (binding.adapterId === 'zenmux' ? !validateQuotaCredential('bearer-sk-mg-v1', token) : !validateCredentialPrefix(kind, token))
      throw new MeterFailure('auth', 'INVALID_CREDENTIAL')
    const records = await io.lookup(servername, { all: true, verbatim: true })
    signal.throwIfAborted()
    if (!Array.isArray(records) || !records.length) throw denied()
    const addresses = Array.from(records, r => r?.address)
    if (!addresses.every(isPublicAddress)) throw denied()
    const address = addresses.find(ip => isIP(ip) === 4) ?? addresses[0]
    const headers = { host: servername, accept: 'application/json', 'accept-encoding': 'identity',
      'cache-control': 'no-store', authorization: 'Bearer ' + token,
      'user-agent': binding.adapterId === 'command-code' ? 'cli' : 'DSH-Smart-Flash' }
    const response = await io.transport({ address, servername, path, headers,
      method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit', signal })
    binding.onStatus?.(operation, response.status)
    return readQuotaResponse(response, signal, io.now?.() ?? Date.now(), binding.diff)
  }
  return async (operation, opSignal) => {
    const signal = opSignal ? AbortSignal.any([opSignal, refresh]) : refresh
    const aborted = Promise.withResolvers()
    const onAbort = () => {
      const cancelled = binding?.signal?.aborted || opSignal?.aborted
      aborted.reject(new MeterFailure('transient', cancelled ? 'CANCELLED' : 'TIMEOUT'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (signal.aborted) onAbort()
      return await Promise.race([aborted.promise, execute(operation, signal)])
    } catch (error) {
      if (error instanceof MeterFailure) throw error
      throw new MeterFailure('transient', 'QUOTA_UNAVAILABLE')
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
}
