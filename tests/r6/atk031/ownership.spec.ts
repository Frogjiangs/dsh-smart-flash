/** ATK-DS2 归属与外发轴（0.3.1 本地运行日志 run-log.ts）:
 * 1. 对话样文、网址、本机路径、48 位高熵串塞进 run-log.ts 读取的每个字段来源后，logs/ 全部文件里都不出现原文；
 * 2. 会话标识是短哈希（原 id 不出现，同一会话相同，不同会话不同）；
 * 3. 任何异常时钟 / 带 `..` 的目录下，实际创建的文件都在传入目录的 logs/ 里；
 * 4. run-log.ts、scripts/log-summary.mjs 与 index.ts 新增的日志接线部分没有任何网络调用。 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  LOG_DIR, createRunLog, localDay, logFileOf, sessionTag, type RunLog,
} from '../../../subscription/run-log.ts'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
const AT = new Date(2026, 11, 19, 10, 0, 0).getTime()

/** 五个攻击载荷（对话样文含中文与「请帮我」；48 位高熵随机串固定写死以便复现，长度在下方断言）。 */
const CONVERSATION = '请帮我看看这份合同有没有问题，明天就要签了'
const CONVERSATION_FRAGMENT = '请帮我看看这份合同'
const URL_PAYLOAD = 'https://example.com/a?token=xyz'
const WIN_PATH = 'C:\\Users\\someone\\secret\\file.txt'
const POSIX_PATH = '/home/someone/.ssh/id_rsa'
const RANDOM48 = 'K7mQ2xR9pL4tW8vZ3nB6cF1hJ5sD0gA2eU4iO9kM1qPx3Tz9'

type Payload = { label: string; value: string; fragments?: string[] }
const PAYLOADS: Payload[] = [
  { label: '对话样文（中文+请帮我）', value: CONVERSATION, fragments: [CONVERSATION_FRAGMENT] },
  { label: '网址 https://example.com/a?token=xyz', value: URL_PAYLOAD },
  { label: 'Windows 路径', value: WIN_PATH },
  { label: 'POSIX 路径', value: POSIX_PATH },
  { label: '48 位高熵随机串', value: RANDOM48 },
]

/** 原文与它在 JSON 行里转义后的写法（Windows 路径的反斜杠会被转义），再加上用于抓截断泄漏的特征片段。 */
function needlesOf(p: Payload): string[] {
  const escaped = JSON.stringify(p.value).slice(1, -1)
  return [...new Set([p.value, escaped, ...(p.fragments ?? [])])].filter(s => s.length >= 8)
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string): Promise<void> => {
    let entries
    try { entries = await readdir(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isDirectory()) await walk(full)
      else out.push(full)
    }
  }
  await walk(dir)
  return out.sort()
}

const readAll = async (dir: string): Promise<{ file: string; text: string }[]> =>
  Promise.all((await listFiles(dir)).map(async file => ({ file, text: await readFile(file, 'utf8') })))

/** 与 run-log.ts 的 LeaseLike 同形：route / endpointId / billing / receipt().label / receipt().effort 均可注入。 */
function mkLease(over: { route?: unknown; endpointId?: unknown; billing?: unknown; label?: unknown; effort?: unknown } = {}) {
  return {
    route: 'route' in over ? over.route : 'go',
    endpointId: 'endpointId' in over ? over.endpointId : 'go-2',
    billing: 'billing' in over ? over.billing : 'subscription',
    receipt: () => ({ label: 'label' in over ? over.label : 'Go 2', effort: 'effort' in over ? over.effort : '高' }),
  }
}

type LogOpts = Parameters<typeof createRunLog>[0]
type Source = {
  name: string
  /** 该来源需要假时钟（probe 只在请求结束后的定时器里跑）。 */
  fake?: boolean
  opts?: (p: string) => Partial<LogOpts>
  drive: (log: RunLog, payload: string) => void | Promise<void>
}

const endOk = (log: RunLog, over: Parameters<typeof mkLease>[0] = {}, session = 'atk-src-session', payload?: string): void => {
  const t = log.request({ session, hops: payload as unknown as number | undefined })
  t.leased(mkLease(over))
  t.admitted(true)
  t.finished({ state: 'ok' })
}

