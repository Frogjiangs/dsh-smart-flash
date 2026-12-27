import { existsSync, readFileSync } from 'node:fs'
import { createHook } from 'node:async_hooks'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getCallSites } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { request } from '../../../src/client/remote.ts'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import {
  createKeepAwake,
  DEFAULT_KEEP_AWAKE_GRACE_MS,
  type KeepAwakeDriver,
} from '../../../subscription/keep-awake.ts'
import { hostFixture, textReply } from './host-fixture.ts'

async function send(ctx: Context, id: string) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config,
    sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'keep-awake fixture' }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

function makeFakeDriver(initial: 'active' | 'battery' | 'failed' = 'active') {
  let result = initial
  let held = false
  let holdCalls = 0
  let releaseCalls = 0
  const driver: KeepAwakeDriver = {
    hold() {
      holdCalls++
      if (result === 'active') {
        held = true
        return 'active'
      }
      held = false
      return result
    },
    release() {
      releaseCalls++
      held = false
    },
  }
  return {
    driver,
    setResult(next: 'active' | 'battery' | 'failed') { result = next },
    isHeld: () => held,
    counts: () => ({ holdCalls, releaseCalls }),
  }
}

describe('keep-awake controller', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('starts idle by default, holds while busy, keeps holding up to 10 min grace, then releases', () => {
    vi.useFakeTimers()
    const fake = makeFakeDriver('active')
    const awake = createKeepAwake({
      platform: 'win32',
      driver: fake.driver,
      graceMs: DEFAULT_KEEP_AWAKE_GRACE_MS,
      powerPollMs: 30_000,
    })
    try {
      expect(awake.status()).toEqual({ enabled: true, state: 'idle' })
      expect(fake.isHeld()).toBe(false)

      const h1 = awake.begin()
      expect(awake.status()).toEqual({ enabled: true, state: 'active' })
      expect(fake.isHeld()).toBe(true)

      // Overlapping second request stays held without releasing on first finish.
      const h2 = awake.begin()
      h1.end(true)
      expect(awake.status()).toEqual({ enabled: true, state: 'active' })
      expect(fake.isHeld()).toBe(true)

      // Last request finishes with grace (tool execution gap): holds for up to 10 minutes.
      h2.end(true)
      vi.advanceTimersByTime(9 * 60_000)
      expect(awake.status()).toEqual({ enabled: true, state: 'active' })
      expect(fake.isHeld()).toBe(true)

      // New request within grace cancels expiry and keeps holding seamlessly.
      const h3 = awake.begin()
      vi.advanceTimersByTime(5 * 60_000)
      expect(awake.status()).toEqual({ enabled: true, state: 'active' })
      expect(fake.isHeld()).toBe(true)

      // Finish again, then let full 10 min grace pass without new requests -> releases.
      h3.end(true)
      vi.advanceTimersByTime(DEFAULT_KEEP_AWAKE_GRACE_MS - 1)
      expect(fake.isHeld()).toBe(true)
      vi.advanceTimersByTime(1)
      expect(fake.isHeld()).toBe(false)
      expect(awake.status()).toEqual({ enabled: true, state: 'idle' })
    } finally {
      awake.dispose()
    }
  })

  it('releases immediately without grace when an un-sent/cancelled request ends and nothing is in grace', () => {
    vi.useFakeTimers()
    const fake = makeFakeDriver('active')
    const awake = createKeepAwake({ platform: 'win32', driver: fake.driver })
    try {
      const h = awake.begin()
      expect(fake.isHeld()).toBe(true)
      h.end(false)
      // Calling end twice must be a safe no-op.
      h.end(false)
      expect(fake.isHeld()).toBe(false)
      expect(awake.status()).toEqual({ enabled: true, state: 'idle' })
    } finally {
      awake.dispose()
    }
  })

  it('skips blocking on battery, releases when unplugged mid-task, and resumes when plugged back in', () => {
    vi.useFakeTimers()
    const fake = makeFakeDriver('battery')
    const awake = createKeepAwake({ platform: 'win32', driver: fake.driver, powerPollMs: 10_000 })
    try {
      const h = awake.begin()
      expect(fake.isHeld()).toBe(false)
      expect(awake.status()).toEqual({ enabled: true, state: 'battery' })

      // Plugged in mid-task -> next poll starts blocking sleep.
      fake.setResult('active')
      vi.advanceTimersByTime(10_000)
      expect(fake.isHeld()).toBe(true)
      expect(awake.status()).toEqual({ enabled: true, state: 'active' })

      // Unplugged mid-task -> next poll releases immediately.
      fake.setResult('battery')
      vi.advanceTimersByTime(10_000)
      expect(fake.isHeld()).toBe(false)
      expect(awake.status()).toEqual({ enabled: true, state: 'battery' })

      h.end(false)
      expect(awake.status()).toEqual({ enabled: true, state: 'idle' })
    } finally {
      awake.dispose()
    }
  })

  it('releases immediately when toggled off, persists preference, and handles corrupt preference file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-awake-pref-'))
    const statePath = join(dir, 'keep-awake.json')
    try {
      const fake1 = makeFakeDriver('active')
      const a1 = createKeepAwake({ platform: 'win32', driver: fake1.driver, statePath })
      const h = a1.begin()
      expect(fake1.isHeld()).toBe(true)

      expect(a1.setEnabled(false)).toEqual({ enabled: false, state: 'idle' })
      expect(fake1.isHeld()).toBe(false)

      // Turning back on while request is still active immediately re-acquires.
      expect(a1.setEnabled(true)).toEqual({ enabled: true, state: 'active' })
      expect(fake1.isHeld()).toBe(true)

      // Persist off and reload in a new controller instance.
      a1.setEnabled(false)
      h.end(true)
      a1.dispose()

      const fake2 = makeFakeDriver('active')
      const a2 = createKeepAwake({ platform: 'win32', driver: fake2.driver, statePath })
      expect(a2.status()).toEqual({ enabled: false, state: 'idle' })
      const h2 = a2.begin()
      expect(fake2.isHeld()).toBe(false)
      h2.end(false)
      a2.dispose()

      // Corrupt JSON falls back safely to enabled: true.
      await writeFile(statePath, '{broken json', 'utf8')
      const fake3 = makeFakeDriver('active')
      const a3 = createKeepAwake({ platform: 'win32', driver: fake3.driver, statePath })
      expect(a3.status()).toEqual({ enabled: true, state: 'idle' })
      a3.dispose()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('writes versioned atomic JSON, stays compatible with legacy unversioned files, and preserves future-version (v2) via .v1.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-awake-atomic-'))
    const statePath = join(dir, 'keep-awake.json')
    try {
      // 1. Legacy unversioned file (0.2.24 and earlier) is still read cleanly.
      await writeFile(statePath, JSON.stringify({ enabled: false }), 'utf8')
      const legacy = createKeepAwake({ platform: 'win32', driver: makeFakeDriver('active').driver, statePath })
      expect(legacy.status()).toEqual({ enabled: false, state: 'idle' })
      // Writing persists version: 1.
      legacy.setEnabled(true)
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ version: 1, enabled: true })
      legacy.dispose()

      // 2. Future-version (v2) keep-awake.json is never overwritten; falls back to keep-awake.v1.json.
      const v2Raw = JSON.stringify({ version: 2, enabled: false, futureField: 'keep-me' })
      await writeFile(statePath, v2Raw, 'utf8')
      const v1Path = statePath.replace(/\.json$/, '.v1.json')
      const compat = createKeepAwake({ platform: 'win32', driver: makeFakeDriver('active').driver, statePath })
      expect(compat.status()).toEqual({ enabled: true, state: 'idle' })
      compat.setEnabled(false)
      compat.dispose()
      expect(readFileSync(statePath, 'utf8')).toBe(v2Raw)
      expect(existsSync(v1Path)).toBe(true)
      expect(JSON.parse(readFileSync(v1Path, 'utf8'))).toEqual({ version: 1, enabled: false })

      // Reloading under v2 reads the .v1.json fallback preference without touching v2.
      const compatReload = createKeepAwake({ platform: 'win32', driver: makeFakeDriver('active').driver, statePath })
      expect(compatReload.status()).toEqual({ enabled: false, state: 'idle' })
      compatReload.dispose()
      expect(readFileSync(statePath, 'utf8')).toBe(v2Raw)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('degrades quietly to failed when driver fails, latches without spamming, and retries on toggle', () => {
    vi.useFakeTimers()
    const fake = makeFakeDriver('failed')
    const awake = createKeepAwake({ platform: 'win32', driver: fake.driver, powerPollMs: 5_000 })
    try {
      const h = awake.begin()
      expect(awake.status()).toEqual({ enabled: true, state: 'failed' })
      const before = fake.counts().holdCalls
      vi.advanceTimersByTime(30_000)
      expect(fake.counts().holdCalls).toBe(before)

      // Toggling off then on resets latch and retries cleanly.
      fake.setResult('active')
      awake.setEnabled(false)
      expect(awake.setEnabled(true)).toEqual({ enabled: true, state: 'active' })
      expect(fake.isHeld()).toBe(true)
      h.end(false)
    } finally {
      awake.dispose()
    }
  })

  it('reports unsupported on non-Windows platforms without calling driver', () => {
    const fake = makeFakeDriver('active')
    const awake = createKeepAwake({ platform: 'darwin', driver: fake.driver })
    try {
      const h = awake.begin()
      expect(awake.status()).toEqual({ enabled: true, state: 'unsupported' })
      expect(fake.counts().holdCalls).toBe(0)
      h.end(true)
    } finally {
      awake.dispose()
    }
  })
})

