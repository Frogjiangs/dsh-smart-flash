/** What the user last chose must survive a restart, also when the disk or another DSH is in the way. */
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { createSmartFlashOwner } from '../../../../subscription/gateway-owner.ts'
import { openGatewayState } from '../../../../subscription/gateway-state.ts'
import { ownerFixture, peer } from './fixture.ts'

// Another program that holds state.json open: Windows then refuses to rename over it, to delete it, or even to write it.
const held = vi.hoisted(() => ({ replace: false, write: false, read: false }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  const refuse = (path: unknown) => { if (String(path).endsWith('state.json')) throw Object.assign(Error('EPERM'), { code: 'EPERM' }) }
  return { ...fs,
    readFileSync: (path: string, opts: 'utf8') => { if (held.read) refuse(path); return fs.readFileSync(path, opts) },
    renameSync: (from: string, to: string) => { if (held.replace) refuse(to); fs.renameSync(from, to) },
    unlinkSync: (path: string) => { if (held.replace) refuse(path); fs.unlinkSync(path) },
    writeFileSync: (path: Parameters<typeof fs.writeFileSync>[0], ...rest: [never]) => { if (held.write) refuse(path); fs.writeFileSync(path, ...rest) },
  }
})
afterEach(() => { held.read = held.replace = held.write = false })

const status = { kind: 'gatewayStatus' } as const
const on = { kind: 'setGatewayEnabled', enabled: true } as const, off = { ...on, enabled: false }
const allow = { kind: 'setGatewayMeteredPools', allow: true } as const
type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const disk = (f: Fixture) => JSON.parse(readFileSync(join(f.root, 'gateway', 'state.json'), 'utf8'))
async function consented(options?: Parameters<typeof ownerFixture>[0]) {
  const f = await ownerFixture(options)
  await f.lines.verify('go')
  expect(await f.command(allow)).toMatchObject({ allowMeteredPools: true })
  return f
}
function boot(f: Fixture, deps: Partial<Fixture['deps']> = {}) {
  const owner = createSmartFlashOwner({ ...f.deps, ...deps })
  return { owner, read: () => owner.command(status, peer()) as Promise<any>, send: (cmd: typeof off) => owner.command(cmd, peer()) as Promise<any> }
}

it('a newer switch cannot be started manually, rewritten by consent or replaced by OFF', async () => {
  const f = await consented()
  const dir = join(f.root, 'gateway'), file = join(dir, 'state.json')
  const future = JSON.stringify({ ...disk(f), version: 2, newRule: true })
  await f.owner.stop()
  writeFileSync(file, future)
  const next = boot(f)
  try {
    const denied = { phase: 'error', errorCode: 'STORE_ERROR', enabled: false, allowMeteredPools: false }
    await vi.waitFor(async () => expect(await next.read()).toMatchObject(denied))
    expect(await next.send(on)).toMatchObject(denied)
    const state = openGatewayState(dir, () => {})
    try {
      expect(() => state.save({ enabled: true, consent: disk(f).consent })).toThrow('STORE_ERROR')
      expect(() => state.save({ enabled: true }, true)).toThrow('STORE_ERROR')
    } finally { state.close() }
    expect(await next.send(off)).toMatchObject({ ...denied, unsaved: 'off' })
    await next.owner.stop()
    expect(readFileSync(file, 'utf8')).toBe(future)
    const again = boot(f)
    try { await vi.waitFor(async () => expect(await again.read()).toMatchObject(denied)) }
    finally { await again.owner.stop() }
  } finally { await next.owner.stop(); await f.close() }
})

it.each(['newer version', 'unknown key', 'truncated JSON', 'hard link'])('stops live metered requests immediately on invalid switch data (%s)', async fault => {
  const f = await consented()
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    const file = join(f.root, 'gateway', 'state.json')
    if (fault === 'hard link') linkSync(file, join(f.root, 'linked.json'))
    else if (fault === 'truncated JSON') writeFileSync(file, '{"version":1,')
    else writeFileSync(file, JSON.stringify({ ...disk(f), ...(fault === 'newer version' ? { version: 2 } : { extra: true }) }))
    const original = readFileSync(file, 'utf8')
    await f.post(token).catch(() => undefined)
    expect(f.sent).toHaveLength(0)
    await vi.waitFor(async () => expect(await f.command(status)).toMatchObject({ phase: 'error', enabled: false, errorCode: 'STORE_ERROR' }))
    expect(readFileSync(file, 'utf8')).toBe(original)
  } finally { await f.close() }
})

