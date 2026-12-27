/** 哪些型号名算 Flash 1214。认错了，就会拿更贵的加速版、别的快照或别的模型来答，还照样计费。 */
import { expect, it } from 'vitest'
import { DEFAULT_REGISTRY, matchFlashModel } from '../../../subscription/channels.ts'

const kind = (id: string, route?: string) => matchFlashModel([{ id }], route === undefined ? undefined : DEFAULT_REGISTRY.get(route)).kind

it('没登记过的供应商：只有明写 1214 的标准版才算', () => {
  for (const id of ['deepseek-v4.1-flash-1214', 'deepseek/deepseek-v4.1-flash-1214', 'accounts/fw/models/deepseek-v4p1-flash-1214', 'deepseek-v4.1-flash:1214'])
    expect(kind(id), id).toBe('confirmed')
  for (const id of ['deepseek-v4.1-flash-1214-fast', 'deepseek-v4.1-flash-fast', 'deepseek-v4.1-flash-1214:batch', 'deepseek-v4.1-flash-0324', 'deepseek-v4-flash', 'deepseek-v4-flash-0324'])
    expect(kind(id), id).toBe('mismatch')
  expect(kind('deepseek-v4.1-flash')).toBe('unconfirmed')
  for (const id of ['deepseek-v4.1-pro-1214', 'kimi-k3']) expect(kind(id), id).toBe('none')
})

it('同一家里标准版和加速版都有：只认标准版，不管谁排在前面', () => {
  const models = [{ id: 'deepseek-v4.1-flash-1214-fast' }, { id: 'deepseek-v4.1-flash' }, { id: 'deepseek-v4.1-flash-1214' }]
  expect(matchFlashModel(models)).toEqual({ kind: 'confirmed', model: 'deepseek-v4.1-flash-1214' })
})

it('Go 和 Ollama：只认各自登记的那个名字，别的写法都不自动用', () => {
  expect(kind('deepseek-v4.1-flash', 'go')).toBe('confirmed')
  expect(kind('deepseek-v4.1-flash:1214', 'ollama')).toBe('confirmed')
  for (const [route, id] of [['go', 'deepseek-v4.1-flash-1214'], ['go', 'deepseek-v4.1-flash-fast'], ['ollama', 'deepseek-v4.1-flash-1214'], ['ollama', 'deepseek-v4-flash:1214']] as const)
    expect(kind(id, route), `${route} ${id}`).not.toBe('confirmed')
})
