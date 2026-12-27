/**
 * Smart Flash 贴图、拖文件、read_image / document_render 与换线边界验证。
 * 使用真实 DSH 运行时（hostFixture + 真实 PiAiAdapter + 真实 LlmRuntime + 附件服务）。
 */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type RequestMessage,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { PiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { request as remoteRequest } from '../../../src/client/remote.ts'
import * as Flash from '../../../subscription/index.ts'
import { planAccount, type AccountSource, type CatalogModel } from '../../../subscription/accounts.ts'
import { GO_CHAT_URL } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveCommand, type LiveView } from '../../../subscription/contracts.ts'
import { chatReply, GO_MODEL, hostFixture, OLLAMA_MODEL, textReply, type WireCall } from './host-fixture.ts'

// 1x1 valid PNG bytes
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function makeImageBlock(name = 'screenshot.png', bytes = TINY_PNG, width = 3000, height = 2000): ContentBlock {
  const hash = createHash('sha256').update(bytes).digest('hex')
  return {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${hash}` as never,
      mediaType: 'image/png',
      bytes: bytes.byteLength,
      width,
      height,
      name,
    },
  }
}

function makeFileBlock(name = 'app.ts', text = 'export const x = 1\n'): ContentBlock {
  const bytes = Buffer.from(text, 'utf8')
  const hash = createHash('sha256').update(bytes).digest('hex')
  return {
    type: 'file',
    attachment: {
      attachmentId: `sha256:${hash}` as never,
      name,
      bytes: bytes.byteLength,
    },
  }
}

/** Minimal real-contract AttachmentStore matching @deepseek-ai/dsh-attachment for pi-ai & LlmRuntime. */
function mountAttachments(ctx: { provide: (name: string, val: unknown) => void }, imageBytes = TINY_PNG, targets: { width: number; height: number }[] = []) {
  ctx.provide('attachments', {
    imageLimits: {
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      maxImagesPerMessage: 10,
      maxImageBytes: 10 * 1024 * 1024,
      maxMessageImageBytes: 20 * 1024 * 1024,
      maxImagePixels: 25_000_000,
      maxImageDimension: 8192,
    },
    imageHostPath: (ref: { attachmentId: string }) => `/host/attachments/images/${ref.attachmentId}.png`,
    fileHostPath: (ref: { attachmentId: string; name: string }) => `/host/attachments/files/${ref.attachmentId}-${ref.name}`,
    readImageRequest: async (ref: { width: number; height: number }, target: { width: number; height: number }) => (targets.push(target), {
      data: new Uint8Array(imageBytes),
      mediaType: 'image/png' as const,
      bytes: imageBytes.byteLength,
      width: Math.min(ref.width, target.width),
      height: Math.min(ref.height, target.height),
    }),
  })
  ctx.provide('fs', {
    processPathFromHostPath: (hostPath: string) => hostPath,
  })
}

async function runStream(
  ctx: Awaited<ReturnType<typeof hostFixture>>['ctx'],
  sessionId: string,
  messages: RequestMessage[],
  extra: Partial<GenerateOptions> = {},
) {
  const prepared = await ctx.llm.prepareCall({
    provider: LIVE_PROVIDER,
    model: LIVE_MODEL,
    maxTokens: 512,
  })
  const chunks: StreamChunk[] = []
  let text = ''
  let finish: Extract<StreamChunk, { type: 'finish' }> | undefined
  for await (const chunk of prepared.stream({
    ...prepared.config,
    sessionId: SessionId(sessionId),
    messages,
    ...extra,
  })) {
    chunks.push(chunk)
    if (chunk.type === 'text-delta') text += chunk.text
    if (chunk.type === 'finish') finish = chunk
  }
  return { chunks, text, finish }
}

async function mountRpc(ctx: Awaited<ReturnType<typeof hostFixture>>['ctx']) {
  const clientCtx = new Context()
  const conn = ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await clientCtx.plugin(TypertRegistry)
  await clientCtx.plugin((scoped: Context) => installConnection(scoped, {
    interactions: 'none',
    location: { hostname: '127.0.0.1' },
    transport: {
      fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer),
      openStream: async function* () {},
    },
  }))
  await clientCtx.plugin(clientGateway)
  const panel = clientCtx.plugin({ inject: ['remote'], apply() {} })
  await panel
  return {
    rpc: (sessionId: string, command: LiveCommand) => remoteRequest(panel.ctx, sessionId, command) as Promise<LiveView>,
    close: () => clientCtx.fiber.dispose(),
  }
}

/** OpenCode Go reports every window used up, resetting in an hour. */
const exhaustedGo = () => Response.json({
  usage: Object.fromEntries(['rolling', 'weekly', 'monthly'].map(key => [key, {
    percent: 100, status: 'rate-limited', resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
  }])),
})

async function setGoEnabled(client: Awaited<ReturnType<typeof mountRpc>>, sid: string, enabled: boolean) {
  const plan = structuredClone((await client.rpc(sid, { kind: 'read' })).endpointPlan)
  for (const ep of plan.endpoints) if (ep.route === 'go') ep.enabled = enabled
  await client.rpc(sid, { kind: 'saveEndpoints', plan })
}

const wireOf = (call: WireCall | undefined) => JSON.stringify(call?.body.messages)
const NOTE = 'image omitted because this model accepts text only'
const readImageTools = [
  { name: 'read_image', description: 'read image', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
  { name: 'edit', description: 'edit file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
]
const callReadImage = (model: string) => chatReply(model, [
  { delta: { role: 'assistant', reasoning_content: 'need to inspect screenshot',
    tool_calls: [{ index: 0, id: 'call_img_1', type: 'function', function: { name: 'read_image', arguments: '{"file_path":"bug.png"}' } }] } },
  { delta: {}, finish: 'tool_calls' },
])
const readImageStep = (replayState?: unknown) => createAssistantMessage({
  source: { provider: LIVE_PROVIDER, model: LIVE_MODEL, ...(replayState ? { replayState: replayState as never } : {}) },
  content: [
    { type: 'reasoning', text: 'need to inspect screenshot' },
    { type: 'tool-call', id: 'call_img_1' as never, name: 'read_image', arguments: '{"file_path":"bug.png"}' },
  ],
})

const open: Array<{ close(): Promise<unknown> }> = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(h => h.close()))
})

describe('Smart Flash 图片与文件输入真实走查', () => {
  it('1. 能看图的线路在用时报 text+image，DSH 读图要的计价和缩放都有；只剩纯文字线路时退回 text 也不报错', async () => {
    const host = await hostFixture(call => textReply(call.body.model))
    open.push(host)
    mountAttachments(host.ctx)
    await host.ctx.plugin(Flash)
    const client = await mountRpc(host.ctx)
    open.push(client)
    const sid = 'sf-capability'
    await host.create(sid)

    expect((await host.ctx.llm.listModels(LIVE_PROVIDER))[0]?.inputModalities).toEqual(['text', 'image'])
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).inputModalities).toEqual(['text', 'image'])
    const img = makeImageBlock() as Extract<ContentBlock, { type: 'image' }>
    // dsh-spill-policy / dsh-token-meter price any tool image synchronously; dsh-cua sizes screenshots the same way.
    expect(host.ctx.llm.imageRequestPricing(LIVE_PROVIDER, LIVE_MODEL)!.priceImages([img as never])[0]!.visualTokens).toBeGreaterThan(0)
    const target = host.ctx.llm.imageRequestTarget(LIVE_PROVIDER, LIVE_MODEL, img.attachment)
    expect(Math.max(target.width, target.height)).toBeLessThanOrEqual(2000)

    // Only Ollama Cloud left: DSH has no image data for it, so the logical model is text only again.
    await setGoEnabled(client, sid, false)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).inputModalities).toEqual(['text'])
    expect(host.ctx.llm.imageRequestPricing(LIVE_PROVIDER, LIVE_MODEL)!.priceImages([img as never])[0]!.visualTokens).toBe(0)
    expect(() => host.ctx.llm.imageRequestTarget(LIVE_PROVIDER, LIVE_MODEL, img.attachment)).not.toThrow()
    await setGoEnabled(client, sid, true)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).inputModalities).toEqual(['text', 'image'])
  })

  it('1b. Ollama Cloud 只有在 DSH「设置 → 模型」里勾了图片才算能看图（DSH 没有它的内置资料）', async () => {
    const host = await hostFixture(call => textReply(call.body.model), {
      providers: {
        'ollama-cloud': {
          apiKeyEnv: 'A10_FIXTURE_OLLAMA', api: 'openai-completions', baseURL: 'https://ollama.com/v1',
          models: [{ id: OLLAMA_MODEL, contextWindow: 128_000, maxTokens: 65_536, input: ['text', 'image'] }],
        } as never,
      },
    })
    open.push(host)
    mountAttachments(host.ctx)
    await host.ctx.plugin(Flash)
    const client = await mountRpc(host.ctx)
    open.push(client)
    const sid = 'sf-ollama-ticked'
    await host.create(sid)
    await setGoEnabled(client, sid, false)
    expect((await host.ctx.llm.resolveModelInfo(LIVE_PROVIDER, LIVE_MODEL)).inputModalities).toEqual(['text', 'image'])
    const res = await runStream(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '看图' }, makeImageBlock()] })])
    expect(res.finish?.reason.kind).toBe('stop')
    expect(host.requests.at(-1)?.url).toContain('ollama.com')
    expect(wireOf(host.requests.at(-1))).toContain('image_url')
  })

  it('2. 带图请求只走支持图片的线路（OpenCode Go），即使该会话上一轮走过 Ollama；纯文字与拖入文件照旧', async () => {
    const host = await hostFixture(call => textReply(call.body.model, `from:${call.body.model}`))
    open.push(host)
    mountAttachments(host.ctx)
    await host.ctx.plugin(Flash)
    const sf = host.ctx.get('smartFlashSubscriptions')!

    const sid = 'sf-img-route-only'
    await host.create(sid)

    // Warm session onto Ollama first with a text+file turn (code/PDF file handle)
    sf.pick(sid, 'ollama', 'user')
    const fileRes = await runStream(host.ctx, sid, [
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '看看这个文件' }, makeFileBlock('demo.ts')],
      }),
    ])
    expect(fileRes.finish?.reason.kind).toBe('stop')
    expect(host.requests.at(-1)?.url).toContain('ollama.com')
    expect(JSON.stringify(host.requests.at(-1)?.body.messages)).toContain('File \\"demo.ts\\"')

    // Switch back to auto: session.last is ollama-1, but pasting a screenshot MUST route to OpenCode Go with real image_url
    sf.pick(sid, 'auto', 'user')
    const imgRes = await runStream(host.ctx, sid, [
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: '截图里报了什么错？' }, makeImageBlock('err.png')],
      }),
    ])
    expect(imgRes.finish?.reason.kind).toBe('stop')
    const wire = host.requests.at(-1)!
    expect(wire.url).toContain('opencode.ai')
    const raw = JSON.stringify(wire.body.messages)
    expect(raw).toContain('image_url')
    expect(raw).toContain('data:image/png;base64,')
    expect(raw).not.toContain('image omitted because this model accepts text only')
  })

  it('3. 纯文字先落到 Ollama，模型调 read_image / document_render 读图后：续步自动切到 OpenCode Go 且后续续步不报错', async () => {
    const host = await hostFixture((call: WireCall) => {
      if (call.url.includes('ollama.com')) {
        return chatReply(call.body.model, [
          {
            delta: {
              role: 'assistant',
              reasoning_content: 'need to inspect screenshot',
              tool_calls: [{ index: 0, id: 'call_img_1', type: 'function', function: { name: 'read_image', arguments: '{"file_path":"bug.png"}' } }],
            },
          },
          { delta: {}, finish: 'tool_calls' },
        ])
      }
      // Step 2 on Go returns another tool call (with reasoning) to verify Step 3 is NOT blocked by analyzeHistory
      if (host.requests.filter(r => r.url.includes('opencode.ai')).length === 1) {
        return chatReply(call.body.model, [
          {
            delta: {
              role: 'assistant',
              reasoning_content: 'saw the screenshot, editing code',
              tool_calls: [{ index: 0, id: 'call_edit_2', type: 'function', function: { name: 'edit', arguments: '{"file_path":"a.ts"}' } }],
            },
          },
          { delta: {}, finish: 'tool_calls' },
        ])
      }
      return textReply(call.body.model, '已按截图修好')
    })
    open.push(host)
    mountAttachments(host.ctx)
    await host.ctx.plugin(Flash)
    const sf = host.ctx.get('smartFlashSubscriptions')!

    const sid = 'sf-read-image-handover'
    await host.create(sid)
    const tools = [
      { name: 'read_image', description: 'read image', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
      { name: 'edit', description: 'edit file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
    ]

    // Step 1: force pure-text step 1 onto Ollama to deterministically trigger the mid-turn image tool handover
    sf.pick(sid, 'ollama', 'user')
    const user1 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '看看工作区里的 bug.png' }] })
    const step1 = await runStream(host.ctx, sid, [user1], { tools })
    expect(step1.finish?.reason.kind).toBe('tool-calls')
    expect(host.requests.at(-1)?.url).toContain('ollama.com')

    // Switch back to auto (simulating auto mode having picked Ollama on Step 1)
    sf.pick(sid, 'auto', 'user')
    const asst1 = createAssistantMessage({
      source: {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...(step1.finish?.replayState ? { replayState: step1.finish.replayState } : {}),
      },
      content: [
        { type: 'reasoning', text: 'need to inspect screenshot' },
        { type: 'tool-call', id: 'call_img_1' as never, name: 'read_image', arguments: '{"file_path":"bug.png"}' },
      ],
    })
    const tool1 = createToolResultMessage({
      callId: 'call_img_1' as never,
      content: [{ type: 'text', text: '<path>bug.png</path><type>image</type>' }, makeImageBlock('bug.png')],
      isError: false,
    })

    // Step 2: tool result carries image -> MUST release text-only Ollama pin and route to OpenCode Go with real image!
    const step2 = await runStream(host.ctx, sid, [user1, asst1, tool1], { tools })
    expect(step2.finish?.reason.kind).toBe('tool-calls')
    const wire2 = host.requests.at(-1)!
    expect(wire2.url).toContain('opencode.ai')
    expect(JSON.stringify(wire2.body.messages)).toContain('image_url')

    // Step 3: Go called edit -> MUST stay on Go and NOT be blocked by mixed-route reasoning check!
    const asst2 = createAssistantMessage({
      source: {
        provider: LIVE_PROVIDER,
        model: LIVE_MODEL,
        ...(step2.finish?.replayState ? { replayState: step2.finish.replayState } : {}),
      },
      content: [
        { type: 'reasoning', text: 'saw the screenshot, editing code' },
        { type: 'tool-call', id: 'call_edit_2' as never, name: 'edit', arguments: '{"file_path":"a.ts"}' },
      ],
    })
    const tool2 = createToolResultMessage({
      callId: 'call_edit_2' as never,
      content: [{ type: 'text', text: 'edited ok' }],
      isError: false,
    })
    const step3 = await runStream(host.ctx, sid, [user1, asst1, tool1, asst2, tool2], { tools })
    expect(step3.finish?.reason.kind).toBe('stop')
    expect(step3.text).toBe('已按截图修好')
    expect(host.requests.at(-1)?.url).toContain('opencode.ai')
  })

  it('4. 对话里有旧图、后面只说文字：不锁在能看图的线路；纯文字线路收到一句说明，Go 照带原图', async () => {
    const host = await hostFixture(call => textReply(call.body.model, 'ok'))
    open.push(host)
    mountAttachments(host.ctx)
    await host.ctx.plugin(Flash)
    const sf = host.ctx.get('smartFlashSubscriptions')!
    const sid = 'sf-old-image'
    await host.create(sid)
    const history: RequestMessage[] = [
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '旧截图' }, makeImageBlock('old.png')] }),
      createAssistantMessage({ source: { provider: 'anthropic', model: 'claude-sonnet' }, content: [{ type: 'text', text: '我看到了按钮' }] }),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续把这个按钮改蓝' }] }),
    ]

    sf.pick(sid, 'ollama', 'user')
    const onText = await runStream(host.ctx, sid, history)
    expect(onText.finish?.reason.kind).toBe('stop')
    expect(host.requests.at(-1)?.url).toContain('ollama.com')
    expect(wireOf(host.requests.at(-1))).toContain(NOTE)
    expect(wireOf(host.requests.at(-1))).not.toContain('image_url')

    sf.pick(sid, 'go', 'user')
    const onGo = await runStream(host.ctx, sid, history)
    expect(onGo.finish?.reason.kind).toBe('stop')
    expect(host.requests.at(-1)?.url).toContain('opencode.ai')
    expect(wireOf(host.requests.at(-1))).toContain('image_url')
  })



  it('7. 一次贴五张很大的图：都发给 Go，每张都按 Go 的上限缩到 2000 以内', async () => {
    const host = await hostFixture(call => textReply(call.body.model))
    open.push(host)
    const targets: { width: number; height: number }[] = []
    mountAttachments(host.ctx, TINY_PNG, targets)
    await host.ctx.plugin(Flash)
    const sid = 'sf-five-big'
    await host.create(sid)
    const five = [1, 2, 3, 4, 5].map(i => makeImageBlock(`big${i}.png`, Buffer.concat([TINY_PNG, Buffer.from([i])]), 8000, 6000))
    const res = await runStream(host.ctx, sid, [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '五张图' }, ...five] })])
    expect(res.finish?.reason.kind).toBe('stop')
    expect(host.requests.at(-1)?.url).toContain('opencode.ai')
    expect(wireOf(host.requests.at(-1)).match(/data:image\/png;base64,/g)).toHaveLength(5)
    expect(targets).toHaveLength(5)
    for (const t of targets) expect(Math.max(t.width, t.height)).toBeLessThanOrEqual(2000)
  })





  it('11. IMAGE_OFFLOAD_REQUIRED 透传 offloadImages 且不触发冷却（给 dsh-compaction-image-offload 重试）', async () => {
    const host = await hostFixture(call => textReply(call.body.model), {
      providers: {
        'opencode-go': {
          apiKeyEnv: 'A10_FIXTURE_GO',
          maxRequestImages: 1,
          models: [{ id: GO_MODEL }],
        } as never,
      },
    })
    open.push(host)
    mountAttachments(host.ctx)
    await host.ctx.plugin(Flash)
    const sf = host.ctx.get('smartFlashSubscriptions')!

    const sid = 'sf-image-offload'
    await host.create(sid)
    const twoImages = [
      createUserMessage({
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '两张图' },
          makeImageBlock('a.png', Buffer.concat([TINY_PNG, Buffer.from('a')])),
          makeImageBlock('b.png', Buffer.concat([TINY_PNG, Buffer.from('b')])),
        ],
      }),
    ]
    const res = await runStream(host.ctx, sid, twoImages)
    expect(res.finish?.reason.kind).toBe('error')
    if (res.finish?.reason.kind === 'error') {
      expect(res.finish.reason.failure.code).toBe('IMAGE_OFFLOAD_REQUIRED')
      expect(res.finish.reason.failure.offloadImages).toBe(1)
    }
    // Lease must be returned unsent (no cooldown)
    const view = sf.view(sid)
    expect(view.endpoints.find(e => e.route === 'go')?.state).not.toBe('cooldown')
    expect(host.requests).toHaveLength(0)
  })
})
