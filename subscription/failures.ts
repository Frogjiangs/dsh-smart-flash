/** Error words that may leave Smart Flash: closed public codes, and the one sentence the user reads (`sentence`), keys
 * removed. None of it decides routing. */
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import { SIGN_IN, type LiveRefusalReason } from './contracts.ts'
import { ALLOW_GLOBAL } from './profiles/builtin.ts'
import { SECRET_SHAPES, hideSecrets, tokenLike } from './secret-shape.ts'

/** Codes on a terminal `finish` the adapter writes itself. */
export const LIVE_CODES = {
  DIRECT_STREAM: 'SMART_FLASH_LIVE_DIRECT_STREAM', // The logical adapter's own transport was reached.
  NO_SESSION: 'SMART_FLASH_LIVE_NO_SESSION',       // The request names no session.
  CAPABILITY: 'SMART_FLASH_LIVE_CAPABILITY',       // Controls or the prepared route exceed the logical capability.
  HISTORY: 'SMART_FLASH_LIVE_HISTORY',             // The history cannot go to any subscription route, or not to the leased one.
  NO_ROUTE: 'SMART_FLASH_LIVE_NO_ROUTE',           // The router produced no lease.
  ENDPOINT: 'SMART_FLASH_LIVE_ENDPOINT',           // The lease or the final endpoint is not an approved subscription endpoint.
  UNLICENSED: 'SMART_FLASH_LIVE_UNLICENSED',       // A physical send did not match its lease.
  NOT_ADMITTED: 'SMART_FLASH_LIVE_NOT_ADMITTED',   // `lease.admit()` refused at the last synchronous step.
  UNVERIFIED: 'SMART_FLASH_LIVE_UNVERIFIED',       // A route answered without passing the header gate, or tried to send twice.
  CLOSED: 'SMART_FLASH_LIVE_CLOSED',               // The logical call already ended or the adapter was unloaded.
  BROKEN: 'SMART_FLASH_LIVE_BROKEN',               // A subscription answer broke off mid-way; the host may redo the step.
} as const

/** Explicit insufficient-balance / billing codes or messages from providers without a quota API. */
const INSUFFICIENT_BALANCE_CODE: ReadonlySet<string> = new Set(['INSUFFICIENT_BALANCE', 'BILLING', 'PAYMENT_REQUIRED'])
const INSUFFICIENT_BALANCE_TEXT = /insufficient(?:[\s_-]{0,8}|\s+account\s+)(?:balance|credit|credits|funds)|credit\s+(?:balance\s+is\s+too\s+low|limit\s+exceeded)|余额不足|arrearage|isv\.out_of_service|(?:bill|invoice)\s?(?:is\s)?overdue|not\s?(?:been\s|has\s)?purchased|account\s+is\s+in\s+good\s+standing/i
/** The account has to be paid for, whichever status says so: gateways use 400, 401 and 429 for it too. A 429 「insufficient
 * quota」 is not that: it is also how a per-minute limit is worded. */
export const mustPay = ({ code, status, message }: Pick<LlmFailure, 'code' | 'status' | 'message'>): boolean =>
  status === 402 || ((status === undefined || status < 500) && (INSUFFICIENT_BALANCE_CODE.has(code) || INSUFFICIENT_BALANCE_TEXT.test(message)
    || (status !== 429 && /insufficient[\s_-]{0,8}quota/i.test(message))))
/** A gateway's or a proxy's web page, not an answer of the provider's API. */
const PAGE = /<(?:!doctype|html|head|body)\b/i
/** A 400, 401 or 403 that is about something else than its status says; undefined when the status is right.
 * OpenCode's gateway: its workspace has not let the model in (a new one allows hosting in Europe and the US only, and
 * Flash 1214 is not there: `region`), its router has the model off (400), or it does not carry it (a 401 `ModelError`).
 * Qwen: no such model, or the product was never activated (400). Command Code: the model, or whoever serves it, would not
 * take this one message (403: `request`), the account is fine. */
