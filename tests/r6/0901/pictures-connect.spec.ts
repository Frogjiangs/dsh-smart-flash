/** A tool is told whether its model takes pictures when it is connected. One that is connected already learns it later. */
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { expect, it, vi } from 'vitest'
import { contentDigest } from '../../../subscription/gateway-launch.ts'
import { renderHarnessPlan } from '../../../subscription/harness/templates/index.mjs'
import { panelLaunch } from '../../../subscription/harness/templates/launchers.mjs'
import { model, ownerFixture } from '../0617/owner/fixture.ts'

async function connected(sees: Set<string>, harnessId = 'pi') {
  const f = await ownerFixture({ sees, readSight: async () => {} })
  const plan = await f.command({ kind: 'gatewayPreview', model, harnessId, wire: 'openai-chat' })
  const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
  f.deps.port = f.initial.port
  const file = join(f.root, plan.target.slice(2)), settings = () => readFileSync(file, 'utf8')
  const receipt = () => JSON.parse(readFileSync(join(f.root, 'gateway/connection-' + clientId + '.json'), 'utf8'))
  const turn = (enabled: boolean) => f.command({ kind: 'setGatewayEnabled', enabled })
  return { ...f, clientId, file, settings, receipt, input: () => Object.values<any>(JSON.parse(settings()).providers)[0].models[0].input,
    restart: async () => { await turn(false); return (await turn(true)).clients[0].connection } }
}
const both = ['text', 'image']

it('tells a tool with its connection that the model takes pictures', async () => {
  const sees = new Set(['nanoPlan']), f = await connected(sees)
  try {
    expect([f.receipt().images, f.input()]).toEqual([true, both])
    // Today no account may have such a model. The gateway then explains it, the settings of the tool stay.
    sees.clear()
    expect(await f.restart()).toMatchObject({ changed: false, updateFailed: false })
    expect([f.receipt().images, f.input()]).toEqual([true, both])
    expect(await f.command({ kind: 'gatewayDisconnect', clientId: f.clientId })).toMatchObject({ ok: true })
  } finally { await f.close() }
})

it.each(['when DSH starts', 'while it runs'])('adds it to a tool connected before, %s', async when => {
  const sees = new Set<string>(), f = await connected(sees)
  try {
    expect([f.receipt().images ?? false, f.input()]).toEqual([false, undefined])
    sees.add('nanoPlan')
    if (when === 'when DSH starts') expect(await f.restart()).toMatchObject({ changed: false, updateFailed: false })
    else await f.lines.verify('go')
    await expect.poll(() => ({ input: f.input(), images: f.receipt().images }), { timeout: 10_000 })
      .toEqual({ input: both, images: true })
    expect(await f.command({ kind: 'gatewayCheck', clientId: f.clientId })).toEqual({ ok: true })
    expect(await f.command({ kind: 'gatewayDisconnect', clientId: f.clientId })).toMatchObject({ ok: true })
  } finally { await f.close() }
})

it('leaves an entry alone that the user has changed', async () => {
  const sees = new Set<string>(), f = await connected(sees)
  try {
    const mine = f.settings().replace(model + '"', model + '", "note": "mine"')
    writeFileSync(f.file, mine)
    sees.add('nanoPlan')
    expect(await f.restart()).toMatchObject({ changed: true })
    expect(f.settings()).toBe(mine)
    expect(f.receipt().images ?? false).toBe(false)
  } finally { await f.close() }
})

it('verifies Aider beside JSON ownership on preview, upgrade, check and disconnect', async () => {
  const sees = new Set(['nanoPlan']), f = await ownerFixture({ sees, readSight: async () => {} })
  try {
    const beside = join(f.root, 'gateway/sf-aider.json')
    writeFileSync(beside, '{"mine":true}\n')
    expect(await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' }))
      .toMatchObject({ ok: false, error: 'CONFIG_CONFLICT', target: 'sf-aider.json' })
    unlinkSync(beside)
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    const receipt = JSON.parse(readFileSync(join(f.root, 'gateway/connection-' + clientId + '.json'), 'utf8'))
    const ours = JSON.stringify({ ['openai/' + model]: { supports_vision: true } }) + '\n'
    expect(receipt.besideDigest).toBe(contentDigest(ours))
    writeFileSync(beside, '{"mine":true}\n')
    expect(await f.command({ kind: 'gatewayCheck', clientId })).toEqual({ ok: false, error: 'CONFIG_CHANGED' })
    expect(await f.command({ kind: 'gatewayDisconnect', clientId }))
      .toMatchObject({ ok: false, revoked: true, extraLeft: 'sf-aider.json' })
    expect(readFileSync(beside, 'utf8')).toBe('{"mine":true}\n')
    unlinkSync(beside)
    const plan2 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId: id2 } = await f.command({ kind: 'gatewayConnect', ticket: plan2.ticket })
    writeFileSync(beside, ours)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId: id2 })).toMatchObject({ ok: true })
    expect(existsSync(beside)).toBe(false)
    const plan3 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'aider', wire: 'openai-chat' })
    const { clientId: id3 } = await f.command({ kind: 'gatewayConnect', ticket: plan3.ticket })
    const start = join(f.root, 'gateway/sf-aider'), editedStart = readFileSync(start, 'utf8') + '# mine\n'
    writeFileSync(start, editedStart)
    writeFileSync(beside, '{"mine":true}\n')
    expect(await f.command({ kind: 'gatewayDisconnect', clientId: id3 }))
      .toMatchObject({ ok: false, revoked: true, extraLeft: 'sf-aider, sf-aider.json' })
    expect(readFileSync(start, 'utf8')).toBe(editedStart)
    expect(readFileSync(beside, 'utf8')).toBe('{"mine":true}\n')
  } finally { await f.close() }
})

