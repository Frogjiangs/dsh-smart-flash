/** Fix-it hints for gateway errors, shared by the CLI and the gateway card. Pure and browser-safe, with no imports.
 * The output holds only the copy below plus checked values: a number, a client or model ID, a port, a variable name.
 * An error's own code, message and body are never repeated, because another service may have put a key or a prompt there. */

const DEFAULT_PORT = 18432, DEFAULT_ENV = 'SMART_FLASH_TOKEN'

// Clients whose setup accepts --max-output-tokens, with the flags they need. The CLI refuses the option for all others.
// Keep in step with takesOutputLimit in templates/index.mjs. This file stays free of imports, so a test compares them.
const LIMITED = {
  'kilo-code': [], 'mimo-code': [], droid: [], crush: ['--wire messages'],
  zed: [], openclaw: [], nanobot: [], zeroclaw: [], aider: [], 'copilot-byok': [], deepagents: ['--wire messages'],
  opencode: [], pi: [], 'oh-my-pi': [], hermes: [], continue: [], 'qwen-code': [], codebuddy: [], 'kimi-cli': [], codewhale: [],
  'gajae-code': [], 'docker-agent': [], 'mini-swe-agent': [],
}

// [English, Chinese, command]. No command means that no CLI step fixes the problem.
const HINTS = {
  INVALID_MAX_TOKENS: [
    'The max output tokens value is missing or above the limit of this model.',
    '最大输出 token 数缺失，或超过了此模型的上限。', 'limit'],
  INVALID_THINKING_BUDGET: [
    'The thinking budget must be at least 1024 and lower than max output tokens. Change it, or turn thinking off.',
    '思考预算至少为 1024，并且要小于最大输出 token 数。请调整，或关闭思考。', 'status'],
  UNSUPPORTED_BETA: [
    'The client uses a beta feature that this model route does not support. Turn it off in the client, or restart the client with the settings that this command prints.',
    '客户端启用了此模型线路不支持的测试功能。请在客户端里关闭，或按下面命令给出的配置重启客户端。', 'init'],
  UNAUTHORIZED: [
    'The gateway token is missing, wrong or no longer valid. Rotate it on the gateway card in DSH Settings, set it as {env}, then restart the client.',
    '网关令牌缺失、错误或已失效。请在 DSH 设置的网关卡片里轮换令牌，设为环境变量 {env}，再重启客户端。', 'doctor'],
  INVALID_HOST: [
    'Use http://127.0.0.1:{port} as the gateway address. The gateway refuses localhost, LAN addresses and other hosts.',
    '请把网关地址写成 http://127.0.0.1:{port}。网关不接受 localhost、局域网地址和其他主机。', 'doctor'],
  MODEL_NOT_ALLOWED: [
    'This token does not cover {model} on this protocol. Use a model listed by this command, or issue a token for the one you need.',
    '此令牌不能在当前协议上使用{model}。请改用下面命令列出的模型，或为需要的模型签发令牌。', 'status'],
  NO_SUBSCRIPTION_ROUTE: [
    'No subscription account can serve {model} right now. Its quota may be used up or out of date, or overage billing may still need your confirmation. Check the gateway card in DSH Settings.',
    '现在没有订阅账号能提供{model}。可能是额度用尽、额度读数过期，或还没有确认已关闭超额扣费。请查看 DSH 设置里的网关卡片。', 'status'],
  UPSTREAM_UNAVAILABLE: [
    'No usable reply came back. The provider may be down, or a DSH chat may have taken priority. Wait a moment and try again. This command checks the local gateway only.',
    '没有收到可用的回复。可能是服务商出错，或 DSH 前台对话优先占用了线路。请稍后再试。下面的命令只检查本机网关。', 'status'],
  OWNER_LOCKED: [
    'Another DSH instance is using the gateway. Close it, then turn the gateway on again.',
    '另一个 DSH 正在使用网关。请先关闭它，再重新开启网关。', 'status'],
  RATE_LIMITED: [
    'The subscription accounts are busy or used up. Click ⚡ in DSH to see when they are back.',
    '订阅账号正忙，或者额度用完了。在 DSH 点 ⚡ 看几点恢复。'],
  REQUEST_TOO_LARGE: [
    'The conversation or an attachment is too large. Compact the conversation, start a new one, or remove large attachments.',
    '对话或附件太大了。请压缩对话、新开对话，或去掉较大的附件。'],
  UNKNOWN: [
    'The gateway refused the request. Check the local settings with this command.',
    '网关拒绝了请求。请用下面的命令检查本机设置。', 'doctor'],
}