export function line400({ status, message }: Pick<LlmFailure, 'status' | 'message'>): 'region' | 'permission' | 'model' | 'upstream' | 'request' | undefined {
  if (status === 401) return /"type"\s*:\s*"ModelError"|\bmodel\s+\S+\s+is\s+not\s+supported\b/i.test(message) ? 'model' : undefined
  if (status !== 400 && status !== 403) return undefined
  if (/\bworkspace.s privacy settings\b/i.test(message)) return /\bselect global\b/i.test(message) ? 'region' : 'permission'
  if (status === 403) return !PAGE.test(message) && /\bcontent_policy_refused\b|\bcontent\s+policy\b|\bupstream_refused\b/i.test(message) ? 'request' : undefined
  if (/(?:^|: |")model is unavailable\b/i.test(message)) return 'upstream'
  if (/\bunsupported_model\b|(?:^|: |")model not exist\b/i.test(message)) return 'model'
  return /\bproduct is not activated\b/i.test(message) ? 'permission' : undefined
}
/** `\b(?:a|b|…)\b` from the alternatives, one per entry (regex source text). */
const words = (parts: readonly string[], flags = ''): RegExp => new RegExp(`\\b(?:${parts.join('|')})\\b`, flags)
/** Connection failures before any byte reached the endpoint. */
export const CONNECT_FAILURE = words([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT',
])
/** No answer came at all; 「Connection error」 is the SDK's word for every send that failed so (a proxy, TLS). */
export const NO_REPLY = /\b(?:ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|STREAM_CLOSED)\b|connection error|fetch failed|terminated|socket/i
const QUOTA_429 = words([
  'quota', 'insufficient[_\\s-]?quota', 'allowance', 'credit', 'balance', 'budget\\s+exceeded',
  '(?:usage|spending|plan|billing|5[\\s-]?hour|daily|weekly|monthly|rolling)\\s+limit',
], 'i')
const UPSTREAM_429 = words([
  '(?:endpoint(?:\\s+is)?|service|upstream|provider|model|backend|temporarily)\\s+unavailable', 'upstream\\s+(?:error|failed)',
  'bad\\s+gateway', 'gateway\\s+timeout', 'internal\\s+server\\s+error', 'under\\s+maintenance', 'maintenance\\s+mode', 'no\\s+healthy\\s+upstream',
  'serviceoverloaded', 'resourceexhausted', 'service\\s+overloaded',
], 'i')
/** A 429 is about quota, an upstream outage, or the rate (how many at once / per minute). */
export function classify429({ code, message = '' }: { code?: string; message?: string }): 'quota' | 'upstream' | 'rate' {
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || QUOTA_429.test(message) || /余额不足|额度不足/.test(message)) return 'quota'
  return UPSTREAM_429.test(message) ? 'upstream' : 'rate'
}

/** ASCII-only lower case, the same length as the text whatever else it holds (`'İ'.toLowerCase()` is two characters). */
const fold = (s: string): string => s.replace(/[A-Z]+/g, c => c.toLowerCase())

/** Errors are cut to this length before redaction, so one huge upstream body cannot hold the main thread. */
const REDACT_MAX_CHARS = 8_000
/** A piece of a known key this long or longer gives it away (truncated echoes). */
const KEY_PIECE = 10
/** Runs that may hold a percent-encoded key; linear to match. */
const URL_RUN = /[A-Za-z0-9._~%+-]{6,}/g

/** Secrets told by where they stand, whatever they look like (letters only, short), beside secret-shape.ts:
 * an `Authorization` value with another scheme or none; a quoted value after a quoted header name, as a list or a dump of
 * headers holds it (`["x-api-key","…"]`, `{"x-api-key":["…"]}`); an address parameter whose name says so (`?key=`, `&sig=`),
 * unless its value is a short word (`?key=public`). */
const PLACED_SECRETS = new RegExp([
  String.raw`(?<=authorization[\\"']*\s*[:=]\s*[\\"']*(?:token|api[-_]?key|key|bearer)\s+)[A-Za-z0-9._~+/=-]{8,}`,
  String.raw`(?<=\bauthorization\s{0,4}[:=]\s{0,4})[A-Za-z0-9._~+/=-]{16,}`,
  String.raw`(?<=(?:authorization|api-key|x-auth-token)\\?["']\s{0,4}[:,]\s{0,4}\[?\s{0,4}\\?["'])(?!authorization|[a-z-]*api-key|x-auth-token)[^"'\\]{8,}`,
  String.raw`(?<=[?&](?:amp;)?[\w.-]{0,40}(?:key|token|secret|signature|sig|password|passwd|pwd|auth|credential)=)(?![a-z]{1,7}(?![^&#\s"'<>\\]))[^&#\s"'<>\\]+`,
].join('|'), 'gi')

/** Replace each known key (raw, any-case URL-encoded, Base64, with Bearer, any 10+ character piece) and anything
 * secret-shaped with ***. Words in `keep` (error codes, line and provider names) are never cut by a piece or a shape.
 * A matched piece is extended before scanning the rest of the message. */
export function redactSecrets(text: string, secrets: readonly string[] = [], keep: readonly string[] = []): string {
  const input = text.length > REDACT_MAX_CHARS ? `${text.slice(0, REDACT_MAX_CHARS)}…` : text
  const keys = secrets.map(k => (typeof k === 'string' ? k.trim() : '')).filter(k => k.length >= 6)
  const decoded = input.includes('%')
    ? input.replace(URL_RUN, run => {
      if (!/%[0-9a-fA-F]{2}/.test(run)) return run
      let plain: string
      try { plain = decodeURIComponent(run) } catch { return run }
      return plainRedact(plain, keys, []) !== plain ? '***' : run
    })
    : input
  return plainRedact(decoded, keys, keep)
}

function plainRedact(text: string, keys: readonly string[], keep: readonly string[]): string {
  const lower = fold(text)
  const hide = new Uint8Array(text.length)
  const kept = new Uint8Array(text.length)
  for (const word of keep) {
    const w = typeof word === 'string' ? fold(word) : ''
    // A word that is itself secret-shaped or holds part of a key shields nothing.
    if (w.length < 3 || plainRedact(word, keys, []) !== word) continue
    for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + 1)) kept.fill(1, at, at + w.length)
  }
  const cover = (from: number, to: number, force: boolean): void => {
    for (let i = from; i < to; i++) if (force || kept[i] === 0) hide[i] = 1
  }
  for (const key of keys) {
    // Whole key in any encoding: always hidden, even where it overlaps a kept word.
    const buf = Buffer.from(key)
    for (const v of [key, encodeURIComponent(key), buf.toString('base64'), buf.toString('base64url'), Buffer.from(`Bearer ${key}`).toString('base64')]) {
      const w = fold(v)
      for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + w.length)) cover(at, at + w.length, true)
    }
    // Pieces: one pass over the text, each hit as long as the key goes on.
    const k = fold(key)
    for (let j = 0, end = KEY_PIECE; end <= lower.length; end = j + KEY_PIECE) {
      if (!k.includes(lower.slice(j, end))) { j++; continue }
      while (end < lower.length && k.includes(lower.slice(j, end + 1))) end++
      cover(j, end, false)
      j = end
    }
  }
  for (const re of [SECRET_SHAPES, PLACED_SECRETS]) for (const m of text.matchAll(re)) cover(m.index, m.index + m[0].length, false)
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (hide[i] === 0) out += text[i]
    else if (hide[i - 1] !== 1) out += '***'
  }
  return keep.length === 0 ? hideSecrets(out) : out
}

