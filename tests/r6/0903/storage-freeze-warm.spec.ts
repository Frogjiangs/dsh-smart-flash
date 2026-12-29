import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { createKeepWarmConfig } from '../../../subscription/host-runtime-helpers.ts'
import { createGatewayWarmer, noWarmth } from '../../../subscription/gateway-warmer.ts'

vi.unmock('../../../subscription/profiles/cache-life.ts')
const race = vi.hoisted(() => ({ pending: '', code: '' }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, rmdirSync(path: string) {
    if (path === race.pending) {
      fs.rmdirSync(path) // The other DSH has finished its OFF.
      if (race.code === 'EPERM') throw Object.assign(Error('delete pending'), { code: race.code })
    }
    fs.rmdirSync(path)
  } }
})
const dirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  race.pending = ''
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'sf-switch-'))
  dirs.push(root)
  const v2 = join(root, 'smart-flash-v2')
  const load = () => createKeepWarmConfig(root, v2)
  return { root, load, ...load() }
}

it.each(['ENOENT', 'EPERM'])('another OFF removing the pending directory before us is harmless (%s)', code => {
  const f = setup()
  race.code = code
  race.pending = f.keepWarmOffFile + '.pending'
  f.saveKeepWarm(false)
  expect(f.load().readKeepWarmState()).toEqual({ on: false, offEpoch: 1 })
})

it('repeated repairs on a frozen clock move past every generation seen by a sleeping peer', () => {
  vi.useFakeTimers()
  const f = setup()
  let last = 0
  for (let i = 0; i < 5; i++) {
    f.load().saveKeepWarm(false)
    f.load().saveKeepWarm(true)
    const before = f.load().readKeepWarmState().offEpoch
    expect(before).toBeGreaterThan(last)
    writeFileSync(f.keepWarmOffFile, '{')
    expect(f.load().initialEnabled).toBe(false)
    f.load().saveKeepWarm(true)
    last = f.load().readKeepWarmState().offEpoch
    expect(last).toBeGreaterThan(before)
  }
})

it('explicit repair never replaces a future OFF record or treats an optimistic backup as current', () => {
  const f = setup()
  f.saveKeepWarm(false)
  f.saveKeepWarm(true)
  const future = '{"version":2,"offEpoch":12,"later":true}'
  writeFileSync(f.keepWarmOffFile, future)
  expect(f.load().initialEnabled).toBe(false)
  expect(() => f.load().saveKeepWarm(true)).toThrow()
  expect(() => f.load().saveKeepWarm(false)).toThrow()
  expect(readFileSync(f.keepWarmOffFile, 'utf8')).toBe(future)
})

it('invalid or missing OFF data stays closed until a manual choice, even with a valid backup', () => {
  const f = setup()
  f.saveKeepWarm(false)
  f.saveKeepWarm(true)
  for (const bad of ['', 'null', '{"offEpoch":0}', '{"offEpoch":"2"}', '{"offEpoch":1e50}', undefined]) {
    writeFileSync(f.keepWarmOffFile + '.bak', '{"offEpoch":7}')
    if (bad === undefined) rmSync(f.keepWarmOffFile)
    else writeFileSync(f.keepWarmOffFile, bad)
    expect(f.load().readKeepWarmState()).toEqual({ on: false, offEpoch: -1 })
    f.load().saveKeepWarm(true)
    expect(f.load().initialEnabled).toBe(true)
    expect(f.load().readKeepWarmState().offEpoch).toBeGreaterThan(8)
  }
})

it('an actual cleanup failure remains unsaved and blocks a peer reopen', () => {
  const f = setup()
  const pending = f.keepWarmOffFile + '.pending'
  mkdirSync(pending, { recursive: true })
  writeFileSync(join(pending, 'blocked'), '1')
  expect(() => f.saveKeepWarm(false)).toThrow()
  expect(() => f.load().saveKeepWarm(true)).toThrow()
  expect(f.load().initialEnabled).toBe(false)
})

