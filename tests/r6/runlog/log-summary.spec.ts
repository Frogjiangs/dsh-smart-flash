import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createRunLog, sessionTag as tagTs } from '../../../subscription/run-log.ts'
// @ts-expect-error plain ESM script without types
import { readRows, render, sessionTag, summarize } from '../../../scripts/log-summary.mjs'

const SCRIPT = resolve(__dirname, '../../../scripts/log-summary.mjs')
let dir = ''
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'sf-logsum-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

const lease = (ep: string, label: string, billing = 'subscription') =>
  ({ route: ep.replace(/-\d+$/, ''), endpointId: ep, billing, receipt: () => ({ label }) })

async function fill() {
  const log = createRunLog({ dir, version: '0.3.1' })
  const ok = (sid: string, ep: string, label: string, ttft: number, total: number, hops = 0, billing = 'subscription') => {
    const t = log.request({ session: sid, who: 'user', hops })
    t.leased(lease(ep, label, billing))
    t.admitted(true)
    t.finished({ state: 'ok', usage: { inputTokens: 100, cacheReadTokens: 300, outputTokens: 10 }, metrics: { ttftMs: ttft, totalMs: total } })
  }
  ok('A', 'go-1', 'Go', 800, 4000)
  ok('A', 'go-1', 'Go', 1200, 6000)
  ok('B', 'go-1', 'Go', 1000, 5000)
  ok('B', 'ollama-1', 'Ollama', 2000, 9000, 1)
  ok('C', 'deepseek-api-1', 'DeepSeek 官方', 500, 2000, 0, 'payg')
  const refused = log.request({ session: 'A' })
  refused.leased(lease('ollama-1', 'Ollama'))
  refused.admitted(true)
  refused.finished({ state: 'refused', reason: 'rate' })
  const cancelled = log.request({ session: 'B' })
  cancelled.leased(lease('go-1', 'Go'))
  cancelled.admitted(true)
  cancelled.finished({ state: 'cancelled' })
  log.request({ session: 'C' }).failed(Object.assign(Error('满'), { code: 'SMART_FLASH_LIVE_NO_ROUTE' }), false)
  log.failure('A', 'HTTP_429', false)
  log.failure('A', 'HTTP_429', false)
  log.command('official', true, 'C', 'user')
  await log.dispose()
}

it('sums up per account: done, failed, cancelled, handovers, official, medians, recent failures', async () => {
  await fill()
  const s = summarize(readRows(dir))
  expect(s).toMatchObject({ requests: 8, ok: 5, official: 1, handover: 1, failedSteps: 2, failCodes: { HTTP_429: 2 }, drops: 0 })
  const by = Object.fromEntries((s.accounts as { ep: string | null }[]).map(a => [a.ep ?? '-', a]))
  expect(by['go-1']).toMatchObject({ acct: 'Go', ok: 3, fail: 0, cancel: 1, ttftMedianMs: 1000, totalMedianMs: 5000, cacheHit: 0.75 })
  expect(by['ollama-1']).toMatchObject({ ok: 1, fail: 1, handover: 1, ttftMedianMs: 2000 })
  expect(by['deepseek-api-1']).toMatchObject({ ok: 1, official: 1 })
  expect(by['-']).toMatchObject({ fail: 1, acct: null })
  expect(s.failures.map((r: { k: string; res?: string; n?: number }) => [r.k, r.res, r.n])).toEqual(expect.arrayContaining([
    ['fail', undefined, 2], ['req', 'fail', undefined], ['req', 'noline', undefined],
  ]))
  const text = render(s)
  expect(text).toContain('完成 5')
  expect(text).toContain('首字中位')
  expect(text).toContain('HTTP_429×2')
  expect(text).toContain('official=1')
})

it('keeps legacy auxiliary requests out of main traffic without guessing their purpose', async () => {
  const log = createRunLog({ dir })
  const aux = log.request({ session: 'A', who: 'user', aux: true })
  aux.leased(lease('go-1', 'Go'))
  aux.finished({ state: 'ok', usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 1 } })
  log.failure('A', 'HTTP_429', true)
  await log.dispose()
  const rows = readRows(dir)
  expect(rows.find((r: { k: string }) => r.k === 'req')).toMatchObject({ aux: 1, purpose: 'other' })
  // 0.6.1 wrote the same auxiliary bit with no purpose, including for warms.
  for (const row of rows) delete row.purpose
  const s = summarize(rows)
  expect(s).toMatchObject({
    requests: 0, ok: 0, successRate: null, failedSteps: 0, failures: [],
    auxiliary: 1, auxiliaryFailed: 1, unknownAuxiliary: 1, cacheWarm: null,
  })
  expect(render(s)).toContain('1 次用途不明')
})

