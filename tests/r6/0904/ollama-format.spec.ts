/** Ollama Cloud returns no structured output (docs.ollama.com/cloud, 2026-12-15). A request for JSON goes to an account that can
 * return it, or is refused before anything is sent. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { describeModel, FLASH_PUBLIC, rowCapabilities } from '../../../subscription/profiles/gateway-policy.ts'
import { done, frame, meter, ownerFixture } from '../0617/owner/fixture.ts'

const OLLAMA = 'deepseek-v4.1-flash:1214', DAY = 86_400_000
const shape = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false }
const schema = { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: shape } }
const object = { type: 'json_object' }
const strictTool = { type: 'function', function: { name: 'read', parameters: shape, strict: true } }
const allow = { kind: 'setGatewayMeteredPools', allow: true } as const
type Id = 'go' | 'ollama'
type Sent = { id: string; body: Record<string, any> }

/** Go and Ollama as the only accounts, each confirmed by the user unless the test says otherwise. */
async function rig(ids: Id[] = ['go', 'ollama'], limit = 2) {
  const sent: Sent[] = [], held = new Map<string, Promise<void>>(), refuse = new Map<string, number>()
  const checks: NonNullable<Parameters<typeof ownerFixture>[0]>['checks'] = {}
  const f = await ownerFixture({ limit, checks, transport: async function* (body, { ep }, admit) {
    if (!admit()) return
    sent.push({ id: ep.id, body: structuredClone(body) })
    await held.get(ep.id)
    if (refuse.has(ep.id)) throw Object.assign(Error('UPSTREAM_REFUSED'), { refused: true, status: 429, retryMs: refuse.get(ep.id) })
    yield Buffer.from(frame({ content: '{"n":1}' }) + done)
  } })
  const enable = async (on: Id[]) => {
    const plan = f.lines.endpointPlan()
    for (const ep of plan.endpoints) ep.enabled = on.includes(ep.id as Id)
    f.lines.save(plan)
    for (const id of on) await f.lines.verify(id)
  }
  const { token } = await f.issue('pi', 'openai-chat')
  await enable(ids)
  await f.command(allow)
  const ask = (body: object = {}, headers: Record<string, string> = {}) => fetch(f.baseUrl + '/v1/chat/completions', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: f.model, messages: [{ role: 'user', content: 'question' }], ...body }) })
  const caps = async (key = token) => (await (await fetch(f.baseUrl + '/v1/models', { headers: { authorization: 'Bearer ' + key } })).json())
    .data[0]?.capabilities
  return { f, sent, held, refuse, checks, enable, ask, caps, token, went: () => sent.map(s => s.id) }
}
type Rig = Awaited<ReturnType<typeof rig>>
/** Refused for its format and nothing else. Gemini has no codes of ours, so there the sentence tells. */
async function refused(r: Rig, reply: Response) {
  const { error } = await reply.json() as { error: { code: unknown; message: string } }
  expect(reply.status).toBe(400)
  if (error.code === 400) expect(error.message).toMatch(/UNSUPPORTED RESPONSE FORMAT|this JSON output/)
  else expect(error.code).toBe('UNSUPPORTED_RESPONSE_FORMAT')
  expect(r.f.lines.seatsOut()).toBe(0)
}
/** The path names the model, and the body must not. */
const google = (r: Rig, token: string, generationConfig: object) => fetch(r.f.baseUrl + '/v1beta/models/' + r.f.model + ':generateContent', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'question' }] }], generationConfig }) })
const chat = (session: string) => ({ 'x-opencode-session': session, 'x-session-id': session, 'x-opencode-session-id': session })
afterEach(() => { vi.restoreAllMocks() })

