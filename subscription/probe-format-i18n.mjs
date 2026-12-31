/**
 * Bilingual EN/ZH formatters for "Test Quota Read" UI cards, `smart-flash probe`,
 * `smart-flash serve` gateway status, and harness setup guides. Shared with the browser.
 */

import { getHarness } from './harness/templates/catalog.mjs'
import { GLM_KIMI_OVERAGE_NOTICES } from './profiles/glm-kimi-profiles.mjs'

const KIMI_NOTICE = GLM_KIMI_OVERAGE_NOTICES['kimi-extra-usage-auto-deducted']

export const PROBE_I18N = Object.freeze({
  en: Object.freeze({
    probeTitle: 'Test Quota Read', readOnlyNote: 'Read-only quota check; sends no chat requests',
    noQuotaKey: 'No management key configured (optional)', prepaid: 'Prepaid account verified', denied: 'Prepaid account required',
    statusOk: 'Quota read succeeded', statusFailed: 'Quota read failed',
    paidPack: 'Qwen and Bailian overages may automatically use paid add-on packs. Smart Flash cannot verify subscription-only billing, so neither automatic nor manual routing will use this plan.',
    overagePostpaid: 'Volcengine Ark Agent Plan stops at its limit by default. If you enable postpaid overage in the console, Ark may switch to postpaid billing on the same key. That setting cannot be confirmed online, so neither automatic nor manual routing will use it.',
    arkCodingUnconfirmed: 'Volcengine Ark Coding Plan is reported to pause at its limit without charging your balance. The official terms and overage options are unverified. Smart Flash cannot read its quota, so neither automatic nor manual routing will use it.',
    paidCreditPack: 'Once the plan is used up, MiniMax takes from your paid credit packs by default, and Smart Flash cannot see whether that is off. An account is used only after you confirm it in Manage routes and accounts.',
    kimiExtraUsage: KIMI_NOTICE.en,
    stepfunGlobalUnmetered: 'StepFun Global has no public quota endpoint. Only verified prepaid accounts can be used. Confirm your Step Plan and check add-on packs before use.',
    tencentPersonalUnmetered: 'Tencent Cloud offers no way to read the quota here (check it in the console: TokenHub › Token Plan › General Token Plan). Only the Personal plan is supported, as Enterprise plans can bill for overage. An account is used only after you confirm it in Manage routes and accounts.',
    qianfanNoFlash1214: 'Flash 1214 is unverified for Qianfan Personal. If your plan includes Flash 1017, add it in DSH Settings → Models and select it manually.',
    bailianPersonalUnmetered: 'Alibaba Bailian Token Plan Personal has no API-key quota endpoint (check the Bailian console). It does not fall back to pay-as-you-go, though purchased add-on packs auto-deduct. An account is used only after you confirm it in Manage routes and accounts.',
    qianfanPersonalUnmetered: 'Check quota and billing under My Subscriptions in Qianfan. Confirm each Personal account under Manage routes and accounts. Select Flash 1017 manually. Flash 1214 is unverified.',
    zenmuxExtraUsageUnmetered: 'A ZenMux management key can read usage but cannot check Extra Usage. Turn off Extra Usage and confirm each account.',
    codingToolsOnly: 'Bailian Coding Plan is for interactive coding tools only. Do not use it for scripts or batch jobs.',
    goTeamsBalance: 'Go Teams turns on “Use balance” by default—turn it off first.',
    guardSubOnly: 'Subscription only (balance spend blocked)',
    guardMimoOverseas: 'MiMo overseas overage rules are unverified. Check your plan before sending.',
    guardWarnHybrid: 'Cannot verify whether extra balance or paid add-on packs may be charged.',
    guardPostpaid: 'Cannot confirm online whether overage will be billed as postpaid.',
    guardCodingHardStop: 'Hard-stop plan quota (no paid add-on packs); interactive coding tools only.',
    reason_METER_UNAVAILABLE: 'Quota meter unavailable', reason_AUTH_INVALID: 'Invalid credentials or unauthorized',
    reason_QUOTA_EXHAUSTED: 'Subscription quota exhausted', reason_MODEL_NOT_FOUND: 'Model not in this plan',
    reason_UNSUPPORTED_QUOTA_KIND: 'Unsupported quota meter (no read API)',
    detail_SUBSCRIPTION_UNPROVEN: 'Subscription-only billing is not confirmed. Check that the plan is active and extra spending is off.',
    detail_DEGRADED: 'The provider marked this reading as degraded. Wait for a new reading.',
    detail_STALE_PERIOD: 'This reading is not for the current period. Wait for a new reading.',
    detail_INVALID_WINDOW: 'The quota window data is invalid. Check remaining quota with the provider.',
    detail_INVALID_RESPONSE: 'The quota reply format is not recognized. Check remaining quota with the provider.',
    detail_BILLING_DENIED: 'Billing was denied or is not covered by the subscription. Check the plan and its billing policy.',
    detail_RATE_LIMITED: 'The provider is limiting requests. Wait before reading again.',
    detail_UNSUPPORTED_QUOTA_KIND: 'Remaining quota cannot be read here. Check it with the provider.',
    detail_PLAN_REGION_REQUIRED: 'A key for this plan works in one region only. Name the plan of that region.',
    detail_MODEL_NOT_ALLOWED: 'No request was sent. Quota is shared by the whole account, so the model can be left out.',
    detail_CHUTES_NO_SUBSCRIPTION: 'No active Chutes subscription found. Smart Flash requires an existing subscription and a $0 prepaid balance. Do not top up to connect.',
    detail_CHUTES_TIER_TOO_LOW: 'Chutes reports a monthly fee under $10. Smart Flash blocks this account below that threshold. Adding credit will not help.',
    detail_CHUTES_BALANCE_POSITIVE: 'Chutes account has a positive prepaid balance (balance > 0), which would be billed on overage. Blocked until balance reaches $0.',
    detail_CHUTES_INVOICE_ENABLED: 'Chutes account has postpaid invoice billing enabled, which can incur overage charges. Use a personal subscription account without invoice billing.',
    detail_CHUTES_ME_FORBIDDEN: 'This Chutes API key cannot read account profile to verify $0 balance and no invoice billing. Create a key with account-read permission at chutes.ai/account/access/.',
    detail_VENICE_USD_BALANCE_POSITIVE: 'Venice account has a positive prepaid USD balance (USD > 0), which would be billed once bundled credits or DIEM run out. Blocked until USD balance reaches $0.',
    choices_PLAN_REGION_REQUIRED: 'Plans', choices_MODEL_NOT_ALLOWED: 'Models in this plan',
    retryAfter: 'Retry after', secondUnit: 's',
    credits: 'credits', win_rolling: 'Rolling', win_4h: '4-hour', win_daily: 'Daily', win_weekly: 'Weekly', win_monthly: 'Monthly', win_period: 'Plan period',
    wStatus_ok: 'OK', 'wStatus_rate-limited': 'Rate limited', wStatus_exhausted: 'Exhausted', wStatus_unknown: 'Unknown', wStatus_uncapped: 'Uncapped',
    remaining: 'remaining', account: 'Account', model: 'Model', endpoint: 'Endpoint',
    httpStatus: 'HTTP', latencyUnit: 'ms', timeoutLabel: 'Timed out', billingGuard: 'Billing guard', included: 'Included',
    gatewayTitle: 'Local Gateway Status', gwRunning: 'Running (loopback only)', gwStopped: 'Stopped',
    gwListen: 'Listen', gwSlots: 'Slots', gwAvailable: 'available', gwActive: 'active', gwHeld: 'held',
    gwUncertain: 'uncertain', gwModels: 'Models', gwClients: 'Clients', gwUsable: 'usable', gwPaused: 'paused',
    guideTitlePrefix: 'Setup guide: ', modeDirect: 'Local loopback gateway', modeBridge: 'Local bridge service',
    securityNote: 'Keep traffic on loopback only; never expose the gateway token to cloud settings, LAN listeners, or tunnels.',
    stepStartGateway: 'Start the local loopback gateway and confirm the port is listening.',
    stepApplySnippet: 'Apply the snippet below in your local session with the gateway token supplied via environment variable.',
    modeAcp: 'Local ACP child', stepAcp: 'Run a configured local child. Pass its credentials only to that process.',
    bridgeNote: 'Use only the paired local connector and an authorized workspace.',
    stepBridgeDispatch: 'Enable the local bridge service in the client, select an authorized workspace, and dispatch tasks locally.',
    snippetHeader: 'Configuration snippet', launchHeader: 'Launch command', colon: ': ', sep: ', ',
  }),
  zh: Object.freeze({
    probeTitle: '测试额度读取', readOnlyNote: '只查额度，不发送对话',
    noQuotaKey: '未配置管理密钥（可选）', prepaid: '已核实为预付费账号', denied: '仅限预付费账号',
    statusOk: '已读取', statusFailed: '读取失败',
    paidPack: '千问或百炼套餐超额后可能自动扣除付费附加包额度。无法确认仅扣订阅，自动和手动选路都不会使用此套餐。',
    overagePostpaid: '火山方舟 Agent Plan 用完默认停。如果在控制台打开“超额后付费”，同一把密钥会继续产生费用。这里无法在线确认，因此自动和手动选路都不会使用它。',
    arkCodingUnconfirmed: '现有资料称火山方舟 Coding Plan 用完会暂停，不扣余额。官方原文和超额后付费规则尚未核实，余量也查不到。自动和手动选路都不会使用它。',
    paidCreditPack: 'MiniMax M Plan 额度用完后，默认会接着扣你买的积分包，这里查不到有没有关掉。到「管理线路和账号」里给账号勾上确认，才会用它。',
    kimiExtraUsage: KIMI_NOTICE.zh,
    stepfunGlobalUnmetered: '阶跃星辰国际区暂无公开额度查询接口。只用已核实的预付费账号，请逐号确认套餐和加油包扣减规则。',
    tencentPersonalUnmetered: '腾讯云不提供查余量的接口，余量请到控制台「大模型服务平台 › 通用套餐」看。只支持个人版，因为企业版可以开超额按量付费。到「管理线路和账号」里给账号勾上确认，才会用它。',
    qianfanNoFlash1214: '千帆个人版尚未核实 Flash 1214。如果套餐支持 1017，请到模型设置中添加并手动选择。',
    bailianPersonalUnmetered: '阿里云百炼个人套餐无密钥额度查询接口（请到百炼控制台查看），不静默转按量，但买过用量包会自动抵扣。到「管理线路和账号」里给账号勾上确认，才会用它。',
    qianfanPersonalUnmetered: '请到千帆控制台「我的订阅」核对余量和计费规则，在「管理线路和账号」逐号确认个人版。Flash 1214 尚未核实。若套餐含 1017，请手动选择。',
    zenmuxExtraUsageUnmetered: '管理密钥能查用量，查不到 Extra Usage 是否已关。请在控制台关闭 Extra Usage，再逐号确认。',
    codingToolsOnly: '百炼编程套餐仅限在交互式编程工具中使用，请勿用于脚本或批量任务。',
    goTeamsBalance: '团队版默认开着 Use balance（超额扣费），先去关掉。',
    guardSubOnly: '仅订阅（禁扣余额）',
    guardMimoOverseas: '海外区的超额扣费规则未核实。发送前请先核对套餐条款。',
    guardWarnHybrid: '无法确认是否会扣除额外余额或付费附加包额度。',
    guardPostpaid: '无法在线确认超额后是否转为后付费。',
    guardCodingHardStop: '套餐额度用尽硬停（无付费附加包）；仅限交互式编程工具。',
    reason_METER_UNAVAILABLE: '额度接口暂不可用', reason_AUTH_INVALID: '凭据无效或权限不足',
    reason_QUOTA_EXHAUSTED: '订阅额度已用尽', reason_MODEL_NOT_FOUND: '此套餐不含所填模型',
    reason_UNSUPPORTED_QUOTA_KIND: '不支持此额度接口（无只读查询接口）',
    detail_SUBSCRIPTION_UNPROVEN: '未能确认仅用订阅计费。请检查套餐是否有效，并禁用超额和余额扣费。',
    detail_DEGRADED: '供应商标记本次计量为降级状态。请等待新读数。',
    detail_STALE_PERIOD: '本次读数不属于当前周期。请等待新读数。',
    detail_INVALID_WINDOW: '额度窗口数据异常。请到供应商处核对余量。',
    detail_INVALID_RESPONSE: '无法识别额度接口的返回格式。请到供应商处核对余量。',
    detail_BILLING_DENIED: '计费被拒绝，或不在订阅范围内。请核对套餐和计费策略。',
    detail_RATE_LIMITED: '供应商正在限流。请稍候再读取。',
    detail_UNSUPPORTED_QUOTA_KIND: '此处无法查询余量。请到供应商处核对。',
    detail_PLAN_REGION_REQUIRED: '此套餐的密钥只能在一个区域使用，请指明对应区域的套餐。',
    detail_MODEL_NOT_ALLOWED: '没有发出请求。额度由整个账号共用，查询时可以不填模型。',
    detail_CHUTES_NO_SUBSCRIPTION: '当前账号未开通订阅，已拦住。Smart Flash 只接受已有订阅且预充余额为 0 的账号。不要为接入充值。',
    detail_CHUTES_TIER_TOO_LOW: '当前订阅月费低于 10 美元，未达到 Smart Flash 的接入要求。充值无法解除限制。',
    detail_CHUTES_BALANCE_POSITIVE: '检测到账户有预充余额（大于 0），超额会自动扣余额，已拦住。请待余额归零后再参与自动选路。',
    detail_CHUTES_INVOICE_ENABLED: '检测到账号开启了后付费发票权限，超额可能产生账单，已拦住。请改用无后付费权限的个人订阅账号。',
    detail_CHUTES_ME_FORBIDDEN: '这把密钥没有读取账户信息的权限，无法确认余额为 0 且未开后付费，已拦住。请到 chutes.ai/account/access/ 创建有账户读取权限的密钥。',
    detail_VENICE_USD_BALANCE_POSITIVE: '检测到账户有预充美元余额（大于 0），套餐额度用完后会自动扣款，已拦住。请待美元余额归零后再参与自动选路。',
    choices_PLAN_REGION_REQUIRED: '可选套餐', choices_MODEL_NOT_ALLOWED: '此套餐的模型',
    retryAfter: '建议等待', secondUnit: '秒',
    credits: '积分', win_rolling: '滚动窗口', win_4h: '4 小时窗口', win_daily: '今日额度', win_weekly: '每周额度', win_monthly: '每月额度', win_period: '套餐周期',
    wStatus_ok: '正常', 'wStatus_rate-limited': '已限流', wStatus_exhausted: '已用尽', wStatus_unknown: '未知', wStatus_uncapped: '不限量',
    remaining: '剩余', account: '账号', model: '模型', endpoint: '接口地址',
    httpStatus: '状态码', latencyUnit: '毫秒', timeoutLabel: '请求超时', billingGuard: '计费边界', included: '套餐余量',
    gatewayTitle: '本地网关状态', gwRunning: '运行中（仅本机回环）', gwStopped: '已停止',
    gwListen: '监听地址', gwSlots: '并发席位', gwAvailable: '可用', gwActive: '活跃', gwHeld: '预留',
    gwUncertain: '待确认', gwModels: '授权模型', gwClients: '已连客户端', gwUsable: '可用', gwPaused: '暂停',
    guideTitlePrefix: '接入指南：', modeDirect: '本地回环网关', modeBridge: '本地桥接服务',
    securityNote: '仅限本机回环使用，切勿将网关令牌写入云端配置、局域网监听或公网隧道。',
    stepStartGateway: '启动本地回环网关并确认监听端口就绪。',
    stepApplySnippet: '在本地会话中使用下方配置片段，并通过环境变量传入网关令牌。',
    modeAcp: '本机子进程', stepAcp: '运行已配置的本机子进程，仅向该进程传入凭据。',
    bridgeNote: '仅使用已配对的本机连接器和已授权的工作区。',
    stepBridgeDispatch: '在客户端启用本地桥接服务，选择已授权工作区后派发本地任务。',
    snippetHeader: '配置片段', launchHeader: '启动命令', colon: '：', sep: '、',
  }),
})

