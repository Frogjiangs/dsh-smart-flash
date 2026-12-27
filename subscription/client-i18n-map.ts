/** Pure Chinese-to-English mapper for server-emitted status, failure, receipt, and route strings.
 * Imports only static dictionaries (`client-i18n-phrases.ts`, zero imports) to preserve the subscription/ DAG. */
import { EXACT } from './client-i18n-phrases.ts'
import { TERMS } from './client-i18n-terms.ts'

const CJK = /[\u4e00-\u9fff]/
const WEEKDAYS: Readonly<Record<string, string>> = {
  '日': 'Sun', '一': 'Mon', '二': 'Tue', '三': 'Wed', '四': 'Thu', '五': 'Fri', '六': 'Sat',
}
const MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const
const EFFORT: Readonly<Record<string, string>> = {
  '不思考': 'Off', '极低': 'Minimal', '低': 'Low', '中': 'Medium', '高': 'High', '很高': 'Extra high', '最高': 'Max',
}
const SORTED_TERMS: ReadonlyArray<readonly [string, string]> = [...TERMS].sort((a, b) => b[0].length - a[0].length)

const plural = (n: string, one: string, many: string): string => (n === '1' ? `1 ${one}` : `${n} ${many}`)

const lcFirst = (s: string): string =>
  /^(?:DSH|API|URL|OpenCode|Ollama|DeepSeek|Flash|Smart|Official|Global|T3|Windows|Cookie|Host|HTTP|JSON)\b/.test(s)
    ? s : s.replace(/^[A-Z](?=[a-z])/, c => c.toLowerCase())

const ucFirst = (s: string): string => s.replace(/^[a-z]/, c => c.toUpperCase())

function translateClock(raw: string): string {
  const s = raw.trim()
  let m: RegExpExecArray | null
  if ((m = /^今天\s*(\d{1,2}:\d{2})$/.exec(s))) return `today ${m[1]}`
  if ((m = /^明天\s*(\d{1,2}:\d{2})$/.exec(s))) return `tomorrow ${m[1]}`
  if ((m = /^后天\s*(\d{1,2}:\d{2})$/.exec(s))) return `in 2 days ${m[1]}`
  if ((m = /^周([日一二三四五六])\s*(\d{1,2}:\d{2})$/.exec(s))) return `${WEEKDAYS[m[1]!] ?? m[1]} ${m[2]}`
  if ((m = /^(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}:\d{2}))?$/.exec(s))) {
    const mon = MONTHS[Number(m[1])] ?? m[1]
    return m[3] ? `${mon} ${m[2]} ${m[3]}` : `${mon} ${m[2]}`
  }
  return s
}

function translateDuration(raw: string): string {
  return raw.trim()
    .replace(/(\d+(?:\.\d+)?)\s*天\s*(\d+(?:\.\d+)?)\s*小时/g, '$1d $2h')
    .replace(/(\d+(?:\.\d+)?)\s*小时\s*(\d+(?:\.\d+)?)\s*分钟/g, '$1h $2m')
    .replace(/(\d+(?:\.\d+)?)\s*分钟\s*(\d+(?:\.\d+)?)\s*秒/g, '$1m $2s')
    .replace(/(\d+(?:\.\d+)?)\s*秒/g, '$1 s')
    .replace(/(\d+(?:\.\d+)?)\s*分钟/g, '$1 min')
    .replace(/(\d+(?:\.\d+)?)\s*小时/g, '$1 h')
    .replace(/(\d+(?:\.\d+)?)\s*天/g, '$1 d')
}

function translateLineSubject(raw: string): { text: string; plural: boolean } {
  const s = raw.trim()
  if (s === '官方余额这条线路') return { text: 'Official Balance route', plural: false }
  if (s === '订阅线路') return { text: 'Subscription route', plural: false }
  if (s === '这条线路' || s === '{line}') return { text: 'This route', plural: false }
  if (s === '1 条线路') return { text: '1 route', plural: false }
  const m = /^(\d+)\s*条线路$/.exec(s)
  if (m) return { text: plural(m[1]!, 'route', 'routes'), plural: Number(m[1]) > 1 }
  return { text: translateCore(s), plural: false }
}

