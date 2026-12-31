import type { JSX } from 'react'
import type { LiveSavings, SavingsRow } from './contracts.ts'
import { t } from './client-i18n.ts'
import { ToolUsagePart, referencePrice, tokens, usd, usedByTools, type AccountName } from './client-tool-usage.tsx'

const net = (value: number) => (value < 0 ? '−' : '') + usd(Math.abs(value))

function sum(rows: SavingsRow[]): SavingsRow | undefined {
  if (!rows.length) return
  return rows.reduce((a, b) => ({
    provider: '', read: a.read + b.read, saved: a.saved + b.saved, warm: a.warm + b.warm, rescued: a.rescued + b.rescued,
  }))
}

/** Answers that reused nothing are counted too; alone they are no saving to show. */
const some = (row?: SavingsRow) => row && (row.read || row.warm || row.rescued) ? row : undefined

function Group({ name, month, week }: { name: string; month?: SavingsRow; week?: SavingsRow }): JSX.Element {
  const values = (label: string, show: (row: SavingsRow) => string) =>
    <tr><th scope="row">{label}</th><td>{month ? show(month) : '—'}</td><td>{week ? show(week) : '—'}</td></tr>
  return <tbody>
    <tr><th scope="rowgroup">{name}</th><th scope="col">{t('本月','This month')}</th><th scope="col">{t('近 7 天','Last 7 days')}</th></tr>
    {values(t('命中 token','Cached tokens'), row => tokens(row.read))}
    {values(t('保温费（已扣）','Warming (deducted)'), row => usd(row.warm))}
    {values(t('净节省','Net savings'), row => net(row.saved))}
    {values(t('换账号救回','Steps recovered'), row => t(row.rescued + ' 次', String(row.rescued)))}
  </tbody>
}

export function Savings({ data, accountOf = a => a.label }: { data: LiveSavings; accountOf?: AccountName }): JSX.Element | null {
  const month = sum(data.month), week = sum(data.week)
  const current = some(month) ?? some(week) ?? (usedByTools(data.tools) ? month : undefined)
  const warning = data.unsaved && t('统计未保存','Usage not saved')
  const guidance = data.unsaved === 'lock'
    ? t('本地状态目录中的 savings.v1.json.lock 被占用。请检查该路径，保留原有文件。重启后用量可能少计。',
      'Another item occupies savings.v1.json.lock in the local state folder. Check the path and keep the original file. Totals may be incomplete after a restart.')
    : t('请检查本地状态目录是否可写。程序会重试，重启后用量可能少计。',
      'Check write access to the local state folder. Smart Flash will retry. Totals may be incomplete after a restart.')
  if (!current) return warning ? <details className="sfl-savings" data-sfl="savings">
    <summary><span className="sfl-warn-text">{warning}</span></summary>
    <p>{guidance}</p>
  </details> : null
  const price = referencePrice()
  const when = current === month ? t('本月','this month') : t('近 7 天','in 7 days')
  const read = tokens(current.read), amount = usd(Math.abs(current.saved)), extra = current.saved < 0
  const estimate = amount.startsWith('<') ? amount : t('约 ', '~') + amount
  const providers = new Set([...data.month, ...data.week].map(row => row.provider))
  return <details className="sfl-savings" data-sfl="savings">
    <summary>
      <span>{warning && <span className="sfl-warn-text">{warning} · </span>}{t(when + '命中缓存 ' + read + ' token', read + ' cached tokens ' + when)}{price.expired && t(' · 按旧价估算',' · older rates')}</span>
      <b data-extra={extra || undefined}>{extra ? t('多花' + estimate, estimate + ' extra')
        : t('省' + estimate, estimate + ' saved')}</b>
    </summary>
    {warning && <p className="sfl-warn-text">{guidance}</p>}
    {data.tools && <ToolUsagePart inSavings rows={data.tools} accountOf={accountOf}/>}
    <p>{t('与重读全部前文相比，按 DeepSeek Flash 官方非高峰价折算，已扣保温费。订阅不按 token 收费。',
      'Savings are estimated against rereading the same input at DeepSeek Flash off-peak rates, minus warming costs. Subscriptions do not charge per token.')}{price.note}</p>
    <table aria-label={t('缓存节省明细','Cache savings breakdown')}>
      <Group name={t('合计','Total')} month={month} week={week}/>
      {[...providers].map(provider => <Group key={provider} name={provider === 'Other' ? t('其他','Other') : provider}
        month={data.month.find(row => row.provider === provider)} week={data.week.find(row => row.provider === provider)}/>)}
    </table>
    <p>{t('换账号救回：第一个账号没答成，换另一个账号答上了的步数。',
      'A step is recovered when the first account fails and another answers.')}</p>
  </details>
}
