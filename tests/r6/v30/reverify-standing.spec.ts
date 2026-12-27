/** a-v30 · the three end-to-end cases of internal-test-fixture with their assertions turned
 * round (they pass once the defect is gone), on the real plugin with the a-plus audit rig (real DSH loop, pi-ai, typert;
 * every upstream an in-memory fake; DSH_HOME a fresh temp dir), plus the bridge's officialBalanceEnabled and the
 * compaction preset. Run (from a-v30/dsh-smart-flash):
 *   npx vitest run --config vitest.v30.config.mjs --maxWorkers=2 tests/r6/v30/reverify-standing.spec.ts */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { WAIT } from '../../../subscription/lines.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints } from '../../../src/endpoints.ts'
import { byLine, rig, status, text } from '../audit/final/rig.ts'

const SAVED = { ...WAIT }
beforeEach(() => {
  Object.assign(WAIT, { restMs: 20, restMaxMs: 200, attendedMs: 4_000, unattendedMs: 4_000, diskRetryMs: 50 })
})
afterEach(() => { Object.assign(WAIT, SAVED) })
const open: Array<{ close(): Promise<void> }> = []
afterEach(async () => { await Promise.all(open.splice(0).map(r => r.close())) })
async function boot(...a: Parameters<typeof rig>) {
  const r = await rig(...a)
  open.push(r)
  return r
}
const subsRefuse = (call: { line: string; model: string }) =>
  call.line === 'deepseek' ? text(call.model, 'paid') : status(429, 'Too many concurrent requests')
const officialOn = (plan: { endpoints: Array<{ route: string; enabled: boolean }> }) =>
  plan.endpoints.some(e => e.route === 'deepseek-api' && e.enabled)
const officialOnDisk = (stateDir: string): boolean => {
  const store = new LocalEndpointStore(join(stateDir, 'endpoints.sqlite'), defaultEndpoints())
  try { return officialOn(store.read()) } finally { store.close() }
}
/** Polls `done` until it holds or `ms` pass: the off is retried with backoff (doubling, each try under a lock blocks). */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (done()) return true
    await new Promise(res => setTimeout(res, 100))
  }
  return done()
}

describe('BLK-1 · the owner turns the official balance off while endpoints.sqlite is write-locked', () => {
  it('[HOLD] off at once with a note, the next turn pays nothing, and the off reaches the disk after the lock goes', async () => {
    const r = await boot(subsRefuse)
    const owner = await r.create('owner-blk1')
    await r.setOfficial('owner-blk1', true)
    await r.turn(owner, 'first')
    const paidBefore = byLine(r.calls, 'deepseek')
    expect(paidBefore, 'baseline: the official balance answered').toBeGreaterThan(0)
    const db = new DatabaseSync(join(r.stateDir, 'endpoints.sqlite'))
    db.exec('PRAGMA busy_timeout=0;')
    db.exec('BEGIN IMMEDIATE')
    let error: string | undefined
    let reply: { message?: string } | undefined
    try { reply = await r.setOfficial('owner-blk1', false) } catch (e) { error = String((e as Error).message) }
    const viewDuringLock = await r.rpc('owner-blk1', { kind: 'read' })
    const bridgeSays = r.service().officialBalanceEnabled()
    await r.turn(owner, 'second, after switching off')
    const paidAfterOff = byLine(r.calls, 'deepseek')
    db.exec('ROLLBACK')
    db.close()
    await new Promise(res => setTimeout(res, 400))
    const viewAfter = await r.rpc('owner-blk1', { kind: 'read' })
    expect(error).toBeUndefined()
    expect(reply?.message ?? '').toMatch(/官方余额已关闭，重启 DSH 也不会打开/)
    expect(officialOn(viewDuringLock.endpointPlan)).toBe(false)
    expect(bridgeSays, 'the bridge port says off at once').toBe(false)
    expect(paidAfterOff, 'no official call after the off').toBe(paidBefore)
    expect(officialOn(viewAfter.endpointPlan)).toBe(false)
    expect(await until(() => !officialOnDisk(r.stateDir), 20_000), 'the background retry wrote the off').toBe(true)
  }, 40_000)

  it('[HOLD] the bridge port and projection report the switch (0.2.25+ officialBalanceEnabled)', async () => {
    const r = await boot(call => text(call.model, 'ok'))
    await r.create('owner-port')
    expect(r.service().officialBalanceEnabled()).toBe(false)
    expect(r.service().project('owner-port').officialBalanceEnabled).toBe(false)
    await r.setOfficial('owner-port', true)
    expect(r.service().officialBalanceEnabled()).toBe(true)
    expect(r.service().project('owner-port').officialBalanceEnabled).toBe(true)
    await r.setOfficial('owner-port', false)
    expect(r.service().officialBalanceEnabled()).toBe(false)
  }, 30_000)
})

describe('0.2.27 settings carried into 0.3.0 · compaction-preset.json', () => {
  it('[HOLD] compaction-preset.json is read and changed', async () => {
    const r = await boot(call => text(call.model, 'ok'), {
      seed: dir => {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'compaction-preset.json'), JSON.stringify({ preset: 'compact' }))
      },
    })
    await r.create('owner-carry')
    const view = await r.rpc('owner-carry', { kind: 'read' })
    expect(view.compaction).toMatchObject({ preset: 'compact' })
    expect(view.compaction.declaredWindow).toBeGreaterThanOrEqual(128_000)
    expect(view.compaction.declaredWindow).toBeLessThanOrEqual(256_000)
    let updated = 0
    const stop = r.ctx.on('llm/models-updated', (provider: string) => { if (provider === LIVE_PROVIDER) updated++ })
    const next = await r.rpc('owner-carry', { kind: 'setCompactionPreset', preset: 'balanced' })
    stop()
    expect(next.compaction.preset).toBe('balanced')
    expect(updated, 'DSH is told to read the window again').toBe(1)
    expect(JSON.parse(readFileSync(join(r.stateDir, 'compaction-preset.json'), 'utf8'))).toEqual({ preset: 'balanced' })
  }, 30_000)
})