describe('what each account says it can do', () => {
  const go = { product: getCatalogProfile('go')!, target: { model: 'deepseek-v4.1-flash' } }
  const ollama = { product: getCatalogProfile('ollama')!, target: { model: OLLAMA } }
  const minimax = { product: getCatalogProfile('minimax-m-plan-cn')!, target: { model: 'DeepSeek-Flash' } }
  const wires = ['chat', 'responses', 'messages', 'gemini'] as const

  it('has Ollama claim neither kind of JSON and leaves its tools as they were', () => {
    expect(rowCapabilities(FLASH_PUBLIC, ollama)).toMatchObject({ responseFormats: ['text'], jsonObject: false, jsonSchema: false,
      strictSchema: true, toolChoices: ['required', 'function'], parallelToolCalls: true, reasoning: true })
    expect(rowCapabilities(FLASH_PUBLIC, go)).toMatchObject({ jsonObject: true, jsonSchema: true, strictSchema: true })
  })

  it.each([['Ollama', ollama], ['MiniMax', minimax]])('does not let %s take JSON away from Go, in either order', (_, other) => {
    for (const rows of [[go, other], [other, go]]) {
      const pool = describeModel(FLASH_PUBLIC, rows as never, [...wires])
      expect(pool.capabilities).toMatchObject({ json_object: true, json_schema: true })
      for (const wire of wires) expect(pool.policy?.[wire]).toMatchObject({ strictSchema: true, responseFormats: expect.arrayContaining(['json_object', 'json_schema']) })
    }
    const alone = describeModel(FLASH_PUBLIC, [other] as never, [...wires])
    expect(alone.capabilities).toMatchObject({ json_object: false, json_schema: false })
  })

  it('still allows only what every account takes for the other settings', () => {
    const pool = describeModel(FLASH_PUBLIC, [go, minimax] as never, ['chat'])
    expect(pool.capabilities?.parallel_tool_calls).toBe(false)
    expect(pool.policy?.chat).toMatchObject({ toolChoices: ['auto'], parallelToolCalls: false })
  })
})