it('counts all measured warm input even when the host omits zero cache reads', () => {
  const main = { k: 'req', res: 'ok', ep: 'go-1', in: 100, cr: 20, out: 10, ttftMs: 800 }
  const warm = { k: 'req', res: 'ok', ep: 'go-1', aux: 1, purpose: 'cache-warm' }
  const s = summarize([
    main, { ...main, aux: 1, purpose: 'other' }, { ...main, aux: 1 },
    { ...warm, in: 300, cr: 240, out: 1, ttftMs: 10 },
    { ...warm, in: 100, cr: 0, out: 0 },
    { ...warm, in: 600, out: 1 },
    { ...warm, res: 'fail', n: 3, in: 100, cr: 60, out: 1 },
  ])
  expect(s).toMatchObject({
    requests: 1, ok: 1, successRate: 1, failures: [], auxiliary: 8, unknownAuxiliary: 1,
    accounts: [{ ok: 1, auxiliary: 8, ttftMedianMs: 800, inputTokens: 100, cacheReadTokens: 20, outputTokens: 10, cacheHit: 0.2 }],
    cacheWarm: { requests: 6, ok: 3, inputTokens: 1100, cacheReadTokens: 300, outputTokens: 3,
      missingSamples: 2, cacheHitSamples: 3, cacheHit: 0.272, lowerBound: true },
  })
  const text = render(s)
  expect(text).toContain('保温尝试 6 次')
  expect(text).toContain('输入 1100，缓存读 300，输出 3')
  expect(text).toContain('命中至少 27%')
  expect(text).toContain('用量缺项 2 次')
})

it('does not hide official usage or expect token counts on attempts that never went out', () => {
  const s = summarize([
    { k: 'req', res: 'ok', aux: 1, off: 1, purpose: 'other' },
    { k: 'req', res: 'noline', aux: 1, purpose: 'cache-warm', n: 3 },
    { k: 'req', res: 'unsent', aux: 1, purpose: 'cache-warm' },
  ])
  expect(s).toMatchObject({ official: 1, requests: 0, auxiliary: 5,
    cacheWarm: { requests: 4, unsent: 4, missingSamples: 0, cacheHit: null } })
})

it('distinguishes unreported warm usage from a reported zero', () => {
  const s = summarize([{ k: 'req', res: 'ok', purpose: 'cache-warm', out: 0 }])
  expect(s).toMatchObject({
    requests: 0, cacheWarm: { requests: 1, ok: 1, inputTokens: null, cacheReadTokens: null, outputTokens: 0,
      missingSamples: 1, cacheHitSamples: 0, cacheHit: null },
  })
  expect(render(s)).toContain('输入 —，缓存读 —，输出 0')
})

it('runs as a read-only command: --json, --hours and --session, and writes nothing', async () => {
  await fill()
  const before = await Promise.all((await readdir(dir)).map(async n => [n, (await stat(join(dir, n))).mtimeMs]))
  const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, dir, '--json', '--hours', '1'], { encoding: 'utf8' }))
  expect(json).toMatchObject({ requests: 8, ok: 5 })
  const one = JSON.parse(execFileSync(process.execPath, [SCRIPT, dir, '--json', '--session', 'B'], { encoding: 'utf8' }))
  expect(one).toMatchObject({ requests: 3, ok: 2 })
  const table = execFileSync(process.execPath, [SCRIPT, dir], { encoding: 'utf8' })
  expect(table).toContain('账号')
  expect(table).toContain('Ollama')
  const after = await Promise.all((await readdir(dir)).map(async n => [n, (await stat(join(dir, n))).mtimeMs]))
  expect(after).toEqual(before)
  expect(sessionTag('B')).toBe(tagTs('B'))
  let usage = ''
  try { execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8', stdio: 'pipe' }) } catch (e) { usage = String((e as { stderr?: string }).stderr) }
  expect(usage).toContain('用法')
})
