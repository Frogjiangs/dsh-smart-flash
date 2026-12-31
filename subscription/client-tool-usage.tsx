/** Used this month, by tool: in the panel under what the cache saved, and in Settings under who is using the gateway. */
import type { JSX } from 'react'
import type { ToolUsage, UsageAccount, UsageCount } from './contracts.ts'
import { isEn, t } from './client-i18n.ts'
import { getHarness } from './harness/templates/index.mjs'
import { FLASH_PRICE_ON } from './profiles/savings.ts'
import { PRICE_DAYS, rateWindow } from './profiles/plan-guide.mjs'

/** The fixed rate for cache and tool comparisons is independent of the user's plan. */
export function referencePrice() {
  const { expired, asOf } = rateWindow({ asOf: FLASH_PRICE_ON }, Date.now())
  const note = expired
    ? t(`按旧价估算。参考价于 ${asOf} 核验，距今已满 ${PRICE_DAYS} 天。`, ` Based on older rates checked on ${asOf}, at least ${PRICE_DAYS} days ago.`)
    : t(`参考价于 ${asOf} 核验。`, ` Reference rates checked on ${asOf}.`)
  return { expired, note }
}


export function tokens(n: number): string {
  const units: [number, string][] = isEn() ? [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']] : [[1e8, ' 亿'], [1e4, ' 万']]
  const unit = units.find(([size]) => n >= size)
  return unit ? Number((n / unit[0]).toPrecision(3)) + unit[1] : String(n)
}
export const usd = (value: number) => value > 0 && value < 0.01 ? '<$0.01' : '$' + value.toFixed(2)
const all = (u: UsageCount) => u.input + u.output
/** Rounded down, so that 100% means all of it. */
const rate = (u: UsageCount) => u.input ? Math.floor(u.read / u.input * 1000) / 10 + '%' : '—'
const list = (names: string[]) => names.join(isEn() ? ', ' : '、')
export type AccountName = (account: NonNullable<UsageAccount['account']>) => string

/** Nobody but DSH has used anything: then there is nothing to tell apart. */
export const usedByTools = (rows?: readonly ToolUsage[]) => !!rows?.some(r => r.kind === 'tool' || r.kind === 'gone')

const record = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown) => typeof v === 'string' && v.length <= 256
const isCount = (v: unknown) => record(v) && ['input', 'read', 'output', 'cost'].every(k => Number.isFinite(v[k]) && (v[k] as number) >= 0)
const isAccount = (v: unknown) => record(v) && text(v.provider) && isCount(v.today) && isCount(v.month)
  && (v.account === undefined || record(v.account) && ['id', 'route', 'group', 'label'].every(k => text((v.account as Record<string, unknown>)[k])))
export const isToolUsage = (v: unknown): v is ToolUsage[] => Array.isArray(v) && v.every(r => record(r)
  && ['tool', 'dsh', 'gone', 'before'].includes(r.kind as string) && Array.isArray(r.tools) && r.tools.every(text)
  && isCount(r.today) && isCount(r.month) && Array.isArray(r.accounts) && r.accounts.every(isAccount))

function nameOf({ kind, tools }: ToolUsage): string {
  if (kind === 'dsh') return t('DSH 里的对话', 'Chats in DSH')
  if (kind === 'gone') return t('已断开的工具', 'Disconnected tools')
  if (kind === 'before') return t('更新前，没分开记', 'Before the update, not split')
  return getHarness(tools[0], isEn() ? 'en' : 'zh')?.label ?? tools[0]!
}
function accountName({ account, provider }: UsageAccount, accountOf: AccountName, split: boolean): string {
  const name = provider === 'Other' ? t('其他', 'Other') : provider
  return account ? accountOf(account) : split ? t(name + ' · 未能匹配账号', name + ' · unmatched account') : name
}

