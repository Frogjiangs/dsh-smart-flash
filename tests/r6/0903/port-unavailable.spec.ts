/** Windows refuses a reserved port with EACCES, the code a protected file gives too. Only the port may be reported as the port. */
import { existsSync, readFileSync } from 'node:fs'
import { Server } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../../subscription/client-i18n.ts'
import { errorKey, gt } from '../../../subscription/client-gateway-i18n.ts'
import { createSmartFlashOwner } from '../../../subscription/gateway-owner.ts'
import { ownerFixture, peer } from '../0617/owner/fixture.ts'

const locked = vi.hoisted(() => ({ call: '', file: '', hits: 0 }))
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  const guard = <A extends unknown[], R>(call: string, run: (...args: A) => R, at = 0) => (...args: A): R => {
    if (locked.call === call && String(args[at]).endsWith(locked.file)) {
      locked.hits++
      throw Object.assign(Error(`EACCES: permission denied, ${call}`), { code: 'EACCES', errno: -4092, syscall: call })
    }
    return run(...args)
  }
  return { ...fs,
    openSync: guard('open', fs.openSync), readFileSync: guard('read', fs.readFileSync),
    lstatSync: guard('lstat', fs.lstatSync), renameSync: guard('rename', fs.renameSync, 1),
  }
})
afterEach(() => { vi.restoreAllMocks(); locked.call = locked.file = ''; locked.hits = 0; setLocale('zh') })

const status = { kind: 'gatewayStatus' } as const
const on = { kind: 'setGatewayEnabled', enabled: true } as const, off = { ...on, enabled: false }
type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const disk = (f: Fixture) => JSON.parse(readFileSync(join(f.root, 'gateway', 'state.json'), 'utf8'))
const lockFile = (f: Fixture) => join(f.root, 'gateway', 'pool.sqlite.lock')

/** Refuses the next `times` listeners the way Node reports it. No port or system setting is touched. */
function refuse(times: number, syscall = 'listen') {
  const real = Server.prototype.listen, asked: { host: string; port: number; exclusive: boolean }[] = []
  let left = times
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server, ...args: any[]) {
    const { host, port, exclusive, signal } = args[0]
    asked.push({ host, port, exclusive })
    if (left <= 0) return Reflect.apply(real, this, args)
    left--
    const error = Object.assign(Error(`listen EACCES: permission denied ${host}:${port}`), { code: 'EACCES', errno: -4092, syscall, address: host, port })
    // Node looks the host up first, and gives up quietly when the server was closed in the meantime.
    process.nextTick(() => { if (!signal?.aborted) process.nextTick(() => this.emit('error', error)) })
    return this
  })
  return { asked, free: () => { left = 0 } }
}
async function freePort() {
  const server = createServer()
  await new Promise<void>(resolve => { server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, resolve) })
  const { port } = server.address() as { port: number }
  await new Promise(resolve => server.close(resolve))
  return port
}
function boot(f: Fixture, port: number) {
  const owner = createSmartFlashOwner({ ...f.deps, port })
  return { owner, read: () => owner.command(status, peer()) as Promise<any>, send: (cmd: typeof off) => owner.command(cmd, peer()) as Promise<any> }
}
/** A gateway that was on with a confirmed account when DSH closed. */
async function closedWhileOn() {
  const f = await ownerFixture()
  await f.lines.verify('go')
  expect(await f.command({ kind: 'setGatewayMeteredPools', allow: true })).toMatchObject({ allowMeteredPools: true })
  await f.owner.stop()
  return f
}