describe('Go and Ollama together', () => {
  it('lists JSON while Go is there and sends every such request to Go, unchanged', async () => {
    const r = await rig()
    try {
      expect(await r.caps()).toMatchObject({ json_object: true, json_schema: true })
      for (let n = 0; n < 4; n++) for (const response_format of [schema, object]) {
        expect((await r.ask({ response_format })).status).toBe(200)
        expect(r.sent.at(-1)).toMatchObject({ id: 'go', body: { model: 'deepseek-v4.1-flash', response_format } })
      }
      expect(r.sent).toHaveLength(8)
    } finally { await r.f.close() }
  })

  it('does the same for Responses and Gemini', async () => {
    const r = await rig()
    try {
      const codex = await r.f.issue('codex-cli', 'openai-responses'), gemini = await r.f.issue('gemini-cli', 'gemini-generate')
      const format = { type: 'json_schema', name: 'answer', strict: true, schema: shape }
      expect((await r.f.post(codex.token, { input: 'question', text: { format } }, '/v1/responses')).status).toBe(200)
      expect(r.sent.at(-1)).toMatchObject({ id: 'go', body: { response_format: schema } })
      const { additionalProperties, ...plain } = shape
      const config = [{ responseMimeType: 'application/json', responseJsonSchema: plain }, { responseMimeType: 'application/json' }]
      for (const generationConfig of config) {
        const reply = await google(r, gemini.token, generationConfig)
        expect([reply.status, await reply.text()]).toEqual([200, expect.any(String)])
      }
      expect(r.sent.slice(1).map(s => [s.id, s.body.response_format.type])).toEqual([['go', 'json_schema'], ['go', 'json_object']])
    } finally { await r.f.close() }
  })

  it('waits for Go when Go is full instead of using the free Ollama account', async () => {
    const r = await rig(undefined, 1), end = Promise.withResolvers<void>()
    try {
      r.held.set('go', end.promise)
      const first = r.ask({ response_format: schema })
      await vi.waitFor(() => expect(r.went()).toEqual(['go']))
      const second = r.ask({ response_format: schema })
      expect((await r.ask()).status).toBe(200)
      expect(r.went()).toEqual(['go', 'ollama'])
      r.held.delete('go')
      end.resolve()
      expect([(await first).status, (await second).status]).toEqual([200, 200])
      expect(r.went()).toEqual(['go', 'ollama', 'go'])
    } finally { end.resolve(); await r.f.close() }
  })

  it('waits for the reading of Go when only Ollama is ready', async () => {
    const r = await rig(), fresh = Promise.withResolvers<void>()
    try {
      r.f.meters.go = { ...meter(), stale: true }
      await r.f.lines.verify('go')
      r.checks.go = async ep => {
        await fresh.promise
        const { ref, ...target } = r.f.deps.profileOf(ep).target
        return { ...target, provider: ref, account: 'go', ...meter() }
      }
      const reading = r.f.lines.verify('go')
      expect(await r.caps()).toMatchObject({ json_schema: true })
      const asked = r.ask({ response_format: schema })
      // An ordinary request does not wait.
      expect((await r.ask()).status).toBe(200)
      expect(r.went()).toEqual(['ollama'])
      fresh.resolve()
      await reading
      expect((await asked).status).toBe(200)
      expect(r.went()).toEqual(['ollama', 'go'])
    } finally { fresh.resolve(); await r.f.close() }
  })

  it('names the time Go is back after its refusal, and sends nothing to Ollama instead', async () => {
    const r = await rig()
    try {
      r.refuse.set('go', 7_200_000)
      for (let n = 0; n < 2; n++) {
        const reply = await r.ask({ response_format: schema })
        expect(reply.status).toBe(429)
        expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(7_100)
        await reply.text()
      }
      expect(r.went()).toEqual(['go'])
      expect((await r.ask()).status).toBe(200)
      expect(r.went()).toEqual(['go', 'ollama'])
    } finally { await r.f.close() }
  })

  it('refuses JSON while Go is used up, before anything is sent, and answers the rest with Ollama', async () => {
    const r = await rig()
    try {
      const back = new Date(Date.now() + DAY).toISOString()
      r.f.meters.go = { checkedAt: Date.now(), eligible: false, windows: ['rolling', 'weekly', 'monthly'].map(key => ({ key, percent: 100, status: 'exhausted', resetsAt: back })) }
      await r.f.lines.verify('go').catch(() => {})
      expect(await r.caps()).toMatchObject({ json_object: false, json_schema: false })
      r.f.resolved.length = 0
      for (const response_format of [schema, object]) await refused(r, await r.ask({ response_format }))
      expect([r.sent, r.f.resolved]).toEqual([[], []])
      expect((await r.ask()).status).toBe(200)
      expect(r.went()).toEqual(['ollama'])
    } finally { await r.f.close() }
  })

  it('never uses a Go account the user has not confirmed', async () => {
    const r = await rig(['ollama'])
    try {
      await r.enable(['go', 'ollama'])
      expect(await r.f.command({ kind: 'gatewayStatus' })).toMatchObject({ meteredPending: [{ id: 'go' }] })
      expect(await r.caps()).toMatchObject({ json_schema: false })
      r.f.resolved.length = 0
      for (const response_format of [schema, object]) await refused(r, await r.ask({ response_format }))
      expect([r.sent, r.f.resolved]).toEqual([[], []])
      await r.f.command(allow)
      expect((await r.ask({ response_format: schema })).status).toBe(200)
      expect(r.went()).toEqual(['go'])
    } finally { await r.f.close() }
  })

  it('sends nothing, to Go or to Ollama, once the user takes the confirmation back', async () => {
    const r = await rig()
    try {
      const { resolveCredential } = r.f.deps
      r.f.deps.resolveCredential = async ref => {
        await r.f.command({ ...allow, allow: false })
        return resolveCredential(ref)
      }
      const reply = await r.ask({ response_format: schema }).catch(() => undefined)
      expect(reply?.status ?? 503).toBe(503)
      expect(r.sent).toEqual([])
      await vi.waitFor(() => expect(r.f.lines.seatsOut()).toBe(0))
    } finally { await r.f.close() }
  })
})

