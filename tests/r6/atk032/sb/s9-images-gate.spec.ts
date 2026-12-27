/** atk032/sb · S9 图片（闸门/步骤层）：新图片、工具读出的图片、已卸载的图片 → 官方 Messages body 0 个图片块、0 次 Files 请求。
 * Offline: real Cordis + LlmRuntime + PiAi, FakeExtensionRegistry / MessagesDouble / wireCounter, real MessagesGate,
 * scripted official lease; logical model is declared image-capable (supportsImages=true) so pictures arrive at step.ts
 * and step.ts itself must project them away for the Messages line (keepImages=false). */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime, {
  createAssistantMessage, createToolResultMessage, createUserMessage,
  type ContentBlock, type GenerateOptions, type RequestMessage, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ACCOUNT_MODEL, ACCOUNT_PROVIDER, ACCOUNT_URL, MessagesGate,
} from '../../../../subscription/account-line.ts'
import { installLiveAdapter } from '../../../../subscription/step.ts'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../../subscription/contracts.ts'
import { FakeRouter, GO, text, type Plan } from '../../history/fixture.ts'
import {
  FakeExtensionRegistry, MessagesDouble, wireCounter,
  type MessagesDoubleOptions, type WireCallRecord, type WireCounter,
} from '../../official-balance/messages-double.ts'

const MESSAGES_URL = `${ACCOUNT_URL}/v1/messages`
const GO_WIRE = `${GO.baseURL}/chat/completions`
const GO_KEY_ENV = 'TEST_ONLY_ATK032_SBB_GO_KEY'
const GO_KEY_VALUE = 'TEST_ONLY_placeholder_go_value_not_a_key'
const PLACEHOLDER = 'image omitted because this model accepts text only'

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setTimeout(resolve, 0))
}
const kindOf = (chunks: readonly StreamChunk[]): string | undefined => {
  const last = chunks.at(-1)
  return last?.type === 'finish' ? last.reason.kind : undefined
}
const messagesFetches = (wire: WireCounter): number => wire.fetches.filter(url => url === MESSAGES_URL).length

class FakeSessionLog extends Service {
  exclusions: (() => boolean)[] = []
  constructor(ctx: Context) { super(ctx, 'sessionLogDeepSeek') }
  registerExclusion(fn: () => boolean): void { this.exclusions.push(fn) }
}

function official(endpointId = 'official-1') {
  return {
    route: 'deepseek-api' as const,
    endpointId,
    provider: ACCOUNT_PROVIDER,
    model: ACCOUNT_MODEL,
    baseURL: ACCOUNT_URL,
    billing: 'payg' as const,
    paidApproved: true as const,
    admit: () => true,
  }
}

function imageBlock(name = 'pic.png', offloaded = false): ContentBlock {
  const hash = createHash('sha256').update(`TEST_ONLY:${name}`).digest('hex')
  return {
    type: 'image',
    ...(offloaded ? { offloaded: true as const } : {}),
    attachment: {
      attachmentId: `sha256:${hash}` as never,
      mediaType: 'image/png',
      bytes: 68,
      width: 1,
      height: 1,
      name,
    },
  } as ContentBlock
}