type Words = readonly [what: string, next: string]
/** What can stop a line, for one failure and for a line that rests or is paused. */
export type LineTrouble = 'auth' | 'login' | 'billing' | 'permission' | 'region' | 'model' | 'quota' | 'rate' | 'fault'
type Kind = LineTrouble | 'connect' | 'silent' | 'empty' | 'request' | 'long' | 'tool' | 'nokey' | 'content' | 'upgrade' | 'waf'

/** The same troubles in a word: the panel's own words (client-health.ts WORDS), held together by one-word.spec.ts. */
const BRIEF = {
  auth: '密钥无效', login: '登录已过期', billing: '余额不足', permission: '没权限', region: '没权限', model: '找不到模型',
  quota: '额度用完', rate: '限流中', fault: '线路故障',
} as const satisfies Readonly<Record<LineTrouble, string>>
/** Refusals only a person can fix: the line pauses (no timer) until DSH's settings change or ↻ 刷新. */
export const PAUSED = {
  auth: `${BRIEF.auth}：请到 DSH「设置 → 模型」核对密钥，改好后自动恢复`,
  /** `auth` on the line DSH's signed-in account pays for: there is no key to check. */
  login: `${BRIEF.login}：${SIGN_IN}，之后自动恢复`,
  permission: `${BRIEF.permission}：请确认这个账号开通了订阅，处理后点右上角「刷新用量」`,
  region: `${BRIEF.region}：请${ALLOW_GLOBAL}，处理后点右上角「刷新用量」`,
  model: `${BRIEF.model}：请到 DSH「设置 → 模型」核对模型名，改好后自动恢复`,
} as const satisfies Partial<Record<LiveRefusalReason | 'login', string>>
export type Pause = keyof typeof PAUSED
export const isPause = (reason: LiveRefusalReason | undefined): reason is Pause & LiveRefusalReason => reason !== undefined && Object.hasOwn(PAUSED, reason)
/** Why a line rests. No page shows it, only the run log, whose readers count 「被限流」: these words stay. */
export const RESTING = { quota: '额度用完', rate: '被限流', billing: '余额不足', fault: '刚出错' } as const
export type Rest = keyof typeof RESTING
export const OFFICIAL_EMPTY = '官方余额不足', NOT_IN_DSH = 'DSH 中没有这个供应商'
/** Every reason a line's row can give (the run log takes no other text). */
export const LINE_REASONS: readonly string[] = [...Object.values(PAUSED), ...Object.values(RESTING), OFFICIAL_EMPTY, NOT_IN_DSH]