function translateTroubles(list: string): string {
  return list.split(/[、,，]/).map(p => lcFirst(translateCore(p.trim()))).filter(Boolean).join(', ')
}

function translateEffort(raw: string): string {
  return EFFORT[raw.trim()] ?? translateCore(raw.trim())
}

type PatternRule = readonly [RegExp, (...args: string[]) => string]

const PATTERNS: ReadonlyArray<PatternRule> = [
  // failures.ts — waited prefix, swap/edit suffixes, pays-again prefix
  [/^等了\s*([^，]+)，(.+)$/, (_, dur, rest) => `Waited ${translateDuration(dur!)}, ${lcFirst(translateCore(rest!))}`],
  [/^(.+?)，或点输入栏的闪电换一条线路$/, (_, head) => `${translateCore(head!)}, or click the lightning icon in the input bar to switch routes`],
  [/^(.+?)，或改一改内容再发$/, (_, head) => `${translateCore(head!)}, or edit your prompt and try again`],
  [/^再发一次可能扣费；不想扣费，(.+)$/, (_, rest) => `Sending again may incur charges; to avoid charges, ${lcFirst(translateCore(rest!))}`],
  [/^另外\s*(.+)$/, (_, rest) => `also ${lcFirst(translateCore(rest!))}`],

  // failures.ts — single-line SAY[kind][0] with {line} filled in
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})的密钥无效，已暂停$/, (_, l) => `${translateLineSubject(l!).text} has an invalid API key and is paused`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})余额不足或没付款，已暂停$/, (_, l) => `${translateLineSubject(l!).text} has insufficient balance or an unpaid bill and is paused`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})没权限，已暂停$/, (_, l) => `${translateLineSubject(l!).text} has no access and is paused`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})被安全校验或代理拦截，已暂停$/, (_, l) => `${translateLineSubject(l!).text} was blocked by a security check or proxy and is paused`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})找不到模型，已暂停$/, (_, l) => `${translateLineSubject(l!).text} could not find the model and is paused`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})要新版 DSH 才能用，已暂停$/, (_, l) => `${translateLineSubject(l!).text} requires a newer version of DSH and is paused`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})限流中，多半是请求太频繁$/, (_, l) => `${translateLineSubject(l!).text} is rate limited, likely due to too many requests`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})暂时出了故障$/, (_, l) => `${translateLineSubject(l!).text} encountered a temporary error`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})连不上服务商$/, (_, l) => `${translateLineSubject(l!).text} cannot reach the provider`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})一直没有回答，已经断开$/, (_, l) => `${translateLineSubject(l!).text} did not respond and disconnected`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})没有给出回答就结束了$/, (_, l) => `${translateLineSubject(l!).text} ended without returning a response`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})的密钥没填或格式不对$/, (_, l) => `${translateLineSubject(l!).text} has a missing or invalid API key`],

  // failures.ts — lineWords() dynamic combinations (quota, full, unavailable, recovery time)
  [/^(.+?)，(约|最早)\s*([^，。；]+)\s*恢复$/, (_, head, kind, at) =>
    `${translateCore(head!)}, ${kind === '约' ? 'back around' : 'earliest recovery'} ${translateClock(at!)}`],
  [/^(\d+\s*条线路|官方余额这条线路|订阅线路|这条线路|\{line\})的额度都?用完了(?:，不知几点恢复)?$/, (full, l) => {
    const subj = translateLineSubject(l!)
    const tail = full.includes('不知几点恢复') ? ', reset time unknown' : ''
    return `${subj.text} ${subj.plural ? 'have' : 'has'} exhausted quota${tail}`
  }],
  [/^(\d+\s*条线路|官方余额这条线路|订阅线路|这条线路|\{line\})都?满了，(?:另有\s*(\d+)\s*条暂时用不了（([^）]+)），)?(这条消息没发出去|没能换过去)$/, (_, l, more, why, end) => {
    const subj = translateLineSubject(l!)
    const extra = more && why ? `, ${plural(more, 'other route is', 'other routes are')} temporarily unavailable (${translateTroubles(why)})` : ''
    const tail = end === '没能换过去' ? ', could not switch routes' : ', this message was not sent'
    return `${subj.text} ${subj.plural ? 'are' : 'is'} full${extra}${tail}`
  }],
  [/^(\d+\s*条线路|官方余额这条线路|订阅线路|这条线路|\{line\})都?暂时用不了（([^）]+)）$/, (_, l, why) => {
    const subj = translateLineSubject(l!)
    return `${subj.text} ${subj.plural ? 'are' : 'is'} temporarily unavailable (${translateTroubles(why!)})`
  }],

  // send.ts — retry & timeout messages
  [/^(.+?)，自动重来\s*(\d+)\s*次还是断开$/, (_, what, n) =>
    `${translateCore(what!)}, still disconnected after ${plural(n!, 'auto-retry', 'auto-retries')}`],
  [/^(官方余额这条线路|订阅线路|这条线路|\{line\})连接后\s*(\d+)\s*秒没有开始回答，已经断开$/, (_, l, sec) =>
    `${translateLineSubject(l!).text} did not start responding within ${sec} s after connecting and disconnected`],
  [/^回答到一半断开了（(\d+)\s*秒没有新内容）$/, (_, sec) =>
    `Response disconnected partway through (no new output for ${sec} s)`],

  // panel-view.ts — nextAuto.reason
  [/^本月还剩\s*([^，]+)，排第\s*(\d+)，(.+)$/, (_, pct, nth, why) =>
    `${pct} left this month, #${nth} in order, ${lcFirst(translateCore(why!))}`],
  [/^本月还剩\s*([^，]+)，(.+)$/, (_, pct, why) =>
    `${pct} left this month, ${lcFirst(translateCore(why!))}`],
  [/^排第\s*(\d+)，(.+)$/, (_, nth, why) => `#${nth} in order, ${lcFirst(translateCore(why!))}`],

  // channels.ts — dynamic model mismatches
  [/^模型对不上：(.+?)\s*是加速、批量这类版本，不是标准的 Flash 1214。请到「设置 → 模型」核对模型名。?$/, (_, model) =>
    `${model} is a specialized variant. Select standard Flash 1214 under Settings → Models.`],
  [/^模型对不上：配置的是\s*(.+?)\s*那一版，不是 1214。请到「设置 → 模型」核对模型名。?$/, (_, ver) =>
    `Version ${ver} is configured. Select 1214 under Settings → Models.`],
  [/^模型名与该线路要求不一致（需要\s*(.+?)）$/, (_, core) => `This route requires model ${core}`],

  // flash-model.ts — effort notes
  [/^思考：降到(.+?)（你选的是“(.+?)”，这条线路最高只有“(.+?)”）$/, (_, top, asked, max) =>
    `Reasoning: Lowered to ${translateEffort(top!)} (you selected "${translateEffort(asked!)}"; this route supports up to "${translateEffort(max!)}")`],
  [/^思考：(.+?)（这条线路没有“(.+?)”）$/, (_, above, asked) =>
    `Reasoning: ${translateEffort(above!)} (this route does not offer "${translateEffort(asked!)}")`],
  [/^思考：(.+)$/, (_, level) => `Reasoning: ${translateEffort(level!)}`],

  // owner-settings.ts — partial save failure
  [/^官方余额已关闭。其他改动没存上：(.+)$/, (_, err) => `Official Balance is off. Other changes could not be saved: ${translateCore(err!)}`],

  // plan-change.ts — endpoint default names
  [/^密钥\s*(\d+)$/, (_, n) => `Key ${n}`],
  [/^接入点\s*(\d+)$/, (_, n) => `Endpoint ${n}`],

  // client-live-helpers.ts — cutOffText, tokenLine, formatWaitingText, limitSummary, reset/recovery
  [/^连接中断，显示\s*(.+?)\s*的状态$/, (_, at) => `Connection lost; showing status from ${translateClock(at!)}`],
  [/^输入\s*([^（·]+?)（缓存\s*(\d+(?:\.\d+)?)%）\s*·\s*输出\s*(.+)$/, (_, i, pct, o) => `Input ${i!.trim()} (${pct}% cached) · Output ${o!.trim()}`],
  [/^输入\s*(.+?)\s*·\s*输出\s*(.+)$/, (_, i, o) => `Input ${i!.trim()} · Output ${o!.trim()}`],
  [/^最多同时\s*(\d+)\s*条\s*·\s*(自动调整|固定)$/, (_, n, mode) =>
    `Up to ${plural(n!, 'concurrent request', 'concurrent requests')} · ${mode === '固定' ? 'Fixed' : 'Auto'}`],
  [/^(可能扣费：)?到\s*([^\s]+)\s*还没空位，就用官方余额$/, (_, pays, at) =>
    `${pays ? 'May charge: ' : ''}if no slot opens by ${translateClock(at!)}, will use Official Balance`],
  [/^(可能扣费：)?到\s*([^\s]+)\s*还没空位，就换有空位的订阅(?:，都没有就用官方余额)?$/, (full, pays, at) =>
    `${pays ? 'May charge: ' : ''}if no slot opens by ${translateClock(at!)}, will switch to an available subscription${full.includes('官方余额') ? ', or Official Balance if none' : ''}`],
  [/^正在查\s*(.+?)\s*的额度$/, (_, target) => `Checking quota for ${translateCore(target!)}`],
  [/^正在查订阅额度$/, () => 'Checking subscription quota'],
  [/^(.+?)\s*已满$/, (_, target) => `${translateCore(target!)} is full`],
  [/^(.+?)暂时用不了：(.+)$/, (_, who, causes) => `${translateCore(who!)} temporarily unavailable: ${translateTroubles(causes!)}`],
  [/^(订阅|Subscriptions(?:\s+and\s+official\s+balance)?|Official balance|Original account .+?|.+?)\s*(额度用完|Quota exhausted)[，,]\s*(.+)$/, (_, who, _q, back) =>
    `${translateCore(who!)} quota exhausted, ${lcFirst(translateCore(back!))}`],
  [/^(订阅和官方余额|订阅|Subscriptions(?:\s+and\s+official\s+balance)?)都?(限流中|线路故障|额度用完|Rate limited|Route error|Quota exhausted)$/, (_, who, cause) =>
    `${translateCore(who!)} ${lcFirst(translateCore(cause!))}`],
  [/^(.+?)\s*更快（(\d+(?:\.\d+)?)\s*秒开始回答）$/, (_, name, sec) => `${translateCore(name!)} is faster (first token in ${sec} s)`],
  [/^服务商建议等(约\s*)?(.+)$/, (_, approx, dur) => `Provider suggests waiting ${approx ? 'about ' : ''}${translateDuration(dur!)}`],
  [/^服务商要求等到\s*(.+)$/, (_, at) => `Provider requires waiting until ${translateClock(at!)}`],
  [/^约\s*(.+?)\s*恢复$/, (_, at) => `Back around ${translateClock(at!)}`],
  [/^(.+?)\s*恢复$/, (_, at) => `Back on ${translateClock(at!)}`],
  [/^(.+?)\s*再试$/, (_, at) => `Retry at ${translateClock(at!)}`],
  [/^(.+?)\s*重置$/, (_, at) => `Resets ${translateClock(at!)}`],
  [/^每月\s*(\d{1,2})\s*日重置$/, (_, day) => `Resets on day ${day} each month`],

  // client-live-sections.tsx, client-quota.ts, client-metrics.ts, client-pace.ts, client-home.tsx
  [/^套餐剩余\s*([^，]+)，套餐总额未知$/, (_, amt) => `Plan remaining ${amt}, total allowance unknown`],
  [/^套餐剩余\s*([^，]+)，(.+)$/, (_, amt, share) => `Plan remaining ${amt}, ${translateCore(share!)}`],
  [/^(.+?)剩余未知$/, (_, win) => `${translateCore(win!)} remaining unknown`],
  [/^(.+?)剩余\s*(.+)$/, (_, win, val) => `${translateCore(win!)} ${translateCore(val!)} left`],
  [/^剩余\s*(.+)$/, (_, val) => `${translateCore(val!)} left`],
  [/^余\s*(.+)$/, (_, val) => `${translateCore(val!)} left`],
  [/^剩\s*(.+)$/, (_, val) => `${translateCore(val!)} left`],
  [/^在跑\s*(\d+)\s*条请求$/, (_, n) => `${plural(n!, 'request', 'requests')} running`],
  [/^已发出的\s*(\d+)\s*条仍在扣费$/, (_, n) => `${n} active ${n === '1' ? 'request is' : 'requests are'} still billable`],
  [/^(\d+)\s*个账号合计$/, (_, n) => `${plural(n!, 'account', 'accounts')} in total`],
  [/^(\d+)\s*个账号，只算了\s*(\d+)\s*个$/, (_, total, counted) => `${counted} of ${total} accounts included`],
  [/^缓存(至少|偏低)?\s*(\d+(?:\.\d+)?)%$/, (_, mod, pct) =>
    mod === '至少' ? `Cache hit rate ≥ ${pct}%` : mod === '偏低' ? `Low cache hit rate ${pct}%` : `Cache hit rate ${pct}%`],
  [/^单路速度约每秒\s*(\d+(?:\.\d+)?)\s*tok$/, (_, r) => `Per-stream speed ~${r} tok/s`],
  [/^首字约\s*(\d+(?:\.\d+)?)\s*秒$/, (_, s) => `first token ~${s} s`],
  [/^首字\s*(\d+(?:\.\d+)?)s$/, (_, s) => `First token ${s}s`],
  [/^单路\s*(\d+(?:\.\d+)?)\s*tok\/s$/, (_, r) => `Per stream ${r} tok/s`],
  [/^照这速度，到重置时剩约\s*(.+)$/, (_, v) => `At this rate, about ${v} will be left at reset`],
  [/^照这(周|个月)到现在的平均用法推，约\s*(.+?)\s*用完，晚上用得多会更早。先到(每周|每月)上限，(.+)$/, (_, period, when, limit, back) =>
    `Based on this ${period === '周' ? 'week' : 'month'}'s average usage, you'll reach the ${limit === '每周' ? 'weekly' : 'monthly'} limit first, around ${translateCore(when!)}. Heavier evening use could bring that forward. ${ucFirst(translateCore(back!))}`],
  [/^(今天|明天|后天|周[日一二三四五六])\s*(\d{1,2})\s*点\s*用完$/, (_, day, h) => `${translateCore(day!)} ${h}:00`],
  [/^(\d{1,2})\s*日用完$/, (_, d) => `Day ${d}`],
  [/^新对话先用\s*([^：]+)：(.+)$/, (_, acct, reason) => `New chats start with ${translateCore(acct!)}: ${translateCore(reason!)}`],
  [/^合计上限已设为\s*(\d+)\s*条。?$/, (_, n) => `Combined limit set to ${n}.`],
  [/^与「([^」]+)」重名，请换个名称。?$/, (_, name) => `"${translateCore(name!)}" is already in use. Choose another name.`],
  [/^名称最多\s*(\d+)\s*个字。?$/, (_, n) => `Use up to ${n} characters.`],
  [/^没记下原因。这个账号现在是「([^」]+)」，(.+?)。?$/, (_, st, act) =>
    `No reason recorded. This account is currently "${translateCore(st!)}"; ${lcFirst(translateCore(act!))}.`],
  [/^(\d+)\s*个(可用|在跑|已满|待更新|读取中|限流中|线路故障|额度用完|密钥无效|登录已过期|没权限|找不到模型|已删除|余额不足|未接入|已停用|没有这个模型|快用完|要处理|账号|任务|会话|模型)$/, (_, n, w) =>
    `${n} ${lcFirst(translateCore(w!))}`],
  [/^(在跑|已满)\s*(\d+(?:\/\d+)?)$/, (_, st, n) => `${st === '在跑' ? 'Running' : 'Full'} ${n}`],
]