const runProbe = async (log: RunLog): Promise<void> => {
  const t = log.request({ session: 'atk-probe-session', who: 'user' })
  t.leased(mkLease())
  t.admitted(true)
  t.finished({ state: 'ok' })
  // 第一次看线路状态是立即到期（lastProbe = -Infinity），推进 1ms 就让 probe 跑一次并把 line 行入队。
  await vi.advanceTimersByTimeAsync(1)
}

const probeRow = (row: Record<string, unknown>) => (): Record<string, unknown>[] => [
  { id: 'go-1', route: 'go', label: 'Go 2', checkState: 'cooldown', reason: '被限流', ...row },
]

/** run-log.ts 实际读取并写进日志的每个字段来源（按类型与 index.ts 真实调用口径）。 */
const SOURCES: Source[] = [
  { name: 'opts.version -> start.v', opts: p => ({ version: p }), drive: () => {} },
  { name: 'request.session -> s', drive: (log, p) => { const t = log.request({ session: p, who: 'user' }); t.leased(mkLease()); t.admitted(true); t.finished({ state: 'ok' }) } },
  { name: 'request.hops -> hop', drive: (log, p) => { const t = log.request({ session: 'atk-src-session', hops: p as unknown as number }); t.admitted(false) } },
  { name: 'lease.route -> route', drive: (log, p) => endOk(log, { route: p }) },
  { name: 'lease.endpointId -> ep', drive: (log, p) => endOk(log, { endpointId: p }) },
  { name: 'lease.billing -> off', drive: (log, p) => endOk(log, { billing: p }) },
  { name: 'receipt.label -> acct（账号名）', drive: (log, p) => endOk(log, { label: p }) },
  { name: 'receipt.effort -> eff（模型档位）', drive: (log, p) => endOk(log, { effort: p }) },
  { name: 'finished.state -> res', drive: (log, p) => { const t = log.request({ session: 'atk-src-session' }); t.leased(mkLease()); t.admitted(true); t.finished({ state: p }) } },
  { name: 'finished.reason -> why（失败原因）', drive: (log, p) => { const t = log.request({ session: 'atk-src-session' }); t.leased(mkLease()); t.admitted(true); t.finished({ state: 'refused', reason: p }) } },
  {
    name: 'finished.usage -> in/out/cr',
    drive: (log, p) => {
      const t = log.request({ session: 'atk-src-session' })
      t.leased(mkLease()); t.admitted(true)
      t.finished({ state: 'ok', usage: { inputTokens: p, outputTokens: p, cacheReadTokens: p, cacheWriteTokens: p } as never })
    },
  },
  {
    name: 'finished.metrics -> ttftMs/totalMs',
    drive: (log, p) => {
      const t = log.request({ session: 'atk-src-session' })
      t.leased(mkLease()); t.admitted(true)
      t.finished({ state: 'ok', metrics: { ttftMs: p, totalMs: p } as never })
    },
  },
  { name: 'failed.error.code -> code', drive: (log, p) => { log.request({ session: 'atk-src-session' }).failed(Object.assign(new Error('x'), { code: p }), false) } },
  { name: 'failed.error.name -> code', drive: (log, p) => { log.request({ session: 'atk-src-session' }).failed(Object.assign(new Error('x'), { name: p }), true) } },
  { name: 'failed.error.message（不读取）', drive: (log, p) => { log.request({ session: 'atk-src-session' }).failed(new Error(p), false) } },
  { name: 'failure.session -> s', drive: (log, p) => { log.failure(p, 'HTTP_429', false) } },
  { name: 'failure.code -> code', drive: (log, p) => { log.failure('atk-src-session', p, false) } },
  { name: 'failure.raw（失败信息原文）', drive: (log, p) => { log.failure('atk-src-session', 'HTTP_429', false, p) } },
  { name: 'difference.kind', drive: (log, p) => { log.difference(p, 'go', 'HTTP_429') } },
  { name: 'difference.line', drive: (log, p) => { log.difference('unknown_error', p, 'HTTP_429') } },
  { name: 'difference.observed（差异记录）', drive: (log, p) => { log.difference('unknown_error', 'go', p) } },
  { name: 'command.name', drive: (log, p) => { log.command(p, 'auto', 'atk-src-session', 'user') } },
  { name: 'command.value（字符串值）', drive: (log, p) => { log.command('pick', p, 'atk-src-session', 'user') } },
  { name: 'command.session -> s', drive: (log, p) => { log.command('pick', 'auto', p, 'user') } },
  { name: 'command.by', drive: (log, p) => { log.command('pick', 'auto', 'atk-src-session', p) } },
  { name: 'probe.id -> ep', fake: true, opts: p => ({ probe: probeRow({ id: p }) }), drive: runProbe },
  { name: 'probe.route -> route', fake: true, opts: p => ({ probe: probeRow({ route: p }) }), drive: runProbe },
  { name: 'probe.label -> acct（账号名）', fake: true, opts: p => ({ probe: probeRow({ label: p }) }), drive: runProbe },
  { name: 'probe.reason -> why', fake: true, opts: p => ({ probe: probeRow({ reason: p }) }), drive: runProbe },
  { name: 'probe.checkState -> to', fake: true, opts: p => ({ probe: probeRow({ checkState: p }) }), drive: runProbe },
]