const fmtPct = n => (Number.isInteger(n) ? `${n}%` : `${Number(n.toFixed(1))}%`)
const nonEmpty = v => typeof v === 'string' && v.trim().length > 0
const MAX_RETRY_MS = 2 ** 31 - 1

export const normalizeLang = lang => (typeof lang === 'string' && lang.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en')

/** When a window resets or refills, in the words of the panel (client-live-helpers.ts resetTime). This file also runs in the
 * CLI, which cannot load that one. */
function whenText(iso, refill, lang, now) {
  const at = Date.parse(iso), zh = lang === 'zh', date = new Date(at), near = at - now <= 86_400_000
  if (!Number.isFinite(at)) return ''
  if (at <= now) return refill ? (zh ? '已到补充时间' : 'Refill time reached') : zh ? '已到重置时间' : 'Reset time reached'
  const hm = ms => new Date(ms).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
  const day = near ? '' : (at - now < 7 * 86_400_000 ? date.toLocaleDateString(zh ? 'zh-CN' : 'en-US', { weekday: 'short' })
    : zh ? `${date.getMonth() + 1}月${date.getDate()}日` : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })) + ' '
  // Less than a minute away, it must not read as the minute it is now.
  const text = day + hm(at - now < 60_000 && hm(at) === hm(now) ? Math.ceil(at / 60_000) * 60_000 : at)
  return zh ? text + (refill ? ' 补充' : ' 重置') : `${refill ? 'Refills' : 'Resets'} ${near ? 'at' : 'on'} ${text}`
}