/** `part`: some of it is only known in part, so there is no hit rate, and the rest is a minimum. */
function Row({ row, name, part = false, accountOf }: { row: ToolUsage; name: string; part?: boolean; accountOf: AccountName }): JSX.Element {
  const { kind, today, month, accounts } = row, old = kind === 'before', sum = old ? month.read : all(month)
  const line = (label: string, show: (u: UsageCount) => string, of: Pick<UsageAccount, 'today' | 'month'> = row, key = label) =>
    <tr key={key}><th scope="row">{label}</th><td>{show(of.today)}</td><td>{show(of.month)}</td></tr>
  return <details className="sfl-savings" data-sfl="tool-usage-row" data-sfl-kind={kind} data-sfl-tool={kind === 'tool' ? row.tools[0] : undefined}>
    <summary><span className="sfl-usage-cells">
      <span className="sfl-usage-name">{name}</span>
      <span>{old ? t('命中缓存 ' + tokens(sum) + ' token', tokens(sum) + ' cached tokens')
        : t('本月' + (part ? '至少 ' : ' ') + tokens(sum) + ' token', (part ? 'At least ' : '') + tokens(sum) + ' tokens this month')}</span>
      {!old && <><span>{t('今天 ' + tokens(all(today)), tokens(all(today)) + ' today')}</span>
        <span>{part ? t('约合至少 ' + usd(month.cost), 'about ' + usd(month.cost) + ' or more')
          : t('命中 ' + rate(month) + ' · 约合 ' + usd(month.cost), rate(month) + ' cached · about ' + usd(month.cost))}</span></>}
    </span></summary>
    {kind === 'gone' && row.tools.length > 0 && <p>{list(row.tools.map(id => getHarness(id, isEn() ? 'en' : 'zh')?.label ?? id))}</p>}
    <table aria-label={name}><tbody>
      <tr><th/><th scope="col">{t('今天', 'Today')}</th><th scope="col">{t('本月', 'This month')}</th></tr>
      {!old && line(t('token', 'Tokens'), u => tokens(all(u)))}
      {line(t('命中缓存', 'From cache'), u => tokens(u.read))}
      {!old && !part && line(t('命中率', 'Cache hit rate'), rate)}
      {!old && line(t('约合', 'Worth about'), u => usd(u.cost))}
    </tbody>{accounts.length > 0 && <tbody>
      <tr><th scope="rowgroup" colSpan={3}>{old ? t('命中缓存，按服务商', 'From cache, by provider') : t('走了哪些账号（token）', 'Accounts used (tokens)')}</th></tr>
      {accounts.map((a, i) => line(accountName(a, accountOf, !old), u => tokens(old ? u.read : all(u)), a, a.account?.group ?? String(i)))}
    </tbody>}</table>
  </details>
}

export function ToolUsagePart({ rows, accountOf, inSavings = false }: { rows: readonly ToolUsage[]; accountOf: AccountName; inSavings?: boolean }): JSX.Element | null {
  if (!usedByTools(rows)) return null
  const add = (when: 'today' | 'month') => rows.reduce((a, r) => {
    const b = r[when]
    return { input: a.input + b.input, read: a.read + b.read, output: a.output + b.output, cost: a.cost + b.cost }
  }, { input: 0, read: 0, output: 0, cost: 0 })
  return <div className="sfl-usage" data-sfl="tool-usage" role="group" aria-label={t('本月谁用了多少', 'Used this month, by tool')}>
    <b>{t('本月谁用了多少', 'Used this month, by tool')}</b>
    {rows.map(r => <Row key={r.kind + r.tools[0]} row={r} name={nameOf(r)} accountOf={accountOf}/>)}
    <Row row={{ kind: 'dsh', tools: [], today: add('today'), month: add('month'), accounts: [] }} name={t('合计', 'Total')}
      part={rows.some(r => r.kind === 'before')} accountOf={accountOf}/>
    <p className="sfl-note">{t('用量按账号配置统计，只计答完且服务商报了用量的请求。中途停止或断开的不在内，服务商仍可能计入额度。DSH 关闭时更换密钥，两个账号的用量可能合并。',
      'Usage is grouped by account settings and covers completed answers with reported tokens. Stopped or cut-off requests are left out, but may still count toward your plan. Changing a key while DSH is closed can combine usage from two accounts.')}</p>
    <p className="sfl-note">{t('约合的钱按 DeepSeek Flash 官方非高峰价折算，不是花费。缓存保温另算。',
      'Estimates use DeepSeek Flash off-peak rates. Check your provider’s bill for actual charges. Keep-warm is counted separately.')}{!inSavings && referencePrice().note}</p>
  </div>
}
