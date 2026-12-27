/** 几份题共用：谁的账号里有 GLM-5.3、Kimi K3.1 Pro，勾上哪些，再开一个模拟的 DSH。 */
import { vi } from 'vitest'
import { world, type LineId, type World } from '../service/seat-decision-rig.ts'

export const GLM = 'glm-5.3', KIMI = 'kimi-k3.1-pro'
export const MODELS: Record<string, { name: string; contextWindow: number; maxTokens: number; modalities: string[]; efforts: string[] }> = {
  [GLM]: { name: 'GLM-5.3', contextWindow: 202_752, maxTokens: 32_768, modalities: ['text', 'image'], efforts: ['low', 'high'] },
  [KIMI]: { name: 'Kimi K3.1 Pro', contextWindow: 262_144, maxTokens: 16_384, modalities: ['text'], efforts: ['medium'] },
}
export const FIVE: readonly LineId[] = ['go', 'go2', 'go3', 'ol', 'ol2']
/** 两家叫法不一样：Ollama 的名字后面带标签。 */
export const upstream = (line: LineId, model: string): string => line.startsWith('ol') ? model + ':cloud' : model
/** 这几个账号里配了这几个模型。 */
export const having = (lines: readonly LineId[], ...models: string[]): NonNullable<Parameters<typeof world>[0]['models']> =>
  Object.fromEntries(lines.map(l => [l, models.map(m => ({ id: upstream(l, m), ...MODELS[m]! }))]))

export async function open(o: Parameters<typeof world>[0], ...ticked: string[]): Promise<World> {
  const w = await world(o)
  for (const id of ticked) await w.tick(id)
  return w
}
/** 这几个对话都用这个模型；不写就是 Flash 1214。 */
export const all = (w: World, model: string | undefined, ...who: string[]) => { for (const id of who) w.use(id, model) }
/** 插件自己的随机上下浮动固定成零，两次才能逐笔对。 */
export const still = () => vi.spyOn(Math, 'random').mockReturnValue(0.5)
export const official = (w: World) => [...w.posts.filter(p => p.paid), ...w.admitted.filter(a => a.line === 'pay')].map(p => p.who)