type Leak = { payload: string; source: string; needle: string; line: string }

/** 把 payload 依次塞进每个字段来源，每次一份真实的 logs/ 目录；读完其中全部文件，返回所有出现的原文/特征片段。 */
async function scanPayload(payload: Payload): Promise<Leak[]> {
  const home = await mkdtemp(join(tmpdir(), 'sf-atk031-leak-'))
  const leaks: Leak[] = []
  try {
    for (const [i, src] of SOURCES.entries()) {
      const logsDir = join(home, `s${i}`, 'state', LOG_DIR)
      try {
        if (src.fake) vi.useFakeTimers({ now: AT, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        const log = createRunLog({ dir: logsDir, ...(src.opts?.(payload.value) ?? {}) })
        await src.drive(log, payload.value)
        await log.dispose()
      } finally {
        if (src.fake) vi.useRealTimers()
      }
      const files = await readAll(logsDir)
      expect(files.length, `${src.name} 应写出至少一个日志文件`).toBeGreaterThan(0)
      for (const { text } of files) {
        for (const line of text.split('\n').filter(Boolean)) {
          for (const needle of needlesOf(payload)) {
            if (line.includes(needle)) leaks.push({ payload: payload.label, source: src.name, needle, line })
          }
        }
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  return leaks
}

describe('ATK-DS2 归属与外发轴：运行日志不记对话、不记路径与网址、不外传', () => {
  it('攻击载荷自检：对话样文含中文与「请帮我」，随机串正好 48 位', () => {
    expect(CONVERSATION).toContain('请帮我')
    expect(/[\u4e00-\u9fff]/.test(CONVERSATION)).toBe(true)
    expect(RANDOM48).toHaveLength(48)
    expect(new Set(RANDOM48).size).toBeGreaterThan(20)
  })

  describe('1. 五个载荷塞进每个字段来源后，logs/ 全部文件里都不出现原文', () => {
    for (const payload of PAYLOADS) {
      it(`${payload.label}：任何字段来源写出的日志文件都不含原文`, async () => {
        const leaks = await scanPayload(payload)
        expect(leaks.map(l => `${l.source} 落盘了 ${JSON.stringify(l.needle)}：${l.line.slice(0, 220)}`)).toEqual([])
      }, 60_000)
    }

    it('request.who：运行时未做白名单校验，类型外的任意文本会原样落盘', async () => {
      const home = await mkdtemp(join(tmpdir(), 'sf-atk031-who-'))
      const leaks: string[] = []
      try {
        for (const [i, payload] of PAYLOADS.entries()) {
          const logsDir = join(home, `w${i}`, 'state', LOG_DIR)
          const log = createRunLog({ dir: logsDir })
          const t = log.request({ session: 'atk-who-session', who: payload.value as unknown as 'user' })
          t.leased(mkLease())
          t.admitted(true)
          t.finished({ state: 'ok' })
          await log.dispose()
          const files = await readAll(logsDir)
          for (const { text } of files) {
            for (const line of text.split('\n').filter(Boolean)) {
              for (const needle of needlesOf(payload)) if (line.includes(needle)) leaks.push(`${payload.label} via who：${line.slice(0, 220)}`)
            }
          }
        }
      } finally {
        await rm(home, { recursive: true, force: true })
      }
      expect(leaks).toEqual([])
    }, 60_000)
  })

  describe('2. 会话标识是短哈希，不是原始会话 id', () => {
    it('原 id 不出现；同一会话两次请求同一短哈希；不同会话不同；fail/cmd 也同一哈希', async () => {
      const home = await mkdtemp(join(tmpdir(), 'sf-atk031-session-'))
      try {
        const logsDir = join(home, 'state', LOG_DIR)
        const log = createRunLog({ dir: logsDir, version: '0.3.1' })
        const A = 'session-RAW-OWNER-ID-7f3c9a2b1d-请帮我'
        const B = 'session-RAW-OTHER-ID-5e8a0c4f2b'
        const ok = (session: string) => {
          const t = log.request({ session, who: 'user' })
          t.leased(mkLease())
          t.admitted(true)
          t.finished({ state: 'ok' })
        }
        ok(A); ok(A); ok(B)
        log.failure(A, 'HTTP_429', false)
        log.command('pick', 'auto', A, 'user')
        await log.dispose()

        const files = await readAll(logsDir)
        expect(files.length).toBeGreaterThan(0)
        const text = files.map(f => f.text).join('')
        for (const raw of [A, B, 'RAW-OWNER-ID', 'RAW-OTHER-ID', '7f3c9a2b1d', '5e8a0c4f2b']) expect(text).not.toContain(raw)

        const rows = text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
        const tagA = sessionTag(A)
        const tagB = sessionTag(B)
        expect(tagA).toMatch(/^[0-9a-f]{10}$/)
        expect(tagA).not.toBe(tagB)
        expect(tagA).not.toBe(A)
        expect(rows.filter(r => r.k === 'req').map(r => r.s)).toEqual([tagA, tagA, tagB])
        expect(rows.filter(r => r.k === 'fail').map(r => r.s)).toEqual([tagA])
        expect(rows.filter(r => r.k === 'cmd').map(r => r.s)).toEqual([tagA])
        // 所有字符串字段里都不出现原 id 或其片段
        for (const r of rows) for (const v of Object.values(r)) {
          if (typeof v !== 'string') continue
          for (const raw of [A, B, 'RAW-OWNER-ID', 'RAW-OTHER-ID']) expect(v).not.toContain(raw)
        }
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    })
  })

  describe('3. 写入路径始终在传入目录的 logs/ 子目录下', () => {
    it('异常时钟、带 .. 的目录与预置杂文件：实际创建的文件都落在 logs/ 内，logs/ 外的文件不被碰', async () => {
      const home = await mkdtemp(join(tmpdir(), 'sf-atk031-path-'))
      try {
        const clocks: [string, number][] = [
          ['NaN', NaN], ['+Infinity', Infinity], ['-Infinity', -Infinity], ['epoch 0', 0], ['-1', -1],
          ['max Date 8.64e15', 8.64e15], ['-max Date', -8.64e15], ['invalid 9e15', 9e15],
          ['year 10000', 253402300800000], ['year 0', -62167219200000],
          ['MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER], ['MIN_VALUE', Number.MIN_VALUE],
        ]
        const dirKinds = ['plain', 'dotdot', 'nested-dotdot'] as const
        const checked: string[] = []
        for (const [ci, [clockName, clock]] of clocks.entries()) {
          // 导出的日期/文件名函数面对异常时钟也不含路径分隔符或 ..
          const day = localDay(clock)
          const fileName = logFileOf(day)
          for (const s of [day, fileName]) {
            expect(s).not.toMatch(/[\\/\0]/)
            expect(s).not.toContain('..')
          }
          for (const [di, dirKind] of dirKinds.entries()) {
            const caseRoot = join(home, `c${ci}-${di}`)
            const stateDir = join(caseRoot, 'state')
            const logsDir = resolve(stateDir, LOG_DIR)
            const dirArg = dirKind === 'plain' ? join(stateDir, LOG_DIR)
              : dirKind === 'dotdot' ? `${stateDir}/${LOG_DIR}/../${LOG_DIR}`
                : `${stateDir}/nested/../${LOG_DIR}`
            await mkdir(logsDir, { recursive: true })
            await writeFile(join(stateDir, 'outside.txt'), 'keep-outside')
            await writeFile(join(logsDir, 'keep.txt'), 'keep-inside')
            await writeFile(join(logsDir, '..config.jsonl'), 'keep-dotdot-name')
            await writeFile(join(logsDir, 'run-..jsonl'), 'keep-weird-run')

            const log = createRunLog({ dir: dirArg, version: '0.3.1', now: () => clock })
            const t = log.request({ session: 'path-session' })
            t.leased(mkLease()); t.admitted(true); t.finished({ state: 'ok' })
            log.command('pick', 'auto', 'path-session', 'user')
            log.failure('path-session', 'HTTP_429', false)
            await log.flush()
            await log.dispose()

            const all = await listFiles(caseRoot)
            const keep = new Set([
              join(stateDir, 'outside.txt'), join(logsDir, 'keep.txt'),
              join(logsDir, '..config.jsonl'), join(logsDir, 'run-..jsonl'),
            ])
            const created = all.filter(f => !keep.has(f))
            expect(created.length, `${clockName}/${dirKind} 应至少写出一份日志`).toBeGreaterThan(0)
            for (const f of created) {
              const rel = relative(logsDir, f)
              expect(rel.startsWith('..') || isAbsolute(rel), `${clockName}/${dirKind} 写到了 logs/ 之外：${f}`).toBe(false)
              expect(dirname(f), `${clockName}/${dirKind} 文件不在 logs/ 下：${f}`).toBe(logsDir)
              expect(basename(f)).toMatch(/^run-.+\.jsonl$/)
              expect(basename(f)).not.toContain('..')
              checked.push(f)
            }
            // 预置文件原样保留
            expect(await readFile(join(stateDir, 'outside.txt'), 'utf8')).toBe('keep-outside')
            expect(await readFile(join(logsDir, 'keep.txt'), 'utf8')).toBe('keep-inside')
            expect(await readFile(join(logsDir, '..config.jsonl'), 'utf8')).toBe('keep-dotdot-name')
            expect(await readFile(join(logsDir, 'run-..jsonl'), 'utf8')).toBe('keep-weird-run')
          }
        }
        expect(checked.length).toBeGreaterThanOrEqual(clocks.length * dirKinds.length)
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    }, 60_000)
  })

  describe('4. 源码无网络调用', () => {
    const NET_TOKENS = ['fetch(', 'node:http', 'node:https', 'node:net', 'XMLHttpRequest', 'WebSocket']
    const netHits = (text: string): string[] => NET_TOKENS.filter(tok => text.toLowerCase().includes(tok.toLowerCase()))

    it('run-log.ts 与 scripts/log-summary.mjs 全文没有任何网络调用或网络模块', async () => {
      for (const rel of ['subscription/run-log.ts', 'scripts/log-summary.mjs']) {
        const text = await readFile(join(ROOT, rel), 'utf8')
        expect(netHits(text), `${rel} 出现网络调用标记`).toEqual([])
        expect(text, rel).not.toMatch(/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/)
        const specs = [...text.matchAll(/(?:from\s+|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]/g)].map(m => m[1]!)
        expect(specs.length, `${rel} 应能解析出 import`).toBeGreaterThan(0)
        for (const s of specs) {
          const bare = s.replace(/^node:/, '')
          expect(['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'undici'], `${rel} 引用了网络模块 ${s}`).not.toContain(bare)
        }
      }
    })

    it('index.ts 新增的日志接线部分没有任何网络调用', async () => {
      const text = await readFile(join(ROOT, 'subscription/index.ts'), 'utf8')
      const lines = text.split(/\r?\n/)
      const MARK = /runLog|createRunLog|commandFields|LOG_DIR|noteDiff|run-log\.ts/
      const picked = new Set<number>()
      lines.forEach((line, i) => {
        if (MARK.test(line)) for (let j = Math.max(0, i - 3); j <= Math.min(lines.length - 1, i + 3); j++) picked.add(j)
      })
      const wiring = [...picked].sort((a, b) => a - b).map(i => lines[i]!).join('\n')
      // 确认扫到的确实是 index.ts 里新增的运行日志接线
      for (const must of ["from './run-log.ts'", 'createRunLog(', 'runLog.dispose()', 'runLog.request(', 'runLog.failure(', 'runLog.difference(', 'runLog.command(']) {
        expect(wiring, `接线里应含 ${must}`).toContain(must)
      }
      expect(netHits(wiring), '日志接线部分出现网络调用标记').toEqual([])
      const callLines = lines.filter(l => /\brunLog\.\w+\(/.test(l))
      expect(callLines.length).toBeGreaterThan(5)
      expect(netHits(callLines.join('\n')), 'runLog.* 调用行出现网络调用标记').toEqual([])
      expect(wiring).not.toMatch(/\b(?:ctx\.http|ctx\.connection|globalThis\.fetch|process\.getBuiltinModule)\b/)
    })
  })
})