/** Said only when it helps (`NoLine.swap`): 「自动」 has tried every line by itself. */
const SWAP = '，或点输入栏的闪电换一条线路'
/** Where a sentence names the line that failed: `sentence` fills in which one it was. */
export const LINE = '{line}'
const REFRESH = '再点输入栏的闪电，点右上角「刷新用量」，然后再发一次'
/** How a stopped answer goes on: DSH's button is an icon, and its name shows only under the mouse. */
const GO_ON = '点右下角的 ▶（继续生成）'
/** With messages waiting behind the failed one DSH shows no such button and does not go on by itself: sending anything does it. */
export const GO_ON_OR = `${GO_ON}；没有 ▶ 就再发一句`
/** What happened, and what to do about it. The message has stopped by then: whatever is put right, it has to be sent again. */
const SAY: Readonly<Record<Kind, Words>> = {
  auth: [`${LINE}的密钥无效，已暂停`, '请到 DSH「设置 → 模型」核对密钥，改好后再发一次'],
  login: ['DeepSeek 登录已过期，官方余额已暂停', `${SIGN_IN}，再发一次`],
  billing: [`${LINE}余额不足或没付款，已暂停`, `请到服务商那里充值或付款，${REFRESH}`],
  permission: [`${LINE}没权限，已暂停`, `请确认这个账号开通了订阅，${REFRESH}`],
  region: [`${LINE}没权限，已暂停`, `请${ALLOW_GLOBAL}，${REFRESH}`],
  // A 403 that is a web page: something between here and the provider stopped it, whatever the account may do.
  waf: [`${LINE}被安全校验或代理拦截，已暂停`, `请切换代理节点或网络，${REFRESH}`],
  model: [`${LINE}找不到模型，已暂停`, '请到 DSH「设置 → 模型」核对模型名，改好后再发一次'],
  upgrade: [`${LINE}要新版 DSH 才能用，已暂停`, '请先更新 DSH，再发一次'],
  quota: [`${LINE}的额度用完了`, '请等额度恢复后再发'],
  // Also every 429 whose text gives no reason (classify429's last answer), hence 「多半」.
  rate: [`${LINE}限流中，多半是请求太频繁`, '请稍后再发'],
  fault: [`${LINE}暂时出了故障`, '请稍后再发'],
  connect: [`${LINE}连不上服务商`, '请检查网络或代理后再发'],
  silent: [`${LINE}一直没有回答，已经断开`, '请稍后再发'],
  empty: [`${LINE}没有给出回答就结束了`, '请稍后再发'],
  request: ['请求有误，服务商没接受', '请改一改内容再发，还是不行就新开一个对话'],
  content: ['服务商的内容审核没通过，这条没有答完', '请改一改内容再发，还是不行就新开一个对话'],
  // DSH compacts a long conversation by itself first: what is left is mostly one message too long, which /compact cannot
  // shorten and which stays in the conversation.
  long: ['内容太长，超过了模型一次能读的长度', '刚发的这条太长，就新开一个对话分几次发；整个对话太长，就发送 /compact 压缩'],
  nokey: [`${LINE}的密钥没填或格式不对`, '请到 DSH「设置 → 模型」核对密钥，改好后再发一次'],
  tool: ['模型调用工具时少给了内容，这一步没有执行', `请${GO_ON_OR}`],
}
/** A failure no line caused (a refusal of our own gate, a fault of the host): its text is kept for whoever looks into it. */
const INSIDE: Words = ['DSH 或插件内部出错，这条没有完成，不是你的消息有问题', '请再发一次，还是不行就重启 DSH']
/** Refusals of our own that say all there is to say, by code. */
export const OURS: Readonly<Record<string, Words>> = {
  SMART_FLASH_LIVE_BUSY: ['上一条还没结束', '请等它结束后再发'],
  [LIVE_CODES.CLOSED]: ['智能订阅刚被停用或更新，这一条停下了，不会再自动发', '插件打开后请再发一次'],
  SUBSCRIPTION_ONLY: ['选到的线路现在不能用，这条没有发出去', '请再发一次'],
}
export const ourError = (code: 'SMART_FLASH_LIVE_BUSY' | 'SUBSCRIPTION_ONLY'): Error =>
  Object.assign(Error(OURS[code]!.join('。')), { code })
/** Troubles only a person can fix: waiting is no advice. */
const TO_FIX: ReadonlySet<string> = new Set<Kind>(['auth', 'login', 'billing', 'permission', 'region', 'model', 'upgrade', 'waf'])
/** What the router's list calls a trouble that has words of its own here. */
const LISTED_AS: Readonly<Partial<Record<Kind, LineTrouble>>> = { upgrade: 'model', waf: 'permission' }
/** The official line itself just failed, and stays on. */
const PAYS_AGAIN = '再发一次可能扣费；不想扣费，'

/** Why the router had no line for a request (panel-view.ts endFacts): facts, worded here only. `say`: no line could ever take it. */
export type NoLine = {
  /** The user picked the line, and another subscription could take the message now. */
  readonly swap?: true } & ({ readonly say: Words } | {
  /** The lines this request may use, and how many of them are only full. */
  readonly lines: number; readonly full: number
  /** What stops the others, each once. */
  readonly out: readonly LineTrouble[]
  /** When the first of those is back, if known, as a clock. */
  readonly back?: string
  readonly waitedS?: number
})

/** What the step loop and the router know about a failure besides its text. It rides on the failure (and on the router's
 * error) until safeFailure has made the sentence, and never leaves the adapter. */