type Host = Awaited<ReturnType<typeof hostFixture>>
async function ownerRpc(host: Host, client: Context, id: string) {
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: {
      fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
      openStream: async function* () {},
    },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => request(panel.ctx, id, command) as Promise<LiveView>
}

describe('keep-awake host integration', () => {
  it('activates during Smart Flash request, toggles off immediately via remote command, persists across reload, and leaves zero timers on unload', async () => {
    const fake = makeFakeDriver('active')
    let releaseReply!: () => void
    const replyGate = new Promise<void>(r => { releaseReply = r })
    let sawRequest!: () => void
    const onRequest = new Promise<void>(r => { sawRequest = r })

    const liveTimers = new Map<number, { timer: { _destroyed?: boolean } }>()
    const hook = createHook({
      init(id, type, _trigger, resource) {
        if (type !== 'Timeout') return
        const sites = getCallSites(32)
        if (sites.some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes('/subscription/'))) {
          liveTimers.set(id, { timer: resource as { _destroyed?: boolean } })
        }
      },
      destroy(id) { liveTimers.delete(id) },
    }).enable()

    const host = await hostFixture(async ({ body }) => {
      sawRequest()
      await replyGate
      return textReply(body.model)
    })
    const client = new Context()
    try {
      const fork = await host.ctx.plugin(Flash, { keepAwake: { platform: 'win32', driver: fake.driver, graceMs: 600_000 } })
      await host.create('awake-sess')
      const invoke = await ownerRpc(host, client, 'awake-sess')
      const service = host.ctx.get('smartFlashSubscriptions')!
      expect(service.view('awake-sess').keepAwake).toEqual({ enabled: true, state: 'idle' })

      const pending = send(host.ctx, 'awake-sess')
      await onRequest
      expect(fake.isHeld()).toBe(true)
      expect((await invoke({ kind: 'read' })).keepAwake).toEqual({ enabled: true, state: 'active' })

      // Disable via the real remote command -> releases immediately while request is still in-flight!
      const toggledOff = await invoke({ kind: 'setKeepAwake', enabled: false })
      expect(toggledOff.keepAwake).toEqual({ enabled: false, state: 'idle' })
      expect(fake.isHeld()).toBe(false)

      // Turn back on while request is still in-flight -> immediately re-acquires!
      const toggledOn = await invoke({ kind: 'setKeepAwake', enabled: true })
      expect(toggledOn.keepAwake).toEqual({ enabled: true, state: 'active' })
      expect(fake.isHeld()).toBe(true)

      releaseReply()
      expect(await pending).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      // In grace after successful request -> still active!
      expect(fake.isHeld()).toBe(true)
      expect((await invoke({ kind: 'read' })).keepAwake).toEqual({ enabled: true, state: 'active' })

      // Persist off and verify unload leaves zero residual timers and releases hold.
      await invoke({ kind: 'setKeepAwake', enabled: false })
      expect(fake.isHeld()).toBe(false)
      await fork.dispose()
      await new Promise(r => setImmediate(r))
      const remaining = [...liveTimers.values()].filter(t => !t.timer._destroyed)
      expect(remaining).toEqual([])

      // Reload plugin: persisted disabled preference survives reload.
      const fork2 = await host.ctx.plugin(Flash, { keepAwake: { platform: 'win32', driver: fake.driver, graceMs: 600_000 } })
      expect(host.ctx.get('smartFlashSubscriptions')!.view('awake-sess').keepAwake)
        .toEqual({ enabled: false, state: 'idle' })
      await fork2.dispose()
    } finally {
      hook.disable()
      await client.fiber.dispose()
      await host.close()
    }
  })
})

