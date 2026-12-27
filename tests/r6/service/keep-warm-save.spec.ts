import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { readV2Config } from '../../../subscription/storage/v2-store.ts'
import { hostFixture } from './host-fixture.ts'

it('关闭保温没存上时，别的会话刷新也能看到，直接重试成功后重载仍关闭', async () => {
  const host = await hostFixture(() => { throw Error('不应发请求') })
  try {
    const { ctx, home } = host
    const plugin = await ctx.plugin(Flash)
    await host.create('main')
    await host.create('other')
    const rpc = (sessionId: string, command: LiveCommand = { kind: 'read' }) => ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
    }) as Promise<LiveView>
    const stop = () => rpc('main', { kind: 'setKeepWarm', on: false })
    expect((await rpc('main')).keepWarm?.on).toBe(true)
    const dir = join(home, 'state', 'smart-flash-v2')
    writeFileSync(dir, '挡住配置目录')
    const stopped = await stop()
    expect(stopped.keepWarm?.on).toBe(false)
    const pending = { on: false, offUnsaved: stopped.message }
    expect((await rpc('other')).keepWarm).toMatchObject(pending)
    expect(stopped.message).toMatch(/保温已关闭.*没存上.*重启 DSH.*可能/)
    expect((await stop()).keepWarm).toMatchObject(pending)
    unlinkSync(dir)
    expect((await stop()).keepWarm?.on).toBe(false)
    expect((await rpc('other')).keepWarm).not.toHaveProperty('offUnsaved')
    expect(readV2Config(join(dir, 'config.json'))?.keepWarm?.on).toBe(false)
    await plugin.dispose()
    await ctx.plugin(Flash)
    expect((await rpc('main')).keepWarm?.on).toBe(false)
    expect(host.requests).toHaveLength(0)
  } finally { await host.close() }
})