interface Told {
  readonly own?: Words       // Words that name this very failure better than its kind does.
  readonly noLine?: NoLine
  readonly from?: LlmFailure // A handover that found no line: the line's own failure, and the router's answer.
  readonly then?: LlmFailure
  readonly paid?: true       // The step already went to the official balance once.
  readonly official?: true   // The line that failed is the official one.
  readonly login?: true      // It was paid by the account signed in to DSH: no API Key to check.
  readonly charged?: true    // The paid line reported usage before failing: it may have charged (send.ts notTaken).
}
const TOLD = Symbol('smart-flash told')
type Carrier = { readonly [TOLD]?: Told }
export const toldOf = (of: object): Told => (of as Carrier)[TOLD] ?? {}
export const tell = <T extends object>(of: T, told: Told): T => Object.assign(of, { [TOLD]: { ...toldOf(of), ...told } })

/** A failure of the line DSH's signed-in account pays for. DSH keeps the login token to itself (neither send hook sees it),
 * so it cannot be redacted as a known key: any run that may be one, or a piece of one, goes before the text is read. */
export function loginFailure(failure: LlmFailure): LlmFailure {
  const message = failure.message.slice(0, REDACT_MAX_CHARS).replace(/[\w.~+/=%-]{10,}/g, run => tokenLike(run) ? '***' : run)
  return tell({ ...failure, message }, { login: true })
}

/** `back` follows `what` in the same sentence. */
type Said = { what: string; back: string; next: string }
const spell = (s: number): string => s < 180 ? `${s} 秒` : s < 5_400 ? `${Math.round(s / 60)} 分钟` : `${Math.round(s / 3_600)} 小时`
/** `beside`: named next to another line, not alone. */
function lineWords(no: NoLine, beside = false): Said {
  if ('say' in no) return { what: no.say[0], back: '', next: no.say[1] }
  const { lines, full, out, back } = no
  const quota = !full && out.every(k => k === 'quota')
  const some = (n: number, of = '') => (n > 1 ? `${n} 条线路` : beside ? '1 条线路' : LINE) + of + (n > 1 ? '都' : '')
  const why = `暂时用不了（${[...new Set(out.map(k => BRIEF[k]))].join('、')}）`
  const fix = !full && out.every(k => TO_FIX.has(k)) ? out.map(k => SAY[k][1]).join('；') : undefined
  return {
    what: quota ? `${some(lines, '的额度')}用完了${back ? '' : '，不知几点恢复'}`
      : full ? `${some(full)}满了，${lines > full ? `另有 ${lines - full} 条${why}，` : ''}这条消息没发出去` : some(lines) + why,
    back: back ? `，${quota ? '约' : '最早'} ${back} 恢复` : '',
    next: fix ?? (back ? '请到时再发' : '请稍后再发'),
  }
}

/** The router's error for a request it has no line for. */
export function noLineError(no: NoLine): Error {
  return tell(Object.assign(Error(sentence(tell({ code: LIVE_CODES.NO_ROUTE, message: '' }, { noLine: no }))), { code: LIVE_CODES.NO_ROUTE }), { noLine: no })
}

