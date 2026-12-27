/** atk032 · Claude 席 · 思考档位就近向上取，在官方线上会不会比用户选的多花钱。
 * sb 席逐档核过 body；这里打三处他没打的：只开官方时用户还有没有地方调低档位、之前选过的低档会不会被悄悄抬到最高、
 * 以及向上取的每一格到底抬了几级（给主控算账）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { EFFORT_LEVELS, lineEffort } from '../../../../subscription/flash-model.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { closeOpenHosts, makeAccountHost, type AccountHost } from './harness.ts'

afterEach(closeOpenHosts)

const OFFERED = ['off', 'low', 'high', 'max']
const sentEffort = (h: AccountHost, i: number) => {
  const b = h.double.requests[i]!.body as { thinking?: { type?: string }; output_config?: { effort?: string } }
  return b.thinking?.type === 'disabled' ? 'off' : b.output_config?.effort
}
const menu = async (h: AccountHost) => (await h.host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).reasoning?.efforts.map(e => String(e.id))

describe('就近向上取 · 账号线只有 off / low / high / max', () => {
  it('每一档实际发什么；有的档绝不改；抬高的只有三格，且只抬到紧挨着的那一档', () => {
    const got = Object.fromEntries(EFFORT_LEVELS.map(a => [a, lineEffort(a, OFFERED, true, true).effort]))
    console.log('[claude][effort-table]', JSON.stringify(got))
    expect(got).toEqual({ off: 'off', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' })
  })
  it('账号线只给 off（DSH 关了思考）：任何档都只发 off', () => {
    for (const a of [...EFFORT_LEVELS, undefined]) expect(lineEffort(a, ['off'], true, true).effort).toBe('off')
  })
  it('辅助请求没选档位时不给档位（它本来也不许走官方）', () => {
    expect(lineEffort(undefined, OFFERED, true, false)).toEqual({})
  })
})

describe('只开官方、订阅全关', () => {
  it('会话里已经选过 low / off：官方照发 low / off，不抬', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await h.enableOfficial(true)
    await h.waitOfficialReady()
    for (const reasoningEffort of ['low', 'off']) await h.send({ reasoningEffort })
    expect([sentEffort(h, 0), sentEffort(h, 1)]).toEqual(['low', 'off'])
  })

  it('模型菜单还得有思考档位可选：否则新会话每一步都是最高档，用户没有地方调低', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    await h.enableOfficial(true)
    await h.waitOfficialReady()
    const levels = await menu(h)
    await h.send()
    console.log('[claude][official-only-menu]', JSON.stringify({ menu: levels ?? null, sentWithoutChoice: sentEffort(h, 0) }))
    expect(sentEffort(h, 0)).toBe('max')
    expect(levels, '官方账号线自己支持 off/low/high/max').toEqual(OFFERED)
  })
})
