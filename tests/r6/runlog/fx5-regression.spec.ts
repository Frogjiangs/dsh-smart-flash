/** FX5 回归考题：0.3.1 攻击发现 N1–N5 / DS2 第 1 条 / DS3 文件数上限。
 * 攻击席原文在 tests/r6/atk-a、tests/r6/atk031；这里把修后的行为固化为常绿考题（atk-a 里两条「复现成功就是绿」的 N3 断言在修复后会反过来变红）。 */
import { basename } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lineEffort } from '../../../subscription/flash-model.ts'
import {
  LOG_FLUSH_MS, LOG_KEEP_DAYS, LOG_LINE_CHECK_MS, LOG_MAX_TOTAL_BYTES, LOG_MERGE_MS, createRunLog, localDay, logFileOf,
  safeEffort, safeId, safeReason, safeText, safeVersion, safeWho, type RunLogFs,
} from '../../../subscription/run-log.ts'

const DIR = 'C:/fake/state/smart-flash-subscriptions/logs'
const CONVERSATION = '请帮我看看这份合同有没有问题，明天就要签了'
const RANDOM48 = 'K7mQ2xR9pL4tW8vZ3nB6cF1hJ5sD0gA2eU4iO9kM1qPx3Tz9'

function memFs(seed: Record<string, number> = {}, opts: { sizeFails?: Set<string> } = {}) {
  const files = new Map<string, { size: number; text: string }>()
  for (const [name, size] of Object.entries(seed)) files.set(name, { size, text: '' })
  const fail = { unlink: new Set<string>() }
  const fs: RunLogFs = {
    mkdir: async () => {},
    readdir: async () => [...files.keys()],
    size: async file => {
      if (opts.sizeFails?.has(basename(file))) throw Object.assign(Error('EPERM'), { code: 'EPERM' })
      return files.get(basename(file))!.size
    },
    unlink: async file => {
      if (fail.unlink.has(basename(file))) throw Object.assign(Error('EBUSY'), { code: 'EBUSY' })
      files.delete(basename(file))
    },
    append: async (file, data) => {
      const name = basename(file)
      const e = files.get(name) ?? { size: 0, text: '' }
      e.size += Buffer.byteLength(data)
      e.text += data
      files.set(name, e)
    },
  }
  const rows = (): Record<string, unknown>[] => [...files.values()]
    .flatMap(f => f.text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>))
  const total = () => [...files.values()].reduce((n, f) => n + f.size, 0)
  return { fs, files, fail, rows, total }
}
const at = (y: number, m: number, d: number, h = 10) => new Date(y, m - 1, d, h).getTime()
const lease = (label = 'Go 2', effort: unknown = 'high') =>
  ({ route: 'go', endpointId: 'go-2', billing: 'subscription', receipt: () => ({ label, effort }) })

afterEach(() => { vi.useRealTimers() })

describe('FX5 · N1 成功结束时 onFailure 带空 code 不写失败行', () => {
  it('code 为 undefined / 空串 / 空白时不写 fail 行；真 code 照常写', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, version: '0.3.1', fs: m.fs })
    log.failure('s', undefined, false)
    log.failure('s', '', false)
    log.failure('s', '   ', false)
    log.failure('s', 'HTTP_429', false)
    log.failure('s', 'HTTP_503', false, 'RATE_LIMITED')
    await log.dispose()
    const fails = m.rows().filter(r => r.k === 'fail')
    expect(fails.map(r => [r.code, r.raw])).toEqual([['HTTP_429', undefined], ['HTTP_503', 'RATE_LIMITED']])
  })
})

describe('FX5 · N3 64MB 总量上限', () => {
  it('两个实例同写一个目录：每次落盘前重扫实际大小，合计不超过 64MB', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const today = logFileOf('2026-12-19')
    const m = memFs({ [today]: 60 * 1024 * 1024 })
    const a = createRunLog({ dir: DIR, fs: m.fs })
    const b = createRunLog({ dir: DIR, fs: m.fs })
    a.command('x'); b.command('x')
    await a.flush(); await b.flush()
    for (let round = 0; round < 25; round++) {
      for (let i = 0; i < 1000; i++) { a.command('pick', 'go', 's', 'user'); b.command('pick', 'ollama', 's', 'user') }
      await a.flush(); await b.flush()
    }
    await a.dispose(); await b.dispose()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    expect(m.total()).toBeGreaterThan(60 * 1024 * 1024) // it did keep writing into the room left
  }, 30_000)

  it('INV-07b：旧文件瞬时读不到大小（EPERM）绝不 unlink 误删；恢复可读且超 64MB 时仍按上限清理', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const old = logFileOf('2026-12-18')
    const sizeFails = new Set([old])
    const m = memFs({ [old]: LOG_MAX_TOTAL_BYTES - 1024 }, { sizeFails })
    const unlinkSpy = vi.spyOn(m.fs, 'unlink')
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (let i = 0; i < 50; i++) log.command('pick', 'go', 's', 'user')
    await log.flush()
    expect(unlinkSpy).not.toHaveBeenCalled()
    expect(m.files.has(old)).toBe(true) // transient stat EPERM must never unlink history
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(false)
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    sizeFails.delete(old)
    for (let i = 0; i < 50; i++) log.command('pick', 'go', 's', 'user')
    await log.flush()
    await log.dispose()
    expect(unlinkSpy).toHaveBeenCalledTimes(1)
    expect(m.files.has(old)).toBe(false) // readable oversized history is still evicted by 64MB cap
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(true)
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
  })

  it('读不到大小的文件删不掉（EBUSY）：本轮不写，不越上限，也不误删其他文件', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const old = logFileOf('2026-12-18')
    const good = logFileOf('2026-12-17')
    const m = memFs({ [old]: 30 * 1024 * 1024, [good]: 1000 }, { sizeFails: new Set([old]) })
    m.fail.unlink.add(old)
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (let i = 0; i < 50; i++) log.command('pick', 'go', 's', 'user')
    await log.flush()
    expect(m.files.has(old)).toBe(true)
    expect(m.files.has(good)).toBe(true)
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(false)
    expect(m.total()).toBe(30 * 1024 * 1024 + 1000)
    await log.dispose()
    expect(m.total()).toBe(30 * 1024 * 1024 + 1000)
  })
})