async function makeHost(options: { plan: Plan; supportsImages?: boolean; double?: Omit<Partial<MessagesDoubleOptions>, 'ctx'> }) {
  const home = await mkdtemp(join(tmpdir(), 'atk032-sb-s9-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('DSH_AGENTS_HOME', join(home, 'agents'))
  const ctx = new Context()
  ctx.provide('credentials', {
    resolve: async (name: string) => {
      if (name === GO_KEY_ENV) return { value: GO_KEY_VALUE }
      throw Error('atk032/sb fixture: unexpected credential reference ' + name)
    },
  })
  const wire = wireCounter({
    allow: {
      [GO_WIRE]: (call: WireCallRecord) => text(String(call.body['model'] ?? GO.model), 'FROM-GO'),
    },
  })
  wire.install()
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    try { await ctx.fiber.dispose() } finally {
      vi.unstubAllGlobals(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true })
    }
    if (wire.refused.length > 0) throw new Error('atk032/sb fixture: unexpected fetches ' + wire.refused.join(', '))
  }
  try {
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(PiAi, { providers: { [GO.provider]: { apiKeyEnv: GO_KEY_ENV, models: [{ id: GO.model }] } } })
    ctx.provide('attachments', {})
    await ctx.plugin(FakeSessionLog)
    await ctx.plugin(FakeExtensionRegistry)
    const router = new FakeRouter(options.plan)
    const double = new MessagesDouble({ ctx, ...options.double })
    ctx.llm.registerAdapter([ACCOUNT_PROVIDER], double)
    const gate = new MessagesGate()
    await ctx.plugin({
      name: 'atk032-sb-s9-live-adapter',
      inject: ['llm'],
      apply: (scoped: Context) => installLiveAdapter(scoped, router, undefined, {
        messagesGate: gate,
        ...(options.supportsImages === true ? { supportsImages: async () => true } : {}),
      }),
    })
    await settle()
    const run = async (messages: readonly RequestMessage[]) => {
      const chunks: StreamChunk[] = []
      const request = {
        provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId('atk032-sb-s9'),
        messages: [...messages],
      } as GenerateOptions
      for await (const chunk of ctx.llm.stream(request)) chunks.push(chunk)
      return chunks
    }
    return { ctx, router, wire, double, gate, run, close }
  } catch (error) {
    await close()
    throw error
  }
}

describe('S9 · 官方 Messages 线 0 个图片块、0 次 Files 请求（步骤层）', () => {
  it('新图片（当前轮用户消息带图）：1 次官方 Messages，body 0 图片块，图片变成文字占位，无 Files URL', async () => {
    const host = await makeHost({ plan: () => official(), supportsImages: true })
    try {
      const chunks = await host.run([createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'TEST_ONLY describe the new screenshot' }, imageBlock('new.png')],
      })])
      expect(kindOf(chunks)).toBe('stop')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.imagesSent).toBe(0)
      const body = host.wire.messages[0]!.body
      const raw = JSON.stringify(body)
      expect(raw).not.toContain('"type":"image"')
      expect(raw).not.toContain('TEST_ONLY_image_bytes')
      expect(raw).not.toContain('"image_url"')
      expect(raw).not.toContain('"base64"')
      expect(raw.split(PLACEHOLDER).length - 1).toBe(1)
      expect(host.wire.fetches).toEqual([MESSAGES_URL])
      expect(host.wire.refused).toEqual([])
      expect(host.wire.fetches.some(url => /files/i.test(url))).toBe(false)
    } finally { await host.close() }
  })

  it('工具读出的图片 + 已卸载的图片：body 0 图片块，两处都成为文字占位，无 Files URL', async () => {
    const host = await makeHost({ plan: () => official(), supportsImages: true })
    try {
      const user1 = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'TEST_ONLY older turn' }, imageBlock('unloaded.png', true)],
      })
      const asst1 = createAssistantMessage({
        source: { provider: 'opencode-go', model: GO.model },
        content: [{ type: 'tool-call', id: 'call_img_1' as never, name: 'read_image', arguments: '{"file_path":"bug.png"}' }],
      })
      const tool1 = createToolResultMessage({
        callId: 'call_img_1' as never,
        content: [{ type: 'text', text: '<path>bug.png</path><type>image</type>' }, imageBlock('tool-read.png')],
        isError: false,
      })
      const chunks = await host.run([user1, asst1, tool1])
      expect(kindOf(chunks)).toBe('stop')
      expect(messagesFetches(host.wire)).toBe(1)
      expect(host.wire.messages).toHaveLength(1)
      expect(host.double.imagesSent).toBe(0)
      const raw = JSON.stringify(host.wire.messages[0]!.body)
      expect(raw).not.toContain('"type":"image"')
      expect(raw).not.toContain('TEST_ONLY_image_bytes')
      expect(raw).not.toContain('"image_url"')
      expect(raw).not.toContain('"base64"')
      expect(raw.split(PLACEHOLDER).length - 1).toBe(2)
      expect(host.wire.fetches).toEqual([MESSAGES_URL])
      expect(host.wire.refused).toEqual([])
      expect(host.wire.fetches.some(url => /files/i.test(url))).toBe(false)
    } finally { await host.close() }
  })
})
