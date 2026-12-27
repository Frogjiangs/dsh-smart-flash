/** atk032/sb · S9 图片（真实插件端到端）：Go 开着且能看图（逻辑模型声明 text+image）、Go 座位占满、官方账号线可用时，
 * 带图请求落到官方 Messages 线；官方请求 body 里 0 个图片块，0 次 Files 请求。工具读图、已卸载图片同验。 */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  closeOpenedHosts, holdSse, holdSubscriptionSeat, makeAccountHost,
} from './account-harness.ts'

const PLACEHOLDER = 'image omitted because this model accepts text only'

function imageBlock(name = 'pic.png', offloaded = false): ContentBlock {
  const hash = createHash('sha256').update(`TEST_ONLY:${name}`).digest('hex')
  return {
    type: 'image',
    ...(offloaded ? { offloaded: true as const } : {}),
    attachment: {
      attachmentId: `sha256:${hash}` as never,
      mediaType: 'image/png', bytes: 68, width: 1, height: 1, name,
    },
  } as ContentBlock
}

afterEach(async () => {
  vi.restoreAllMocks()
  await closeOpenedHosts()
})

/** Go enabled with image support, fixed 1 seat held; Ollama off; official account line on and ready. */
async function makeFullImageHost() {
  const h = await makeAccountHost({ subReply: call => holdSse(call.body.model), mountAttachments: true })
  try {
    await h.waitAccount()
    const view = await h.invoke({ kind: 'read' })
    const plan = {
      ...view.endpointPlan,
      endpoints: view.endpointPlan.endpoints.map(e => e.route === 'ollama' ? { ...e, enabled: false } : e),
    }
    await h.invoke({ kind: 'saveEndpoints', plan })
    await h.invoke({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 1 })
    await h.enableOfficial(false)
    await h.waitOfficialReady()
    const hold = await holdSubscriptionSeat(h, 's9-hold')
    expect(h.counters.messages, 'hold goes to the subscription, not official').toBe(0)
    expect(h.host.requests.length).toBeGreaterThanOrEqual(1)
    return { h, hold }
  } catch (error) {
    await h.close()
    throw error
  }
}

describe('S9 · 官方 Messages 线 0 个图片块、0 次 Files 请求（真实插件端到端）', () => {
  it('新图片：Go 满着时带图主请求走官方账号线，body 0 图片块、图片变文字占位、无 Files URL', async () => {
    const { h, hold } = await makeFullImageHost()
    try {
      // The logical model is declared image-capable while Go is enabled: DSH itself did not project this picture away.
      const info = await h.host.ctx.llm.resolveModelInfo('smart-flash-live', 'flash-1214')
      expect(info.inputModalities).toContain('image')
      await h.createSession('s9-fresh')
      const res = await h.send('s9-fresh', {
        timeoutMs: 5000,
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'TEST_ONLY describe the new screenshot' }, imageBlock('fresh.png')],
        })],
      })
      expect(res.error).toBeUndefined()
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('ACCOUNT-REPLY')
      expect(h.counters.messages).toBe(1)
      expect(h.double.imagesSent).toBe(0)
      expect(h.double.requests).toHaveLength(1)
      const raw = JSON.stringify(h.messagesCalls[0]!.body)
      expect(raw).not.toContain('"type":"image"')
      expect(raw).not.toContain('TEST_ONLY_image_bytes')
      expect(raw).not.toContain('"image_url"')
      expect(raw).not.toContain('"base64"')
      expect(raw.split(PLACEHOLDER).length - 1).toBe(1)
      expect(h.allUrls.some(url => /files/i.test(url))).toBe(false)
      // Only the held Go request hit Go/Ollama; nothing else fell back to a subscription wire.
      expect(h.host.requests).toHaveLength(1)
    } finally {
      await hold.release()
      await h.close()
    }
  })

  it('工具读出的图片 + 已卸载的图片：走官方账号线时 body 0 图片块，两处都成文字占位，无 Files URL', async () => {
    const { h, hold } = await makeFullImageHost()
    try {
      await h.createSession('s9-tool')
      const user1 = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'TEST_ONLY older turn' }, imageBlock('unloaded.png', true)],
      })
      const asst1 = createAssistantMessage({
        source: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
        content: [{ type: 'tool-call', id: 'call_img_1' as never, name: 'read_image', arguments: '{"file_path":"bug.png"}' }],
      })
      const tool1 = createToolResultMessage({
        callId: 'call_img_1' as never,
        content: [{ type: 'text', text: '<path>bug.png</path><type>image</type>' }, imageBlock('tool-read.png')],
        isError: false,
      })
      const res = await h.send('s9-tool', { timeoutMs: 5000, messages: [user1, asst1, tool1] })
      expect(res.error).toBeUndefined()
      expect(res.finish?.reason.kind).toBe('stop')
      expect(res.text).toBe('ACCOUNT-REPLY')
      expect(h.counters.messages).toBe(1)
      expect(h.double.imagesSent).toBe(0)
      expect(h.double.requests).toHaveLength(1)
      const raw = JSON.stringify(h.messagesCalls[0]!.body)
      expect(raw).not.toContain('"type":"image"')
      expect(raw).not.toContain('TEST_ONLY_image_bytes')
      expect(raw).not.toContain('"image_url"')
      expect(raw).not.toContain('"base64"')
      expect(raw.split(PLACEHOLDER).length - 1).toBe(2)
      expect(h.allUrls.some(url => /files/i.test(url))).toBe(false)
      expect(h.host.requests).toHaveLength(1)
    } finally {
      await hold.release()
      await h.close()
    }
  })
})