describe('FX5 · DS2 第 1 条 + N4 字段只许规定值、脱敏补齐', () => {
  it('version：只接受 x.y.z(-tag)，否则 ?', async () => {
    expect(safeVersion('0.3.1')).toBe('0.3.1')
    expect(safeVersion('1.2.3-rc.1')).toBe('1.2.3-rc.1')
    expect(safeVersion('0.3')).toBe('?')
    expect(safeVersion('v0.3.1')).toBe('?')
    expect(safeVersion(CONVERSATION)).toBe('?')
    expect(safeVersion(undefined)).toBeUndefined()
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, version: CONVERSATION, fs: m.fs })
    await log.dispose()
    expect(m.rows()[0]).toMatchObject({ k: 'start', v: '?' })
  })

  it('eff：只接受已知档位（off/minimal/low/medium/high/xhigh/max），否则 ?', async () => {
    expect(safeEffort('max')).toBe('max')
    expect(safeEffort('xhigh')).toBe('xhigh')
    expect(safeEffort('off')).toBe('off')
    expect(safeEffort('高')).toBe('?')
    expect(safeEffort(CONVERSATION)).toBe('?')
    expect(safeEffort(undefined)).toBeUndefined()
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (const effort of ['high', '高', CONVERSATION]) {
      const t = log.request({ session: 's' })
      t.leased(lease('Go 2', effort))
      t.admitted(true)
      t.finished({ state: 'ok' })
    }
    await log.dispose()
    expect(m.rows().filter(r => r.k === 'req').map(r => r.eff)).toEqual(['high', '?', '?'])
  })

  it('FX6 · eff：记的是真正发出去的档位，不从面板那句话里猜；没有档位可说的记 ?', async () => {
    const all = ['low', 'high', 'max']
    const asks: readonly (readonly [string | undefined, readonly string[], boolean, string])[] = [
      ['high', all, true, 'high'], [undefined, all, true, 'max'], ['xhigh', all, true, 'max'], ['max', ['low', 'high'], true, 'high'], ['off', ['off', 'low'], true, 'off'],
      ['high', [], true, '?'], ['high', all, false, '?'],
    ]
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (const [asked, offered, flatRate] of asks) {
      const { effort, note } = lineEffort(asked, offered, flatRate, true)
      expect(note).toMatch(/^思考：/)
      const t = log.request({ session: 's' })
      t.leased({ ...lease('Go 2', note), level: () => effort })
      t.admitted(true)
      t.finished({ state: 'ok' })
    }
    await log.dispose()
    expect(m.rows().filter(r => r.k === 'req').map(r => r.eff)).toEqual(asks.map(a => a[3]))
  })

  it('who：只接受 user/t3/bg，否则 ?', async () => {
    expect(safeWho('user')).toBe('user')
    expect(safeWho('t3')).toBe('t3')
    expect(safeWho('bg')).toBe('bg')
    expect(safeWho('https://example.com/a?token=xyz')).toBe('?')
    expect(safeWho(CONVERSATION)).toBe('?')
    expect(safeWho(undefined)).toBeUndefined()
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (const who of ['user', CONVERSATION, RANDOM48]) {
      const t = log.request({ session: 's', who: who as unknown as 'user' })
      t.leased(lease())
      t.admitted(true)
      t.finished({ state: 'ok' })
    }
    await log.dispose()
    expect(m.rows().filter(r => r.k === 'req').map(r => r.who)).toEqual(['user', '?', '?'])
  })

  it('command.value：只接受数字/开关/已知词，其余写 [文本]', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    log.command('pick', 'auto', 's', 'user')
    log.command('pick', 'ollama', 's', 'user')
    log.command('pick', 'deepseek-api', 's', 'user')
    log.command('setSharePolicy', 'ratio', 's', 'user')
    log.command('setLimitMode', 'fixed', 's', 'user')
    log.command('setCompactionPreset', 'compact', 's', 'user')
    log.command('setTotalLimit', 4, 's', 'user')
    log.command('setMonthlyResetDay', null, 's', 'user')
    log.command('setKeepAwake', true, 's', 'user')
    log.command('setKeepWarm', false, 's', 'user')
    for (const bad of [CONVERSATION, 'https://example.com/a?token=xyz', 'C:\\Users\\someone\\secret\\file.txt',
      '/home/someone/.ssh/id_rsa', RANDOM48]) log.command('pick', bad, 's', 'user')
    await log.dispose()
    expect(m.rows().filter(r => r.k === 'cmd').map(r => r.v)).toEqual([
      'auto', 'ollama', 'deepseek-api', 'ratio', 'fixed', 'compact', 4, 'none', 1, 0,
      '[文本]', '[文本]', '[文本]', '[文本]', '[文本]',
    ])
  })

  it('probe label 按账号名脱敏保留/截断，reason 只接受已知代码，否则 [文本]', async () => {
    expect(safeReason('被限流')).toBe('被限流')
    expect(safeReason('额度用完')).toBe('额度用完')
    expect(safeReason('官方余额不足')).toBe('官方余额不足')
    expect(safeReason('要去 DSH 修 key')).toBe('[文本]')
    expect(safeReason(CONVERSATION)).toBe('[文本]')
    expect(safeReason(undefined)).toBeUndefined()
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({
      dir: DIR, fs: m.fs,
      probe: () => [
        { id: 'go-1', route: 'go', label: 'Go 2', checkState: 'cooldown', reason: '被限流' },
        { id: 'ollama-1', route: 'ollama', label: CONVERSATION, checkState: 'fail', reason: CONVERSATION },
        { id: 'go-3', route: 'go', label: '名'.repeat(60), checkState: 'fail', reason: '要去 DSH 修 key' },
      ],
    })
    const t = log.request({ session: 's', who: 'user' })
    t.leased(lease())
    t.admitted(true)
    t.finished({ state: 'ok' })
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS + LOG_LINE_CHECK_MS + 10)
    await log.dispose()
    const text = [...m.files.values()].map(f => f.text).join('')
    expect(text).not.toContain(CONVERSATION)
    expect(text).not.toContain('请帮我看看这份合同')
    expect(m.rows().filter(r => r.k === 'line')).toEqual([
      expect.objectContaining({ ep: 'go-1', acct: 'Go 2', to: 'rest', why: '被限流' }),
      expect.objectContaining({ ep: 'ollama-1', acct: '[redacted]', to: 'pause', why: '[文本]' }),
      expect.objectContaining({ ep: 'go-3', acct: `${'名'.repeat(40)}…`, to: 'pause', why: '[文本]' }),
    ])
  })

  it('账号名：保留正常名字并截到 40 字；路径/IP/域名/对话样文换成占位', () => {
    expect(safeText('Go 2')).toBe('Go 2')
    expect(safeText('Go 账号 2')).toBe('Go 账号 2')
    expect(safeText('OpenCode Go 3')).toBe('OpenCode Go 3')
    expect(safeText('DeepSeek 官方')).toBe('DeepSeek 官方')
    expect(safeText('Ollama Cloud')).toBe('Ollama Cloud')
    expect(safeText('名'.repeat(60))).toBe(`${'名'.repeat(40)}…`)
    const bad = [
      CONVERSATION, '~/creds.txt', '~\\creds.txt', 'Users\\owner\\x', 'folder/sub/file', 'D:creds',
      '10.0.0.5', '10.0.0.5:11434', '2001:db8::1', 'fe80::1', '::1', 'my.host.lan', 'api.example.co',
      'ollama.com', 'https://example.com/a?token=xyz', 'C:\\Users\\someone\\secret\\file.txt', '/home/someone/.ssh/id_rsa', RANDOM48,
    ]
    for (const s of bad) expect(safeText(s), JSON.stringify(s)).toBe('[redacted]')
    // ids and codes are held to the same redaction: IPv4 / IPv6 / domains / slashes never pass
    for (const s of ['10.0.0.5', 'my.host.lan', 'api.example.co', '2001:db8::1']) expect(safeId(s), s).not.toBe(s)
    expect(safeId('go-2')).toBe('go-2')
    expect(safeId('ollama-cloud-2')).toBe('ollama-cloud-2')
  })
})

describe('FX5 · DS3 文件数上限：时钟回拨超过 14 天仍最多 14 个 run-*.jsonl', () => {
  it('大幅回拨 20 天：留最新的 13 个旧文件 + 今天，共 14 个', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const seed: Record<string, number> = {}
    for (let d = 6; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = 100
    const m = memFs(seed)
    const log = createRunLog({ dir: DIR, fs: m.fs })
    vi.setSystemTime(at(2026, 11, 29, 9))
    log.command('setKeepAwake', true, 's', 'user')
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    await log.dispose()
    const names = [...m.files.keys()].sort()
    expect(names).toHaveLength(LOG_KEEP_DAYS)
    expect(names[0]).toBe(logFileOf('2026-11-29'))
    expect(m.files.has(logFileOf('2026-12-06'))).toBe(false) // the oldest went
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(true) // the newest stayed
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
  })
})
