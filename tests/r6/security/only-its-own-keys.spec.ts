/** 安全检查 · 报错或按停止时，插件为了给报错打码会先读 Key。只读自己线路的，不碰 DSH 里别的供应商的；
 * 自己线路的一个也不能少；某一个读不出来，报错照样交给用户，其余的照样打码。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { subscriptionProfile } from '../../../subscription/native.mjs'
import { createN19Harness, findLeakedKeys, N19_KEYS, streamCall, writeOpenAICompletionsSSE, type ServerHandler } from '../audit/n19/_harness.ts'

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })

/** 台子里配了、但和插件无关的三个供应商。 */
const UNRELATED = ['N19_KEY_ANTHROPIC', 'N19_KEY_RESPONSES', 'N19_KEY_CUSTOM_OAI']

const open: { close(): Promise<void> }[] = []
afterEach(async () => { for (const h of open.splice(0)) await h.close() })

async function boot(handler: ServerHandler) {
  const h = await createN19Harness(handler, { enroll: false })
  open.push(h)
  await h.create('sec-keys')
  return h
}
async function step(handler: ServerHandler, signal?: AbortSignal) {
  const h = await boot(handler)
  h.host.resolved.length = 0
  const { finish } = await streamCall(h.ctx, 'sec-keys', { text: 'hello', ...(signal ? { signal } : {}) })
  return { end: finish?.reason.kind, sent: h.recorded.length, unrelated: [...new Set(h.host.resolved)].filter(ref => UNRELATED.includes(ref)) }
}
const refuse = (message: string): ServerHandler => (_req, res) => {
  res.writeHead(400, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }))
}

describe('不读别家的 Key', () => {
  it('对照：正常答完，不读', async () => {
    const r = await step((_req, res, info) => writeOpenAICompletionsSSE(res, String(info.body.model),
      [{ delta: { role: 'assistant', content: 'ok' } }, { delta: {}, finish: 'stop' }]))
    expect([r.end, r.sent]).toEqual(['stop', 1])
    expect(r.unrelated).toEqual([])
  })

  it('用户按停止：不读', async () => {
    const stop = new AbortController()
    const r = await step(() => { stop.abort(new Error('user pressed stop')) }, stop.signal)
    expect([r.end, r.sent]).toEqual(['aborted', 1])
    expect(r.unrelated).toEqual([])
  })

  it('服务商报错：不读', async () => {
    const r = await step(refuse('messages: field is not valid'))
    expect([r.end, r.sent], '两家各问一次').toEqual(['error', 2])
    expect(r.unrelated).toEqual([])
  })
})

describe('自己线路的 Key 一个不少', () => {
  /** 能当线路用的写法，打码时都要认得出来；以后加新线路也由这题守着。 */
  const ways = DEFAULT_REGISTRY.list().flatMap(ch => {
    const models = [{ id: ch.modelIds[0]! }], api = ch.match.apis![0]!
    return [
      ...(ch.approvedBaseURLs ?? []).map(baseURL => ({ route: ch.id, id: 'a-name-the-user-made-up', profile: { api, baseURL, apiKeyEnv: 'SOME_KEY', models } })),
      ...(ch.match.allowBuiltinBare ? ch.match.providerIds! : []).map(id => ({ route: ch.id, id,
        // 只有 DSH 自带的名字可以只写 Key；旧名字 deepseek-official 不写全，DSH 自己也发不出。
        profile: id === ch.defaultProvider ? { apiKeyEnv: 'SOME_KEY' } : { api, baseURL: ch.approvedBaseURLs[0], apiKeyEnv: 'SOME_KEY', models } })),
    ]
  })
  it.each(ways)('$route · $id · $profile.baseURL', ({ route, id, profile }) => {
    expect(subscriptionProfile(route, id, profile)).toMatchObject({ route, ref: id })
    expect(DEFAULT_REGISTRY.matchProvider(id, profile)?.id).toBe(route)
  })
})

describe('有一个 Key 读不出来', () => {
  const broken: Record<string, () => Promise<never>> = {
    '读的时候报错': async () => { throw new Error('the key store is locked') },
    '一调用就抛错': () => { throw new TypeError('not a valid reference') },
  }
  it.each(Object.keys(broken))('%s：报错照样到用户手里，出事那条线路的 Key 照样打码', async (how) => {
    // 说了是太长的，当场交给 DSH，不去问另一家：看到的就是这一家的话。
    const h = await boot(refuse(`This model's maximum context length is 131072 tokens; field is not valid for ${N19_KEYS.OLLAMA}`))
    await h.rpc('sec-keys', { kind: 'pick', value: 'ollama' })
    const credentials = (h.ctx as unknown as { credentials: { resolve(ref: unknown): Promise<unknown> } }).credentials
    const read = credentials.resolve.bind(credentials)
    let failed = 0
    vi.spyOn(credentials, 'resolve').mockImplementation(ref => {
      if (String(ref) !== 'A10_FIXTURE_GO') return read(ref)
      failed++
      return broken[how]!()
    })
    const { finish } = await streamCall(h.ctx, 'sec-keys', { text: 'hello' })
    expect(failed).toBeGreaterThan(0)
    expect(finish?.reason.kind === 'error' && finish.reason.failure.message).toContain('field is not valid')
    expect(findLeakedKeys(finish)).toEqual([])
  })
})
