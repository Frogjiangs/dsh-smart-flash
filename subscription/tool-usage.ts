/** Who used the tokens: DSH's own chats or a connected tool, and through which account. `savings.v1.json` holds numbers only,
 * so a tool and an account are kept as part of a hash and named again from what is known now. */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { setImmediate as idle } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import type { ToolUsage, UsageAccount, UsageCount } from './contracts.ts'
import { asObject } from './files.ts'
import { HARNESS_IDS } from './harness/templates/index.mjs'
import { FLASH_PRICE, providerName } from './profiles/savings.ts'

/** `who` of DSH's own requests, and of a tool nobody can name any more because its token is gone. */
export const DSH = 0, UNNAMED = 1
/** 48 bits, so it stays exact in JSON. */
export const tag = (name: string) => Number.parseInt(createHash('sha256').update(name).digest('hex').slice(0, 12), 16)
const toolOf = new Map(HARNESS_IDS.map(id => [tag(id), id]))

export type Account = {
  readonly id: string; readonly route: string; readonly group: string; readonly label: string
  readonly providerRef?: string; readonly rekeyed?: number
  /** In memory only, never saved or shown: the key reference on this plan, and the group its shared account goes by. */
  readonly key?: string; readonly pool?: string
}
export type UsageBinding = Pick<Account, 'route' | 'group' | 'providerRef' | 'rekeyed' | 'key' | 'pool'>
/** Two rows with one key, or with keys of one account, are one account. */
export const sameAccount = (a: UsageBinding, b: UsageBinding) => a.route === b.route && (
  a.group === b.group || (a.key !== undefined && a.key === b.key) || (a.pool !== undefined && a.pool === b.pool)
)
/** Stable binding identity on disk: keeps a deleted account from matching a new one that reuses the same group id. */
export const accountTag = (a: UsageBinding) => {
  const base = a.providerRef ? `${a.route}\0${a.group}\0${a.providerRef.toLowerCase()}` : a.group
  return tag(a.rekeyed ? `${base}\0${a.rekeyed}` : base)
}
/** `miss`, `output`, `who` and `acct` are missing on days kept before 0.9.2, and on months that are over. */
export type UsageRow = { day: number; provider: number; read: number; miss?: number; output?: number; who?: number; acct?: number }

const none = (): UsageCount => ({ input: 0, read: 0, output: 0, cost: 0 })
function count(into: UsageCount, { read, miss = 0, output = 0 }: UsageRow) {
  into.input += read + miss
  into.read += read
  into.output += output
  into.cost += (read * FLASH_PRICE.hit + miss * FLASH_PRICE.miss + output * FLASH_PRICE.output) / 1e6
}

/** One row per tool in use, then DSH, then all disconnected tools, then what was counted before tools were told apart. */
export function usageByTool(rows: Iterable<UsageRow>, first: number, today: number, connected: readonly string[],
  accounts: readonly Account[]): ToolUsage[] {
  const known = new Map(accounts.map(a => [accountTag(a), a])), live = new Set(connected)
  const found = new Map<string, ToolUsage & { through: Map<string, UsageAccount> }>()
  for (const row of rows) {
    if (row.day < first || row.day > today || !(row.read || row.miss || row.output)) continue
    const tool = row.who === undefined ? undefined : toolOf.get(row.who)
    const kind = row.who === undefined ? 'before' : row.who === DSH ? 'dsh' : tool && live.has(tool) ? 'tool' : 'gone'
    const key = kind === 'tool' ? 'tool/' + tool : kind
    let sum = found.get(key)
    if (!sum) found.set(key, sum = { kind, tools: [], today: none(), month: none(), accounts: [], through: new Map() })
    if (tool && !sum.tools.includes(tool)) sum.tools.push(tool)
    const account = row.acct === undefined ? undefined : known.get(row.acct)
    const at = account ? 'g/' + account.group + '/' + row.provider : 'gone/' + row.provider
    let via = sum.through.get(at)
    if (!via) {
      sum.through.set(at, via = { provider: providerName(row.provider)!, today: none(), month: none(),
        ...account && { account: { id: account.id, route: account.route, group: account.group, label: account.label } } })
    }
    for (const total of [sum, via]) {
      count(total.month, row)
      if (row.day === today) count(total.today, row)
    }
  }
  const order = ['tool', 'dsh', 'gone', 'before'], size = ({ month }: { month: UsageCount }) => month.input + month.output
  return [...found.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || size(b) - size(a))
    .map(({ through, ...row }) => ({ ...row, accounts: [...through.values()].sort((a, b) => size(b) - size(a)) }))
}

const natural = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
export function isTransientLedgerError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { code, errcode, message } = error as { code?: unknown; errcode?: unknown; message?: unknown }
  if (code === 'SQLITE_BUSY' || code === 'EBUSY' || code === 'EACCES' || code === 'EPERM' || errcode === 5 || errcode === 6) return true
  return code === 'ERR_SQLITE_ERROR' && /database is locked|database table is locked|busy/i.test(String(message))
}
export type PastRequest = { at: number; client: string; ep: string; read: number; miss: number; output: number; provider?: number; acct?: number }
/** Answered requests of connected tools that the gateway's own ledger still has, about a week of them. The ledger may be in
 * use: this only reads, in small pages, and leaves the thread alone in between. */
export async function* pastRequests(file: string, from: number, before: number): AsyncGenerator<PastRequest> {
  if (!existsSync(file)) return
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=0')
    const page = db.prepare(`SELECT s.rowid AS n, s.settled_at AS at, l.scope AS client, s.account_id AS ep, s.usage_json AS usage
      FROM lease_settlements s JOIN leases l ON l.lease_id=s.lease_id
      WHERE s.rowid>? AND s.outcome='ok' AND l.host='gateway' AND s.settled_at>=? AND s.settled_at<? ORDER BY s.rowid LIMIT 200`)
    for (let last = 0; ;) {
      const rows = page.all(last, from, before)
      for (const { at, client, ep, usage } of rows) {
        const { input, output, cacheRead = 0, cacheWrite = 0, warm, provider, acct } =
          asObject(typeof usage === 'string' ? JSON.parse(usage) : usage) ?? {}
        // Keep-warm pings are counted from the run log as warming cost, never as a tool's own tokens.
        if (warm || !natural(input) || !natural(output) || !natural(cacheRead) || !natural(cacheWrite)) continue
        yield { at: Number(at), client: String(client), ep: String(ep), read: cacheRead, miss: input + cacheWrite, output,
          ...(natural(provider) && providerName(provider) && { provider }), ...(natural(acct) && { acct }) }
      }
      if (rows.length < 200) return
      last = Number(rows.at(-1)!.n)
      await idle()
    }
  } finally { db.close() }
}