const PUBLIC_KIND: Readonly<Partial<Record<UpstreamPublicCode, Kind>>> = {
  HTTP_402: 'billing', HTTP_403: 'permission', HTTP_404: 'model', QUOTA_EXCEEDED: 'quota', RATE_LIMITED: 'rate',
  CONTEXT_WINDOW_EXCEEDED: 'long', HTTP_500: 'fault', HTTP_502: 'fault', HTTP_503: 'fault', STREAM_CLOSED: 'empty',
}
const RAW_CODE_KIND: Readonly<Record<string, Kind>> = {
  TRANSPORT: 'connect', EMPTY_RESPONSE: 'empty', INVALID_TOOL_ARGUMENTS: 'tool',
  // DSH's own word for the login line: signed out, or another request met the expired login first.
  ACCOUNT_SIGN_IN_REQUIRED: 'login', MISSING_CREDENTIAL: 'nokey', INVALID_CREDENTIAL: 'nokey',
  INVALID_REQUEST: 'request', SERVER: 'fault', PI_AI_ERROR: 'fault',
  CONTENT_REFUSED: 'content', CLIENT_UPGRADE_REQUIRED: 'upgrade', MODEL_UNSUPPORTED: 'model', UNKNOWN_MODEL: 'model',
}
/** Written by DSH before anything was sent: no word of the provider's in it. */
const DSH_WORDED: ReadonlySet<string> = new Set(['CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL'])
/** What kind of failure it is, for the words: read off the public code, and DSH's own code where there is none. */
function kindOf(failure: LlmFailure): Kind | undefined {
  const { code, status } = failure, pub = publicFailureCode(failure)
  if (pub !== undefined) {
    if (pub === 'HTTP_401') return toldOf(failure).login ? 'login' : 'auth'
    // A connection that timed out never reached the line: DSH calls both a TIMEOUT.
    if (pub === 'UPSTREAM_TIMEOUT') return status !== undefined ? 'fault' : CONNECT_FAILURE.test(failure.message) ? 'connect' : 'silent'
    if (pub === 'HTTP_403') return line400(failure) === 'region' ? 'region' : PAGE.test(failure.message) ? 'waf' : 'permission'
    if (pub === 'UPSTREAM_UNAVAILABLE') return status === undefined ? 'connect' : 'fault'
    return PUBLIC_KIND[pub]
  }
  if (status !== undefined) return status >= 400 && status < 500 ? 'request' : undefined
  return Object.hasOwn(RAW_CODE_KIND, code) ? RAW_CODE_KIND[code] : undefined
}
/** Kinds whose text is a library's or ours, never the provider's. */
const UNSAID: ReadonlySet<Kind> = new Set<Kind>(['connect', 'silent', 'empty', 'tool', 'nokey'])
/** What the SDK, pi-ai and DSH's own login line write themselves when the provider said nothing. */
const NOTHING_SAID = /^(?:$|\d{3}(?::| status code \(no body\))?$|\S+ API error \(\d{3}\):?$|pi-ai |DeepSeek refused to answer under its content safety review\.?$|DeepSeek Messages request failed \(|Sign in to DeepSeek to use the account provider|The DeepSeek account signed out before )/
/** What a JSON body comes after: the status, or pi-ai's own 「opencode-go API error (400): 」. */
const BEFORE_BODY = /^(?:\P{L}*|\S+ API error \(\d{3}\): ?)$/u
/** The first text under this name in a JSON body: '' when it is there and empty, undefined when it is not there. */
function field(body: string, name: 'message' | 'error'): string | undefined {
  let said: string | undefined
  for (const m of body.matchAll(name === 'message' ? /"message"\s*:\s*("(?:[^"\\]|\\.)*")/g : /"error"\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
    said = (JSON.parse(m[1]!) as string).trim()
    if (said) break
  }
  return said
}
/** What the provider said, without what it came in: a JSON body's message (or its `error`, when that is all the text there
 * is), a gateway's web page by its title. A piece of JSON in the middle of a sentence is part of what it said. */
function quoted(text: string): string {
  const page = PAGE.exec(text), at = text.indexOf('{')
  try {
    if (at >= 0 && BEFORE_BODY.test(text.slice(0, at))) {
      const body = text.slice(at), message = field(body, 'message'), said = message || (field(body, 'error') ?? message)
      if (said !== undefined) return quoted(`${text.slice(0, at)}${said}`.trim())
    }
    // The SDK keeps the quotes of an error that is one string.
    const bare = /^(\d{3}) ("(?:[^"\\]|\\.)*")$/.exec(text)
    if (bare !== null) return quoted(`${bare[1]}: ${JSON.parse(bare[2]!) as string}`.trim())
  } catch { return text }
  if (page === null) return text
  const status = text.slice(0, page.index).trim().replace(/:$/, '')
  const title = [...text.slice(0, REDACT_MAX_CHARS).matchAll(/<(?:title|h1)[^>]*>([^<]*)/gi)].map(m => m[1]!.trim()).find(Boolean) ?? ''
  return title.startsWith(status) ? title : `${status} ${title}`.trim()
}

/** The one place a failure becomes what the user reads: what happened, what to do, then the provider's own words, if it
 * said any. The line's failure and the router's answer are said as one: nothing twice, the time it is back once. */
function sentence(failure: LlmFailure): string {
  const told = toldOf(failure), from = told.from ?? failure
  const kind = kindOf(from), own = told.own ?? toldOf(from).own, ours = own === undefined && kind === undefined ? OURS[from.code] : undefined
  let what: string, next = '', back = '', tail = ''
  if (told.noLine !== undefined) {
    ({ what, next, back } = lineWords(told.noLine))
    if ('lines' in told.noLine && told.noLine.waitedS) what = `等了 ${spell(told.noLine.waitedS)}，${what}`
  } else if (ours !== undefined) {
    [what, next] = ours
  } else {
    [what, next] = own ?? (kind === undefined ? INSIDE : SAY[kind])
    const words = quoted(from.message)
    // Our own words with no other failure under them say it all.
    if (kind === undefined || (from.status === undefined && DSH_WORDED.has(from.code))) tail = own !== undefined && told.from === undefined ? '' : `技术细节：${from.message}`
    else if (!UNSAID.has(kind) && !NOTHING_SAID.test(words)) tail = `服务商原文：${words}`
    // The step loop's own words do not leave a place for the line. An empty balance names itself.
    if (own !== undefined && !own[0].includes(LINE) && (told.official ? kind !== 'billing' && !told.paid : told.paid)) what = `${told.official ? '官方余额' : '订阅线路'}：${what}`
    const noLine = toldOf(told.then ?? {}).noLine, also = OURS[told.then?.code ?? '']
    if (noLine !== undefined) ({ what, next, back } = joined({ what, back, next }, noLine, own === undefined ? kind : undefined, kind, told.official))
    else if (also !== undefined) what += `；${also[0]}`
  }
  what = what.replace(LINE, told.official ? '官方余额这条线路' : told.paid ? '订阅线路' : '这条线路')
  if ((told.noLine ?? toldOf(told.then ?? {}).noLine)?.swap) next += SWAP
  if (told.paid) {
    what = `这一步已经用过官方余额，不会自动再用；${what}`
    next = `${GO_ON}可能再扣费；不想扣费，就先关掉官方余额`
  }
  return `${what}${back}${next ? `。${next}。` : ''}${tail}`
}