it.skipIf(sep === '\\')('POSIX Aider start script creates beside JSON exclusively, checks content, and preserves edits/symlinks', () => {
  const { guide } = renderHarnessPlan('aider', { port: 18432, model, shell: 'sh', tokenEnv: 'SMART_FLASH_TOKEN', wire: 'chat', images: true })
  const { script } = panelLaunch('aider', guide, model, 'SMART_FLASH_TOKEN', false)
  const expected = JSON.stringify({ ['openai/' + model]: { supports_vision: true } }) + '\n'
  const dir = mkdtempSync(join(tmpdir(), 'sf-aider-sh-'))
  try {
    const start = join(dir, 'sf-aider'), beside = start + '.json', stub = join(dir, 'aider')
    writeFileSync(start, script!)
    writeFileSync(stub, '#!/bin/sh\nprintf "META=%s\\n" "${AIDER_MODEL_METADATA_FILE-}"\n')
    chmodSync(start, 0o700); chmodSync(stub, 0o700)
    const run = (meta?: string) => {
      const env: Record<string, string> = { PATH: dir + ':' + (process.env.PATH ?? ''), SMART_FLASH_TOKEN: 'offline-fixture-token' }
      if (meta !== undefined) env.AIDER_MODEL_METADATA_FILE = meta
      return execFileSync('/bin/sh', [start], { env, encoding: 'utf8' }).trim()
    }
    expect(run(join(dir, 'custom.json'))).toBe('META=' + join(dir, 'custom.json'))
    expect(existsSync(beside)).toBe(false)
    expect(run()).toBe('META=' + beside)
    expect(readFileSync(beside, 'utf8')).toBe(expected)
    expect(run()).toBe('META=' + beside)
    writeFileSync(beside, '{"mine":true}\n')
    expect(run()).toBe('META=')
    expect(readFileSync(beside, 'utf8')).toBe('{"mine":true}\n')
    unlinkSync(beside)
    const target = join(dir, 'real.json')
    writeFileSync(target, expected)
    symlinkSync(target, beside)
    expect(run()).toBe('META=')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('preserves explicit waitFor timeout on both real and fake timers', async () => {
  await expect(vi.waitFor(async () => {
    await new Promise(resolve => setTimeout(resolve, 80))
    return 'late'
  }, { timeout: 5 })).rejects.toThrow(/Timed out/)
  vi.useFakeTimers()
  try {
    const start = process.hrtime.bigint()
    await expect(vi.waitFor(() => { throw new Error('still') }, { timeout: 40, interval: 10 })).rejects.toThrow()
    expect(Number(process.hrtime.bigint() - start) / 1e6).toBeLessThan(5000)
  } finally { vi.useRealTimers() }
})

it('serializes check and disconnect with an in-flight vision refresh', async () => {
  let pause = false, entered: (() => void) | undefined, release: (() => void) | undefined
  const sees = new Set<string>()
  const f = await ownerFixture({ sees, readSight: async () => {}, connection: {
    beforePublish: () => {
      if (!pause) return
      pause = false
      entered?.()
      return new Promise<void>(resolve => { release = resolve })
    },
  } })
  try {
    const plan = await f.command({ kind: 'gatewayPreview', model, harnessId: 'pi', wire: 'openai-chat' })
    const { clientId } = await f.command({ kind: 'gatewayConnect', ticket: plan.ticket })
    f.deps.port = f.initial.port
    const receiptPath = join(f.root, 'gateway/connection-' + clientId + '.json')
    const reached = new Promise<void>(resolve => { entered = resolve })
    pause = true
    sees.add('nanoPlan')
    await f.lines.verify('go')
    await reached
    const checked = f.command({ kind: 'gatewayCheck', clientId })
    // Give an unguarded check a chance to race ahead before the paused refresh publishes.
    await new Promise(resolve => setTimeout(resolve, 40))
    release!()
    expect(await checked).toEqual({ ok: true })
    expect(JSON.parse(readFileSync(receiptPath, 'utf8')).images).toBe(true)
    expect(await f.command({ kind: 'gatewayDisconnect', clientId })).toMatchObject({ ok: true })
    expect(existsSync(receiptPath)).toBe(false)
    // Disconnect while a second vision refresh is paused inside beforePublish must abort the publish and leave no receipt.
    sees.clear()
    const plan2 = await f.command({ kind: 'gatewayPreview', model, harnessId: 'pi', wire: 'openai-chat' })
    const { clientId: id2 } = await f.command({ kind: 'gatewayConnect', ticket: plan2.ticket })
    const receiptPath2 = join(f.root, 'gateway/connection-' + id2 + '.json')
    const reached2 = new Promise<void>(resolve => { entered = resolve })
    pause = true
    sees.add('nanoPlan')
    await f.lines.verify('go')
    await reached2
    const disconnected = f.command({ kind: 'gatewayDisconnect', clientId: id2 })
    await new Promise(resolve => setTimeout(resolve, 40))
    release!()
    expect(await disconnected).toMatchObject({ ok: true })
    expect(existsSync(receiptPath2)).toBe(false)
  } finally { release?.(); await f.close() }
})
