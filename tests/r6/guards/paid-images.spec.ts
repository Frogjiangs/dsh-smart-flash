/** 官方余额按图收费，而且每一步都会把前面的图再收一遍。所以走官方余额时，模型看过的图换成一句说明，只发没看过的那张。
 * 订阅线路不按图收费，图照旧。真的 Cordis + LlmRuntime + pi-ai，全程离线。 */
import { describe, expect, it } from 'vitest'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { offloadSeenImages } from '../../../subscription/history.ts'

const image = (id: string) => ({ type: 'image', image: { id } }) as never
const user = (...content: unknown[]) => ({ role: 'user', content }) as unknown as RequestMessage
const reply = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] }) as unknown as RequestMessage
const shown = (messages: readonly RequestMessage[]) => messages.map(m => m.content.map(b => b.type === 'image' ? (b as { offloaded?: boolean }).offloaded === true ? '说明' : '图' : '字').join(''))

describe('走官方余额时，看过的图不再发第二遍', () => {
  it('模型答过以后，前面的图都换成说明；后来新发的图照发', () => {
    const before = [user({ type: 'text', text: '看' }, image('a')), reply('看到了'), user(image('b')), reply('也看到了'), user({ type: 'text', text: '再看' }, image('c'))]
    expect(shown(offloadSeenImages(before))).toEqual(['字说明', '字', '说明', '字', '字图'])
    expect(shown(before), '原来的对话一个字不改').toEqual(['字图', '字', '图', '字', '字图'])
  })
  it('模型还没答过：第一张图照发', () => {
    const before = [user(image('a'))]
    expect(offloadSeenImages(before)).toBe(before)
  })
  it('没有看过的图要换：原样交回，前面的缓存不受影响', () => {
    const before = [user({ type: 'text', text: '你好' }), reply('你好'), user(image('b'))]
    expect(offloadSeenImages(before)).toBe(before)
  })
})
