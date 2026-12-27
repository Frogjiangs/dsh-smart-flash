/**
 * 0.3.22 · registerRemote read 返回本次实际加载的 Smart Flash 版本，值只来自 __HB_VERSION__。
 * 未注入时不能回退成调试版本号 0.2.16；请求字段不能伪造版本，读取不新增发单、不改变官方余额开关。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import { hostFixture } from './host-fixture.ts'

type ReadReply = LiveView & { runtimeVersion?: unknown }
const versionKey = '__HB_VERSION__'
const originalVersion = Object.getOwnPropertyDescriptor(globalThis, versionKey)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  if (originalVersion) Object.defineProperty(globalThis, versionKey, originalVersion)
  else Reflect.deleteProperty(globalThis, versionKey)
})

async function openHost(version: string | undefined) {
  vi.unstubAllGlobals()
  if (version === undefined) Reflect.deleteProperty(globalThis, versionKey)
  else vi.stubGlobal(versionKey, version)
  // Reload only the plugin so its top-level compile constant sees this test's __HB_VERSION__.
  vi.resetModules()
  const Flash = await import('../../../subscription/index.ts')
  const host = await hostFixture(() => { throw new Error('No wire request is expected') })
  try {
    await host.ctx.plugin(Flash)
    const sessionId = version === undefined ? 'runtime-version-uninjected' : 'runtime-version-injected'
    await host.create(sessionId)
    const service = host.ctx.get('smartFlashSubscriptions')!
    const read = (command: LiveCommand = { kind: 'read' }) => host.ctx.typertGateway.invoke({
      peer: host.ctx.connection.browserPeer,
      namespace: 'smartFlashSimulation',
      method: 'request',
      args: { sessionId, command },
    }) as Promise<ReadReply>
    return { host, service, sessionId, read }
  } catch (error) {
    await host.close()
    throw error
  }
}

// The existing first lines.seen() reads both subscription meters. All three calls are fixture GETs.
function expectDiscoveryOnly(host: Awaited<ReturnType<typeof hostFixture>>) {
  expect([...host.fetched].sort()).toEqual([
    'GET https://ollama.com/api/balance',
    'GET https://opencode.ai/inference/go/v1/models',
    'GET https://opencode.ai/inference/go/v1/usage',
  ])
  expect(host.logical).toEqual([])
  expect(host.prepared).toEqual([])
  expect(host.requests).toEqual([])
}

describe('registerRemote 返回实际加载版本', () => {
  it('read 的 runtimeVersion 只取纯版本号 __HB_VERSION__，请求字段不能伪造，读取不发单也不开官方余额', async () => {
    const version = '4.5.6'
    const opened = await openHost(version)
    try {
      const { host, service, sessionId, read } = opened
      expect(service.officialBalanceEnabled()).toBe(false)
      expect((service.view(sessionId) as ReadReply).runtimeVersion).toBeUndefined()

      const view = await read({ kind: 'read' })
      expect(view.runtimeVersion).toBe(version)
      expect(view.runtimeVersion).not.toBe('0.2.16')
      expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api' && (e.enabled || e.paidApproved))).toEqual([])
      expect(service.officialBalanceEnabled()).toBe(false)
      expectDiscoveryOnly(host)

      const forged = await read({
        kind: 'read', runtimeVersion: '9.9.9', buildVersion: '9.9.9', [versionKey]: '9.9.9',
      } as unknown as LiveCommand)
      expect(forged.runtimeVersion).toBe(version)
      expect(forged.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api' && (e.enabled || e.paidApproved))).toEqual([])
      expect(service.officialBalanceEnabled()).toBe(false)
      expectDiscoveryOnly(host)
    } finally {
      await opened.host.close()
    }
  }, 60_000)

  it('未注入 __HB_VERSION__ 时不把调试回退号 0.2.16 当实际版本，请求字段也不能伪造', async () => {
    const opened = await openHost(undefined)
    try {
      const { host, service, sessionId, read } = opened
      expect(service.officialBalanceEnabled()).toBe(false)
      expect((service.view(sessionId) as ReadReply).runtimeVersion).toBeUndefined()

      const view = await read({ kind: 'read' })
      expect(view.runtimeVersion).toBeUndefined()
      expect(view.runtimeVersion).not.toBe('0.2.16')
      expect(view.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api' && (e.enabled || e.paidApproved))).toEqual([])
      expect(service.officialBalanceEnabled()).toBe(false)
      expectDiscoveryOnly(host)

      const forged = await read({
        kind: 'read', runtimeVersion: '0.2.16', buildVersion: '0.2.16', [versionKey]: '0.2.16',
      } as unknown as LiveCommand)
      expect(forged.runtimeVersion).toBeUndefined()
      expect(forged.runtimeVersion).not.toBe('0.2.16')
      expect(forged.endpointPlan.endpoints.filter(e => e.route === 'deepseek-api' && (e.enabled || e.paidApproved))).toEqual([])
      expect(service.officialBalanceEnabled()).toBe(false)
      expectDiscoveryOnly(host)
    } finally {
      await opened.host.close()
    }
  }, 60_000)
})