describe('a port the system refuses', () => {
  it('is reported as the port, tries no other address, and works again once the port is free', async () => {
    const port = await freePort(), ports = refuse(Infinity), f = await ownerFixture({ port })
    try {
      expect(f.initial).toMatchObject({ phase: 'error', errorCode: 'PORT_IN_USE', enabled: false, leases: { held: 0, active: 0, uncertain: 0 } })
      expect(f.initial).not.toHaveProperty('unsaved')
      expect(ports.asked).toEqual([{ host: '127.0.0.1', port, exclusive: true }])
      expect(existsSync(lockFile(f))).toBe(false)
      await expect(f.issue('pi', 'openai-chat')).rejects.toThrow('GATEWAY_OFF')
      const stopped = await f.command(off)
      expect(stopped).toMatchObject({ phase: 'off', enabled: false })
      expect(stopped).not.toHaveProperty('errorCode')
      expect(await f.command(on)).toMatchObject({ phase: 'error', errorCode: 'PORT_IN_USE' })
      ports.free()
      expect(await f.command(on)).toMatchObject({ phase: 'running', port, allowMeteredPools: false })
      expect(new Set(ports.asked.map(a => a.host + ':' + a.port))).toEqual(new Set(['127.0.0.1:' + port]))
      expect(f.sent).toEqual([])
    } finally { await f.close() }
  })

  it('lets the shared test fixture move on to its next port', async () => {
    const ports = refuse(1), f = await ownerFixture()
    try {
      expect(f.initial).toMatchObject({ phase: 'running', port: ports.asked[1]!.port })
      expect(ports.asked).toHaveLength(2)
      expect(ports.asked[1]!.port).not.toBe(ports.asked[0]!.port)
    } finally { await f.close() }
  })

  it('opens by itself after a restart once the port is free, with the same confirmed accounts', async () => {
    const f = await closedWhileOn(), saved = disk(f), port = await freePort(), ports = refuse(1), next = boot(f, port)
    try {
      await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'error', errorCode: 'PORT_IN_USE', enabled: false, reopens: true }))
      expect(disk(f)).toEqual(saved)
      await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'running', port, allowMeteredPools: true }), 5000)
      expect(ports.asked).toHaveLength(2)
      expect(disk(f)).toEqual(saved)
    } finally { await next.owner.stop(); await f.close() }
  })

  it('stays off when the user turns it off while it waits for the port', async () => {
    const f = await closedWhileOn(), ports = refuse(Infinity), next = boot(f, await freePort())
    try {
      await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'error', errorCode: 'PORT_IN_USE', reopens: true }))
      const now = await next.send(off), tries = ports.asked.length
      expect(now).toMatchObject({ phase: 'off', enabled: false })
      expect(now).not.toHaveProperty('reopens')
      expect(disk(f)).toEqual({ version: 1, enabled: false })
      ports.free()
      await sleep(1300)
      expect(await next.read()).toMatchObject({ phase: 'off', allowMeteredPools: false })
      expect(ports.asked).toHaveLength(tries)
    } finally { await next.owner.stop(); await f.close() }
  })

  it('lets OFF win while the refused listener is still opening', async () => {
    refuse(Infinity)
    const f = await ownerFixture({ off: true })
    try {
      await Promise.all([f.command(on), f.command(off)])
      const now = await f.command(status)
      expect(now).toMatchObject({ phase: 'off', enabled: false })
      expect(now).not.toHaveProperty('errorCode')
      expect(existsSync(lockFile(f))).toBe(false)
    } finally { await f.close() }
  })
})

describe('any other refused access', () => {
  // The last one fails after the listener is open, when the switch is saved.
  it.each([
    ['open', 'pool.sqlite.lock', 0], ['lstat', 'gateway', 0], ['lstat', 'clients.json', 0], ['rename', 'state.json', 1],
  ] as const)('stays a storage error (%s %s)', async (call, file, listeners) => {
    const ports = refuse(0), f = await ownerFixture({ off: true })
    try {
      f.deps.port = await freePort()
      Object.assign(locked, { call, file })
      expect(await f.command(on)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', enabled: false })
      expect(locked.hits).toBeGreaterThan(0)
      expect(ports.asked).toHaveLength(listeners)
      locked.call = ''
      expect(await f.command(on)).toMatchObject({ phase: 'running', port: f.deps.port })
    } finally { locked.call = ''; await f.close() }
  })

  it.each(['open', 'connect', ''])('is not called the port while the listener opens (syscall "%s")', async syscall => {
    const f = await ownerFixture({ off: true }), ports = refuse(1, syscall)
    try {
      expect(await f.command(on)).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', enabled: false })
      expect(ports.asked).toHaveLength(1)
    } finally { await f.close() }
  })

  it('does not make a saved gateway retry by itself', async () => {
    const f = await closedWhileOn(), ports = refuse(0)
    Object.assign(locked, { call: 'open', file: 'pool.sqlite.lock' })
    const next = boot(f, await freePort())
    try {
      await vi.waitFor(async () => expect(await next.read()).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR', reopens: true }))
      locked.call = ''
      await sleep(1300)
      expect(await next.read()).toMatchObject({ phase: 'error', errorCode: 'STORE_ERROR' })
      expect(ports.asked).toEqual([])
    } finally { locked.call = ''; await next.owner.stop(); await f.close() }
  })
})

it('tells the user what to do without asking them to end a process they do not know', () => {
  const say = () => gt(errorKey('PORT_IN_USE'), { port: 18432 })
  expect(say()).toMatch(/^端口 18432 .*占用.*系统保留.*另一个 DSH .*关闭网关.*重试/)
  expect(say()).not.toMatch(/磁盘|权限|记录|结束进程|重启电脑/)
  setLocale('en')
  expect(say()).toMatch(/^Port 18432 .*in use or reserved.*another DSH .*turn off its gateway.*retrying/)
  expect(say()).not.toMatch(/disk|permission|record|kill|restart the computer/i)
})
