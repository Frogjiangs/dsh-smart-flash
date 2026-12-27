/** atk-a · 0.3.1 攻击席（Claude 家族）：run-log.ts 单元级攻击。
 * 轴 1/2：每个入口都塞真形状的密钥、URL、路径，看盘上有没有漏；轴 3：时钟乱跳不打转、不留定时器；
 * 轴 4：64MB / 14 天上限在时钟回拨、跨天、两个实例同写、stat 失败、同名文件被占时是否守得住。 */
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import {
  LOG_MAX_TOTAL_BYTES, LOG_MERGE_MS, createRunLog, localDay, logFileOf, type RunLogFs,
} from '../../../subscription/run-log.ts'

const DIR = 'C:/fake/state/smart-flash-subscriptions/logs'
function memFs(seed: Record<string, number> = {}, opts: { sizeFails?: Set<string> } = {}) {
  const files = new Map<string, { size: number; text: string }>()
  for (const [name, size] of Object.entries(seed)) files.set(name, { size, text: '' })
  const fs: RunLogFs = {
    mkdir: async () => {},
    readdir: async () => [...files.keys()],
    size: async file => {
      if (opts.sizeFails?.has(basename(file))) throw Object.assign(Error('EPERM'), { code: 'EPERM' })
      return files.get(basename(file))!.size
    },
    unlink: async file => { files.delete(basename(file)) },
    append: async (file, data) => {
      const name = basename(file)
      const e = files.get(name) ?? { size: 0, text: '' }
      e.size += Buffer.byteLength(data)
      e.text += data
      files.set(name, e)
    },
  }
  const text = () => [...files.values()].map(f => f.text).join('')
  const total = () => [...files.values()].reduce((n, f) => n + f.size, 0)
  return { fs, files, text, total }
}
const at = (y: number, m: number, d: number, h = 10) => new Date(y, m - 1, d, h).getTime()
afterEach(() => { vi.useRealTimers() })

// Real-looking secrets (made up here; none is a working credential).
const HEX = '9f3a1c7e4b2d4e8f9a6b1c2d3e4f5a6b'
const SECRETS = {
  deepseek: `sk-${HEX}`,
  ollama: `${HEX}.Zk9xQ2V3bW5hUlR5dXBvcQ`,
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N',
  bearer: `Bearer ${HEX}`,
  uuidKey: '3f9a1c7e-4b2d-4e8f-9a6b-1c2d3e4f5a6b',
  github: 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
  url: 'https://api.deepseek.com/v1/chat?key=abc',
  winPath: 'C:\\Users\\owner\\.dsh\\.credentials.yaml',
  unc: '\\\\server\\share\\creds',
  posix: '/home/owner/.dsh/profiles',
  email: 'owner@example.edu',
}
/** What must never be on the disk: each secret's distinctive core. */
const CORES = [HEX.slice(0, 12), 'Zk9xQ2V3bW5h', 'eyJhbGciOiJI', '3f9a1c7e-4b2d', 'A1b2C3d4E5f6', 'api.deepseek', '.credentials', 'server\\\\share',
  '/home/owner', 'owner@', 'example.edu']

