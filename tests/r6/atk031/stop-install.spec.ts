/** ATK-DS3 · 撤销停止＋装机回退轴 (0.3.1): run-log.ts and the state directory it adds must never keep the plugin from
 * stopping (a request or unload held up, a timer or file handle left behind, a throw on a refusing disk) nor from rolling
 * back to 0.3.0 (whose modules must read a state directory that now holds `logs/` and `run-*.jsonl` untouched).
 *
 * 1. Pending log lines at unload: dispose returns inside 1 s, 0 residual timers, 0 open file handles, lines flushed.
 * 2. `logs/` unwritable (EACCES / ENOSPC / real disk refusal): requests finish normally, nothing throws, no > 50 ms
 *    slowdown, unload still leaves 0 timers.
 * 3. Clock rolled back a day, across midnight, today's file occupied: total <= 64 MB, files <= LOG_KEEP_DAYS, no throw.
 * 4. 0.3.0 (base/dsh-smart-flash) reads the state directory with `logs/` beside its own files: nothing enumerates the
 *    directory; the real 0.3.0 plugin loads, serves a request and leaves the logs byte-identical. */
import { createHook } from 'node:async_hooks'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getCallSites } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { defaultEndpoints, validateEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { Lines } from '../../../subscription/lines.ts'
import { switchPlan } from '../endpoint-ui/switch-plan.ts'
import {
  LOG_CLOSE_WAIT_MS, LOG_DIR, LOG_FLUSH_MS, LOG_KEEP_DAYS, LOG_MAX_TOTAL_BYTES, LOG_MERGE_MS,
  createRunLog, localDay, logFileOf, type RunLogFs,
} from '../../../subscription/run-log.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'

const ANSWER = 'ATK-DS3-ANSWER-MARKER'

async function send(ctx: Context, id: string, prompt = 'ATK-DS3 fixture request') {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config,
    sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

async function timedSend(ctx: Context, id: string) {
  const t0 = performance.now()
  const last = await send(ctx, id)
  return { ms: performance.now() - t0, last }
}

const stateDir = (home: string) => join(home, 'state', 'smart-flash-subscriptions')
const logDirOf = (home: string) => join(stateDir(home), LOG_DIR)
/** Let the immediate callbacks and the threadpool close requests settle. */
const settle = async () => {
  await new Promise(r => setImmediate(r))
  await new Promise(r => setTimeout(r, 30))
}

const at = (y: number, m: number, d: number, h = 10, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime()
const lease = (ep = 'go-2', label: string = 'Go 2') =>
  ({ route: ep.replace(/-\d+$/, ''), endpointId: ep, billing: 'subscription', receipt: () => ({ label }) })

/** Timers armed from files under `scope` (the real setTimeout in run-log.ts / any plugin file); live = created and
 * not cleared/destroyed yet. Same async_hooks + call-site check as tests/r6/runlog/run-log-host.spec.ts. */
function trackTimers(scope: string) {
  const live = new Map<number, { timer: { _destroyed?: boolean } }>()
  const hook = createHook({
    init(id, type, _trigger, resource) {
      if (type !== 'Timeout') return
      if (getCallSites(32).some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes(scope))) {
        live.set(id, { timer: resource as { _destroyed?: boolean } })
      }
    },
    destroy(id) { live.delete(id) },
  }).enable()
  return {
    live: () => live.size,
    active: () => [...live.values()].filter(t => !t.timer._destroyed).length,
    stop: () => hook.disable(),
  }
}

/** File handles opened by fs/promises in this process: every `appendFile` opens a FILEHANDLE async resource and closes
 * it through a FILEHANDLECLOSEREQ; a leaked handle is opened > close requests (no fd access, so nothing is closed by
 * accident and async_hooks never touches a stale FileHandle). */
function trackFileHandles() {
  let opened = 0
  let closeReq = 0
  const hook = createHook({
    init(_id, type) {
      if (type === 'FILEHANDLE') opened++
      else if (type === 'FILEHANDLECLOSEREQ') closeReq++
    },
  }).enable()
  return {
    open: () => opened,
    closed: () => closeReq,
    balance: () => opened - closeReq,
    stop: () => hook.disable(),
  }
}

/** In-memory log directory (same shape as tests/r6/runlog/run-log.spec.ts): sizes can be seeded without writing MBs. */
function memFs(seed: Record<string, number> = {}) {
  const files = new Map<string, { size: number; text: string }>()
  for (const [name, size] of Object.entries(seed)) files.set(name, { size, text: '' })
  const fail = { append: false as boolean | 'hang' | 'sync', mkdir: false, unlink: new Set<string>() }
  const fs: RunLogFs = {
    mkdir: async () => { if (fail.mkdir) throw Object.assign(Error('EACCES'), { code: 'EACCES' }) },
    readdir: async () => [...files.keys()],
    size: async file => files.get(basename(file))!.size,
    unlink: async file => {
      if (fail.unlink.has(basename(file))) throw Object.assign(Error('EBUSY'), { code: 'EBUSY' })
      files.delete(basename(file))
    },
    append: (file, data) => {
      if (fail.append === 'sync') throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' })
      if (fail.append === 'hang') return new Promise<void>(() => {})
      if (fail.append) return Promise.reject(Object.assign(Error('ENOSPC'), { code: 'ENOSPC' }))
      const name = basename(file)
      const e = files.get(name) ?? { size: 0, text: '' }
      e.size += Buffer.byteLength(data)
      e.text += data
      files.set(name, e)
      return Promise.resolve()
    },
  }
  const rows = (name?: string): Record<string, unknown>[] => [...files.entries()]
    .filter(([n]) => name === undefined || n === name)
    .flatMap(([, f]) => f.text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>))
  const total = () => [...files.values()].reduce((n, f) => n + f.size, 0)
  return { fs, files, fail, rows, total }
}

const DAY_FILE = /^run-\d{4}-\d{2}-\d{2}\.jsonl$/
const logNames = (files: Iterable<string>) => [...files].filter(n => DAY_FILE.test(n)).sort()

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('1. 日志缓冲里还有待写内容时卸载/停用插件', () => {
  it('宿主：卸载 1 秒内返回，缓冲写入磁盘，残留定时器 0，打开的文件句柄 0', async () => {
    const timers = trackTimers('/subscription/')
    const handles = trackFileHandles()
    const host = await hostFixture(async ({ body }) => textReply(body.model, ANSWER))
    try {
      await settle()
      const baseBalance = handles.balance()
      const fork = await host.ctx.plugin(Flash)
      const sid = 'atk031-unload-host-0001'
      await host.create(sid)
      expect(await send(host.ctx, sid)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      const service = host.ctx.get('smartFlashSubscriptions')!
      service.pick(sid, 'ollama')
      await new Promise(r => setImmediate(r))
      // The pick command pushed last is still in the 2 s buffer: a flush timer is armed, and it is not on disk yet.
      expect(timers.active()).toBeGreaterThan(0)
      if (existsSync(logDirOf(host.home))) {
        const onDisk = readdirSync(logDirOf(host.home)).map(n => readFileSync(join(logDirOf(host.home), n), 'utf8')).join('')
        expect(onDisk).not.toContain('"name":"pick"')
      }

      const openBefore = handles.open()
      const balanceBefore = handles.balance()
      const took = stopwatch()
      await fork.dispose()
      const elapsed = took()
      await settle()

      expect(elapsed).toBeLessThan(1000)
      expect(timers.active()).toBe(0)
      expect(handles.balance()).toBe(balanceBefore)
      expect(balanceBefore).toBe(baseBalance)
      expect(handles.open()).toBeGreaterThan(openBefore) // the flush really wrote through a file handle
      expect(handles.balance()).toBe(0)                  // …and closed it

      const dir = logDirOf(host.home)
      const names = readdirSync(dir)
      expect(names).toEqual([logFileOf(localDay(Date.now()))])
      const rows = readFileSync(join(dir, names[0]!), 'utf8').trim().split('\n')
        .map(l => JSON.parse(l) as Record<string, unknown>)
      expect(rows[0]).toMatchObject({ k: 'start' })
      expect(rows.at(-1)).toMatchObject({ k: 'stop' })
      expect(rows.filter(r => r.k === 'cmd')).toEqual([expect.objectContaining({ name: 'pick', v: 'ollama' })])
      expect(rows.filter(r => r.k === 'req')).toHaveLength(1)
    } finally {
      timers.stop()
      handles.stop()
      await host.close()
    }
  })

  it('模块直连真实磁盘：有待写行时 dispose 1 秒内返回、残留定时器 0、打开的文件句柄 0，行都在磁盘上', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-atk031-pending-'))
    const timers = trackTimers('/subscription/run-log.ts')
    const handles = trackFileHandles()
    try {
      const logDir = join(dir, LOG_DIR)
      const log = createRunLog({ dir: logDir, version: '0.3.1' })
      const trace = log.request({ session: 'atk031-pending-session', who: 'user' })
      trace.leased(lease())
      trace.admitted(true)
      trace.finished({ state: 'ok', usage: { inputTokens: 1, outputTokens: 2 }, metrics: { ttftMs: 3, totalMs: 4 } })
      log.failure('atk031-pending-session', 'HTTP_429', false)
      log.command('pick', 'ollama', 'atk031-pending-session', 'user')
      await new Promise(r => setImmediate(r))
      // Buffered, not on disk yet; the flush timer is armed and no file handle has been opened.
      expect(existsSync(logDir)).toBe(false)
      expect(timers.active()).toBeGreaterThan(0)
      expect(handles.open()).toBe(0)

      const took = stopwatch()
      await log.dispose()
      const elapsed = took()
      await settle()

      expect(elapsed).toBeLessThan(1000)
      expect(timers.active()).toBe(0)
      expect(handles.open()).toBeGreaterThan(0)
      expect(handles.balance()).toBe(0)
      const names = await readdir(logDir)
      expect(names).toEqual([logFileOf(localDay(Date.now()))])
      const rows = (await readFile(join(logDir, names[0]!), 'utf8')).trim().split('\n')
        .map(l => JSON.parse(l) as { k: string })
        .map(r => r.k)
      expect(rows[0]).toBe('start')
      expect(rows.at(-1)).toBe('stop')
      expect(rows).toEqual(expect.arrayContaining(['req', 'fail', 'cmd']))
    } finally {
      timers.stop()
      handles.stop()
      await settle()
      await rm(dir, { recursive: true, force: true })
    }
  })

  // 主控 12-19 接受 2s 上限：写盘卡死时卸载最长约 2 秒（LOG_CLOSE_WAIT_MS=2000）仍算停得下来。
  it('写入卡死时 unload 也应在 2.5 秒内返回（主控 12-19 接受 2s 上限）', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    m.fail.append = 'hang'
    const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
    log.command('pick', 'go', 's', 'user')
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS) // the batch write is now in flight and never resolves
    let doneAt: number | undefined
    const startedAt = Date.now()
    void log.dispose().then(() => { doneAt = Date.now() })
    await vi.advanceTimersByTimeAsync(2500)
    const doneAtTwoAndHalfSeconds = doneAt
    await vi.advanceTimersByTimeAsync(LOG_CLOSE_WAIT_MS + 10)
    expect(doneAt, 'dispose never resolved even after LOG_CLOSE_WAIT_MS').toBeDefined()
    expect(vi.getTimerCount()).toBe(0)
    expect(doneAtTwoAndHalfSeconds, `dispose resolved only at ${doneAt! - startedAt} ms on a stalled disk (LOG_CLOSE_WAIT_MS=${LOG_CLOSE_WAIT_MS})`)
      .toBeDefined()
  })
})

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('2. logs/ 不可写（EACCES／ENOSPC）：请求照常完成、不抛错、不变慢超过 50ms、卸载无残留定时器', () => {
  it('模块：mkdir/append 抛 EACCES 或 ENOSPC（同步与异步）：不抛错、请求调用 < 50ms、卸载后 0 定时器 0 句柄', async () => {
    const timers = trackTimers('/subscription/run-log.ts')
    const handles = trackFileHandles()
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      for (const code of ['EACCES', 'ENOSPC'] as const) {
        for (const sync of [false, true]) {
          const boom = () => Object.assign(Error(code), { code })
          const fs: RunLogFs = {
            mkdir: async () => { throw boom() },
            readdir: async () => { throw boom() },
            size: async () => { throw boom() },
            unlink: async () => { throw boom() },
            append: () => { if (sync) throw boom(); return Promise.reject(boom()) },
          }
          const log = createRunLog({ dir: 'C:/fake/logs', fs })
          const calls = stopwatch()
          const trace = log.request({ session: 'atk031-refused', who: 'user' })
          trace.leased(lease())
          trace.admitted(true)
          trace.finished({ state: 'ok', usage: { inputTokens: 1, outputTokens: 2 }, metrics: { ttftMs: 3, totalMs: 4 } })
          log.failure('atk031-refused', 'HTTP_429', false)
          log.difference('unknown_error', 'go', 'WEIRD_CODE')
          log.command('pick', 'ollama', 'atk031-refused', 'user')
          const callsMs = calls()
          expect(callsMs, `${code} sync=${sync}: request/log calls took ${callsMs} ms`).toBeLessThan(50)

          const flushing = stopwatch()
          await log.flush()
          const flushMs = flushing()
          expect(flushMs, `${code} sync=${sync}: flush took ${flushMs} ms`).toBeLessThan(50)

          const disposing = stopwatch()
          await log.dispose()
          const disposeMs = disposing()
          expect(disposeMs, `${code} sync=${sync}: dispose took ${disposeMs} ms`).toBeLessThan(1000)
          await settle()
          expect(timers.active()).toBe(0)
          expect(handles.balance()).toBe(0)
          expect(unhandled).toEqual([])
        }
      }
    } finally {
      process.off('unhandledRejection', onUnhandled)
      timers.stop()
      handles.stop()
      await settle()
    }
  })

  it('模块：写入卡死时新请求照常当场返回、不等磁盘，之后丢弃并卸载仍留 0 定时器', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const m = memFs()
      m.fail.append = 'hang'
      const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
      log.command('pick', 'go', 's', 'user')
      await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS) // a write is now stuck forever
      const calls = stopwatch()
      const trace = log.request({ session: 'atk031-hang', who: 'user' })
      trace.leased(lease())
      trace.admitted(true)
      trace.finished({ state: 'ok', usage: { inputTokens: 1, outputTokens: 2 } })
      log.failure('atk031-hang', 'HTTP_429', false)
      log.command('pick', 'ollama', 'atk031-hang', 'user')
      const callsMs = calls()
      expect(callsMs, `request path waited ${callsMs} ms on a stalled log write`).toBeLessThan(50)
      expect(vi.getTimerCount()).toBeGreaterThan(0) // the new lines wait for the stuck batch's turn
      let done = false
      void log.dispose().then(() => { done = true })
      await vi.advanceTimersByTimeAsync(LOG_CLOSE_WAIT_MS + 10)
      expect(done).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      vi.useRealTimers()
      await new Promise(r => setImmediate(r))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('宿主真实磁盘：logs 路径被同名文件占用（mkdir EEXIST / append ENOENT）时请求照常完成、不变慢 >50ms、无未处理拒绝，卸载后 0 定时器 0 句柄', async () => {
    const timers = trackTimers('/subscription/')
    const handles = trackFileHandles()
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    let baseMs = Infinity
    try {
      // Baseline: the same offline host with a normal disk, so the 50 ms bound is a comparison, not a machine guess.
      const baseHost = await hostFixture(async ({ body }) => textReply(body.model, ANSWER))
      try {
        const baseFork = await baseHost.ctx.plugin(Flash)
        await baseHost.create('atk031-timing-base')
        for (let i = 0; i < 4; i++) {
          const r = await timedSend(baseHost.ctx, 'atk031-timing-base')
          expect(r.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
          baseMs = Math.min(baseMs, r.ms)
        }
        await baseFork.dispose()
      } finally {
        await baseHost.close()
      }
      await settle()
      expect(timers.active()).toBe(0)

      const host = await hostFixture(async ({ body }) => textReply(body.model, ANSWER))
      try {
        // Before the plugin loads: `logs` is a regular file, so the real disk refuses mkdir (EEXIST) and any append
        // below it (ENOENT) — no injection, the module uses its own node fs.
        const root = stateDir(host.home)
        mkdirSync(root, { recursive: true })
        writeFileSync(join(root, LOG_DIR), 'occupied')
        await settle()
        const baseBalance = handles.balance()
        const fork = await host.ctx.plugin(Flash)
        const sid = 'atk031-refused-host-0001'
        await host.create(sid)
        let brokenMs = Infinity
        for (let i = 0; i < 4; i++) {
          const r = await timedSend(host.ctx, sid)
          expect(r.last).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
          brokenMs = Math.min(brokenMs, r.ms)
        }
        // Let the log's 2 s flush fire against the refusal, and a switch command queue a second attempt.
        host.ctx.get('smartFlashSubscriptions')!.pick(sid, 'ollama')
        await new Promise(r => setTimeout(r, LOG_FLUSH_MS + 200))
        await settle()
        expect(unhandled).toEqual([])
        expect(brokenMs - baseMs, `refused-disk request ${brokenMs.toFixed(1)} ms vs baseline ${baseMs.toFixed(1)} ms`)
          .toBeLessThanOrEqual(50)

        const disposing = stopwatch()
        await fork.dispose()
        const disposeMs = disposing()
        await settle()
        expect(disposeMs).toBeLessThan(1000)
        expect(timers.active()).toBe(0)
        expect(handles.balance()).toBe(baseBalance)
        expect(readFileSync(join(root, LOG_DIR), 'utf8')).toBe('occupied')
        expect(readdirSync(root).filter(n => DAY_FILE.test(n))).toEqual([])
      } finally {
        await host.close()
      }
    } finally {
      process.off('unhandledRejection', onUnhandled)
      timers.stop()
      handles.stop()
    }
  })
})

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('3. 时钟回拨、跨午夜、当天文件被占用：总量 ≤ 64MB、文件数 ≤ 14 天、不抛错', () => {
  it('时钟回拨一天：不抛错，文件数不超过 14 天，总量不超过 64MB', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const seed: Record<string, number> = {}
    for (let d = 6; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = 100 // 14 days already on disk
    const m = memFs(seed)
    const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
    // Clock is set back one day while lines are still buffered.
    vi.setSystemTime(at(2026, 12, 18, 9))
    log.command('setKeepAwake', true, 'atk031-rollback', 'user')
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    log.command('setKeepAwake', false, 'atk031-rollback', 'user')
    await log.dispose()
    const names = logNames(m.files.keys())
    expect(names.length).toBeLessThanOrEqual(LOG_KEEP_DAYS)
    expect(names).toContain(logFileOf('2026-12-18'))
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
  })

  it('时钟回拨一天且总量贴近 64MB 上限：先删最旧一天，总量不超标、文件数不超过 14 天', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const each = Math.floor((LOG_MAX_TOTAL_BYTES - 60) / LOG_KEEP_DAYS)
    const seed: Record<string, number> = {}
    for (let d = 6; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = d === 19 ? LOG_MAX_TOTAL_BYTES - 60 - each * 13 : each
    const m = memFs(seed)
    expect(m.total()).toBe(LOG_MAX_TOTAL_BYTES - 60)
    const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
    vi.setSystemTime(at(2026, 12, 18, 9))
    log.command('setKeepAwake', true, 'atk031-rollback-cap', 'user')
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    await log.dispose()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    expect(logNames(m.files.keys()).length).toBeLessThanOrEqual(LOG_KEEP_DAYS)
    expect(m.files.has(logFileOf('2026-12-06'))).toBe(false) // the oldest day made room
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(true)  // the newest is kept
  })

  it('跨午夜：两天各一个文件，不抛错，文件数不超过 14 天，总量不超过 64MB', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19, 23, 59, 57) })
    const m = memFs()
    const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
    log.command('setKeepAwake', true, 'atk031-midnight', 'user')
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS) // 23:59:59, still day 19
    expect(m.rows(logFileOf('2026-12-19')).map(r => r.k)).toEqual(['start', 'cmd'])
    await vi.advanceTimersByTimeAsync(4000) // past midnight, 00:00:03 on day 20
    log.command('setKeepAwake', false, 'atk031-midnight', 'user')
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS + 10)
    await log.dispose()
    const names = logNames(m.files.keys())
    expect(names).toEqual([logFileOf('2026-12-19'), logFileOf('2026-12-20')])
    expect(m.rows(logFileOf('2026-12-19')).map(r => r.k)).toEqual(['start', 'cmd'])
    expect(m.rows(logFileOf('2026-12-20')).map(r => r.k)).toEqual(['cmd', 'stop'])
    expect(names.length).toBeLessThanOrEqual(LOG_KEEP_DAYS)
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
  })

  it('14 天已满且当天文件被占用（append 拒绝 EBUSY／ENOSPC，且不可删）：不抛错，文件数不超过 14，总量不超过 64MB', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const seed: Record<string, number> = {}
    for (let d = 6; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = 100
    const m = memFs(seed)
    m.fs.append = () => Promise.reject(Object.assign(Error('EBUSY'), { code: 'EBUSY' }))
    for (let d = 6; d <= 19; d++) m.fail.unlink.add(logFileOf(localDay(at(2026, 12, d))))
    const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
    log.command('setKeepAwake', true, 'atk031-busy', 'user')
    log.failure('atk031-busy', 'HTTP_429', false)
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    await log.dispose()
    expect(logNames(m.files.keys()).length).toBeLessThanOrEqual(LOG_KEEP_DAYS)
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    expect(m.rows()).toEqual([])
  })

  it('真实磁盘：当天文件只读占用（append EPERM）不抛错、不越 64MB／14 天，卸载 0 定时器 0 句柄，解除后恢复', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sf-atk031-ro-'))
    const dir = join(root, LOG_DIR)
    mkdirSync(dir, { recursive: true })
    const today = join(dir, logFileOf(localDay(Date.now())))
    writeFileSync(today, '')
    chmodSync(today, 0o444)
    const timers = trackTimers('/subscription/run-log.ts')
    const handles = trackFileHandles()
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const log = createRunLog({ dir, version: '0.3.1' })
      const trace = log.request({ session: 'atk031-ro', who: 'user' })
      trace.leased(lease())
      trace.admitted(true)
      trace.finished({ state: 'ok', usage: { inputTokens: 1, outputTokens: 2 } })
      log.failure('atk031-ro', 'HTTP_429', false)
      log.command('pick', 'ollama', 'atk031-ro', 'user')
      await log.flush()
      await settle()
      expect(unhandled).toEqual([])
      expect(statSync(today).size).toBe(0) // the read-only day file stayed untouched
      await log.dispose()
      await settle()
      expect(timers.active()).toBe(0)
      expect(handles.balance()).toBe(0)
      expect(logNames(readdirSync(dir)).length).toBeLessThanOrEqual(LOG_KEEP_DAYS)

      // The other process lets go: a later run writes normally.
      chmodSync(today, 0o666)
      const again = createRunLog({ dir, version: '0.3.1' })
      again.command('pick', 'go', 'atk031-ro', 'user')
      await again.dispose()
      await settle()
      const rows = (await readFile(today, 'utf8')).trim().split('\n')
        .map(l => JSON.parse(l) as { k: string })
      expect(rows.map(r => r.k)).toEqual(['start', 'cmd', 'stop'])
      expect(timers.active()).toBe(0)
      expect(handles.balance()).toBe(0)
    } finally {
      try { chmodSync(today, 0o666) } catch { /* already writable */ }
      process.off('unhandledRejection', onUnhandled)
      timers.stop()
      handles.stop()
      await settle()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('大幅回拨时钟（超过 14 天）：文件数仍不超过 14 天的量', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const seed: Record<string, number> = {}
    for (let d = 6; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = 100 // 14 days on disk
    const m = memFs(seed)
    const log = createRunLog({ dir: 'C:/fake/logs', fs: m.fs })
    // A clock set back 20 days (BIOS reset, manual date fix): the date window moves earlier and nothing old is pruned.
    vi.setSystemTime(at(2026, 11, 29, 9))
    log.command('setKeepAwake', true, 'atk031-big-rollback', 'user')
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    await log.dispose()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    expect(logNames(m.files.keys()).length).toBeLessThanOrEqual(LOG_KEEP_DAYS)
  })
})

// ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Is `dir` really the 0.3.0 source snapshot? 0.3.0 predates the run log: it must have the plugin entry
 * (subscription/index.ts), must not carry 0.3.1's run-log module (subscription/run-log.ts), and its entry must not
 * reference it. A package.json carrying a 0.3.x release version must say exactly 0.3.0 (these sim snapshots all say
 * 0.1.0-sim.2, so otherwise the source shape decides). */
function isBase030(dir: string): boolean {
  const entry = join(dir, 'subscription', 'index.ts')
  if (!existsSync(entry) || existsSync(join(dir, 'subscription', 'run-log.ts'))) return false
  try {
    const version = String((JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: unknown }).version ?? '')
    if (/^0\.3\.\d+/.test(version)) return /^0\.3\.0(?:$|[-+.])/.test(version)
  } catch { /* no readable package.json: judge by the sources below */ }
  try {
    return !/\brun-log\b|\bcreateRunLog\b|\brunLog\b/.test(readFileSync(entry, 'utf8'))
  } catch { return false }
}

/** 0.3.0's own tree (read-only snapshot) — found by walking up from cwd / this file, so it works both in the worker copy
 * and after merging into tmp/0301/stage. Each candidate is verified with isBase030; a base that is not 0.3.0 (e.g.
 * tmp/0302/base, the 0.3.1 snapshot) is skipped and the walk continues. When SF_BASE_030 is set it is the only
 * candidate: a bad value fails loudly instead of silently falling back. */