it('refuses an empty pool from a newer version without changing a byte', async () => {
  const f = await ownerFixture({ off: true })
  try {
    const dir = join(f.root, 'gateway'), file = join(dir, 'pool.sqlite')
    mkdirSync(dir, { recursive: true })
    const db = new DatabaseSync(file)
    try { db.exec('PRAGMA user_version = 99') } finally { db.close() }
    const before = readFileSync(file)
    const denied = { phase: 'error', errorCode: 'STORE_ERROR', enabled: false }
    expect(await f.command(on)).toMatchObject(denied)
    expect(await f.command(status)).toMatchObject(denied)
    expect(readFileSync(file)).toEqual(before)
  } finally { await f.close() }
})

it('saves OFF and a withdrawn consent in place when the file cannot be replaced', async () => {
  for (const command of [off, { ...allow, allow: false }]) {
    const f = await consented()
    try {
      held.replace = true
      const now = await f.command(command)
      expect(now).toMatchObject({ allowMeteredPools: false, phase: command === off ? 'off' : 'running' })
      expect(now.unsaved).toBeUndefined()
      expect(disk(f)).toEqual({ version: 1, enabled: command !== off })
      held.replace = false
      await f.owner.stop()
      const next = boot(f)
      try {
        await sleep(80)
        await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: command === off ? 'off' : 'running', allowMeteredPools: false }))
      } finally { await next.owner.stop() }
    } finally { await f.close() }
  }
})

it('keeps a withdrawal pending even when the switch file cannot be read at the time of the click', async () => {
  const f = await consented()
  try {
    held.read = held.replace = held.write = true
    const result = await f.command({ ...allow, allow: false })
    expect(result).toMatchObject({ phase: 'error', unsaved: 'consent' })
    held.read = held.replace = held.write = false
    await f.owner.stop()
    expect(disk(f)).toEqual({ version: 1, enabled: true })
  } finally { held.read = held.replace = held.write = false; await f.close() }
})

it('says so while OFF is not saved, retries by itself and then settles', async () => {
  const f = await consented()
  try {
    held.replace = held.write = true
    expect(await f.command(off)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', enabled: false, reopens: true, unsaved: 'off' })
    expect(disk(f)).toHaveProperty('consent')
    held.replace = held.write = false
    await vi.waitFor(async () => expect(await f.command(status)).toMatchObject({ phase: 'off' }), 4000)
    expect(await f.command(status)).not.toHaveProperty('unsaved')
    expect(disk(f)).toEqual({ version: 1, enabled: false })
  } finally { await f.close() }
})

it('tries once more as the plugin unloads, and a replaced instance never writes later', async () => {
  for (const command of [off, { ...allow, allow: false }]) {
    const f = await consented()
    try {
      held.replace = held.write = true
      expect(await f.command(command)).toMatchObject({ phase: 'error', unsaved: command === off ? 'off' : 'consent' })
      held.replace = held.write = false
      f.end.abort()
      expect(disk(f)).toEqual({ version: 1, enabled: command !== off })
      writeFileSync(join(f.root, 'gateway', 'state.json'), '{"version":1,"enabled":true}')
      await sleep(1300)
      expect(disk(f)).toEqual({ version: 1, enabled: true })
    } finally { await f.close() }
  }
})

it('takes OFF while another DSH holds the gateway or the port is taken, and keeps it off after a restart', async () => {
  for (const busy of ['lock', 'port'] as const) {
    const f = await consented()
    const taken = busy === 'port' ? createServer().listen(0, '127.0.0.1') : undefined
    let deps = {}
    if (taken) {
      await new Promise(resolve => taken.once('listening', resolve))
      await f.owner.stop()
      deps = { port: (taken.address() as { port: number }).port }
    }
    const second = boot(f, deps)
    try {
      await vi.waitFor(async () => expect(await second.read()).toMatchObject({
        phase: 'error', errorCode: taken ? 'PORT_IN_USE' : 'OWNER_LOCKED', enabled: false, reopens: true }))
      const now = await second.send(off)
      expect(now).toMatchObject({ phase: 'off', enabled: false })
      expect(now).not.toHaveProperty('reopens')
      expect(disk(f)).toEqual({ version: 1, enabled: false })
      await f.owner.stop()
      taken?.close()
      const next = boot(f)
      try { await sleep(80); expect(await next.read()).toMatchObject({ phase: 'off', allowMeteredPools: false }) }
      finally { await next.owner.stop() }
    } finally { taken?.close(); await second.owner.stop(); await f.close() }
  }
})

it('opens by itself after another DSH that started at the same moment was writing the ledger', async () => {
  const f = await consented()
  await f.owner.stop()
  const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
  db.exec('BEGIN IMMEDIATE')
  const next = boot(f)
  try {
    await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'error', errorCode: 'OWNER_LOCKED', reopens: true }))
    db.exec('ROLLBACK')
    await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'running', allowMeteredPools: true }), 5000)
  } finally { db.close(); await next.owner.stop(); await f.close() }
})

