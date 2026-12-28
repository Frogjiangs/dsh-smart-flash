/** Going back to an older version and off there: the saved switch, which that version does not know, must not open the gateway again later. */
import { readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { createSmartFlashOwner } from '../../../../subscription/gateway-owner.ts'
import { openPoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { ownerFixture, peer } from './fixture.ts'

type Fixture = Awaited<ReturnType<typeof ownerFixture>>
const status = { kind: 'gatewayStatus' } as const, on = { kind: 'setGatewayEnabled', enabled: true } as const
const file = (f: Fixture) => join(f.root, 'gateway', 'state.json'), pool = (f: Fixture) => join(f.root, 'gateway', 'pool.sqlite')
const disk = (f: Fixture) => JSON.parse(readFileSync(file(f), 'utf8'))
function sql(f: Fixture, text: string) {
  const db = new DatabaseSync(pool(f))
  try { db.exec(text) } finally { db.close() }
}
/** All that 0.6.18 and 0.8.0 do to these files when they open the gateway. Closing it leaves nothing behind. */
const olderStart = (f: Fixture) => sql(f, 'UPDATE pool_meta SET epoch=epoch+1, revision=revision+1')
/** The gateway was on, with consent, and DSH has quit. */
async function quit() {
  const f = await ownerFixture()
  await f.lines.verify('go')
  expect(await f.command({ kind: 'setGatewayMeteredPools', allow: true })).toMatchObject({ allowMeteredPools: true })
  await f.owner.stop()
  return f
}
async function boot(f: Fixture, port?: number) {
  const owner = createSmartFlashOwner({ ...f.deps, port: port ?? 0 })
  const read = (): Promise<any> => owner.command(status, peer())
  await vi.waitFor(async () => expect((await read()).phase).toMatch(/off|running|error/))
  await sleep(20)
  await vi.waitFor(async () => expect((await read()).phase).toMatch(/off|running|error/))
  return { owner, read, send: (cmd: unknown): Promise<any> => owner.command(cmd, peer()) }
}
const restored = { phase: 'running', allowMeteredPools: true }

it('stays off, and forgets the consent, once an older version has run the gateway', async () => {
  const f = await quit()
  try {
    olderStart(f)
    const back = await boot(f)
    try {
      expect(await back.read()).toMatchObject({ phase: 'off', enabled: false })
      expect((await back.read()).reopens).toBeUndefined()
      expect(disk(f)).toEqual({ version: 1, enabled: false })
      // Turned on again here, it is remembered again. The consent has to be given again.
      expect(await back.send(on)).toMatchObject({ phase: 'running', allowMeteredPools: false })
    } finally { await back.owner.stop() }
    const next = await boot(f)
    try { expect(await next.read()).toMatchObject({ phase: 'running', allowMeteredPools: false }) }
    finally { await next.owner.stop() }
  } finally { await f.close() }
})

it('restores after any number of starts of its own that went wrong half way', async () => {
  const f = await quit(), taken = createServer().listen(0, '127.0.0.1')
  await new Promise(resolve => taken.once('listening', resolve))
  try {
    // Killed right after it took the ledger, before it could write or open anything else.
    for (let n = 0; n < 3; n++) { const p = openPoolStore(pool(f)); expect(p.bootOwner(Date.now())).toHaveProperty('epoch'); p.close() }
    // The port was taken, again and again.
    const port = (taken.address() as { port: number }).port
    for (let n = 0; n < 2; n++) { const b = await boot(f, port); expect(await b.read()).toMatchObject({ errorCode: 'PORT_IN_USE', reopens: true }); await b.owner.stop() }
    const next = await boot(f)
    try { await vi.waitFor(async () => expect(await next.read()).toMatchObject(restored)) }
    finally { await next.owner.stop() }
  } finally { taken.close(); await f.close() }
})

it('restores from a ledger that never recorded who started it last', async () => {
  const f = await quit()
  try {
    sql(f, 'ALTER TABLE pool_meta DROP COLUMN switch_epoch')
    const next = await boot(f)
    try { await vi.waitFor(async () => expect(await next.read()).toMatchObject(restored)) }
    finally { await next.owner.stop() }
    olderStart(f)
    const back = await boot(f)
    try { expect(await back.read()).toMatchObject({ phase: 'off' }) } finally { await back.owner.stop() }
  } finally { await f.close() }
})