// Additional request-level gateway codes with specific sanitized reasons and fixes.
const REQUEST_HINTS = {
  ORIGIN_DENIED: [
    'The gateway refuses requests with browser Origin or CORS headers. Connect directly from a local tool to http://127.0.0.1:{port} without Origin headers.',
    '网关拒绝带有浏览器 Origin 或 CORS 头的请求。请由本机工具直接连接 http://127.0.0.1:{port}，不要附带 Origin 请求头。'],
  PROXY_DENIED: [
    'The gateway refuses requests sent through a proxy or carrying forwarding headers. Bypass proxies for 127.0.0.1 (for example with NO_PROXY) and connect directly to http://127.0.0.1:{port}.',
    '网关拒绝经由代理或携带转发头的请求。请为 127.0.0.1 绕过代理（例如设置 NO_PROXY），并直接连接 http://127.0.0.1:{port}。'],
  NOT_FOUND: [
    'The requested endpoint or model was not found on this gateway. Check the client base URL and API path, or verify the local setup with this command.',
    '此网关上找不到请求的接口路径或模型。请核对客户端的接口地址与路径，或用下面的命令检查本机配置。', 'doctor'],
  INVALID_TARGET: [
    'The request path or query string is malformed or uses unsupported parameters. Point the client directly at http://127.0.0.1:{port} without extra query parameters, and check the setup with this command.',
    '请求路径或查询参数格式无效，或包含网关不支持的参数。请把客户端直接指向 http://127.0.0.1:{port} 且不要附加多余查询参数，并用下面的命令检查配置。', 'doctor'],
  INVALID_REQUEST: [
    'The request body is malformed or includes fields that this gateway protocol does not accept. Make sure the client protocol matches its gateway setup, or check the configuration with this command.',
    '请求体格式无效，或包含当前网关协议不接受的字段。请确认客户端所用协议与网关配置一致，或用下面的命令检查配置。', 'doctor'],
}
const ALL_HINTS = { ...HINTS, ...REQUEST_HINTS }

// The one sentence a tool prints when the gateway turns its request away: what is wrong, then where to click in DSH.
// Short, because Claude Code keeps one line while it retries: at 120 columns it prints up to 78 of ours, else "Server error".
// Pi gives up for good on words such as "billing" or "quota exceeded", and others read "too long" or "context" as a chat to
// shorten. A test keeps to both. [English, Chinese]
const REFUSALS = {
  unconfirmed: ['Smart Flash: account not confirmed yet. In DSH: ⚡ → Coding tools.',
    'Smart Flash：账号还没确认。在 DSH 点 ⚡ → 编程工具，确认后就能用。'],
  card: ['Smart Flash: account not confirmed. In DSH: ⚡ → Manage routes and accounts.',
    'Smart Flash：账号还没确认。在 DSH 点 ⚡ → 管理线路和账号，在卡片上勾选。'],
  off: ['Smart Flash: all accounts are off. In DSH: ⚡ → Manage routes and accounts.',
    'Smart Flash：没有启用的订阅账号。在 DSH 点 ⚡ → 管理线路和账号，启用一个。'],
  limits: ['Smart Flash: eligible accounts reached their limits. {when} See ⚡ in DSH.', 'Smart Flash：能处理这次请求的账号都到上限了{when}。在 DSH 点 ⚡ 看账号。'],
  next: ['Smart Flash: this account just hit its limit. A retry uses another one.', 'Smart Flash：这个账号刚到上限，重试会换到另一个账号。'],
  full: ['Smart Flash: accounts busy for 2 min. Stop a task, or add an account in ⚡.',
    'Smart Flash：账号都满着，等了 2 分钟没空位。停掉别的任务，或点 ⚡ 加账号。'],
  cap: ['Smart Flash: over the limit you set for this tool. Wait for a request to end.',
    'Smart Flash：这个工具同时发的请求到了你设的上限。等前面的做完再试。'],
  updating: ['Smart Flash is updating. Ask again in a few seconds.', 'Smart Flash 正在更新，过几秒再试。'],
  model: ['Smart Flash only serves {model} here. Switch back with /model, or restart this tool.',
    'Smart Flash 只提供 {model}。用 /model 换回来，或重开这个工具。'],
  wire: ['Smart Flash: this tool now uses another protocol. In DSH, click ⚡ → Coding tools, then disconnect it and connect it again.',
    'Smart Flash：这个工具换了协议，和接好时不一样。在 DSH 点 ⚡ → 编程工具，断开后重新接好。'],
  search: ['Smart Flash: these plans have no web search. Do not retry. Open a page by its address, or add an MCP server that searches.',
    'Smart Flash：套餐不带联网搜索，不用重试。可以直接打开网址，或接一个能搜索的 MCP 服务。'],
  format: ['Smart Flash: no usable account supports this JSON output. Nothing was sent.',
    'Smart Flash：现在能用的账号都不支持指定的 JSON 格式，这次没有发送。'],
  large: ['Smart Flash: over 64 MB, mostly pictures. Start a new chat or send fewer.',
    'Smart Flash：超过 64 MB，多半是图片太多。新开一个对话，或少带几张图。'],
  crowded: ['Smart Flash: other requests with pictures are still going out. Try again.',
    'Smart Flash：前面几个带图的请求还没发完。稍等再试就好。'],
  closing: ['Smart Flash: gateway closing. In DSH: ⚡ → Coding tools → Local gateway.',
    'Smart Flash 网关正在关闭。在 DSH 点 ⚡ → 编程工具，看「本机网关」开着没有。'],
  moment: ['Smart Flash: a DSH chat took this slot, or an account changed. Try again.',
    'Smart Flash：DSH 里的对话先用了这个位置，或账号刚有变动。再试一次就好。'],
  none: ['Smart Flash: no account can answer now. Click ⚡ in DSH to see why.', 'Smart Flash：现在没有能用的订阅账号。在 DSH 点 ⚡ 看每个账号的提示。'],
}
export const GATEWAY_REFUSALS = Object.freeze(Object.keys(REFUSALS))