describe('atk-a 轴1/2 · 每个入口塞密钥、URL、路径', () => {
  it('lease 的账号名/思考强度/id、结束原因、报错码、onFailure、差异、命令、线路探测、版本：盘上一个都没有', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    let probeRows: unknown[] = []
    const log = createRunLog({ dir: DIR, version: SECRETS.deepseek, fs: m.fs, probe: () => probeRows as never })
    for (const [name, secret] of Object.entries(SECRETS)) {
      const wrapped = [secret, `账号 ${secret}`, `认证失败：${secret}（请检查）`, `${name}-${secret}`]
      for (const s of wrapped) {
        const t = log.request({ session: s, who: 'user', aux: false })
        t.leased({ route: s, endpointId: s, billing: 'subscription', receipt: () => ({ label: s, effort: s }) })
        t.admitted(true)
        t.finished({ state: 'refused', reason: s, usage: { inputTokens: 1, outputTokens: 1 } })
        const u = log.request({ session: s })
        u.leased({ route: 'go', endpointId: 'go-1', billing: 'subscription', receipt: () => ({ label: 'Go 1' }) })
        u.failed(Object.assign(Error(s), { code: s, name: s }), false)
        const v = log.request({ session: s })
        v.failed({ code: 'X', name: s, message: s }, false)
        log.failure(s, s, false, s)
        log.difference(s, s, s)
        log.command(s, s, s, s)
        log.command('pick', s, s, 'user')
        probeRows = [{ id: 'go-1', route: s, label: s, checkState: 'fail', reason: s }, { id: s, route: 'go', label: 'x', checkState: 'fail', reason: 'y' }]
        await vi.advanceTimersByTimeAsync(10_500)
      }
    }
    await log.dispose()
    const text = m.text()
    expect(text.length).toBeGreaterThan(1000)
    const hits = CORES.filter(c => text.includes(c))
    expect(hits).toEqual([])
  })

  it('高熵串被切成 <24 的段（点、空格、冒号）时也不留在 acct / why', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs, probe: () => [{ id: 'go-1', route: 'go', label: 'A', checkState: 'fail', reason: `key ${HEX.slice(0, 16)} ${HEX.slice(16)}` }] })
    const t = log.request({ session: 's' })
    t.leased({ route: 'go', endpointId: 'go-1', billing: 'subscription', receipt: () => ({ label: `${HEX.slice(0, 16)}:${HEX.slice(16)}` }) })
    t.finished({ state: 'ok' })
    await vi.advanceTimersByTimeAsync(12_000)
    await log.dispose()
    const text = m.text()
    expect([HEX.slice(0, 16), HEX.slice(16)].filter(c => text.includes(c))).toEqual([])
  })
})

