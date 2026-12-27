/** Startup & live-reload real-usage regression suite (codename: startup).
 * Covers:
 * 1. Cold-start latency: deferred boot discovery, prompt resident pre-warming, Go /v1/models coalescing.
 * 2. Offline / hanging quota API: fast fail with clear reason + prompt recovery when network returns.
 * 3. Corrupted / locked / read-only endpoints.sqlite: graceful degraded startup + live recovery/rebuild.
 * 4. Live plugin reload during streaming and multi-step tool execution.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import { defineTool } from '@deepseek-ai/dsh-tools'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import * as Flash from '../../../subscription/index.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import { request } from '../../../src/client/remote.ts'
import { chatReply, followup, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply } from './host-fixture.ts'

const GO_ROOT = 'https://opencode.ai/inference/go'
const OLLAMA_ROOT = 'https://ollama.com'
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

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

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})



describe('3. Corrupted, locked, and read-only endpoints.sqlite survival & live recovery', () => {
  it('survives binary-corrupted endpoints.sqlite: loads safely (zero dispatch), preserves corrupt file, and rebuilds live', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model, 'rebuilt-ok'))
    const client = new Context()
    try {
      const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
      mkdirSync(stateDir, { recursive: true })
      const dbPath = join(stateDir, 'endpoints.sqlite')
      const corruptBytes = 'CORRUPTED-SQLITE-HEADER-BYTES-1234567890'
      writeFileSync(dbPath, corruptBytes)

      // Plugin must activate cleanly instead of crashing out of DSH boot!
      await host.ctx.plugin(Flash)
      expect(host.ctx.get('smartFlashSubscriptions')).toBeDefined()
      expect(host.ctx.llm.listProviders().map(p => p.id)).toContain('smart-flash-live')

      const agent = await host.create('startup-corrupt-db')
      const invoke = await ownerRpc(host, client, 'startup-corrupt-db')

      // Degraded safe state: locked, 0 enabled endpoints, original corrupt file untouched on disk!
      const view = await invoke({ kind: 'read' })
      expect(view.endpointsLocked).toBe(true)
      expect(view.endpointPlan.endpoints.filter(e => e.enabled)).toEqual([])
      expect(readFileSync(dbPath, 'utf8')).toBe(corruptBytes)

      // Sending while locked must refuse cleanly (zero upstream sends)
      const errors: string[] = []
      host.ctx.on('agent/error', ({ error }) => errors.push(String(error)))
      await followup(agent, '损坏期间发送')
      expect(errors.length).toBe(1)
      expect(host.requests.length).toBe(0)

      // User clicks 「用默认重建」: corrupt file backed up verbatim, DB rebuilt, next message works immediately!
      const rebuilt = await invoke({ kind: 'rebuildEndpoints' })
      expect(rebuilt.endpointsLocked).toBeUndefined()
      expect(rebuilt.endpointPlan.endpoints.some(e => e.enabled)).toBe(true)
      const backups = readdirSync(stateDir).filter(f => f.startsWith('endpoints.sqlite.unreadable-'))
      expect(backups.length).toBe(1)
      expect(readFileSync(join(stateDir, backups[0]!), 'utf8')).toBe(corruptBytes)

      await followup(agent, '重建后立即发送')
      expect(host.requests.length).toBe(1)
    } finally {
      await client.fiber.dispose()
      await host.close()
    }
  }, 30_000)

  it('opens immediately on WAL endpoints.sqlite even while another writer holds BEGIN EXCLUSIVE', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model, 'wal-unlocked-ok'))
    let locker: DatabaseSync | undefined
    try {
      const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
      mkdirSync(stateDir, { recursive: true })
      const dbPath = join(stateDir, 'endpoints.sqlite')
      const seed = new LocalEndpointStore(dbPath)
      seed.close()

      locker = new DatabaseSync(dbPath)
      locker.exec('BEGIN EXCLUSIVE')

      const took = stopwatch()
      await host.ctx.plugin(Flash)
      const applyMs = took()

      // Read-only startup skips write DDL, so WAL readers never block on a concurrent writer!
      expect(applyMs).toBeLessThan(200)
      const agent = await host.create('startup-wal-lock')
      await followup(agent, 'WAL 并发写入锁下正常发消息')
      expect(host.requests.length).toBe(1)
    } finally {
      try { locker?.exec('ROLLBACK') } catch {}
      try { locker?.close() } catch {}
      await host.close()
    }
  }, 30_000)

  it('survives a read-blocking exclusive lock on endpoints.sqlite (no crash) and auto-recovers once released', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model, 'unlocked-ok'))
    let locker: DatabaseSync | undefined
    try {
      const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
      mkdirSync(stateDir, { recursive: true })
      const dbPath = join(stateDir, 'endpoints.sqlite')
      const seed = new LocalEndpointStore(dbPath)
      seed.close()

      locker = new DatabaseSync(dbPath)
      locker.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;')

      // Uses persist's LocalEndpointStore (2000ms startup busy_timeout, 10ms read() re-probe): must not crash activation.
      await host.ctx.plugin(Flash)
      expect(host.ctx.get('smartFlashSubscriptions')).toBeDefined()
      const lockedView = host.ctx.get('smartFlashSubscriptions')!.view('startup-lock')
      expect(lockedView.endpointsLocked).toBe(true)
      expect(lockedView.endpointPlan.endpoints.filter(e => e.enabled)).toEqual([])

      // Release external lock -> next interaction automatically recovers saved plan without restarting DSH!
      locker.exec('ROLLBACK')
      locker.close()
      locker = undefined

      const agent = await host.create('startup-lock')
      await followup(agent, '锁释放后自动恢复')
      expect(host.requests.length).toBe(1)
      expect(host.ctx.get('smartFlashSubscriptions')!.view('startup-lock').endpointsLocked).toBeUndefined()
    } finally {
      try { locker?.exec('ROLLBACK') } catch {}
      try { locker?.close() } catch {}
      await host.close()
    }
  }, 30_000)

  it('opens and routes normally on a read-only valid endpoints.sqlite without needing write DDL', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model, 'readonly-ok'))
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    const dbPath = join(stateDir, 'endpoints.sqlite')
    try {
      mkdirSync(stateDir, { recursive: true })
      const seed = new LocalEndpointStore(dbPath)
      seed.close()
      chmodSync(dbPath, 0o444)

      await host.ctx.plugin(Flash)
      const agent = await host.create('startup-readonly')
      await followup(agent, '只读配置正常发消息')
      expect(host.requests.length).toBe(1)
    } finally {
      try { if (existsSync(dbPath)) chmodSync(dbPath, 0o666) } catch {}
      await host.close()
    }
  }, 30_000)
})

describe('4. Live plugin reload during active conversation & tool execution', () => {
  it('aborts in-flight stream cleanly on unload, recovers RPC & continues same session after reload', async () => {
    let releaseFirst: (() => void) | undefined
    let firstStarted: (() => void) | undefined
    const startedP = new Promise<void>(r => { firstStarted = r })
    let calls = 0

    const host = await hostFixture(async ({ body }) => {
      calls++
      if (calls === 1) {
        const enc = new TextEncoder()
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({
              id: 'r1', object: 'chat.completion.chunk', created: 1, model: body.model,
              choices: [{ index: 0, delta: { role: 'assistant', content: '半截内容' }, finish_reason: null }],
            })}\n\n`))
            firstStarted?.()
            releaseFirst = () => { try { controller.close() } catch {} }
          },
        })
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      }
      return textReply(body.model, '重载后继续成功')
    })

    const client = new Context()
    try {
      const fork1 = host.ctx.plugin(Flash)
      await fork1
      const agent = await host.create('reload-live')
      const rpc = await ownerRpc(host, client, 'reload-live')
      expect((await rpc({ kind: 'read' })).pick).toBe('auto')

      let err1: unknown
      host.ctx.on('agent/error', ({ error }) => { err1 = error })
      const t1 = followup(agent, '发到一半升级插件')
      await startedP

      const took = stopwatch()
      await fork1.dispose()
      releaseFirst?.()
      await t1
      expect(took()).toBeLessThan(500)
      expect(err1).toBeDefined()

      const fork2 = host.ctx.plugin(Flash)
      await fork2
      expect((await rpc({ kind: 'read' })).pick).toBe('auto')

      await followup(agent, '升级后继续聊')
      expect(calls).toBe(2)
      const lastAssistant = agent.session.deriveMessages().filter(m => m.role === 'assistant').at(-1)
      expect(lastAssistant?.content).toEqual([{ type: 'text', text: '重载后继续成功' }])
    } finally {
      await client.fiber.dispose()
      await host.close()
    }
  }, 30_000)

  it('completes Step 2 seamlessly when plugin reloads during a multi-step tool call', async () => {
    let calls = 0
    let onTool: (() => void) | undefined
    const toolEntered = new Promise<void>(r => { onTool = r })
    let releaseTool: (() => void) | undefined
    const toolDone = new Promise<void>(r => { releaseTool = r })

    const host = await hostFixture(async ({ body }) => {
      calls++
      if (calls === 1) {
        return chatReply(body.model, [
          { delta: { role: 'assistant', content: 'run', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'reload_probe_tool', arguments: '{}' } }] } },
          { delta: {}, finish: 'tool_calls' },
        ])
      }
      return textReply(body.model, 'Step 2 完成')
    })
    host.ctx.tools.register(defineTool({
      name: 'reload_probe_tool',
      description: 'reload probe tool',
      parameters: {},
      output: { schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } } }, render: () => [{ type: 'text', text: 'ok' }] },
      async execute() { onTool?.(); await toolDone; return { ok: true } },
    } as never))

    try {
      const fork1 = host.ctx.plugin(Flash)
      await fork1
      const agent = await host.create('reload-tool')
      const turnP = followup(agent, '工具期间热重载')
      await toolEntered

      await fork1.dispose()
      const fork2 = host.ctx.plugin(Flash)
      await fork2
      releaseTool?.()
      await turnP

      expect(calls).toBe(2)
      expect(host.prepared[1]?.provider).toBe(host.prepared[0]?.provider)
    } finally {
      await host.close()
    }
  }, 30_000)
})