it('OFF in a second DSH stops the listener in the first one before it sends again', async () => {
  const f = await consented(), other = boot(f)
  try {
    const { token } = await f.issue('pi', 'openai-chat')
    await vi.waitFor(async () => expect(await other.read()).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
    await other.send(off)
    await f.post(token).catch(() => undefined)
    expect(f.sent).toHaveLength(0)
    await vi.waitFor(async () => expect(await f.command(status)).toMatchObject({ phase: 'off' }))
    expect(disk(f)).toEqual({ version: 1, enabled: false })
  } finally { await other.owner.stop(); await f.close() }
})

it('an account change in the first DSH cannot undo OFF in a second DSH', async () => {
  const f = await consented(), other = boot(f)
  try {
    await vi.waitFor(async () => expect(await other.read()).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
    await other.send(off)
    const plan = f.lines.endpointPlan()
    plan.endpoints.find(e => e.id === 'go')!.enabled = false
    f.lines.save(plan)
    await f.command(status)
    expect(disk(f)).toEqual({ version: 1, enabled: false })
  } finally { await other.owner.stop(); await f.close() }
})

it.each(['retry', 'shutdown'])('a delayed withdrawal during %s must not re-enable what another DSH turned off', async when => {
  const f = await consented(), other = boot(f)
  try {
    await vi.waitFor(async () => expect(await other.read()).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
    held.replace = held.write = true
    expect(await f.command({ ...allow, allow: false })).toMatchObject({ unsaved: 'consent' })
    held.replace = held.write = false
    await other.send(off)
    if (when === 'shutdown') await f.owner.stop()
    else await vi.waitFor(async () => expect(await f.command(status)).not.toHaveProperty('unsaved'), 4000)
    expect(disk(f)).toEqual({ version: 1, enabled: false })
  } finally { held.replace = held.write = false; await other.owner.stop(); await f.close() }
})

it('OFF in a second DSH cancels an existing stream even if the first panel stays closed', async () => {
  const began = Promise.withResolvers<AbortSignal>(), resume = Promise.withResolvers<void>()
  const f = await consented({ transport: async function* (_, __, admit, signal) {
    if (!admit()) return
    began.resolve(signal)
    await resume.promise
  } }), other = boot(f)
  try {
    await vi.waitFor(async () => expect(await other.read()).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
    const { token } = await f.issue('pi', 'openai-chat')
    const pending = f.post(token).catch(() => undefined)
    const signal = await began.promise
    await other.send(off)
    await vi.waitFor(() => expect(signal.aborted).toBe(true), 2000)
    await pending
    expect(f.lines.seatsOut()).toBe(0)
  } finally { resume.resolve(); await other.owner.stop(); await f.close() }
})

it('a scan that holds the switch file for a moment does not cut off the connected tools, a lasting one does', async () => {
  const f = await consented()
  try {
    held.read = true
    expect(await f.command(status)).toMatchObject({ phase: 'running' })
    // The clock stops after the 1.5 seconds. A busy machine must not make a lasting one of it.
    const now = Date.now, end = now() + 1500
    Date.now = () => Math.min(now(), end)
    try {
      await sleep(1500)
      held.read = false
      expect(await f.command(status)).toMatchObject({ phase: 'running', allowMeteredPools: true })
    } finally { Date.now = now }
    held.read = true
    expect(await f.command(status)).toMatchObject({ phase: 'running' })
    await vi.waitFor(async () => expect(await f.command(status)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR' }), 8000)
  } finally { held.read = false; await f.close() }
})

it('saves OFF even while an earlier stop is still unfinished', async () => {
  const f = await consented()
  const closed = Promise.withResolvers<void>(), close = Server.prototype.close
  const slow = vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, done) {
    return close.call(this, () => { void closed.promise.then(() => done?.()) })
  })
  try {
    await f.owner.stop()
    expect(await f.command(status)).toMatchObject({ phase: 'error', errorCode: 'DRAIN_TIMEOUT', reopens: true })
    const now = await f.command(off)
    expect(now).toMatchObject({ phase: 'error', errorCode: 'DRAIN_TIMEOUT' })
    expect(now).not.toHaveProperty('reopens')
    expect(disk(f)).toEqual({ version: 1, enabled: false })
    closed.resolve()
    await sleep(0)
    expect(await f.command(status)).toMatchObject({ phase: 'off' })
    expect(await f.command(off)).toMatchObject({ phase: 'off' })
  } finally { closed.resolve(); slow.mockRestore(); await f.close() }
})

it('preserves STORE_ERROR when OFF fails to save and a timed-out close drains within five turns', async () => {
  const f = await consented()
  const close = Server.prototype.close
  const slow = vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, done) {
    return close.call(this, () => { setImmediate(() => setImmediate(() => done?.())) })
  })
  try {
    held.replace = held.write = true
    const replyPromise = f.command(off)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 860)
    expect(await replyPromise).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', unsaved: 'off' })
    held.replace = held.write = false
    await vi.waitFor(async () => expect(await f.command(status)).toMatchObject({ phase: 'off' }), 4000)
    expect(disk(f)).toEqual({ version: 1, enabled: false })
  } finally { held.replace = held.write = false; slow.mockRestore(); await f.close() }
})

it('does not open after an older version ran the gateway, even while that cannot be written down', async () => {
  const f = await consented()
  try {
    await f.owner.stop()
    const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
    db.exec('UPDATE pool_meta SET epoch=epoch+1')
    db.close()
    held.replace = held.write = true
    const next = boot(f)
    try {
      await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'error', enabled: false, unsaved: 'off' }))
      expect(disk(f)).toHaveProperty('consent')
      held.replace = held.write = false
      await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'off' }), 5000)
      expect(disk(f)).toEqual({ version: 1, enabled: false })
    } finally { await next.owner.stop() }
  } finally { held.replace = held.write = false; await f.close() }
})