function applyInlinePatterns(s: string): string {
  return s
    .replace(/今天\s*(\d{1,2}:\d{2})/g, 'today $1')
    .replace(/明天\s*(\d{1,2}:\d{2})/g, 'tomorrow $1')
    .replace(/后天\s*(\d{1,2}:\d{2})/g, 'in 2 days $1')
    .replace(/周([日一二三四五六])\s*(\d{1,2}:\d{2})/g, (_, d: string, hm: string) => `${WEEKDAYS[d] ?? d} ${hm}`)
    .replace(/(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}:\d{2}))?/g, (_, mo: string, d: string, hm?: string) =>
      `${MONTHS[Number(mo)] ?? mo} ${d}${hm ? ` ${hm}` : ''}`)
    .replace(/每月\s*(\d{1,2})\s*日重置/g, 'Resets on day $1 each month')
    .replace(/(\d+(?:\.\d+)?)\s*天\s*(\d+(?:\.\d+)?)\s*小时/g, '$1d $2h')
    .replace(/(\d+(?:\.\d+)?)\s*小时\s*(\d+(?:\.\d+)?)\s*分钟/g, '$1h $2m')
    .replace(/(\d+(?:\.\d+)?)\s*分钟\s*(\d+(?:\.\d+)?)\s*秒/g, '$1m $2s')
    .replace(/(\d+(?:\.\d+)?)\s*秒/g, '$1 s')
    .replace(/(\d+(?:\.\d+)?)\s*分钟/g, '$1 min')
    .replace(/(\d+(?:\.\d+)?)\s*小时/g, '$1 h')
    .replace(/(\d+(?:\.\d+)?)\s*天/g, '$1 d')
    .replace(/共\s*(\d+)\s*条在跑/g, '$1 running')
    .replace(/排队\s*(\d+)\s*条/g, '$1 queued')
    .replace(/上限\s*(\d+)\s*条/g, 'limit $1')
    .replace(/最多同时\s*(\d+)\s*条/g, 'Up to $1 concurrent')
    .replace(/还剩\s*(\d+(?:\.\d+)?%)/g, '$1 left')
    .replace(/已用\s*(\d+(?:\.\d+)?%)/g, '$1 used')
    .replace(/排第\s*(\d+)\s*位/g, 'queue position $1')
    .replace(/排第\s*(\d+)/g, '#$1')
    .replace(/已等\s*([^，。）)]+)/g, (_, d: string) => `waited ${translateDuration(d)}`)
    .replace(/(\d+)\s*条线路/g, (_, n: string) => plural(n, 'route', 'routes'))
    .replace(/(\d+)\s*个账号/g, (_, n: string) => plural(n, 'account', 'accounts'))
    .replace(/(\d+)\s*把密钥/g, (_, n: string) => plural(n, 'key', 'keys'))
    .replace(/(\d+)\s*个会话/g, (_, n: string) => plural(n, 'chat', 'chats'))
    .replace(/(\d+)\s*个任务/g, (_, n: string) => plural(n, 'task', 'tasks'))
    .replace(/(\d+)\s*个模型/g, (_, n: string) => plural(n, 'model', 'models'))
    .replace(/(\d+)\s*次/g, (_, n: string) => plural(n, 'time', 'times'))
    .replace(/密钥\s*(\d+)/g, 'Key $1')
}

