import { expect, it, vi } from 'vitest'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { hostFixture } from './host-fixture.ts'

it('reads the DSH default model, follows settings changes, and omits it when unreadable', async () => {
  const host = await hostFixture(() => { throw Error('No wire request is expected') }, {
    defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  try {
    await host.ctx.plugin(Flash)
    await host.create('default-model-session')
    const service = host.ctx.get('smartFlashSubscriptions')!
    const id = 'default-model-session'
    expect(service.view(id).defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })

    host.setDefaultModel({ provider: 'ollama-cloud', model: 'glm-5.4' })
    expect(service.view(id).defaultModel).toEqual({ provider: 'ollama-cloud', model: 'glm-5.4' })

    host.setDefaultModel({ provider: LIVE_PROVIDER, model: LIVE_MODEL })
    expect(service.view(id).defaultModel).toEqual({ provider: LIVE_PROVIDER, model: LIVE_MODEL })

    // DSH 里存了一半的设置：没有模型名，就当没有默认模型。
    host.setDefaultModel({ provider: 'deepseek', model: '' })
    expect(service.view(id)).not.toHaveProperty('defaultModel')

    host.setDefaultModel(undefined, true)
    const failed = service.view(id)
    expect(failed).not.toHaveProperty('defaultModel')
    expect(failed.endpointPlan.endpoints.length).toBeGreaterThan(0)

    host.setDefaultModel({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(service.view(id).defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
  } finally {
    await host.close()
  }
})

it('takes the default model from the same settings read as the providers, so a first view costs one describe()', async () => {
  const host = await hostFixture(() => { throw Error('No wire request is expected') }, {
    defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
  })
  try {
    // describe() holds the Host's only thread for 35-50 ms on a full profile.
    const describe = vi.spyOn(host.ctx.settings, 'describe')
    await host.ctx.plugin(Flash)
    await host.create('one-read')
    const service = host.ctx.get('smartFlashSubscriptions')!
    expect(service.view('one-read').defaultModel).toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(service.view('one-read').providers?.length).toBeGreaterThan(0)
    expect(describe).toHaveBeenCalledTimes(1)
  } finally {
    await host.close()
  }
})
