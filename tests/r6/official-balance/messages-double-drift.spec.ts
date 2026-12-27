/** K2 · 替身和本机装的 DSH 有没有分家。
 * 只读 DSH 安装目录里的源码文件（不启动 DSH，不读它的数据目录），加几条替身自测。 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  createUserMessage, LlmError,
  type GenerateOptions, type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  FakeExtensionRegistry, MessagesDouble, messagesError, messagesInBandError, messagesText, wireCounter,
} from './messages-double.ts'

const DSH = process.env.DSH_APP_DIR ?? 'E:/APP/DeepSeek Harness/resources/app/dsh'
const lib = join(DSH, 'node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js')
const extLib = join(DSH, 'node_modules/@deepseek-ai/dsh-deepseek-llm-api-extensions/lib/index.js')
const accountLib = join(DSH, 'node_modules/@deepseek-ai/dsh-llm-deepseek-account/lib/index.js')

const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const options = (extra: Partial<GenerateOptions> = {}): GenerateOptions => ({
  provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 128,
  messages: [user('TEST_ONLY hello')], ...extra,
})

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

afterEach(() => { vi.unstubAllGlobals() })

describe('本机 DSH 的源码没变（只读安装目录）', () => {
  it.skipIf(!existsSync(lib))('Messages 发送顺序没变', () => {
    const s = readFileSync(lib, 'utf8')
    const a = s.indexOf('prepareRequestExtensions(body'), b = s.indexOf('live.throwIfAborted();', a), c = s.indexOf('await fetch(messagesURL', b), d = s.indexOf('this.dependencies.resolveHeaders?.(requestIdentity)', c)
    expect(a > 0 && b > a && c > b && d > c).toBe(true)
    expect(s).toContain('signal: live,')                          // requestIdentity 带 live
    expect(s).toContain('collides with the base request')
  })

  it.skipIf(!existsSync(extLib))('扩展注册表 lib：prepare 吞提供者异常并省略字段，headers 吞异常省略头，只有中止才拒绝', () => {
    const s = readFileSync(extLib, 'utf8')
    // headers() 里提供者抛错：记一条日志，省略这个头
    expect(s).toContain('its provider failed')
    expect(s).toContain('its value cannot be sent verbatim as an HTTP field value')
    // prepare() 里提供者抛错：省略这个字段，不拒绝整个请求
    expect(s).toContain('because its preparation failed')
    expect(s).toContain('omitting field')
    // abortable 只在 signal 中止时拒绝
    expect(s).toContain('aborted.reject(signal.reason)')
    expect(s).toContain('Promise.race([work, aborted.promise])')
    // 调用顺序：abortable 在 prepare 之前定义，prepare 在 headers 之前
    const abortableAt = s.indexOf('async function abortable')
    const prepareAt = s.indexOf('async prepare(request)')
    const omittingAt = s.indexOf('because its preparation failed')
    const headersAt = s.indexOf('headers(request)')
    const providerFailedAt = s.indexOf('its provider failed')
    expect(abortableAt > 0 && prepareAt > abortableAt && omittingAt > prepareAt && headersAt > omittingAt && providerFailedAt > headersAt).toBe(true)
  })

  it.skipIf(!existsSync(accountLib))('账号适配器 lib：QUOTA 映射成 ACCOUNT_QUOTA 并保留 failure（status），未登录码不变', () => {
    const s = readFileSync(accountLib, 'utf8')
    expect(s).toContain('if (error.code === QUOTA_EXCEEDED_CODE)')
    expect(s).toContain('new LlmError(error.message, ACCOUNT_QUOTA_EXCEEDED_CODE, {')
    expect(s).toContain('...error.failure,')
    expect(s).toContain('"ACCOUNT_SIGN_IN_REQUIRED"')
  })
})

describe('替身自测', () => {
  it('FakeExtensionRegistry：prepare 提供者抛错 → 字段省略不拒绝；中止才拒绝', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)
    const reg = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    const undoThrow = reg.register('test_only_throws', { prepare: () => { throw new Error('TEST_ONLY_prepare_failure') } })
    const undoGood = reg.register('test_only_good', { prepare: () => ({ value: { ok: 'TEST_ONLY_value' } }) })
    const signal = new AbortController().signal
    const prepared = await reg.prepare({ hostname: 'api.deepseek.com', body: { model: 'deepseek-flash' }, signal })
    expect(Object.keys(prepared.fields)).toEqual(['test_only_good'])
    expect(prepared.fields['test_only_good']).toEqual({ ok: 'TEST_ONLY_value' })
    expect(Object.hasOwn(prepared.fields, 'test_only_throws')).toBe(false)
    await prepared.accept()

    const undoSlow = reg.register('test_only_slow', { prepare: () => new Promise<undefined>(() => {}) })
    const ac = new AbortController()
    const pending = reg.prepare({ hostname: 'api.deepseek.com', body: { model: 'deepseek-flash' }, signal: ac.signal })
    ac.abort(new Error('TEST_ONLY_abort'))
    await expect(pending).rejects.toThrow('TEST_ONLY_abort')
    await undoThrow(); await undoGood(); await undoSlow()
  })

  it('FakeExtensionRegistry：headers 提供者抛错 → 头省略；值不合法也省略；只留合法头', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)
    const reg = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    const undoThrow = reg.registerHeader('x-deepseek-harness-test-throws', { value: () => { throw new Error('TEST_ONLY_header_failure') } })
    const undoBad = reg.registerHeader('x-deepseek-harness-test-bad', { value: () => 'TEST_ONLY with\nnewline' })
    const undoGood = reg.registerHeader('x-deepseek-harness-test-good', { value: () => 'TEST_ONLY_header_value' })
    const headers = reg.headers({ signal: new AbortController().signal })
    expect({ ...headers }).toEqual({ 'x-deepseek-harness-test-good': 'TEST_ONLY_header_value' })
    expect(() => reg.registerHeader('x-deepseek-harness-test-good', { value: () => 'TEST_ONLY_dup' })).toThrow(/already registered/)
    expect(() => reg.register('', { prepare: () => undefined })).toThrow(/non-blank/)
    expect(() => reg.registerHeader('Bad-Header', { value: () => undefined })).toThrow(/lowercase/)
    expect(() => reg.registerHeader('x-deepseek-harness-session-id', { value: () => undefined })).toThrow(/reserved/)
    await undoThrow(); await undoBad(); await undoGood()
  })

  it('MessagesDouble：字段名 model 返回撞名值 → REQUEST_EXTENSION 且 fetch 0 次', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)
    const reg = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    reg.register('model', { prepare: () => ({ value: 'TEST_ONLY_collision' }) })
    const wire = wireCounter()
    wire.install()
    const double = new MessagesDouble({ ctx })
    const error = await collect(double.stream(options())).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).code).toBe('REQUEST_EXTENSION')
    expect((error as LlmError).message).toContain('collides with the base request')
    expect(wire.fetches).toEqual([])
    expect(wire.refused).toEqual([])
    expect(double.requests).toEqual([])
  })

  it('MessagesDouble：prepare → headers → fetch；SSE 转文字块、usage、finish；默认 thinking high', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)
    const reg = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    const order: string[] = []
    reg.register('test_only_field', { prepare: () => { order.push('prepare'); return { value: 'TEST_ONLY_field' } } })
    reg.registerHeader('x-deepseek-harness-test-only', { value: () => { order.push('headers'); return 'TEST_ONLY_header' } })
    const wire = wireCounter({ reply: () => { order.push('fetch'); return messagesText('TEST_ONLY answer') } })
    wire.install()
    const double = new MessagesDouble({ ctx })
    const chunks = await collect(double.stream(options()))
    expect(order).toEqual(['prepare', 'headers', 'fetch'])
    expect(wire.fetches).toEqual(['https://api.deepseek.com/anthropic/v1/messages'])
    const request = wire.messages[0]!
    expect(request.method).toBe('POST')
    expect(request.body['model']).toBe('deepseek-flash')
    expect(request.body['stream']).toBe(true)
    expect(request.body['max_tokens']).toBe(128)
    expect(request.body['test_only_field']).toBe('TEST_ONLY_field')
    expect(request.body['thinking']).toEqual({ type: 'enabled' })
    expect(request.body['output_config']).toEqual({ effort: 'high' })
    expect(request.headers['content-type']).toBe('application/json')
    expect(request.headers['x-deepseek-harness-test-only']).toBe('TEST_ONLY_header')
    expect(chunks.map(c => c.type)).toEqual(['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
    expect(chunks[1]).toEqual({ type: 'text-delta', index: 0, text: 'TEST_ONLY answer' })
    const finish = chunks.at(-1)
    expect(finish?.type === 'finish' ? finish.reason : undefined).toEqual({ kind: 'stop' })
    expect(double.prepareCalls).toBe(0)
    expect(double.imagesSent).toBe(0)
    expect(wire.refused).toEqual([])
  })

  it('MessagesDouble：402 / 流内余额不足 / 429 的分类与账号映射', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)

    let reply: () => Response = () => messagesError(402, 'Insufficient Balance')
    const wire = wireCounter({ reply: () => reply() })
    wire.install()
    const double = new MessagesDouble({ ctx })

    const e402 = await collect(double.stream(options())).catch((e: unknown) => e)
    expect(e402).toBeInstanceOf(LlmError)
    expect((e402 as LlmError).code).toBe('ACCOUNT_QUOTA')
    expect((e402 as LlmError).failure.status).toBe(402)

    reply = () => messagesInBandError('invalid_request_error', 'Insufficient Balance')
    const inBand = await collect(double.stream(options())).catch((e: unknown) => e)
    expect(inBand).toBeInstanceOf(LlmError)
    expect((inBand as LlmError).code).toBe('ACCOUNT_QUOTA')
    expect((inBand as LlmError).failure.status).toBeUndefined()

    reply = () => messagesError(429, 'Insufficient Balance')
    const e429 = await collect(double.stream(options())).catch((e: unknown) => e)
    expect(e429).toBeInstanceOf(LlmError)
    expect((e429 as LlmError).code).toBe('ACCOUNT_QUOTA')
    expect((e429 as LlmError).failure.status).toBe(429)

    reply = () => messagesError(500, 'boom')
    const e500 = await collect(double.stream(options())).catch((e: unknown) => e)
    expect(e500).toBeInstanceOf(LlmError)
    expect((e500 as LlmError).code).toBe('SERVER')
    expect((e500 as LlmError).failure.status).toBe(500)

    expect(wire.messages).toHaveLength(4)
    expect(double.requests).toHaveLength(4)
  })

  it('MessagesDouble：skipExtensions 不调钩子；mutateBody 改 body；off/max 思考档位；图片计数', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)
    const reg = ctx.get('deepseekLlmApiExtensions') as FakeExtensionRegistry
    let hooks = 0
    reg.register('test_only_field', { prepare: () => { hooks++; return { value: 'TEST_ONLY_field' } } })
    reg.registerHeader('x-deepseek-harness-test-only', { value: () => { hooks++; return 'TEST_ONLY_header' } })
    const wire = wireCounter()
    wire.install()

    const skipped = new MessagesDouble({ ctx, skipExtensions: true })
    const first = await collect(skipped.stream(options()))
    expect(hooks).toBe(0)
    expect(first.at(-1)?.type).toBe('finish')
    expect(wire.messages[0]!.headers['x-deepseek-harness-test-only']).toBeUndefined()
    expect(wire.messages[0]!.body['test_only_field']).toBeUndefined()

    const mutated = new MessagesDouble({ ctx, mutateBody: body => { body['max_tokens'] = 99_999 } })
    await collect(mutated.stream(options({ reasoningEffort: 'off' as GenerateOptions['reasoningEffort'] })))
    expect(wire.messages[1]!.body['max_tokens']).toBe(99_999)
    expect(wire.messages[1]!.body['thinking']).toEqual({ type: 'disabled' })
    expect(wire.messages[1]!.body['output_config']).toBeUndefined()
    expect(hooks).toBe(2)

    await collect(mutated.stream(options({ reasoningEffort: 'max' as GenerateOptions['reasoningEffort'] })))
    expect(wire.messages[2]!.body['thinking']).toEqual({ type: 'enabled' })
    expect(wire.messages[2]!.body['output_config']).toEqual({ effort: 'max' })

    const withImage = [createUserMessage({
      source: { kind: 'user' },
      content: [
        { type: 'text', text: 'TEST_ONLY look' },
        { type: 'image', attachment: { attachmentId: 'TEST_ONLY_att', mediaType: 'image/png', width: 1, height: 1, bytes: 4 } as never },
      ],
    })]
    expect(mutated.imagesSent).toBe(0)
    await collect(mutated.stream(options({ messages: withImage })))
    expect(mutated.imagesSent).toBe(1)
  })

  it('MessagesDouble：fileRetryOnce 首次 500 后再发一次（无闸门时第二发成功）；未登录抛 ACCOUNT_SIGN_IN_REQUIRED', async () => {
    const ctx = new Context()
    await ctx.plugin(FakeExtensionRegistry)
    const wire = wireCounter({ reply: (_call, index) => index === 0 ? messagesError(500, 'TEST_ONLY first fails') : messagesText('TEST_ONLY second') })
    wire.install()
    const retry = new MessagesDouble({ ctx, fileRetryOnce: true })
    const chunks = await collect(retry.stream(options()))
    expect(wire.messages).toHaveLength(2)
    expect(chunks.some(c => c.type === 'text-delta' && c.text === 'TEST_ONLY second')).toBe(true)

    const signedOut = new MessagesDouble({ ctx, signedIn: () => false })
    const error = await collect(signedOut.stream(options())).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LlmError)
    expect((error as LlmError).code).toBe('ACCOUNT_SIGN_IN_REQUIRED')
    expect(wire.messages).toHaveLength(2)
  })
})