/** One line failed and the router had no other: `trouble` is what the router's list would call this failure (a list that
 * holds it says it all), undefined when the failure has words of its own. */
function joined(line: Said, no: NoLine, trouble: Kind | undefined, kind: Kind | undefined, official = false): Said {
  let pays = official && !(kind !== undefined && TO_FIX.has(kind)) ? `${PAYS_AGAIN}点输入栏的闪电换成订阅线路` : undefined
  // No subscription at all: the official line's own advice stands (「请稍后再发」), there is nothing to change to.
  if ('say' in no) return line
  const { out, full, lines } = no
  // A connection that failed or an answer that never came rests its line as 「线路故障」, for a moment of our own choosing.
  const quiet = kind !== undefined && UNSAID.has(kind)
  // A 429 that names no quota, while the line's own reading says it is used up: the reading is right.
  // The list never holds the official line: a step that went there asks for subscriptions only.
  const name = trouble && (LISTED_AS[trouble] ?? trouble)
  const listed = !full && !official && (quiet ? out.includes('fault')
    : name !== undefined && (out.includes(name as LineTrouble) || (name === 'rate' && out.includes('quota'))))
  if (listed) {
    if (quiet && out.length === 1) return line
    // Another line answered with a refusal, so the network is up: the list says it all.
    const all = lineWords(no)
    // It knows that the line is paused, not what this failure asks for.
    if (name !== undefined && name !== trouble) all.next = all.next.replace(SAY[name][1], line.next)
    return lines === 1 && out[0] === name && name !== 'quota' ? { ...all, what: line.what } : all
  }
  const rest = lineWords(no, true)
  // Not for the official line: 「换过去」 is no way out of it, and its own advice says what a resend may cost.
  if (trouble === 'request' && !official) {
    const more = full > 0 && lines > full ? '' : '另外 '
    return {
      what: `这家服务商没接受这个请求；${more}${rest.what.replace(/，这条消息没发出去$/, '，没能换过去')}`,
      back: rest.back,
      next: `${rest.next}，或改一改内容再发`,
    }
  }
  // No subscription to change to until its key or rights are put right.
  if (pays && !full && out.every(k => TO_FIX.has(k))) pays = PAYS_AGAIN + rest.next
  return {
    what: `${line.what}；${full ? '' : '另外 '}${rest.what}`, back: rest.back,
    next: pays ?? (trouble === 'rate' || trouble === 'quota' || trouble === 'fault' ? rest.next : line.next),
  }
}

/** Codes DSH words itself (dsh-client-ui-chat failureMessage: AUTH → 「API 密钥无效」, QUOTA → its quota line), dropping
 * ours: a step that ends after the router could not hand over carries the router's code, so our words (「设置 → 模型」)
 * are what the user reads. The status stays, so the public code (HTTP_401) does too. */
export const HOST_WORDED: ReadonlySet<string> = new Set(['AUTH', 'QUOTA', 'ACCOUNT_QUOTA'])

/** Fixed, secret-free upstream public error codes forwarded to Bridge / T3 / diagnostics. */
export const UPSTREAM_PUBLIC_CODES = Object.freeze([
  'HTTP_401', 'HTTP_402', 'HTTP_403', 'HTTP_404', 'HTTP_429',
  'HTTP_500', 'HTTP_502', 'HTTP_503', 'HTTP_504',
  'RATE_LIMITED', 'QUOTA_EXCEEDED', 'UPSTREAM_TIMEOUT', 'UPSTREAM_UNAVAILABLE',
  'CONTEXT_WINDOW_EXCEEDED', 'STREAM_CLOSED', 'SUBSCRIPTION_ONLY',
] as const)
export type UpstreamPublicCode = typeof UPSTREAM_PUBLIC_CODES[number]
export type PublicLlmFailure = LlmFailure & { readonly publicCode?: UpstreamPublicCode }