function utcOffset(date) {
  const mins = -date.getTimezoneOffset()
  const sign = mins < 0 ? '-' : '+'
  const abs = Math.abs(mins), h = Math.floor(abs / 60), m = abs % 60
  return 'UTC' + sign + h + (m ? ':' + String(m).padStart(2, '0') : '')
}

/** `at` is when an account can answer again. With `guess` nobody promised that, it is only when asking makes sense. */
export function gatewayRefusal(reason, { lang, model, at, guess, now = Date.now() } = {}) {
  const zh = lang === 'zh', [en, cn] = REFUSALS[reason]
  let when = ''
  // Beyond a year it is no real promise.
  const diff = at - now
  if (diff < 366 * 86_400_000) {
    const back = new Date(at), cur = new Date(now), two = n => String(n).padStart(2, '0')
    let time = two(back.getHours()) + ':' + two(back.getMinutes())
    if (back.toDateString() !== cur.toDateString()) {
      time = zh ? (back.getMonth() + 1) + '月' + back.getDate() + '日 ' + time
        : back.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ', ' + time
    }
    if (diff >= 0 && diff <= 86_400_000 && back.getTimezoneOffset() !== cur.getTimezoneOffset()) {
      time += ' ' + utcOffset(back)
    }
    when = zh ? (guess ? '，' + time + ' 后再试' : '，约 ' + time + ' 恢复') : guess ? 'Try again after ' + time + '.' : 'Back around ' + time + '.'
  }
  return (zh ? cn : en).replace(/ ?\{when\}/, () => when && !zh ? ' ' + when : when).replace('{model}', () => model ?? (zh ? '接好时选的模型' : 'the model you connected'))
}

export const GATEWAY_HINT_CODES = Object.freeze(Object.keys(HINTS).filter(code => code !== 'UNKNOWN'))

// Names used by the gateway itself (gateway-server.mjs, gateway-infer.mjs) and by the card (gateway-contract.ts).
const ALIASES = {
  model_denied: 'MODEL_NOT_ALLOWED', model_unavailable: 'NO_SUBSCRIPTION_ROUTE', NO_ELIGIBLE_MODEL: 'NO_SUBSCRIPTION_ROUTE',
  upstream_error: 'UPSTREAM_UNAVAILABLE', request_too_large: 'REQUEST_TOO_LARGE', CONTEXT_TOO_LONG: 'REQUEST_TOO_LARGE',
  context_length_exceeded: 'REQUEST_TOO_LARGE', rate_limited: 'RATE_LIMITED',
  not_found: 'NOT_FOUND', invalid_request: 'INVALID_REQUEST',
}
const BY_STATUS = {
  401: 'UNAUTHORIZED', 413: 'REQUEST_TOO_LARGE', 429: 'RATE_LIMITED',
  502: 'UPSTREAM_UNAVAILABLE', 503: 'UPSTREAM_UNAVAILABLE', 504: 'UPSTREAM_UNAVAILABLE',
}

