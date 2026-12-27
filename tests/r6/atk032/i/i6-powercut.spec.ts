/** ATK032-i · I6 装机与回退：402 关官方写盘时断电，然后重启
 * 过线标准：仍然是关的（沿用 lines.ts 的 officialOff）。
 * 状态文件级别，真实 SQLite 写锁 + 真实 lines.json：402 时 endpoints.sqlite 正被别的连接写锁占住，官方在内存里关掉，
 * 并在 lines.json 写下 officialOff:true；模拟断电（不写 endpoints.sqlite、不跑重试）后重开，仍然关；锁放开后自动补写。
 * Offline only: temp dirs + local SQLite; no network, no DSH. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../../subscription/channels.ts'
import { Lines, WAIT } from '../../../../subscription/lines.ts'
import { LocalEndpointStore } from '../../../../src/endpoint-store.ts'
import { defaultEndpoints, validateEndpoints } from '../../../../src/endpoints.ts'

type Any = Record<string, any>
const OFF = 'deepseek-api'
const TARGETS: Record<string, Any> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: Any): Any => {
  const t = TARGETS[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
const check = async (ep: Any): Promise<Any> => ({
  ...TARGETS[ep.route], account: `acct-${ep.id}`, checkedAt: Date.now(), eligible: true,
})
const sig = () => new AbortController().signal
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

function officialOnlyPlan(): Any {
  const base = defaultEndpoints()
  return validateEndpoints({
    revision: 0,
    groups: [...base.groups, { id: 'ds-main', route: OFF, label: '官方', limit: 4 }],
    endpoints: [
      ...base.endpoints.map(e => (e.route === 'go' || e.route === 'ollama') ? { ...e, enabled: false } : { ...e, enabled: false }),
      { id: 'deepseek-api-1', label: 'DeepSeek 官方余额', route: OFF, group: 'ds-main', limit: 4,
        enabled: true, paidApproved: true, providerRef: 'deepseek' },
    ],
  })
}

function sqliteOfficialOn(dbFile: string): boolean | undefined {
  const db = new DatabaseSync(dbFile, { readOnly: true })
  try {
    const row = db.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body: string } | undefined
    if (!row) return undefined
    const body = JSON.parse(row.body) as Any
    return body.endpoints.some((e: Any) => e.route === OFF && (e.enabled === true || e.paidApproved === true))
  } finally { db.close() }
}

const savedLines = (file: string): Any => JSON.parse(readFileSync(file, 'utf8')) as Any

const savedWait: Record<string, number> = {}
afterEach(() => {
  for (const [k, v] of Object.entries(savedWait)) WAIT[k as keyof typeof WAIT] = v as never
  for (const k of Object.keys(savedWait)) delete savedWait[k]
})
function shortenWait(patch: Record<string, number>): void {
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in savedWait)) savedWait[k] = WAIT[k as keyof typeof WAIT] as number
    WAIT[k as keyof typeof WAIT] = v as never
  }
}

describe('I6 · 402 关官方时写盘断电，重启后仍然是关的', () => {
  it('真实 SQLite 写锁 + 真实 lines.json：402 落 officialOff 标记；断电重启（盘仍锁着）仍关；盘放开自动补写并清标记', async () => {
    shortenWait({ diskRetryMs: 30 })
    const dir = mkdtempSync(join(tmpdir(), 'sf-atk032i-i6-'))
    let lines2: Lines | undefined
    let store2: LocalEndpointStore | undefined
    try {
      const dbFile = join(dir, 'endpoints.sqlite')
      const linesFile = join(dir, 'lines.json')

      // ── Phase A: official on, a request is admitted, then a 402 arrives while another connection holds the write lock.
      const store = new LocalEndpointStore(dbFile, officialOnlyPlan())
      let lines: Lines | undefined
      const locker = new DatabaseSync(dbFile)
      try {
        expect(sqliteOfficialOn(dbFile), 'official row stored on').toBe(true)
        lines = new Lines({
          store, registry: DEFAULT_REGISTRY, target, check,
          file: linesFile, sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
        })
        expect(lines.isOfficialEnabled()).toBe(true)
        const seat = await lines.acquire('owner-402', sig())
        expect(seat.route).toBe(OFF)
        expect(seat.admit()).toBe(true)
        locker.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE') // endpoints.sqlite cannot be written now
        seat.finish({ state: 'refused', reason: 'billing' }) // 402
        expect(lines.isOfficialEnabled(), 'off in memory at once').toBe(false)
        expect(lines.officialOffKept(), 'the lines.json mark was taken').toBe(true)
        // The mark lines.json carries into the restart (officialOff, no offBy: that is the 402 form).
        const marked = savedLines(linesFile)
        expect(marked).toMatchObject({ version: 1, officialOff: true })
        expect(marked.offBy).toBeUndefined()
        expect(Object.keys(marked).sort()).toEqual(['lines', 'officialOff', 'version'])
        // endpoints.sqlite still says on (the write was refused), and nothing new is sent to the official line.
        expect(sqliteOfficialOn(dbFile), 'sqlite write refused by lock').toBe(true)
        const refused = await lines.acquire('next', sig()).then(s => { s.finish({ state: 'cancelled' }); return 'seat' }, (e: Error) => `refused: ${e.message}`)
        expect(refused).toMatch(/^refused: /)
        // Crash: the plugin is torn down while the disk is still refusing, and the store is closed without ever taking the off.
        lines.dispose()
        lines = undefined
        store.close()
      } finally {
        try { locker.exec('ROLLBACK') } catch { /* already */ }
        locker.close()
        try { lines?.dispose() } catch { /* ignore */ }
        try { store.close() } catch { /* ignore */ }
      }
      // Disk after the power cut: sqlite still on, lines.json keeps the officialOff mark.
      expect(sqliteOfficialOn(dbFile), 'after power cut sqlite still says on').toBe(true)
      expect(savedLines(linesFile)).toMatchObject({ version: 1, officialOff: true })

      // ── Phase B: restart while the store is STILL refusing writes: the mark alone keeps the official line off.
      const locker2 = new DatabaseSync(dbFile)
      locker2.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
      try {
        store2 = new LocalEndpointStore(dbFile, defaultEndpoints())
        lines2 = new Lines({
          store: store2, registry: DEFAULT_REGISTRY, target, check,
          file: linesFile, sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
        })
        expect(lines2.isOfficialEnabled(), 'still off after restart (mark read from lines.json)').toBe(false)
        const view = lines2.view('after-restart') as Any
        const ep = view.endpoints.find((e: Any) => e.route === OFF)
        // Off is in force in memory at once (the pending off is folded into the plan in force), so the row reads 已停用
        // with 官方余额不足, while endpoints.sqlite still says on until the lock goes.
        expect(ep).toMatchObject({ enabled: false, state: 'disabled', reason: '官方余额不足' })
        expect(view.meters?.[OFF]).toMatchObject({ eligible: false, reason: '官方余额不足' })
        expect(sqliteOfficialOn(dbFile), 'sqlite still on during the locked restart').toBe(true)
        const outcome = await lines2.acquire('after-restart', sig()).then(s => { s.finish({ state: 'cancelled' }); return 'seat' }, (e: Error) => `refused: ${e.message}`)
        expect(outcome, 'no official seat while off').toMatch(/^refused: /)
        expect(savedLines(linesFile).officialOff, 'mark stays while the store cannot take the off').toBe(true)
      } finally {
        try { locker2.exec('ROLLBACK') } catch { /* already */ }
        locker2.close()
      }
      // ── Phase C: the disk frees: the pending off reaches endpoints.sqlite on its own; the mark is cleared.
      const deadline = Date.now() + 6000
      while (Date.now() < deadline && sqliteOfficialOn(dbFile) !== false) await sleep(20)
      expect(sqliteOfficialOn(dbFile), 'sqlite now says off').toBe(false)
      const cleanDeadline = Date.now() + 2000
      while (Date.now() < cleanDeadline && savedLines(linesFile).officialOff !== undefined) await sleep(20)
      expect(lines2.isOfficialEnabled()).toBe(false)
      const cleaned = savedLines(linesFile)
      expect(cleaned.officialOff, 'mark cleared once on disk').toBeUndefined()
      expect(Object.keys(cleaned).sort()).toEqual(['lines', 'version'])
      const viewAfter = lines2.view('after-heal') as Any
      expect(viewAfter.endpoints.find((e: Any) => e.route === OFF)?.enabled).toBe(false)
    } finally {
      try { lines2?.dispose() } catch { /* ignore */ }
      try { store2?.close() } catch { /* ignore */ }
      await sleep(20)
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) } catch { /* temp dir */ }
    }
  }, 30_000)

  it('加测：断电后重启时盘已放开，lines.json 只有 officialOff 标记：立刻仍关，off 马上写进 sqlite，标记随后清掉', async () => {
    shortenWait({ diskRetryMs: 30 })
    const dir = mkdtempSync(join(tmpdir(), 'sf-atk032i-i6b-'))
    try {
      const dbFile = join(dir, 'endpoints.sqlite')
      const linesFile = join(dir, 'lines.json')
      const store0 = new LocalEndpointStore(dbFile, officialOnlyPlan())
      store0.close()
      writeFileSync(linesFile, JSON.stringify({ version: 1, lines: {}, officialOff: true }))
      expect(existsSync(linesFile)).toBe(true)
      const store = new LocalEndpointStore(dbFile, defaultEndpoints())
      const lines = new Lines({
        store, registry: DEFAULT_REGISTRY, target, check,
        file: linesFile, sharePolicyFile: join(dir, 'share-policy.json'), modesFile: join(dir, 'limit-modes.json'),
      })
      try {
        expect(lines.isOfficialEnabled()).toBe(false)
        const deadline = Date.now() + 2000
        while (Date.now() < deadline && sqliteOfficialOn(dbFile) !== false) await sleep(20)
        expect(sqliteOfficialOn(dbFile), 'off reaches the free store at once').toBe(false)
        expect(savedLines(linesFile).officialOff).toBeUndefined()
      } finally {
        lines.dispose()
        store.close()
      }
    } finally {
      await sleep(20)
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) } catch { /* temp dir */ }
    }
  }, 20_000)
})
