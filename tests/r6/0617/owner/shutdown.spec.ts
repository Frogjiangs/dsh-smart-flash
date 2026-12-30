import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { Server } from 'node:http'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createSmartFlashOwner } from '../../../../subscription/gateway-owner.ts'
import { gatewayRefusal } from '../../../../subscription/harness/error-hints.mjs'
import { lockPathFor } from '../../../../subscription/harness/pool-lock.mjs'
import { PoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { stopwatch } from '../../clock.ts'
import { ownerFixture, peer } from './fixture.ts'

const on = { kind: 'setGatewayEnabled', enabled: true } as const
const off = { ...on, enabled: false }
async function listen(port = 0) {
  const server = createServer().listen({ port, host: '127.0.0.1', exclusive: true })
  await once(server, 'listening')
  return { port: (server.address() as { port: number }).port, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

describe('cancel and drain', () => {
  it('applies the latest switch command while a previous listener is draining', async () => {
    const f = await ownerFixture()
    try {
      const stop = f.command(off)
      const restart = f.command(on)
      await stop
      expect(await restart).toMatchObject({ phase: 'running', allowMeteredPools: false })
      await Promise.all([f.command(off), f.command(on), f.command(off)])
      expect(await f.command({ kind: 'gatewayStatus' })).toMatchObject({ phase: 'off' })
    } finally { await f.close() }
  })

  it('keeps the original port across a restart even if another test suite starts in the same lane', async () => {
    // Vitest processes have separate module caches but can have the same pool ID and starting slot.
    const sameLane = async () => {
      vi.resetModules()
      const seed = vi.spyOn(Math, 'random').mockReturnValue(0.38)
      try { return (await import('./fixture.ts')).ownerFixture }
      finally { seed.mockRestore() }
    }
    const a = await (await sameLane())()
    try {
      const port = a.initial.port
      expect(a.initial.phase).toBe('running')
      expect((await a.command(off)).phase).toBe('off')
      const b = await (await sameLane())()
      try {
        expect(b.initial.phase).toBe('running')
        expect(await a.command(on)).toMatchObject({ phase: 'running', port })
        expect(b.initial.port).not.toBe(port)
      } finally { await b.close() }
    } finally { await a.close(); vi.resetModules() }
  })

  it('does not fall back to another port or take over another live owner', async () => {
    const taken = await listen()
    const f = await ownerFixture({ port: taken.port })
    try {
      expect(f.initial).toMatchObject({ phase: 'error', errorCode: 'PORT_IN_USE', enabled: false })
      await taken.close()
      const started = await f.command(on)
      expect(started.port).toBe(taken.port)
      const other = createSmartFlashOwner({ ...f.deps, port: 0 })
      expect(await other.command(on, peer())).toMatchObject({ phase: 'error', errorCode: 'OWNER_LOCKED' })
      await f.command(off)
      expect(await other.command(on, peer())).toMatchObject({ phase: 'running' })
      await other.stop()
      await (await listen(taken.port)).close()
    } finally { await taken.close(); await f.close() }
  })

  it('makes OFF win during bind, observes peer cancellation and can start cleanly', async () => {
    const f = await ownerFixture({ off: true })
    try {
      const start = f.command(on)
      const stopping = f.command(off)
      await Promise.all([start, stopping])
      expect(await f.command({ kind: 'gatewayStatus' })).toMatchObject({ phase: 'off' })
      const controller = new AbortController()
      const abandoned = f.owner.command(on, { ...peer(), signal: controller.signal })
      controller.abort()
      await expect(abandoned).rejects.toThrow()
      await f.owner.stop()
      expect(await f.command(on)).toMatchObject({ phase: 'running', leases: { held: 0, active: 0, uncertain: 0 } })
    } finally { await f.close() }
  })

  it('closes slow uploads and uncooperative streams, cancels reads and releases the lock before resolving', async () => {
    const started = Promise.withResolvers<void>(), stalled = Promise.withResolvers<void>()
    let reading: AbortSignal | undefined, sending: AbortSignal | undefined
    const f = await ownerFixture({
      checks: { nano: async (_, signal) => { reading = signal; await stalled.promise; throw Error('late') } },
      transport: async function* (_, __, admit, signal) {
        if (!admit()) return
        sending = signal
        started.resolve()
        await stalled.promise
        yield Buffer.from('late')
      },
    })
    const socket = connect(f.initial.port, '127.0.0.1')
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      await once(socket, 'connect')
      socket.write('POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:' + f.initial.port
        + '\r\nAuthorization: Bearer ' + token + '\r\nContent-Length: 9999\r\n\r\n{')
      const pending = f.post(token).catch(() => undefined)
      await started.promise
      const took = stopwatch()
      const first = f.owner.stop()
      expect(f.owner.stop()).toBe(first)
      expect(f.lines.seatsOut()).toBe(0)
      expect(reading?.aborted).toBe(true)
      expect(sending?.aborted).toBe(true)
      await first
      expect(took()).toBeLessThan(1000)
      const reply = await pending
      expect(reply?.status).toBe(503)
      expect((await reply!.json()).error).toMatchObject({ code: 'upstream_error', message: gatewayRefusal('closing') })
      expect(f.lines.hasLinesWatchers()).toBe(false)
      expect(existsSync(lockPathFor(join(f.root, 'gateway', 'pool.sqlite'))!)).toBe(false)
      expect(await f.command({ kind: 'gatewayStatus' })).toMatchObject({ phase: 'off' })
      await (await listen(f.initial.port)).close()
      expect(await f.command(on)).toMatchObject({ phase: 'running', leases: { held: 0, active: 0, uncertain: 0 } })
      f.end.abort()
      await f.owner.stop()
      await expect(f.command(on)).rejects.toThrow()
    } finally { stalled.resolve(); socket.destroy(); await f.close() }
  })

  it('keeps WAL open for a bounded settlement retry and preserves uncertain attempts on a failed drain', async () => {
    for (const blocked of [false, true]) {
      const gate = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
      const f = await ownerFixture({ transport: async function* (_, __, admit) {
        if (!admit()) return
        gate.resolve()
        await release.promise
        yield Buffer.from('late')
      } })
      const db = new DatabaseSync(join(f.root, 'gateway', 'pool.sqlite'))
      try {
        const { token } = await f.issue('hermes', 'openai-chat')
        const pending = f.post(token).catch(() => undefined)
        await gate.promise
        db.exec('BEGIN IMMEDIATE')
        const took = stopwatch()
        const stopping = f.owner.stop()
        expect(f.lines.seatsOut()).toBe(0)
        // The first try has failed by now. Only another one can settle it.
        if (!blocked) db.exec('ROLLBACK')
        await stopping
        expect(took()).toBeLessThan(1000)
        if (blocked) db.exec('ROLLBACK')
        const state = await f.command({ kind: 'gatewayStatus' })
        if (blocked) expect(state.errorCode).toBe('STORE_ERROR')
        else expect(state.phase).toBe('off')
        expect((await f.command(on)).leases).toEqual({ held: 0, active: 0, uncertain: blocked ? 1 : 0 })
        await pending
      } finally { db.close(); release.resolve(); await f.close() }
    }
  })

  it('is off, not timed out, when the computer slept while it was switching off', async () => {
    const started = Promise.withResolvers<void>()
    const f = await ownerFixture({ transport: async function* (_, __, admit, signal) {
      if (!admit()) return
      started.resolve()
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      yield Buffer.from('late')
    } })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const pending = f.post(token).catch(() => undefined)
      await started.promise
      const reply = f.command(off)
      // Nothing of ours runs for longer than the whole time limit.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900)
      expect(await reply).toMatchObject({ phase: 'off', enabled: false })
      expect((await f.command({ kind: 'gatewayStatus' })).errorCode).toBeUndefined()
      await pending
      expect(await f.command(on)).toMatchObject({ phase: 'running', leases: { held: 0, active: 0, uncertain: 0 } })
    } finally { await f.close() }
  })

  it('leaves pre-existing DSH quota work untouched', async () => {
    let signal: AbortSignal | undefined
    const stalled = Promise.withResolvers<void>()
    const f = await ownerFixture({ off: true, checks: { nano: async (_, s) => { signal = s; await stalled.promise; throw Error('offline') } } })
    try {
      const own = f.lines.verify('nano').catch(() => {})
      await f.command(on)
      await f.command(off)
      expect(signal?.aborted).toBe(false)
      stalled.resolve()
      await own
    } finally { stalled.resolve(); await f.close() }
  })

  it('does not let a stale OFF after late drain overwrite starting or boot a second owner', async () => {
    const f = await ownerFixture()
    const closed = Promise.withResolvers<void>(), origClose = Server.prototype.close
    const closeSpy = vi.spyOn(Server.prototype, 'close').mockImplementation(function (this: Server, done) {
      return origClose.call(this, () => { void closed.promise.then(() => done?.()) })
    })
    try {
      await f.owner.stop()
      expect((await f.command({ kind: 'gatewayStatus' })).errorCode).toBe('DRAIN_TIMEOUT')
      closeSpy.mockRestore()
      closed.resolve()
      await new Promise(resolve => setImmediate(resolve))
      const allowBind = Promise.withResolvers<void>(), origListen = Server.prototype.listen
      let held = false
      const listenSpy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: any[]) {
        if (!held) { held = true; void allowBind.promise.then(() => (origListen as any).apply(this, args)); return this }
        return (origListen as any).apply(this, args)
      })
      const bootSpy = vi.spyOn(PoolStore.prototype, 'bootOwner')
      try {
        const pOff = f.owner.command(off, peer())
        const pOn1 = f.owner.command(on, peer())
        await pOff
        const pOn2 = f.owner.command(on, peer())
        allowBind.resolve()
        await Promise.all([pOn1, pOn2])
        expect(bootSpy).toHaveBeenCalledTimes(1)
        expect(await f.command({ kind: 'gatewayStatus' })).toMatchObject({ phase: 'running' })
      } finally { allowBind.resolve(); listenSpy.mockRestore(); bootSpy.mockRestore() }
      await f.owner.stop()
      expect(existsSync(lockPathFor(join(f.root, 'gateway', 'pool.sqlite'))!)).toBe(false)
    } finally { closed.resolve(); closeSpy.mockRestore(); await f.close() }
  })
})
