// Regression probes for Astra 0.9.1 review: owner shutdown races/errors (P1-4, P1-5) and Aider beside JSON ownership (P2-4).
import assert from 'node:assert/strict'
import fs, { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { lockPathFor } from '../../../subscription/harness/pool-lock.mjs'
import { PoolStore } from '../../../subscription/harness/pool-store.mjs'
import { model, ownerFixture, peer } from '../0617/owner/fixture.ts'

const on = { kind: 'setGatewayEnabled', enabled: true }
const off = { kind: 'setGatewayEnabled', enabled: false }
const status = { kind: 'gatewayStatus' }

test('P1-4: a stale OFF after late drain cannot overwrite starting or leak a second owner lock', async t => {
  const f = await ownerFixture()
  t.after(() => f.close())
  const closed = Promise.withResolvers()
  const origClose = Server.prototype.close
  Server.prototype.close = function (done) {
    return origClose.call(this, () => { void closed.promise.then(() => done?.()) })
  }
  try {
    await f.owner.stop()
    assert.equal((await f.command(status)).errorCode, 'DRAIN_TIMEOUT')
  } finally {
    Server.prototype.close = origClose
  }
  closed.resolve()
  await new Promise(resolve => setImmediate(resolve))

  const allowBind = Promise.withResolvers()
  const origListen = Server.prototype.listen
  const origBoot = PoolStore.prototype.bootOwner
  let boots = 0, heldOnce = false
  PoolStore.prototype.bootOwner = function (...args) {
    boots++
    return origBoot.apply(this, args)
  }
  Server.prototype.listen = function (...args) {
    if (!heldOnce) {
      heldOnce = true
      const server = this
      void allowBind.promise.then(() => origListen.apply(server, args))
      return server
    }
    return origListen.apply(this, args)
  }
  try {
    const pOff = f.owner.command(off, peer())
    const pOn1 = f.owner.command(on, peer())
    await pOff
    const pOn2 = f.owner.command(on, peer())
    allowBind.resolve()
    const [r1, r2] = await Promise.all([pOn1, pOn2])
    assert.equal(boots, 1)
    assert.equal((await f.command(status)).phase, 'running')
    assert.ok(r1.phase === 'running' || r2.phase === 'running')
  } finally {
    allowBind.resolve()
    Server.prototype.listen = origListen
    PoolStore.prototype.bootOwner = origBoot
  }
  await f.owner.stop()
  assert.equal(existsSync(lockPathFor(join(f.root, 'gateway', 'pool.sqlite'))), false)
})

test('P1-5: draining within five turns after timeout still keeps STORE_ERROR when OFF could not be saved', async t => {
  const f = await ownerFixture()
  t.after(() => f.close())
  const origClose = Server.prototype.close
  const origRename = fs.renameSync, origWrite = fs.writeFileSync, origUnlink = fs.unlinkSync
  const blockState = path => { if (String(path).endsWith('state.json')) throw Object.assign(Error('EPERM'), { code: 'EPERM' }) }
  fs.renameSync = (from, to) => { blockState(to); return origRename(from, to) }
  fs.writeFileSync = (path, ...rest) => { blockState(path); return origWrite(path, ...rest) }
  fs.unlinkSync = path => { blockState(path); return origUnlink(path) }
  syncBuiltinESMExports()
  Server.prototype.close = function (done) {
    return origClose.call(this, () => {
      setImmediate(() => setImmediate(() => done?.()))
    })
  }
  try {
    const replyPromise = f.command(off)
    // Stall past the 800 ms drain budget so close times out first, then finishes within the 5-turn grace loop.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 860)
    const reply = await replyPromise
    assert.equal(reply.phase, 'error')
    assert.equal(reply.errorCode, 'STORE_ERROR')
    assert.equal(reply.unsaved, 'off')
  } finally {
    Server.prototype.close = origClose
    fs.renameSync = origRename
    fs.writeFileSync = origWrite
    fs.unlinkSync = origUnlink
    syncBuiltinESMExports()
  }
})

test('P1-5: draining after timeout also preserves STORE_ERROR from cancelPending', async () => {
  for (const turns of [1, 10]) {
    let cancelHit = false
    const entered = Promise.withResolvers(), releaseConnect = Promise.withResolvers()
    const f = await ownerFixture({
      connection: {
        beforePublish: async () => {
          entered.resolve()
          await releaseConnect.promise
        },
      },
    })
    const origClose = Server.prototype.close
    const closed = Promise.withResolvers()
    try {
      const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'pi', wire: 'openai-chat' })
      const pendingConnect = f.owner.command({ kind: 'gatewayConnect', ticket: plan.ticket }, peer()).catch(() => {})
      await entered.promise
      // Make clients.json save fail so cancelPending -> revokeToken -> save fails with STORE_ERROR.
      const clientsFile = join(f.root, 'gateway', 'clients.json')
      const origRename = fs.renameSync
      fs.renameSync = (from, to) => {
        if (String(to) === clientsFile) { cancelHit = true; throw Object.assign(Error('EPERM'), { code: 'EPERM' }) }
        return origRename(from, to)
      }
      syncBuiltinESMExports()
      Server.prototype.close = function (done) {
        return origClose.call(this, () => {
          if (turns <= 5) setImmediate(() => setImmediate(() => done?.()))
          else void closed.promise.then(() => done?.())
        })
      }
      try {
        const replyPromise = f.command(off)
        if (turns <= 5) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 860)
        const reply = await replyPromise
        assert.equal(cancelHit, true)
        assert.equal(reply.phase, 'error')
        assert.equal(reply.errorCode, 'STORE_ERROR')
        if (turns > 5) {
          closed.resolve()
          await new Promise(resolve => setImmediate(resolve))
          const after = await f.command(status)
          assert.equal(after.phase, 'error')
          assert.equal(after.errorCode, 'STORE_ERROR')
        }
      } finally {
        closed.resolve()
        releaseConnect.resolve()
        Server.prototype.close = origClose
        fs.renameSync = origRename
        syncBuiltinESMExports()
        await pendingConnect
      }
    } finally {
      releaseConnect.resolve()
      await f.close()
    }
  }
})