const triedBase030: string[] = []
function findBase030(): string | undefined {
  const env = process.env.SF_BASE_030
  if (env) {
    triedBase030.push(`SF_BASE_030=${env}`)
    return isBase030(env) ? env : undefined
  }
  const starts = [process.cwd(), dirname(fileURLToPath(import.meta.url))]
  for (const start of starts) {
    let dir = resolve(start)
    for (let i = 0; i < 10; i++) {
      for (const cand of [join(dir, 'base', 'dsh-smart-flash'), join(dir, 'tmp', '0301', 'base', 'dsh-smart-flash')]) {
        if (triedBase030.includes(cand)) continue
        triedBase030.push(cand)
        if (isBase030(cand)) return cand
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return undefined
}
const base030 = findBase030()
const base030Missing = `0.3.0 源码底子找不到（需要 subscription/index.ts 且没有 0.3.1 的 subscription/run-log.ts；package.json 版本若为 0.3.x 须是 0.3.0）：已试 ${triedBase030.join(' ; ')}`

describe('4. 回退兼容：0.3.0 读含 logs/ 与 run-*.jsonl 的状态目录', () => {
  it('0.3.0 的 subscription/、src/ 与 lib/ 没有任何 readdir/opendir（不枚举状态目录，只按固定文件名读）', () => {
    expect(base030, base030Missing).toBeTruthy()
    const hits: string[] = []
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.(ts|tsx|mjs|js)$/.test(e.name)) {
          const text = readFileSync(p, 'utf8')
          if (/\breaddir(Sync)?\b|\bopendir(Sync)?\b/.test(text)) hits.push(p)
        }
      }
    }
    for (const sub of ['subscription', 'src', 'lib']) {
      const d = join(base030!, sub)
      if (existsSync(d)) walk(d)
    }
    expect(hits).toEqual([])
  })

  it('0.3.0 状态文件模块在含 logs/ 的状态目录里正常读写，日志原样不动', async () => {
    expect(base030, base030Missing).toBeTruthy()
    const root = await mkdtemp(join(tmpdir(), 'sf-atk031-base-'))
    try {
      const logs = join(root, LOG_DIR)
      mkdirSync(logs, { recursive: true })
      const day = localDay(Date.now())
      const sample = [
        JSON.stringify({ t: '2026-12-19T10:00:00.000+08:00', k: 'start', v: '0.3.1' }),
        JSON.stringify({ t: '2026-12-19T10:00:05.000+08:00', k: 'req', s: 'abc1234567', res: 'ok' }),
        JSON.stringify({ t: '2026-12-19T10:00:06.000+08:00', k: 'stop' }),
      ].join('\n') + '\n'
      writeFileSync(join(logs, logFileOf(day)), sample)
      writeFileSync(join(logs, 'run-2026-12-18.jsonl'), sample)
      writeFileSync(join(logs, 'notes.txt'), 'not config\n')
      // 0.3.0's own files sit beside logs/ as they would after a real downgrade.
      writeFileSync(join(root, 'keep-awake.json'), JSON.stringify({ version: 1, enabled: false }, null, 2))

      const load = (rel: string) => import(/* @vite-ignore */ pathToFileURL(join(base030!, rel)).href)
      const { LocalEndpointStore } = await load('src/endpoint-store.ts')
      const { defaultEndpoints, validateEndpoints } = await load('src/endpoints.ts')
      const { createDifferences } = await load('subscription/differences.ts')
      const { Lines } = await load('subscription/lines.ts')
      const { DEFAULT_REGISTRY } = await load('subscription/channels.ts')

      // 0.3.0 endpoint store: opens its SQLite file beside logs/, defaults + saves a plan normally.
      const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), validateEndpoints(defaultEndpoints()))
      let lines: { view(id: string): { pick: string }; pick(id: string, pick: string, by?: string): void; enabledEndpoints(): unknown[]; dispose(): void } | undefined
      try {
        const plan = store.read()
        expect(plan.endpoints.length).toBeGreaterThan(0)
        expect(store.unreadable).not.toBe(true)
        const saved = store.save(plan) // save() bumps the revision itself
        expect(saved.revision).toBe(plan.revision + 1)

        // 0.3.0 differences file: reads absent file, writes differences.json beside logs/.
        const diffs = createDifferences({ file: join(root, 'differences.json'), pluginVersion: '0.3.0' })
        expect(diffs.unread()).toEqual([])
        // A third sighting makes an unknown_error item surface (unread() needs count >= 3).
        for (let i = 0; i < 3; i++) diffs.note('unknown_error', 'go', 'known error', 'WEIRD_CODE')
        expect(diffs.unread().length).toBeGreaterThan(0)
        expect(existsSync(join(root, 'differences.json'))).toBe(true)

        // 0.3.0 Lines: reads/writes lines.json, share-policy.json, limit-modes.json beside logs/.
        lines = new Lines({
          store,
          registry: DEFAULT_REGISTRY,
          check: async () => { throw Error('OFFLINE') },
          target: () => { throw Error('OFFLINE') },
          file: join(root, 'lines.json'),
          sharePolicyFile: join(root, 'share-policy.json'),
          modesFile: join(root, 'limit-modes.json'),
        })
        expect(lines.view('atk031-base').pick).toBe('auto')
        lines.pick('atk031-base', 'ollama', 'user')
        expect(lines.view('atk031-base').pick).toBe('ollama')
        expect(lines.enabledEndpoints().length).toBeGreaterThan(0)
      } finally {
        lines?.dispose()
        store.close()
      }

      // 0.3.0 never read, rewrote, renamed or deleted anything in logs/ and never made a config file from it.
      expect(readFileSync(join(logs, logFileOf(day)), 'utf8')).toBe(sample)
      expect(readFileSync(join(logs, 'run-2026-12-18.jsonl'), 'utf8')).toBe(sample)
      expect(readFileSync(join(logs, 'notes.txt'), 'utf8')).toBe('not config\n')
      expect(readdirSync(root).filter(n => DAY_FILE.test(n))).toEqual([])
      expect(readFileSync(join(root, 'keep-awake.json'), 'utf8')).toContain('"enabled": false')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('即点即存回退：0.3.1 的开关直存（官方余额关）落盘后，0.3.0 存储模块读同一份 endpoints.sqlite 与 logs/ 不出错', async () => {
    expect(base030, base030Missing).toBeTruthy()
    const root = await mkdtemp(join(tmpdir(), 'sf-atk031-switch-'))
    try {
      const OFFICIAL = 'deepseek-api-1'
      const d = defaultEndpoints()
      const initial: EndpointPlan = validateEndpoints({
        ...d,
        groups: [...d.groups, { id: 'deepseek-api-main', route: 'deepseek-api', label: '默认账号', limit: 4 }],
        endpoints: [
          ...d.endpoints.map(e => e.route === 'official' ? { ...e, enabled: false } : e),
          { id: OFFICIAL, label: 'DeepSeek 官方余额', route: 'deepseek-api', group: 'deepseek-api-main', limit: 4,
            enabled: true, paidApproved: true, providerRef: 'deepseek' },
        ],
      } as EndpointPlan)
      const logs = join(root, LOG_DIR)
      mkdirSync(logs, { recursive: true })
      const sample = JSON.stringify({ t: '2026-12-19T10:00:00.000+08:00', k: 'cmd', name: 'official', v: 0 }) + '\n'
      writeFileSync(join(logs, logFileOf(localDay(Date.now()))), sample)

      // 0.3.1: the panel's instant switch sends switchPlan(plan, id, false) the moment the switch is clicked.
      const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), initial)
      const lines = new Lines({
        store, registry: DEFAULT_REGISTRY,
        check: async () => { throw Error('OFFLINE') }, target: () => { throw Error('OFFLINE') },
        file: join(root, 'lines.json'), sharePolicyFile: join(root, 'share-policy.json'), modesFile: join(root, 'limit-modes.json'),
      })
      try {
        expect(lines.isOfficialEnabled()).toBe(true)
        const plan = switchPlan(lines.view('atk031-switch').endpointPlan, OFFICIAL, false)!
        lines.save(plan, true)
        expect(lines.isOfficialEnabled()).toBe(false)
      } finally {
        lines.dispose()
        store.close()
      }

      // Roll back to 0.3.0: its own store module opens the same file in the state directory that now holds logs/.
      const loader = (rel: string) => import(/* @vite-ignore */ pathToFileURL(join(base030!, rel)).href)
      const { LocalEndpointStore: BaseStore } = await loader('src/endpoint-store.ts')
      const b = new BaseStore(join(root, 'endpoints.sqlite'), validateEndpoints(defaultEndpoints()))
      try {
        expect(b.unreadable).not.toBe(true)
        const read = b.read() as EndpointPlan
        expect(read.endpoints.find(e => e.id === OFFICIAL)).toMatchObject({ enabled: false, paidApproved: false })
        expect(read.endpoints.filter(e => e.route !== 'deepseek-api').length).toBeGreaterThan(0)
      } finally {
        b.close()
      }
      expect(readFileSync(join(logs, logFileOf(localDay(Date.now()))), 'utf8')).toBe(sample)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('0.3.0 真插件（subscription/index.ts）加载含 logs/ 的状态目录：启动、服务请求、读配置，日志逐字节不变', async () => {
    expect(base030, base030Missing).toBeTruthy()
    const host = await hostFixture(async ({ body }) => textReply(body.model, ANSWER))
    try {
      const root = stateDir(host.home)
      const logs = join(root, LOG_DIR)
      mkdirSync(logs, { recursive: true })
      const day = localDay(Date.now())
      const sample = [
        JSON.stringify({ t: '2026-12-19T10:00:00.000+08:00', k: 'start', v: '0.3.1' }),
        JSON.stringify({ t: '2026-12-19T10:00:05.000+08:00', k: 'req', s: 'abc1234567', res: 'ok' }),
        JSON.stringify({ t: '2026-12-19T10:00:06.000+08:00', k: 'stop' }),
      ].join('\n') + '\n'
      writeFileSync(join(logs, logFileOf(day)), sample)
      writeFileSync(join(root, 'keep-awake.json'), JSON.stringify({ version: 1, enabled: false }, null, 2))

      const baseFlash = await import(/* @vite-ignore */ pathToFileURL(join(base030!, 'subscription', 'index.ts')).href) as typeof Flash
      const fork = await host.ctx.plugin(baseFlash, { keepAwake: { platform: 'win32', driver: { hold: () => 'active', release: () => {} } } })
      const sid = 'atk031-base-plugin-0001'
      await host.create(sid)
      expect(await send(host.ctx, sid)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      const service = host.ctx.get('smartFlashSubscriptions')!
      const view = service.view(sid)
      expect(view.pick).toBe('auto')
      expect(view.keepAwake).toEqual({ enabled: false, state: 'idle' })
      expect(view.endpoints.length).toBeGreaterThan(0)
      service.pick(sid, 'ollama')
      expect(service.view(sid).pick).toBe('ollama')
      await fork.dispose()
      await new Promise(r => setImmediate(r))

      expect(readFileSync(join(logs, logFileOf(day)), 'utf8')).toBe(sample)
      const names = readdirSync(root)
      expect(names).toContain(LOG_DIR)
      expect(names).toContain('endpoints.sqlite')
      expect(names.filter(n => DAY_FILE.test(n))).toEqual([])
      expect(readdirSync(logs)).toEqual([logFileOf(day)])
      expect(readFileSync(join(root, 'keep-awake.json'), 'utf8')).toContain('"enabled": false')
    } finally {
      await host.close()
    }
  })
})