it.each(['lookup', 'admit'])('requires-proof rejects a mismatch at %s even for a non-mixed warmer', async stage => {
  vi.useFakeTimers()
  const end = new AbortController()
  const row = { ep: { id: 'one', route: 'go' }, ref: 'REF', target: { model: 'flash' },
    mixed: false, product: { billingBoundary: 'requires-proof', credentialKind: 'bearer' } }
  const matchesCredential = vi.fn(() => false).mockReturnValueOnce(stage === 'admit'), admit = vi.fn(() => true)
  const warmer = createGatewayWarmer({
    lines: { refreshGatewayMeter: async () => {}, tryGatewaySeat: () => ({}) } as never,
    resolveCredential: async () => ({ value: 'replacement' }), ready: () => true, on: () => true,
    nextSeat: () => 'seat', stats: noWarmth(),
    async *transport(_body, _binding, allowed) { allowed() },
  }, { candidates: () => [row], matchesCredential } as never,
  { reserve: () => ({ admit, finish() {} }) } as never, end.signal)
  try {
    for (let i = 0; i < 2; i++) {
      const turn = warmer.begin({ session: { scope: 'test' }, affinity: { kind: 'session-hint', key: 'test' },
        tools: [{}], messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'hello' }] }] } as never)
      turn.stage(row as never, {})
      turn.answered({ input: 40_000 }, 'stop')
      turn.end()
      await vi.advanceTimersByTimeAsync(11_000)
    }
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(matchesCredential).toHaveBeenCalledWith(row, 'replacement')
    expect(matchesCredential).toHaveBeenCalledTimes(stage === 'admit' ? 2 : 1)
    expect(admit).not.toHaveBeenCalled()
  } finally { end.abort() }
})

it('reads legacy preferences without migration, writes only an inert v2 plan and patches unknown fields in place', () => {
  const f = setup()
  const legacy = join(f.root, 'keep-warm.json')
  writeFileSync(legacy, '{"on":false}')
  expect(f.load().initialEnabled).toBe(false)
  expect(existsSync(f.keepWarmFile)).toBe(false)
  f.saveKeepWarm(true)
  const raw = () => JSON.parse(readFileSync(f.keepWarmFile, 'utf8'))
  expect(raw().schemaVersion).toBe(2)
  expect(raw().plan.endpoints.every((e: { enabled: boolean }) => !e.enabled)).toBe(true)
  expect(f.load().initialEnabled).toBe(true)
  writeFileSync(f.keepWarmFile, JSON.stringify({ ...raw(), extra: 2, keepWarm: { on: true, extra: 3 } }))
  f.load().saveKeepWarm(false)
  expect(raw()).toMatchObject({ extra: 2, keepWarm: { on: false, extra: 3 } })
  expect(readFileSync(legacy, 'utf8')).toBe('{"on":false}')
  const future = JSON.stringify({ ...raw(), schemaVersion: 3, next: true })
  writeFileSync(f.keepWarmFile, future)
  expect(f.load().initialEnabled).toBe(false)
  expect(() => f.load().saveKeepWarm(true)).toThrow()
  expect(readFileSync(f.keepWarmFile, 'utf8')).toBe(future)
  expect(JSON.parse(readFileSync(f.keepWarmFile, 'utf8')).next).toBe(true)
})

it.each(['missing','torn'])('an OFF survives %s config even when the last backup was ON', damage => {
  const f = setup()
  f.saveKeepWarm(true)
  f.saveKeepWarm(false)
  const backup = readFileSync(f.keepWarmFile + '.bak', 'utf8')
  expect(JSON.parse(backup).keepWarm.on).toBe(true)
  if (damage === 'missing') rmSync(f.keepWarmFile)
  else writeFileSync(f.keepWarmFile, '{')
  expect(f.load().initialEnabled).toBe(false)
  expect(readFileSync(f.keepWarmFile + '.bak', 'utf8')).toBe(backup)
  f.load().saveKeepWarm(true)
  expect(f.load().initialEnabled).toBe(true)
})