test('P2-4: Aider beside JSON checks ownership on preview, check, upgrade, disconnect and rollback', async t => {
  // 1. images=false + edited launcher must NOT delete an unrelated sf-aider.json before reporting CONFIG_CHANGED.
  {
    const f = await ownerFixture({ sees: new Set() })
    t.after(() => f.close())
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const start = join(f.root, 'gateway', 'sf-aider'), beside = start + '.json'
    writeFileSync(start, readFileSync(start, 'utf8') + '# mine\n')
    writeFileSync(beside, '{"mine":true}\n')
    const disc = await f.command({ kind: 'gatewayDisconnect', clientId })
    assert.equal(disc.ok, false)
    assert.equal(disc.extraLeft, 'sf-aider')
    assert.equal(readFileSync(beside, 'utf8'), '{"mine":true}\n')
  }

  // 2. images=true records besideDigest, blocks conflicting JSON on preview, preserves & reports edited JSON on disconnect,
  //    and removes owned JSON cleanly.
  {
    const f = await ownerFixture({ sees: new Set(['nanoPlan']) })
    t.after(() => f.close())
    const beside = join(f.root, 'gateway', 'sf-aider.json')
    writeFileSync(beside, '{"mine":true}\n')
    const conflict = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    assert.deepEqual({ ok: conflict.ok, error: conflict.error, target: conflict.target },
      { ok: false, error: 'CONFIG_CONFLICT', target: 'sf-aider.json' })
    fs.unlinkSync(beside)

    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    assert.equal(plan.ok, true)
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const receipt = JSON.parse(readFileSync(join(f.root, 'gateway', 'connection-' + clientId + '.json'), 'utf8'))
    const expectedBeside = JSON.stringify({ ['openai/' + model]: { supports_vision: true } }) + '\n'
    assert.equal(receipt.besideDigest, contentDigest(expectedBeside))

    // Foreign edit to sf-aider.json is caught by check and preserved & named by disconnect.
    writeFileSync(beside, '{"mine":true}\n')
    assert.deepEqual(await f.command({ kind: 'gatewayCheck', clientId }), { ok: false, error: 'CONFIG_CHANGED' })
    const disc1 = await f.command({ kind: 'gatewayDisconnect', clientId })
    assert.equal(disc1.ok, false)
    assert.equal(disc1.extraLeft, 'sf-aider.json')
    assert.equal(readFileSync(beside, 'utf8'), '{"mine":true}\n')
    assert.equal(existsSync(join(f.root, 'gateway', 'sf-aider')), false)
    fs.unlinkSync(beside)

    // Owned sf-aider.json is removed cleanly on disconnect.
    const plan2 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId: id2 } = await f.command({ kind: 'gatewayConnect', ticket: plan2.ticket })
    writeFileSync(beside, expectedBeside)
    assert.equal((await f.command({ kind: 'gatewayCheck', clientId: id2 })).ok, true)
    assert.equal((await f.command({ kind: 'gatewayDisconnect', clientId: id2 })).ok, true)
    assert.equal(existsSync(beside), false)

    // Owned sf-aider.json whose removal fails is reported by its actual filename.
    const plan3 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId: id3 } = await f.command({ kind: 'gatewayConnect', ticket: plan3.ticket })
    writeFileSync(beside, expectedBeside)
    writeFileSync(beside + '.lock', 'busy')
    const discFail = await f.command({ kind: 'gatewayDisconnect', clientId: id3 })
    assert.equal(discFail.ok, false)
    assert.equal(discFail.extraLeft, 'sf-aider.json')
    assert.equal(existsSync(beside), true)
    fs.unlinkSync(beside + '.lock')
    fs.unlinkSync(beside)

    // Both start file and beside JSON edited: disconnect preserves both and reports both filenames.
    const plan4 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId: id4 } = await f.command({ kind: 'gatewayConnect', ticket: plan4.ticket })
    const start4 = join(f.root, 'gateway', 'sf-aider')
    const editedStart = readFileSync(start4, 'utf8') + '# mine\n'
    writeFileSync(start4, editedStart)
    writeFileSync(beside, '{"mine":true}\n')
    const discBoth = await f.command({ kind: 'gatewayDisconnect', clientId: id4 })
    assert.equal(discBoth.ok, false)
    assert.equal(discBoth.extraLeft, 'sf-aider, sf-aider.json')
    assert.equal(readFileSync(start4, 'utf8'), editedStart)
    assert.equal(readFileSync(beside, 'utf8'), '{"mine":true}\n')
    fs.unlinkSync(start4)
    fs.unlinkSync(beside)
  }

  // 3. Upgrading Aider from images=false to images=true refuses when an unrelated sf-aider.json already exists.
  {
    const sees = new Set()
    const f = await ownerFixture({ sees, readSight: async () => {} })
    t.after(() => f.close())
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const start = join(f.root, 'gateway', 'sf-aider'), beside = start + '.json'
    const before = readFileSync(start, 'utf8')
    writeFileSync(beside, '{"mine":true}\n')
    sees.add('nanoPlan')
    f.deps.port = f.initial.port
    await f.command(off)
    const restarted = await f.command(on)
    assert.equal(restarted.clients[0].connection.changed, true)
    assert.equal(readFileSync(start, 'utf8'), before)
    assert.equal(readFileSync(beside, 'utf8'), '{"mine":true}\n')
    const r = JSON.parse(readFileSync(join(f.root, 'gateway', 'connection-' + clientId + '.json'), 'utf8'))
    assert.equal(r.images ?? false, false)
  }

  // 4. Connect rollback must not delete a foreign sf-aider.json that appeared before write failure.
  {
    let plant
    const f = await ownerFixture({ sees: new Set(['nanoPlan']), connection: { beforePublish: () => { plant?.(); throw Error('WRITE_FAILED') } } })
    t.after(() => f.close())
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const beside = join(f.root, 'gateway', 'sf-aider.json')
    plant = () => writeFileSync(beside, '{"mine":true}\n')
    const res = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    assert.equal(res.ok, false)
    assert.equal(readFileSync(beside, 'utf8'), '{"mine":true}\n')
    assert.equal(res.extraLeft, 'sf-aider.json')
  }
})