function formatWindow(w, d, lang, now, flows) {
  const key = Object.hasOwn(d, 'win_' + w.key) ? w.key : 'period'
  const label = flows && w.durationMs === 18_000_000 ? (lang === 'zh' ? '5 小时' : '5-hour')
    : flows && w.durationMs === 604_800_000 ? (lang === 'zh' ? '7 天' : '7-day') : d['win_' + key]
  const statusLabel = Object.hasOwn(d, 'wStatus_' + w.status) ? d['wStatus_' + w.status] : d.wStatus_unknown
  const hasPct = typeof w.percent === 'number' && Number.isFinite(w.percent)
  const percentUsed = hasPct ? Math.min(100, Math.max(0, w.percent)) : undefined
  const percentRemaining = percentUsed !== undefined ? Math.max(0, Number((100 - percentUsed).toFixed(1))) : undefined
  const resetsAt = nonEmpty(w.resetsAt) ? w.resetsAt : undefined
  const nextRefillAt = nonEmpty(w.nextRefillAt) ? w.nextRefillAt : undefined
  const core = percentRemaining !== undefined
    ? (lang === 'zh' ? `${label}${d.remaining} ${fmtPct(percentRemaining)}` : `${label} ${fmtPct(percentRemaining)} ${d.remaining}`)
    : `${label} (${statusLabel})`
  const credits = w.unit === 'credits' && Number.isFinite(w.remaining) && Number.isFinite(w.limit)
    ? ' · ' + w.remaining + ' / ' + w.limit + ' ' + (flows ? 'Flows' : d.credits) : ''
  const when = whenText(resetsAt ?? nextRefillAt, !resetsAt, lang, now), timing = !when ? '' : lang === 'zh' ? `（${when}）` : ` (${when})`
  return Object.freeze({
    key, label, statusLabel,
    ...(percentUsed !== undefined ? { percentUsed, percentRemaining } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(nextRefillAt !== undefined ? { nextRefillAt } : {}),
    summary: core + credits + (hasPct && w.status === 'rate-limited' ? ' · ' + statusLabel : '') + timing,
  })
}

// Catalog `overageWarning` codes and the notice each one shows. An unlisted code is never displayed.
const PLAN_NOTICES = Object.freeze({
  'paid-addon-packs-auto-deducted': 'paidPack', 'verify-paid-addon-packs': 'paidPack',
  'verify-overage-postpaid': 'overagePostpaid', 'interactive-coding-tools-only': 'codingToolsOnly',
  'ark-coding-overage-unconfirmed': 'arkCodingUnconfirmed',
  'paid-credit-packs-auto-deducted': 'paidCreditPack',
  'kimi-extra-usage-auto-deducted': 'kimiExtraUsage',
  'stepfun-global-unmetered': 'stepfunGlobalUnmetered',
  'tencent-personal-unmetered': 'tencentPersonalUnmetered',
  'qianfan-no-flash-1214': 'qianfanNoFlash1214',
  'bailian-personal-unmetered': 'bailianPersonalUnmetered',
  'qianfan-personal-unmetered': 'qianfanPersonalUnmetered',
  'zenmux-extra-usage-unmetered': 'zenmuxExtraUsageUnmetered',
})
export function planNoticeKey(code) {
  return typeof code === 'string' && Object.hasOwn(PLAN_NOTICES, code) ? PLAN_NOTICES[code] : undefined
}

/** Only for results that carry no catalog code. */
export function hasPaidPackRisk(id) {
  return typeof id === 'string' && /^(?:qwen|bailian)(?:[-_.]|$)/i.test(id)
}

export function formatQuotaProbeResult(result, lang = 'en', now = Date.now()) {
  const code = normalizeLang(lang), d = PROBE_I18N[code], ok = result?.ok === true
  const reasonCode = Object.hasOwn(d, 'reason_' + result?.reasonCode) ? result.reasonCode : undefined
  const reasonLabel = reasonCode ? d['reason_' + reasonCode] : undefined
  const account = result?.overageWarning === 'stepfun-global-unmetered'
  const statusLabel = result?.detailReason === 'QUOTA_KEY_NOT_CONFIGURED' ? d.noQuotaKey
    : account && result?.detailReason === 'BILLING_DENIED' ? d.denied
    : ok ? account ? d.prepaid : d.statusOk : (reasonLabel ?? d.statusFailed)
  // An old probe may still say “subscription-only” for either overseas endpoint.
  const overseas = typeof result?.adapterId === 'string' && /^(?:mimo|xiaomi-token-plan)-(?:sgp|ams)$/.test(result.adapterId)
  const billingGuard = !overseas && result?.billingGuard === 'subscription-only' ? 'subscription-only' : 'warn-hybrid'
  const notice = planNoticeKey(result?.overageWarning) ?? (hasPaidPackRisk(result?.adapterId) ? 'paidPack' : undefined)
  const billingGuardLabel = overseas ? d.guardMimoOverseas : billingGuard === 'subscription-only' ? d.guardSubOnly
    : notice === 'overagePostpaid' || notice === 'arkCodingUnconfirmed' ? d.guardPostpaid
    : notice === 'codingToolsOnly' ? d.guardCodingHardStop : d.guardWarnHybrid
  const accountName = nonEmpty(result?.accountName) ? result.accountName : undefined
  const model = nonEmpty(result?.model) ? result.model : undefined
  const windows = Object.freeze((Array.isArray(result?.windows) ? result.windows : []).map(w => formatWindow(w, d, code, now, notice === 'zenmuxExtraUsageUnmetered')))
  const money = typeof result?.includedUsd === 'number' && Number.isFinite(result.includedUsd)
    ? `${d.included} $${result.includedUsd.toFixed(2)}` + (typeof result?.allowanceUsd === 'number' ? ` / $${result.allowanceUsd.toFixed(2)}` : '')
    : undefined
  const summaryLine = [statusLabel, ...windows.map(w => w.summary), ...(money ? [money] : []), billingGuardLabel].join(' · ')
  const latency = typeof result?.latencyMs === 'number' && Number.isFinite(result.latencyMs) ? `${Math.round(result.latencyMs)} ${d.latencyUnit}` : undefined
  // Show only known codes and a bounded delay. Never repeat an unrecognized upstream value.
  const detail = ok ? undefined : result?.detailReason
  const detailReason = nonEmpty(detail) && Object.hasOwn(d, 'detail_' + detail) ? detail : undefined
  const wait = ok ? undefined : result?.retryAfterMs
  const retryAfterMs = Number.isSafeInteger(wait) && wait >= 0 && wait <= MAX_RETRY_MS ? wait : undefined
  const diagnosticLine = [
    ...(typeof result?.httpStatus === 'number' ? [`${d.httpStatus} ${result.httpStatus}`] : (result?.timedOut ? [d.timeoutLabel] : [])),
    ...(latency ? [latency] : []),
    ...(retryAfterMs !== undefined ? [`${d.retryAfter}${d.colon}${Math.ceil(retryAfterMs / 1000)} ${d.secondUnit}`] : []),
    ...(detailReason ? [d['detail_' + detailReason]] : []),
  ].join(' · ')
  const choicesLabel = d['choices_' + detailReason]
  const choices = choicesLabel && Array.isArray(result.choices) ? result.choices.filter(nonEmpty) : []
  const warning = notice ? d[notice] : undefined
  let endpoint
  if (nonEmpty(result?.redactedEndpoint)) {
    try {
      const url = new URL(result.redactedEndpoint)
      if (url.protocol === 'https:' || url.protocol === 'http:') endpoint = url.origin + url.pathname
    } catch { /* Ignore malformed endpoint diagnostics. */ }
  }
  const lines = Object.freeze([
    `${d.probeTitle} · ${summaryLine}`,
    ...(accountName ? [`${d.account}${d.colon}${accountName}`] : []),
    ...(model ? [`${d.model}${d.colon}${model}`] : []),
    ...(endpoint ? [`${d.endpoint}${d.colon}${endpoint}`] : []),
    ...(diagnosticLine ? [diagnosticLine] : []),
    ...(choices.length ? [choicesLabel + d.colon + choices.join(d.sep)] : []),
    ...(warning ? [warning] : []), d.readOnlyNote,
  ])
  return Object.freeze({
    lang: code, title: d.probeTitle, readOnlyNote: d.readOnlyNote, ok, statusLabel,
    ...(reasonCode ? { reasonCode, reasonLabel } : {}), ...(detailReason ? { detailReason } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}), ...(accountName ? { accountName } : {}),
    billingGuard, billingGuardLabel, summaryLine, diagnosticLine, windows,
    ...(model ? { model } : {}), ...(money ? { money } : {}), ...(warning ? { warning } : {}),
    ...(endpoint ? { endpoint } : {}), lines, text: lines.join('\n'),
  })
}