function applyTermsAndPunctuation(input: string): string {
  let out = input
  if (CJK.test(out)) {
    for (const [zh, en] of SORTED_TERMS) {
      if (!out.includes(zh)) continue
      out = out.split(zh).reduce((acc, part, idx) => {
        if (idx === 0) return part
        if (!en) return acc + part
        const needBefore = /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(en)
        const needAfter = /[A-Za-z0-9]$/.test(en) && /^[A-Za-z0-9]/.test(part)
        return `${acc}${needBefore ? ' ' : ''}${en}${needAfter ? ' ' : ''}${part}`
      }, '')
      if (!CJK.test(out)) break
    }
  }
  return out
    .replace(/[「」“”]/g, '"')
    .replace(/（/g, ' (')
    .replace(/）/g, ')')
    .replace(/，/g, ', ')
    .replace(/、/g, ', ')
    .replace(/。/g, '. ')
    .replace(/；/g, '; ')
    .replace(/：/g, ': ')
    .replace(/？/g, '? ')
    .replace(/！/g, '! ')
    .replace(/\s+([,.;:?!)\]])/g, '$1')
    .replace(/([(\[])\s+/g, '$1')
    .replace(/\(\s*"/g, '("')
    .replace(/"\s*\)/g, '")')
    .replace(/ {2,}/g, ' ')
    .trim()
}

const PREFIX_COLON = /^(官方余额|订阅线路|原因|刷新失败|未能切换|可能扣费|会扣费|不能再加|其他改动没存上)：([\s\S]+)$/

function translateCore(raw: string, depth = 0): string {
  const s = raw.trim()
  if (!s || !CJK.test(s)) return s
  const hit = EXACT[s]
  if (hit !== undefined) return hit
  if (depth > 8) return applyTermsAndPunctuation(applyInlinePatterns(s))

  // Extract trailing provider/technical details before sentence splitting
  const tailMatch = /^([\s\S]*?)(技术细节|服务商原文)：([\s\S]+)$/.exec(s)
  if (tailMatch) {
    const head = tailMatch[1]!.trim()
    const label = tailMatch[2] === '技术细节' ? 'Technical details' : 'Provider message'
    const detailRaw = tailMatch[3]!.replace(/（本机路径）/g, '(local path)').trim()
    const detail = CJK.test(detailRaw) ? translateCore(detailRaw, depth + 1) : detailRaw
    const prefix = head ? translateCore(head, depth + 1) : ''
    return prefix ? `${prefix} ${label}: ${detail}` : `${label}: ${detail}`
  }

  // Exact template patterns
  for (const [re, fn] of PATTERNS) {
    const m = re.exec(s)
    if (m) return fn(...m)
  }

  // Middle-dot segment splitting (` · `)
  if (s.includes(' · ')) {
    return s.split(' · ').map(part => translateCore(part, depth + 1)).join(' · ')
  }

  // Sentence splitting on `。`
  if (s.includes('。')) {
    const endsWithPeriod = s.endsWith('。')
    const parts = s.split('。').map(p => p.trim()).filter(Boolean)
    if (parts.length > 1 || (parts.length === 1 && endsWithPeriod)) {
      const joined = parts.map(p => translateCore(p, depth + 1).replace(/\.$/, '')).join('. ')
      return endsWithPeriod ? `${joined}.` : joined
    }
  }

  // Clause splitting on `；`
  if (s.includes('；')) {
    const parts = s.split('；').map(p => p.trim()).filter(Boolean)
    if (parts.length > 1) {
      return parts.map((p, i) => {
        const tr = translateCore(p, depth + 1)
        return i === 0 ? tr : lcFirst(tr)
      }).join('; ')
    }
  }

  // Parenthetical suffix: `base（inner）`
  const paren = /^([^（）]+)（([^（）]+)）$/.exec(s)
  if (paren) {
    const base = translateCore(paren[1]!, depth + 1)
    const inner = paren[2]!.split('，').map(p => translateCore(p.trim(), depth + 1)).join(', ')
    return `${base} (${inner})`
  }

  // Known colon-prefixed clauses
  const col = PREFIX_COLON.exec(s)
  if (col) {
    const labels: Readonly<Record<string, string>> = {
      '官方余额': 'Official Balance', '订阅线路': 'Subscription route', '原因': 'Reason',
      '刷新失败': 'Refresh failed', '未能切换': 'Could not switch', '可能扣费': 'May charge',
      '会扣费': 'Will charge', '不能再加': 'Cannot add more', '其他改动没存上': 'Other changes could not be saved',
    }
    return `${labels[col[1]!] ?? translateCore(col[1]!, depth + 1)}: ${translateCore(col[2]!, depth + 1)}`
  }

  // Inline patterns + longest-first fallback terms + punctuation normalization
  return applyTermsAndPunctuation(applyInlinePatterns(s))
}

export function translateServerText(input: string): string {
  if (!input || !CJK.test(input)) return input
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(input)
  if (!m) return input
  const [, lead, body, trail] = m
  const translated = translateCore(body!)
  return `${lead}${translated}${trail}`
}