it('saves the withdrawal of a single account in place too, and keeps the other one', async () => {
  const f = await consented()
  const turn = (enabled: boolean) => { const plan = f.lines.endpointPlan(); plan.endpoints.find(e => e.id === 'ollama')!.enabled = enabled; f.lines.save(plan) }
  try {
    turn(true)
    await f.lines.verify('ollama')
    expect(await f.command({ ...allow, accounts: ['ollama'] })).toMatchObject({ allowMeteredPools: true })
    expect(Object.keys(disk(f).consent)).toHaveLength(2)
    held.replace = true
    turn(false)
    expect(await f.command(status)).toMatchObject({ phase: 'running', allowMeteredPools: true })
    expect(Object.keys(disk(f).consent)).toHaveLength(1)
    turn(true)
    expect(await f.command(status)).toMatchObject({ allowMeteredPools: true, meteredPending: [{ id: 'ollama' }] })
    // Neither a new file nor the old one can be written: nothing is sent any more until the disk has it.
    held.replace = false
    await f.lines.verify('ollama')
    expect((await f.command({ ...allow, accounts: ['ollama'] })).meteredPending).toBeUndefined()
    held.replace = held.write = true
    turn(false)
    await vi.waitFor(async () => expect(await f.command(status)).toMatchObject({ phase: 'error', unsaved: 'consent', models: [] }))
    held.replace = held.write = false
    await vi.waitFor(() => expect(Object.keys(disk(f).consent)).toHaveLength(1), 5000)
  } finally { held.replace = held.write = false; await f.close() }
})

it('does not let a late account check write ON over a fresh OFF', async () => {
  const f = await consented()
  const resume = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>()
  await f.owner.stop()
  // The keys are read again at startup. This one belongs to someone else by now, so its consent is withdrawn, but only after OFF.
  f.deps.resolveCredential = async () => { asked.resolve(); await resume.promise; return { value: 'offline-key-other' } }
  const next = boot(f)
  try {
    await asked.promise
    expect(await next.send(off)).toMatchObject({ phase: 'off' })
    resume.resolve()
    await sleep(20)
    expect(disk(f)).toEqual({ version: 1, enabled: false })
  } finally { resume.resolve(); await next.owner.stop(); await f.close() }
})

it('waits out a taken port or lock at startup, reads the switch again each time and stops once the user acts', async () => {
  const f = await consented()
  const waiting = boot(f)
  try {
    await vi.waitFor(async () => expect(await waiting.read()).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
    await f.owner.stop()
    await vi.waitFor(async () => expect(await waiting.read()).toMatchObject({ phase: 'running', allowMeteredPools: true }), 5000)

    // The other DSH turned the gateway off before it quit: this one must not open it.
    const third = boot(f)
    try {
      await vi.waitFor(async () => expect(await third.read()).toMatchObject({ errorCode: 'OWNER_LOCKED' }))
      await waiting.send(off)
      await vi.waitFor(async () => expect(await third.read()).toMatchObject({ phase: 'off' }), 5000)
      expect(existsSync(join(f.root, 'gateway', 'pool.sqlite.lock'))).toBe(false)
    } finally { await third.owner.stop() }
  } finally { await waiting.owner.stop(); await f.close() }

  const g = await ownerFixture()
  const taken = createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => taken.once('listening', resolve))
  await g.owner.stop()
  const port = (taken.address() as { port: number }).port, a = boot(g, { port }), b = boot(g, { port })
  try {
    await vi.waitFor(async () => expect(await a.read()).toMatchObject({ phase: 'error' }))
    await b.send(off)
    await a.send(on)
    taken.close()
    await sleep(1500)
    // The user's own click failed. Only they start it again.
    expect(await a.read()).toMatchObject({ phase: 'error', errorCode: 'PORT_IN_USE' })
  } finally { taken.close(); await a.owner.stop(); await b.owner.stop(); await g.close() }
})