export function formatGatewayStatusSummary(status, lang = 'en') {
  const code = normalizeLang(lang), d = PROBE_I18N[code], running = status?.running === true
  const stateLabel = running ? d.gwRunning : d.gwStopped
  const listenUrl = nonEmpty(status?.baseUrl) ? status.baseUrl
    : (Number.isInteger(status?.port) ? `http://${status.host ?? '127.0.0.1'}:${status.port}` : undefined)
  const s = status?.slots
  const slotsLine = s ? `${d.gwSlots}${d.colon}${s.available}/${s.limit} ${d.gwAvailable} (${s.active} ${d.gwActive}` +
    `${s.held ? `${d.sep}${s.held} ${d.gwHeld}` : ''}${s.uncertain ? `${d.sep}${s.uncertain} ${d.gwUncertain}` : ''})` : undefined
  const accountLines = Object.freeze((Array.isArray(status?.accounts) ? status.accounts : []).map(a =>
    `${d.account}${d.colon}${a.name} · ${a.usable ? d.gwUsable : d.gwPaused}${Number.isInteger(a.limit) ? ` (${a.inFlight ?? 0}/${a.limit})` : ''}`))
  const summaryLine = [stateLabel, ...(listenUrl ? [listenUrl] : [])].join(' · ')
  const lines = Object.freeze([
    `${d.gatewayTitle} · ${summaryLine}`, ...(slotsLine ? [slotsLine] : []),
    ...(Array.isArray(status?.models) && status.models.length ? [`${d.gwModels}${d.colon}${status.models.join(', ')}`] : []),
    ...(typeof status?.activeClients === 'number' ? [`${d.gwClients}${d.colon}${status.activeClients}`] : []),
    ...accountLines,
  ])
  return Object.freeze({
    lang: code, title: d.gatewayTitle, running, stateLabel, ...(listenUrl ? { listenUrl } : {}),
    summaryLine, ...(slotsLine ? { slotsLine } : {}), accountLines, lines, text: lines.join('\n'),
  })
}

