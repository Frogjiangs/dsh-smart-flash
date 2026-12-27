/** 日常真会收到的报错样子：状态码、响应头、正文。来源写在每条的 from 里。`want` 是一个普通用户会要的结果：
 *  wait 等一等就好；say 等不来，当场说；ask 是这条消息自己的问题，当场说，换线也没用。 */
import { answer as a, KEY, type Line, type Upstream } from './not-sent-rig.ts'

const json = (code: number, body: unknown, headers: Record<string, string> = {}): Upstream => res => {
  res.writeHead(code, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
}
const ds = (code: number, message: string, type = 'invalid_request_error', headers?: Record<string, string>) =>
  json(code, { error: { message, type, param: null, code: 'invalid_request_error' } }, headers)
const go = (code: number, type: string, message: string, headers?: Record<string, string>) => json(code, { type: 'error', error: { type, message } }, headers)
const ol = (code: number, message: string, headers?: Record<string, string>) => json(code, { error: { message, type: 'api_error', param: null, code: null } }, headers)
const qw = (code: number, kind: string, message: string, headers?: Record<string, string>) => json(code, { error: { message, type: kind, param: null, code: kind }, request_id: 'a1b2c3d4' }, headers)
const page = (code: number, title: string) => a.raw(code, `<!DOCTYPE html><html lang="en-US"><head><title>${title}</title><style>${'a{}'.repeat(500)}</style></head><body><h1>${title}</h1>Cloudflare Ray ID: 8f00ba4</body></html>`)

export type Shape = { name: string; line: Line; up: Upstream; want: 'wait' | 'say' | 'ask'; from: string; goSpent?: { until?: number } }
const DS = 'https://api-docs.deepseek.com/quick_start/error_codes', OL = 'https://docs.ollama.com/api/errors', GO = 'https://opencode.ai/docs/go/'
const QW = 'https://docs.qwencloud.com/api-reference/preparation/error-messages'
const T = new Date(2026, 11, 21, 14).getTime(), HOUR = 3_600_000

export const SHAPES: readonly Shape[] = [
  // DeepSeek 官方余额
  { name: '官方 429 太快', line: 'official', up: ds(429, 'Rate limit reached'), want: 'wait', from: DS },
  { name: '官方 402 余额不足', line: 'official', up: ds(402, 'Insufficient Balance', 'unknown_error'), want: 'say', from: DS },
  { name: '官方 401', line: 'official', up: ds(401, 'Authentication Fails, Your api key: ****key_1 is invalid', 'authentication_error'), want: 'say', from: DS },
  { name: '官方 503 太忙', line: 'official', up: ds(503, 'Service is too busy. We advise users to temporarily switch to alternative LLM API service providers.', 'service_unavailable_error'), want: 'wait', from: DS },
  { name: '官方 422 参数错', line: 'official', up: ds(422, 'Invalid parameters'), want: 'ask', from: DS },
  { name: '官方 400 内容被拒', line: 'official', up: ds(400, 'Content Exists Risk'), want: 'ask', from: '官方错误页没单列，按常见样子写的' },
  // opencode Go
  { name: 'Go 每分钟限流，有等待时间', line: 'go', up: go(429, 'RateLimitError', 'Rate limit exceeded. Please try again later.', { 'retry-after': '40' }), want: 'wait', from: '没找到原文，按公开的错误名写的' },
  { name: 'Go 每分钟限流，没说等多久', line: 'go', up: go(429, 'RateLimitError', 'Rate limit exceeded. Please try again later.'), want: 'wait', from: '没找到原文，按公开的错误名写的' },
  { name: 'Go 5 小时用完，读得到几点恢复', line: 'go', up: go(429, 'GoUsageLimitError', '5-hour usage limit reached. Resets in 2hr 15min.'), want: 'wait', goSpent: { until: T + 2.25 * HOUR }, from: 'https://github.com/can1357/oh-my-pi/pull/12091' },
  { name: 'Go 5 小时用完，只有正文说几点', line: 'go', up: go(429, 'GoUsageLimitError', 'OpenCode Go usage limit reached (5-hour, resets in 2h 17m).'), want: 'wait', from: 'https://github.com/KellamA/pi2/issues/556' },
  { name: 'Go 每周用完，读得到几点恢复', line: 'go', up: go(429, 'GoUsageLimitError', 'Weekly usage limit reached. Resets in 3 days.'), want: 'say', goSpent: { until: T + 72 * HOUR }, from: GO },
  { name: 'Go 每月用完，响应头说 25 天', line: 'go', up: go(429, 'GoUsageLimitError', 'Monthly usage limit reached. Resets in 25 days.', { 'retry-after': '2160000' }), want: 'say', from: GO },
  { name: 'Go 401 Key 不对', line: 'go', up: go(401, 'AuthError', `Invalid API key. ${KEY}`), want: 'say', from: GO },
  { name: 'Go 401 说余额不足', line: 'go', up: go(401, 'CreditsError', 'Insufficient balance. Manage your billing here: https://opencode.ai/workspace/wrk_01ABC/billing'), want: 'say', from: 'https://github.com/swear01/deepseek-latch-gateway/pull/12' },
  { name: 'Go 401 说模型不支持', line: 'go', up: go(401, 'ModelError', 'Model deepseek-v4.1-flash is not supported'), want: 'say', from: 'https://github.com/eltmon/overdeck/issues/3938' },
  { name: 'Go 403 没订阅', line: 'go', up: go(403, 'SubscriptionError', 'OpenCode Go subscription required.'), want: 'say', from: GO },
  // 新网关自己的拒绝一律包成 server_error，状态却是 400（官方成员的说明：https://github.com/anomalyco/opencode/pull/49195）
  { name: 'Go 400 没放行 Global', line: 'go', up: ds(400, "Upstream request failed: This Go model requires Global regions. Select Global in your workspace's Privacy settings to use it.", 'server_error'), want: 'say', from: '在 DSH 里碰到的人贴的：https://github.com/anomalyco/opencode/issues/58044' },
  { name: 'Go 400 没放行 Global，11 月起的说法', line: 'go', up: ds(400, "This OpenCode Go model is hosted outside Europe and the United States. Select Global in your workspace's Privacy settings to use it.", 'server_error'), want: 'say', from: 'https://github.com/anomalyco/opencode/issues/64904' },
  { name: 'Go 400 没放行拿去训练的模型', line: 'go', up: ds(400, "This Go model trains on request data. Allow paid endpoints that train on request data in your workspace's Privacy settings to use it.", 'server_error'), want: 'say', from: 'https://github.com/anomalyco/opencode/issues/58589' },
  { name: 'Go 400 模型暂时不在', line: 'go', up: ds(400, 'Model is unavailable.', 'server_error'), want: 'wait', from: 'https://github.com/anomalyco/opencode/issues/50900' },
  { name: 'Go 400 模型暂时不在，带前缀', line: 'go', up: ds(400, 'Upstream request failed: Model is unavailable.', 'server_error'), want: 'wait', from: '同上，前缀见 58044' },
  { name: 'Go 429 工作区预算用完', line: 'go', up: ds(429, 'Account budget exceeded', 'server_error'), want: 'say', from: 'https://github.com/anomalyco/opencode/pull/49195' },
  { name: 'Go 410 模型下架', line: 'go', up: ds(410, 'Model deepseek-v4.1-flash has been deprecated. Use deepseek-v5-flash instead.', 'server_error'), want: 'say', from: 'https://github.com/anomalyco/opencode/pull/75552' },
  // Ollama 云
  { name: 'Ollama 429 并发满', line: 'ollama', up: ol(429, 'too many concurrent requests'), want: 'wait', from: OL },
  { name: 'Ollama 429 会话额度用完，没说几点', line: 'ollama', up: ol(429, 'you (someone) have reached your session usage limit, upgrade for higher limits: https://ollama.com/upgrade'), want: 'say', from: 'https://github.com/diegosouzapw/OmniRoute/issues/7071' },
  { name: 'Ollama 429 每周额度用完', line: 'ollama', up: ol(429, 'you (someone) have reached your weekly usage limit, add usage credits: https://ollama.com/settings'), want: 'say', from: 'https://github.com/MindStone-Agent/MindStone-Agent/issues/582' },
  { name: 'Ollama 402 要付款', line: 'ollama', up: ol(402, 'payment required'), want: 'say', from: OL },
  { name: 'Ollama 403 账号停用', line: 'ollama', up: ol(403, 'account suspended'), want: 'say', from: OL },
  { name: 'Ollama 401 带登录链接', line: 'ollama', up: json(401, { error: 'unauthorized', signin_url: `https://ollama.com/connect?name=PC&key=${Buffer.from(KEY).toString('base64')}` }), want: 'say', from: OL },
  { name: 'Ollama 404 模型下架', line: 'ollama', up: ol(404, 'model "deepseek-v4.1-flash:1214" not found'), want: 'say', from: OL },
  { name: 'Ollama 500', line: 'ollama', up: ol(500, 'Internal Server Error (ref: 3f1c2b7e-0f6a-4a51-9d1e-2b1f0a7c9e11)'), want: 'wait', from: OL },
  { name: 'Ollama 503 有等待时间', line: 'ollama', up: ol(503, 'server overloaded, please retry shortly', { 'retry-after': '20' }), want: 'wait', from: OL },
  // 千问 Token Plan（其余自己加的线路同样走这条路）
  { name: '千问 429 每分钟字数限流', line: 'qwen', up: qw(429, 'insufficient_quota', 'Allocated quota exceeded, please increase your quota limit.'), want: 'wait', from: QW },
  { name: '千问 429 每分钟字数限流，另一句', line: 'qwen', up: qw(429, 'insufficient_quota', 'You exceeded your current quota, check your plan and billing details.'), want: 'wait', from: QW },
  { name: '千问 429 每分钟次数限流', line: 'qwen', up: qw(429, 'limit_requests', 'You exceeded your current requests list.'), want: 'wait', from: QW },
  { name: '千问 429 并发满', line: 'qwen', up: qw(429, 'Throttling', 'Too many concurrent requests.'), want: 'wait', from: QW },
  { name: '千问 429 套餐额度用完', line: 'qwen', up: qw(429, 'Throttling.AllocationQuota', 'Your token-plan quota has been exhausted'), want: 'say', from: 'https://github.com/holon-run/holon/issues/3447' },
  { name: '千问 429 套餐到期欠费', line: 'qwen', up: qw(429, 'PrepaidBillOverdue', 'The prepaid bill is overdue.'), want: 'say', from: QW },
  { name: '千问 429 没开通', line: 'qwen', up: qw(429, 'CommodityNotPurchased', 'Commodity has not purchased yet.'), want: 'say', from: QW },
  { name: '千问 400 欠费停用', line: 'qwen', up: qw(400, 'Arrearage', 'Access denied, make sure your account is in good standing.'), want: 'say', from: QW },
  { name: '千问 401 令牌过期', line: 'qwen', up: qw(401, 'invalid_api_key', 'invalid access token or token expired.'), want: 'say', from: QW },
  { name: '千问 403 没权限', line: 'qwen', up: qw(403, 'Model.AccessDenied', 'Model access denied.'), want: 'say', from: QW },
  { name: '千问 404 没这个模型', line: 'qwen', up: qw(404, 'model_not_found', 'The model deepseek-v4.1-flash-1214 does not exist or you do not have access to it.'), want: 'say', from: QW },
  { name: '千问 400 内容被拒', line: 'qwen', up: qw(400, 'data_inspection_failed', 'Input data may contain inappropriate content.'), want: 'ask', from: QW },
  { name: '千问 503 系统忙', line: 'qwen', up: qw(503, 'ServiceUnavailable', 'Too many requests. Your requests are being throttled due to system capacity limits. Try again later.'), want: 'wait', from: QW },
  // 哪家都会有
  { name: '上下文太长', line: 'go', up: go(400, 'invalid_request_error', "This model's maximum context length is 1048576 tokens. However, you requested 1200000 tokens."), want: 'ask', from: '旧考题 not-sent.spec.ts' },
  { name: '请求格式错', line: 'go', up: ds(400, 'Failed to deserialize the JSON body into the target type: messages[3]: missing field `content`'), want: 'ask', from: DS },
  { name: '502 Cloudflare 网页', line: 'ollama', up: page(502, 'ollama.com | 502: Bad gateway'), want: 'wait', from: '旧考题 not-sent-truth.spec.ts' },
  { name: '403 Cloudflare 拦截网页', line: 'go', up: page(403, 'Attention Required! | Cloudflare'), want: 'say', from: '没找到原文，按常见样子写的' },
  { name: '504', line: 'go', up: a.raw(504, 'Gateway Timeout', 'text/plain'), want: 'wait', from: DS },
  { name: '529 过载', line: 'go', up: go(529, 'overloaded_error', 'Overloaded'), want: 'wait', from: '没找到原文，按常见样子写的' },
  { name: '连接被重置', line: 'go', up: a.reset, want: 'say', from: '旧考题' },
  { name: '域名解析失败', line: 'go', up: 'dns', want: 'say', from: '旧考题' },
  { name: '证书过期', line: 'go', up: { code: 'CERT_HAS_EXPIRED', message: 'certificate has expired' }, want: 'say', from: 'Node 错误号' },
  { name: '本机代理没开', line: 'go', up: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:7890' }, want: 'say', from: 'Node 错误号' },
  { name: '代理要登录 407', line: 'go', up: { code: 'UND_ERR_ABORTED', message: 'Proxy response (407) !== 200 when HTTP Tunneling' }, want: 'say', from: 'undici ProxyAgent' },
  { name: '代理的节点挂了 502', line: 'go', up: { code: 'UND_ERR_ABORTED', message: 'Proxy response (502) !== 200 when HTTP Tunneling' }, want: 'say', from: 'undici ProxyAgent' },
  { name: 'TLS 对不上（代理端口填错）', line: 'go', up: { code: 'ERR_SSL_WRONG_VERSION_NUMBER', message: 'SSL routines:ssl3_get_record:wrong version number' }, want: 'say', from: 'Node 错误号' },
  { name: 'TLS 握手被掐断', line: 'go', up: { code: 'ECONNRESET', message: 'Client network socket disconnected before secure TLS connection was established' }, want: 'say', from: 'Node 错误号' },
  { name: '连上不出字', line: 'go', up: a.silent, want: 'say', from: '旧考题' },
  { name: '出字到一半断', line: 'go', up: a.half, want: 'say', from: '旧考题' },
  { name: '200 但正文是错误 JSON', line: 'go', up: json(200, { error: { message: 'Internal server error', type: 'server_error' } }), want: 'wait', from: '没找到原文，按常见样子写的' },
  { name: '200 流里第一句就是限流', line: 'go', up: a.raw(200, `data: ${JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error', code: 429 } })}\n\n`, 'text/event-stream'), want: 'wait', from: '没找到原文，按常见样子写的' },
]