describe('a chat that lives on Ollama', () => {
  /** Go is full for the first message, so the chat begins on Ollama. */
  async function onOllama() {
    const r = await rig(undefined, 1), end = Promise.withResolvers<void>(), headers = chat('ses_1')
    r.held.set('go', end.promise)
    const other = r.ask({ response_format: schema }, chat('ses_other'))
    await vi.waitFor(() => expect(r.went()).toEqual(['go']))
    expect((await r.ask({ tools: [strictTool] }, headers)).status).toBe(200)
    r.held.delete('go')
    end.resolve()
    expect((await other).status).toBe(200)
    expect(r.went()).toEqual(['go', 'ollama'])
    r.sent.length = 0
    return { ...r, headers }
  }

  it('gets its JSON from Go and then goes on where it was', async () => {
    const r = await onOllama()
    try {
      for (let n = 0; n < 3; n++) for (const body of [{ response_format: schema }, {}, { response_format: object }, { tool_choice: 'required' }]) {
        // The tools are part of what makes it the same chat.
        expect((await r.ask({ tools: [strictTool], ...body }, r.headers)).status).toBe(200)
      }
      expect(r.went()).toEqual(Array(3).fill(['go', 'ollama', 'go', 'ollama']).flat())
    } finally { await r.f.close() }
  })

  it('does move once Ollama itself is gone', async () => {
    const r = await onOllama()
    try {
      const tools = [strictTool]
      await r.enable(['go'])
      expect((await r.ask({ tools }, r.headers)).status).toBe(200)
      await r.enable(['go', 'ollama'])
      await r.f.command(allow)
      expect((await r.ask({ tools }, r.headers)).status).toBe(200)
      expect(r.went()).toEqual(['go', 'go'])
    } finally { await r.f.close() }
  })

  it('refuses JSON as the next step of an answer only Ollama knows, without asking Go', async () => {
    const r = await rig(undefined, 1), end = Promise.withResolvers<void>()
    try {
      const { token } = await r.f.issue('codex-cli', 'openai-responses')
      const say = (body: object) => r.f.post(token, body, '/v1/responses')
      const text = { format: { type: 'json_schema', name: 'answer', schema: shape } }
      r.held.set('go', end.promise)
      const other = r.ask({ response_format: schema })
      await vi.waitFor(() => expect(r.went()).toEqual(['go']))
      const mine = await (await say({ input: 'question' })).json() as { id: string }
      expect(r.went()).toEqual(['go', 'ollama'])
      r.held.delete('go')
      end.resolve()
      expect((await other).status).toBe(200)
      r.f.resolved.length = 0
      await refused(r, await say({ input: 'more', previous_response_id: mine.id, text }))
      expect([r.sent.length, r.f.resolved]).toEqual([2, []])
      // The chain itself goes on, and one that Go knows may ask for JSON.
      expect((await say({ input: 'more', previous_response_id: mine.id })).status).toBe(200)
      const its = await (await say({ input: 'question', text })).json() as { id: string }
      expect((await say({ input: 'more', previous_response_id: its.id, text })).status).toBe(200)
      expect(r.went()).toEqual(['go', 'ollama', 'ollama', 'go', 'go'])
    } finally { end.resolve(); await r.f.close() }
  })
})

describe('Ollama alone', () => {
  it('lists no JSON, refuses it in every protocol and reads no key for it', async () => {
    const r = await rig(['ollama'])
    try {
      const codex = await r.f.issue('codex-cli', 'openai-responses'), gemini = await r.f.issue('gemini-cli', 'gemini-generate')
      for (const token of [undefined, codex.token, gemini.token]) expect(await r.caps(token)).toMatchObject({ json_object: false, json_schema: false })
      r.f.resolved.length = 0
      for (const response_format of [schema, object]) for (const stream of [false, true]) await refused(r, await r.ask({ response_format, stream }))
      for (const format of [{ type: 'json_schema', name: 'answer', schema: shape }, object]) {
        await refused(r, await r.f.post(codex.token, { input: 'question', text: { format } }, '/v1/responses'))
      }
      const { additionalProperties, ...plain } = shape, responseMimeType = 'application/json'
      for (const config of [{ responseMimeType }, { responseMimeType, responseJsonSchema: plain }]) await refused(r, await google(r, gemini.token, config))
      expect([r.sent, r.f.resolved]).toEqual([[], []])
    } finally { await r.f.close() }
  })

  it('answers text and tools as before, strict tools included', async () => {
    const r = await rig(['ollama'])
    try {
      expect((await r.ask()).status).toBe(200)
      expect((await r.ask({ response_format: { type: 'text' } })).status).toBe(200)
      for (const tool_choice of ['auto', 'required', { type: 'function', function: { name: 'read' } }]) {
        expect((await r.ask({ tools: [strictTool], tool_choice, parallel_tool_calls: false })).status).toBe(200)
        expect(r.sent.at(-1)!.body).toMatchObject({ model: OLLAMA, tools: [strictTool], tool_choice, parallel_tool_calls: false })
      }
      expect(r.went()).toEqual(Array(5).fill('ollama'))
    } finally { await r.f.close() }
  })
})

it('changes nothing for Go alone', async () => {
  const r = await rig(['go'])
  try {
    expect(await r.caps()).toMatchObject({ json_object: true, json_schema: true })
    for (const response_format of [schema, object, { type: 'text' }]) {
      expect((await r.ask({ response_format, tools: [strictTool] })).status).toBe(200)
      expect(r.sent.at(-1)).toMatchObject({ id: 'go', body: { response_format, tools: [strictTool] } })
    }
  } finally { await r.f.close() }
})