export function formatHarnessInitGuide(clientId, snippet, lang = 'en', launch, instructions = []) {
  const code = normalizeLang(lang), d = PROBE_I18N[code]
  const row = getHarness(clientId, code)
  const id = row?.id ?? (typeof clientId === 'string' ? clientId : '')
  const clientLabel = row?.label ?? id
  const transport = row?.transport ?? 'http'
  const mode = transport === 'bridge-mcp' ? 'bridge-mcp' : 'direct'
  const modeLabel = transport === 'acp' ? d.modeAcp : mode === 'bridge-mcp' ? d.modeBridge : d.modeDirect
  const title = d.guideTitlePrefix + clientLabel
  const securityNote = transport === 'http' ? d.securityNote : d.bridgeNote
  const setup = transport === 'http' ? [d.stepStartGateway, d.stepApplySnippet]
    : transport === 'acp' ? [d.stepAcp] : [d.stepBridgeDispatch]
  const steps = Object.freeze([...setup, ...(row ? [row.note] : []), ...instructions])
  const body = typeof snippet === 'string' ? snippet : ''
  const lines = Object.freeze([
    `${title} (${modeLabel})`, ...steps.map((step, i) => `${i + 1}. ${step}`), securityNote,
    ...(body ? [`${d.snippetHeader}${d.colon}`, body] : []),
    ...(launch ? [d.launchHeader + d.colon, launch] : []),
  ])
  return Object.freeze({
    lang: code, clientId: id, clientLabel, mode, modeLabel, transport, title,
    securityNote, steps, snippet: body, ...(launch ? { launch } : {}), lines, text: lines.join('\n'),
  })
}