/** `request`: the message, not the line, so no code of the line's. */
const PUBLIC_400 = { region: 'HTTP_403', permission: 'HTTP_403', model: 'HTTP_404', upstream: 'UPSTREAM_UNAVAILABLE', request: undefined } as const
const PUBLIC_429 = { quota: 'QUOTA_EXCEEDED', upstream: 'UPSTREAM_UNAVAILABLE', rate: 'RATE_LIMITED' } as const
/** Map an upstream failure to one closed, secret-free public code; never returns raw upstream text. */
export function publicFailureCode(
  failure: Pick<LlmFailure, 'code' | 'status' | 'message'>,
): UpstreamPublicCode | undefined {
  const status = failure.status
  const rawCode = typeof failure.code === 'string' ? failure.code.trim().toUpperCase().replaceAll('-', '_') : ''
  // What stops the other lines (「余额不足」) is said to the user, but is not this failure's code: a line that failed speaks
  // for itself, and a request that only found lines full has none.
  const { from, noLine } = toldOf(failure)
  const text = from ? from.message : noLine && 'lines' in noLine && noLine.full ? '' : failure.message
  const message = typeof text === 'string' ? text : ''
  if (rawCode === 'CONTEXT_WINDOW_EXCEEDED' || rawCode === 'SUBSCRIPTION_ONLY') return rawCode
  if (mustPay({ code: rawCode, status, message })) return 'HTTP_402'
  const line = line400({ status, message })
  if (line !== undefined) return PUBLIC_400[line]
  switch (status) {
    case 401: case 403: case 404: case 500: case 502: case 503: return `HTTP_${status}`
    case 410: return 'HTTP_404'
    case 408: case 504: return 'UPSTREAM_TIMEOUT'
    case 429: return PUBLIC_429[classify429({ code: rawCode, message })]
  }
  if (status !== undefined && status >= 500 && status <= 599) return 'UPSTREAM_UNAVAILABLE'
  if (rawCode === 'QUOTA' || rawCode === 'ACCOUNT_QUOTA' || rawCode === 'QUOTA_EXCEEDED') return 'QUOTA_EXCEEDED'
  if (rawCode === 'RATE_LIMIT' || rawCode === 'RATE_LIMITED' || rawCode === 'HTTP_429') return 'RATE_LIMITED'
  if (rawCode === 'TIMEOUT' || rawCode === 'UPSTREAM_TIMEOUT') return 'UPSTREAM_TIMEOUT'
  if (rawCode === 'STREAM_CLOSED' || rawCode === LIVE_CODES.BROKEN) return 'STREAM_CLOSED'
  if (rawCode === 'UPSTREAM_UNAVAILABLE' || rawCode === 'CONNECT' || rawCode === 'NETWORK' || CONNECT_FAILURE.test(message)) return 'UPSTREAM_UNAVAILABLE'
  return undefined
}

/** A path on this computer (it names the user), whole when quoted. */
const LOCAL = String.raw`(?:(?<![A-Za-z])[A-Za-z]:[\\/]|(?<![\w/.])/(?:Users|home)/)`
const LOCAL_PATH = new RegExp(`(['"])${LOCAL}[^'"\\n]*\\1|${LOCAL}[^\\s'"]*`, 'g')
/** Ours is far shorter: only the provider's own words are ever cut, after redaction, so no piece of a key is left. */
const SAID_MAX_CHARS = 600
/** Marks nobody sees: control (tab and line ends stay), direction, no width (the joiners in emoji stay). They go before
 * keys are looked for: a key cut by one is whole again. */
const UNSEEN = /[\0-\x08\v\f\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g

/** The failure as it may leave the adapter: worded for the user (DSH shows the code beside it), keys removed; closed
 * publicCode attached. Only whitelisted LlmFailure fields may pass; unknown extension fields (e.g. headers, rawBody)
 * are never forwarded. */
export function safeFailure(failure: LlmFailure, secrets: readonly string[] = [], keep: readonly string[] = []): PublicLlmFailure {
  const rawCode = typeof failure.code === 'string' ? failure.code : 'UNKNOWN'
  const rawMessage = typeof failure.message === 'string' ? failure.message : ''
  const strip = (s: string) => s.replace(UNSEEN, '')
  // The code is redacted like the message (a key piece or a token shape in it is cut), and only a clean code is kept
  // whole in the message: a code holding part of a key must not shield the same part there.
  const code = redactSecrets(strip(rawCode), secrets)
  const said = rawCode === 'ABORTED' ? rawMessage : sentence(failure)
  const clean = redactSecrets(strip(said.slice(0, REDACT_MAX_CHARS)).replace(LOCAL_PATH, '（本机路径）'), secrets, code === rawCode ? [...keep, code] : keep)
  const message = clean.length > SAID_MAX_CHARS ? `${clean.slice(0, SAID_MAX_CHARS)}…` : clean
  const requestId = typeof failure.requestId === 'string' && failure.requestId
    ? redactSecrets(strip(failure.requestId), secrets).slice(0, 128) as typeof failure.requestId : undefined
  const publicCode = publicFailureCode(failure)
  return {
    code, message,
    ...Number.isFinite(failure.status) ? { status: failure.status } : {},
    ...Number.isFinite(failure.providerRetryAfterMs) ? { providerRetryAfterMs: failure.providerRetryAfterMs } : {},
    ...requestId === undefined ? {} : { requestId },
    ...Number.isFinite(failure.offloadImages) ? { offloadImages: failure.offloadImages } : {},
    ...publicCode === undefined ? {} : { publicCode },
  }
}
