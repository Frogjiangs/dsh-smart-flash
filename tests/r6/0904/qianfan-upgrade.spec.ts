import { it, expect } from 'vitest'
import { canReuse } from '../../../subscription/client-account-saved.tsx'
import { createChannelRegistry, discoverChannels, otherModels } from '../../../subscription/channels.ts'
import { catalogSubscriptionPlanOf } from '../../../subscription/profiles/builtin.ts'
import { FLASH_PUBLIC } from '../../../subscription/profiles/gateway-policy.ts'
import { subscriptionProfile } from '../../../subscription/native.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { PROBE_I18N } from '../../../subscription/probe-format-i18n.mjs'

const route = 'baidu-qianfan-token-personal'
const earlier = 'deepseek-v4.1-flash-1017'
const plan = getCatalogProfile(route)!
function inspect(ids: string[]) {
  const profile = { api: plan.api, baseURL: plan.exactBases[0]!, apiKeyEnv: 'PLAN_KEY', models: ids.map(id => ({ id })) }
  const source = { myplan: profile }, original = structuredClone(source)
  const registry = createChannelRegistry(() => source)
  const [item] = discoverChannels(source, registry)
  const models = otherModels(profile, registry.get(route), 'myplan', 65_536)
  const pick = (id?: string) => subscriptionProfile(route, 'myplan', profile, registry, id)
  const unchanged = () => expect(source).toEqual(original)
  return { item: item!, registry, models, pick, unchanged }
}

it('offers the documented Flash version when adding a Qianfan plan', () => {
  const preset = catalogSubscriptionPlanOf(route)!
  expect(preset).toMatchObject({ model: earlier, joinable: true, optIn: true })
  expect(preset.models.some(m => m.id === FLASH_PUBLIC)).toBe(false)
  expect(plan.flash1214Ids).toEqual([])
  expect(plan.intro?.planNote?.zh).toMatch(/1017.*1214/)
  for (const note of [plan.intro?.planNote, { zh: PROBE_I18N.zh.qianfanPersonalUnmetered, en: PROBE_I18N.en.qianfanPersonalUnmetered }]) {
    expect(note?.zh).not.toMatch(/自动扣减|不扣余额|仅含旧版/)
    expect(note?.en).not.toMatch(/auto-deduct|includes Flash 1017 only/i)
  }
})

it.each([[earlier], [FLASH_PUBLIC, earlier], [earlier, FLASH_PUBLIC]].map(list => [list] as const))(
  'recognizes %j as a plan that requires consent and explicit model selection', ids => {
    const { item, registry, models, pick, unchanged } = inspect(ids)
    expect(registry.get(route)?.billing).toBe('unknown')
    expect(item).toMatchObject({ route, status: 'opt-in-required', model: earlier, enabled: false })
    expect(item.reason).not.toContain('可查套餐积分')
    expect(canReuse(item)).toBe(true)
    expect([...models.keys()]).toEqual([earlier])
    expect(pick(earlier).model).toBe(earlier)
    expect(() => pick(FLASH_PUBLIC)).toThrow('MODEL_NOT_CONFIGURED')
    expect(() => pick()).toThrow('MODEL_NOT_CONFIGURED')
    unchanged()
  },
)

it('keeps a 1214-only DSH profile intact and explains how to resume without silently downgrading', () => {
  const { item, registry, models, pick, unchanged } = inspect([FLASH_PUBLIC])
  expect(registry.get(route)?.custom).not.toBe(true)
  expect(item).toMatchObject({ route, status: 'excluded', billing: 'unknown' })
  expect(item.reason).toMatch(/1017/)
  expect(canReuse(item)).toBe(false)
  expect(models.size).toBe(0)
  for (const model of [undefined, FLASH_PUBLIC, earlier]) expect(() => pick(model)).toThrow()
  unchanged()
})