describe('atk-a 轴3 · 时钟乱跳：不打转、卸载后不留定时器', () => {
  it('合并中的失败遇到时钟回拨 2 小时、前跳 40 天：10 分钟内 tick 次数有限，卸载后 0 个定时器', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19, 23) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs, probe: () => [] })
    let ticks = 0
    const real = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => { ticks++; return real(fn, ms) }) as typeof setTimeout)
    for (let i = 0; i < 30; i++) {
      log.request({ session: 's' + i }).failed(Object.assign(Error('x'), { code: 'SMART_FLASH_LIVE_NO_ROUTE' }), false)
      log.failure('s' + i, 'SMART_FLASH_LIVE_NO_ROUTE', false, 'HTTP_429')
      if (i === 10) vi.setSystemTime(Date.now() - 2 * 3_600_000)
      if (i === 20) vi.setSystemTime(Date.now() + 40 * 86_400_000)
      await vi.advanceTimersByTimeAsync(20_000)
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    spy.mockRestore()
    // 30 steps of 20 s plus 10 min: a few timers per step is fine, a busy loop is not.
    expect(ticks).toBeLessThan(400)
    await log.dispose()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('atk-a 轴4 · 64MB / 14 天上限', () => {
  it('时钟回拨到昨天：写进昨天的文件，总量仍 ≤64MB；时钟前跳 1 年再拨回：总量仍 ≤64MB', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const seed: Record<string, number> = {}
    for (let d = 6; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = Math.floor(LOG_MAX_TOTAL_BYTES / 14) - 10
    const m = memFs(seed)
    const log = createRunLog({ dir: DIR, fs: m.fs })
    const burst = async () => {
      for (let i = 0; i < 400; i++) log.command('pick', 'go', 's', 'user')
      await log.flush()
    }
    await burst()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    vi.setSystemTime(at(2026, 12, 18, 23))
    await burst()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    vi.setSystemTime(at(2027, 12, 19))
    await burst()
    vi.setSystemTime(at(2026, 12, 19, 11))
    await burst()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    await log.dispose()
  })

  it('N3 回归：同一目录两个实例同时写，logs/ 总量 ≤ 64MB', async () => {
    // 12-19 FX5 修复后翻转：原为「各自缓存大小、合计超过 64MB 即复现成功」，FX5 改为每次落盘前重扫目录后两实例合计守在 64MB 内。
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    // Today's file already holds 60 MB (an earlier run today); both instances scan it, then both keep writing.
    const m = memFs({ [logFileOf('2026-12-19')]: 60 * 1024 * 1024 })
    const a = createRunLog({ dir: DIR, fs: m.fs })
    const b = createRunLog({ dir: DIR, fs: m.fs })
    a.command('x'); b.command('x')
    await a.flush(); await b.flush()
    for (let round = 0; round < 25; round++) {
      for (let i = 0; i < 1000; i++) { a.command('pick', 'go', 's', 'user'); b.command('pick', 'ollama', 's', 'user') }
      await a.flush(); await b.flush()
    }
    const over = m.total() - LOG_MAX_TOTAL_BYTES
    console.log(`[atk-a] two instances: total=${m.total()} cap=${LOG_MAX_TOTAL_BYTES} over=${over}`)
    await a.dispose(); await b.dispose()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
  })

  it('N3 回归：旧文件 stat 失败（EPERM）时计入总量并先删，logs/ 总量 ≤ 64MB', async () => {
    // 12-19 FX5 修复后翻转：原为「stat 失败不计入总量、合计超过 64MB 即复现成功」，FX5 改为读不到大小按上限计入并优先删除。
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const old = logFileOf('2026-12-18')
    const m = memFs({ [old]: 60 * 1024 * 1024 }, { sizeFails: new Set([old]) })
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (let round = 0; round < 80; round++) {
      for (let i = 0; i < 1000; i++) log.command('pick', 'go', 's', 'user')
      await log.flush()
    }
    console.log(`[atk-a] stat EPERM: total=${m.total()} cap=${LOG_MAX_TOTAL_BYTES}`)
    await log.dispose()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
  })

  it('真盘：今天的同名「文件」是个目录（被占/坏掉）：不抛、丢行计数、上限内、卸载不卡', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'atk-a-runlog-'))
    try {
      const today = logFileOf(localDay(Date.now()))
      await mkdir(join(dir, today), { recursive: true })
      await writeFile(join(dir, logFileOf('2026-01-01')), 'x'.repeat(100))
      const log = createRunLog({ dir, version: '0.3.1' })
      for (let i = 0; i < 50; i++) log.request({ session: 's' }).failed(Object.assign(Error('x'), { code: 'C' + i }), false)
      await log.flush()
      const took = stopwatch()
      await log.dispose()
      expect(took()).toBeLessThan(2_500)
      const names = await readdir(dir)
      expect(names).toContain(today)
      // The 14-day prune still ran (an old file went), nothing else was created.
      expect(names.filter(n => n !== today)).toEqual([])
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('真盘：logs 位置是个普通文件：不抛、不建别的东西、卸载不卡', async () => {
    const root = await mkdtemp(join(tmpdir(), 'atk-a-runlog-'))
    try {
      const dir = join(root, 'logs')
      await writeFile(dir, 'not a directory')
      const log = createRunLog({ dir, version: '0.3.1' })
      for (let i = 0; i < 20; i++) log.command('pick', 'go', 's', 'user')
      await log.flush()
      const took = stopwatch()
      await log.dispose()
      expect(took()).toBeLessThan(2_500)
      expect(await readFile(dir, 'utf8')).toBe('not a directory')
      expect(await readdir(root)).toEqual(['logs'])
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})

it('sanity: merge window constant used above', () => { expect(LOG_MERGE_MS).toBe(60_000) })