const SECRET = /(?:^|[^a-z0-9])(?:sk|pk|rk|ak|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_]|bearer|eyj[\w-]{8}|akia|aiza|[0-9a-f]{32}|[\w-]{40}/i
const safe = (value, shape) => typeof value === 'string' && shape.test(value) && !SECRET.test(value) ? value : undefined
const positive = (value, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value > 0 && value <= max ? value : undefined
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function canonical(code) {
  if (typeof code !== 'string') return 'UNKNOWN'
  if (Object.hasOwn(ALIASES, code)) return ALIASES[code]
  return Object.hasOwn(ALL_HINTS, code) ? code : 'UNKNOWN'
}

export function formatGatewayErrorHint(code, context) {
  const input = record(context) ? context : {}, zh = input.lang === 'zh'
  const known = canonical(code), cap = positive(input.cap)
  const client = safe(input.client, /^[a-z][a-z0-9-]{0,31}$/), model = safe(input.model, /^[a-z0-9][a-z0-9.:_+/-]{0,127}$/i)
  const port = positive(input.port, 65535) ?? DEFAULT_PORT, env = safe(input.tokenEnv, /^[a-z_]\w{0,41}$/i) ?? DEFAULT_ENV
  const [en, cn, action] = ALL_HINTS[known]

  let hint = (zh ? cn : en).replace('{port}', port).replace('{env}', env)
    .replace('{model}', () => model ? (zh ? ' ' + model : model) : zh ? '此模型' : 'this model')
  let verb = action
  const flags = []
  if (known === 'INVALID_MAX_TOKENS') {
    const takes = client && Object.hasOwn(LIMITED, client)
    if (!cap) {
      verb = 'status'
      hint += zh ? '请在客户端调低。下面的命令会列出每个模型的上限。' : ' Lower it in the client. This command lists the limit of each model.'
    } else {
      verb = 'init'
      hint += zh ? '请在客户端改为不超过 ' + cap + '。' : ' Set it to ' + cap + ' or less in the client.'
      if (!client) hint += zh ? '此命令只适用于 ' + Object.keys(LIMITED).join('、') + '。' : ' This command works for ' + Object.keys(LIMITED).join(', ') + ' only.'
      if (takes) hint += zh ? '如果提示配置冲突，请直接修改已有配置。' : ' If it reports a conflict, edit the existing entry instead.'
      // These take the limit from their launch command. There is no file to write.
      if (['copilot-cli', 'claude-code', 'openclaude'].includes(client)) flags.push('--max-output-tokens ' + cap)
      if (takes || !client) flags.push('--max-output-tokens ' + cap, '--write', ...(LIMITED[client] ?? []))
    }
  } else if (known === 'INVALID_THINKING_BUDGET' && cap) {
    hint += zh ? '此模型最多输出 ' + cap + ' token。' : ' This model allows up to ' + cap + ' output tokens.'
  }
  if (!verb) return Object.freeze({ code: known, hint })

  // doctor also runs without a client. init needs one, so an unknown client stays a placeholder.
  const target = verb === 'status' ? [] : client ? [client] : verb === 'init' ? ['<client>'] : []
  if (verb !== 'status' && model) flags.push('--model ' + model)
  if (port !== DEFAULT_PORT) flags.push('--port ' + port)
  if (env !== DEFAULT_ENV) flags.push('--token-env ' + env)
  return Object.freeze({ code: known, hint, command: ['smart-flash', verb, ...target, ...flags].join(' ') })
}

/** Accepts any gateway envelope, a bare { code } or an Error, and returns only public fields. */
export function enrichGatewayErrorPayload(error, context) {
  const input = record(context) ? context : {}, body = record(error) ? error : {}
  const inner = record(body.error) ? body.error : body
  const status = [input.status, inner.status, body.status, inner.code].find(n => Number.isInteger(n) && n >= 400 && n <= 599)
  // The Gemini envelope has a numeric code and spells the name in its message with spaces.
  const name = typeof inner.code === 'string' ? inner.code
    : typeof inner.message === 'string' ? inner.message.replaceAll(' ', '_') : undefined
  let code = canonical(name)
  // The gateway reports every engine failure as upstream_error, so the status tells a rate limit apart.
  if (code === 'UNKNOWN' || (code === 'UPSTREAM_UNAVAILABLE' && status === 429)) code = BY_STATUS[status] ?? code
  const cap = positive(input.cap) ?? positive(inner.cap) ?? positive(inner.max_output_tokens)
  return Object.freeze({ ...(status && { status }), ...formatGatewayErrorHint(code, { ...input, cap }) })
}
