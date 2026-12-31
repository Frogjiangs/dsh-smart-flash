import { Readable } from 'node:stream'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createGatewayTransport } from '../../../../subscription/gateway-transport.ts'
import { chatEvents } from '../../../../subscription/gateway-events.ts'
import { openPoolStore } from '../../../../subscription/harness/pool-store.mjs'
import { done, frame, model, ownerFixture } from './fixture.ts'

const address = '93.184.216.34'
const resolve = async () => [{ family: 4, address }]
const response = (chunks: Buffer[], statusCode = 200) => Object.assign(Readable.from(chunks),
  { statusCode, headers: { 'content-type': 'text/event-stream', location: 'https://example.invalid' } }) as IncomingMessage

describe('single physical upstream', () => {
  it('honours a provider retry date and never passes its refusal text to the tool', async () => {
    let sends = 0
    const transport = createGatewayTransport({ resolve, send: async () => {
      sends++
      const reply = response([Buffer.from('private refusal details: context too long')], 429)
      reply.headers['retry-after'] = new Date(Date.now() + 3_600_000).toUTCString()
      return reply
    } })
    const f = await ownerFixture({ transport })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      for (let i = 0; i < 2; i++) {
        const reply = await f.post(token)
        expect(reply.status).toBe(429)
        expect(await reply.text()).not.toMatch(/private refusal|context too long/i)
        expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(3_590)
      }
      expect(sends).toBe(1)
    } finally { await f.close() }
  })

  it('does not turn a provider delay too large for a number into a one-second retry', async () => {
    const transport = createGatewayTransport({ resolve, send: async () => {
      const reply = response([], 429)
      reply.headers['retry-after'] = '9999999999999999999999'
      return reply
    } })
    const f = await ownerFixture({ transport })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const reply = await f.post(token)
      expect(reply.status).toBe(429)
      expect(Number(reply.headers.get('retry-after'))).toBeGreaterThan(1)
    } finally { await f.close() }
  })

  it.each([400, 422, 401, 500])('sanitizes upstream %i without replaying the request', async status => {
    let sends = 0
    const transport = createGatewayTransport({ resolve, send: async () => {
      sends++
      return response([Buffer.from('private refusal details')], status)
    } })
    const f = await ownerFixture({ transport })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const res = await f.post(token, { stream: true })
      const invalid = status === 400 || status === 422
      expect(res.status).toBe(invalid ? 400 : 502)
      expect(await res.json()).toEqual({ error: invalid
        ? { type: 'invalid_request_error', code: 'UNSUPPORTED_PARAMETER', message: 'UNSUPPORTED PARAMETER' }
        : { type: 'server_error', code: 'upstream_error', message: 'upstream error' } })
      expect(sends).toBe(1)
      expect(f.lines.seatsOut()).toBe(0)
    } finally { await f.close() }
  })

  it('sends only opaque, client-scoped session hints to products declaring a header', async () => {
    const values: unknown[] = []
    const transport = createGatewayTransport({ resolve, send: async (opts, body) => {
      const headers = opts.headers as Record<string, unknown>
      values.push(headers['x-opencode-session'])
      expect(JSON.stringify(headers) + body.join('')).not.toContain('private-hint')
      return response([Buffer.from(frame({ content: 'ok' }) + done)])
    } })
    const f = await ownerFixture({ transport })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const ask = async (key: string, hint: string) => {
        const res = await fetch(f.baseUrl + '/v1/chat/completions', {
          method: 'POST', headers: { authorization: 'Bearer ' + key, 'x-opencode-session': hint },
          body: JSON.stringify({ model, messages: [{ role: 'user', content: 'question' }] }),
        })
        expect(res.status).toBe(200)
        await res.text()
      }
      await ask(token, 'private-hint') // NanoGPT does not opt in.
      const plan = f.lines.endpointPlan()
      plan.endpoints.find(e => e.id === 'nanoPlan')!.enabled = false
      f.lines.save(plan)
      await f.lines.verify('go')
      await f.command({ kind: 'setGatewayMeteredPools', allow: true })
      const other = await f.issue('continue', 'openai-chat')
      expect((await f.post(token)).status).toBe(200) // Soft prefixes also derive an anonymous Go session header.
      await ask(token, 'private-hint')
      await ask(token, 'private-hint')
      await ask(token, 'private-hint-2')
      await ask(other.token, 'private-hint')
      expect(values[0]).toBeUndefined()
      for (const value of values.slice(1)) expect(value).toMatch(/^[\w-]{43}$/)
      expect(values[2]).toBe(values[3])
      expect(new Set(values.slice(2)).size).toBe(3)
    } finally { await f.close() }
  })

  it('pins a validated address, rebuilds headers, maps schema and deducts cache reads and writes', async () => {
    const usage = { prompt_tokens: 50, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 4 } }
    const bytes = Buffer.from(frame({ content: '你好' }) + frame({}, 'stop') +
      'data: ' + JSON.stringify({ choices: [], usage }) + '\n\ndata: [DONE]\n\n')
    const schema = { name: 'payload', strict: true, schema: { type: 'object', properties: { n: { type: 'number' } } } }
    let sends = 0
    const transport = createGatewayTransport({ resolve, send: async (opts, body) => {
      sends++
      expect(opts).toMatchObject({ hostname: address, servername: 'api.nano-gpt.com', method: 'POST',
        path: '/api/v1/chat/completions', agent: false, rejectUnauthorized: true })
      expect(opts.headers).toEqual({ host: 'api.nano-gpt.com', authorization: 'Bearer offline-key-TEST_nanoPlan',
        accept: 'text/event-stream', 'content-type': 'application/json', 'content-length': Buffer.concat(body).length })
      expect(JSON.parse(body.join(''))).toEqual({ model: 'deepseek/deepseek-v4.1-flash-1214',
        messages: [{ role: 'user', content: 'question' }], stream: true,
        stream_options: { include_usage: true }, response_format: { type: 'json_schema', json_schema: schema }, max_tokens: 100 })
      return response([...bytes].map(n => Buffer.from([n])))
    } })
    const f = await ownerFixture({ transport })
    try {
      const { token } = await f.issue('continue', 'openai-chat')
      const res = await f.post(token, { max_tokens: 100, response_format: { type: 'json_schema', json_schema: schema } })
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ choices: [{ message: { content: '你好' } }], usage: { prompt_tokens: 50, completion_tokens: 7 } })
      expect(sends).toBe(1)
      await f.owner.stop()
      const db = openPoolStore(join(f.root, 'gateway', 'pool.sqlite'))
      try { expect(db.getUsageTotals('nanoPlan')).toMatchObject({ count: 1, input: 36, output: 7, cacheRead: 10, cacheWrite: 4 }) }
      finally { db.close() }
    } finally { await f.close() }
  })

  it.each(['redirect', 'private DNS', 'cancel DNS', 'truncated', 'cooldown'])('does not resend on %s', async mode => {
    let sends = 0
    const resolving = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    const transport = createGatewayTransport({
      resolve: async () => {
        if (mode === 'private DNS') return [...await resolve(), { family: 4, address: '127.0.0.1' }]
        if (mode === 'cancel DNS') { resolving.resolve(); await resume.promise }
        return resolve()
      },
      send: async () => {
        sends++
        if (mode === 'truncated') return response([Buffer.from(frame({ content: 'partial' }))])
        return response([], mode === 'cooldown' ? 429 : 302)
      },
    })
    const f = await ownerFixture({ transport })
    try {
      const { token } = await f.issue('hermes', 'openai-chat')
      const res = f.post(token).catch(() => undefined)
      if (mode === 'cancel DNS') {
        await resolving.promise
        f.lines.setTotalLimit(1)
        const desktop = await f.lines.acquire('main', AbortSignal.timeout(20_000), undefined, undefined, { primary: true, subscriptionOnly: true })
        desktop.finish({ state: 'unsent' })
        resume.resolve()
        expect((await res)?.status).toBe(503)
      } else expect((await res)?.status).toBe(mode === 'private DNS' ? 503 : mode === 'cooldown' ? 429 : 502)
      if (mode === 'cooldown') expect((await f.post(token)).status).toBe(429)
      expect(sends).toBe(mode.endsWith('DNS') ? 0 : 1)
      expect(f.lines.seatsOut()).toBe(0)
    } finally { resume.resolve(); await f.close() }
  })

  it('validates final arguments and rejects trailing frames after DONE', async () => {
    const invalid = frame({ tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{' } }] }) + done
    for (const text of [invalid, done + 'data: dangling', frame({}, 'stop'), 'data: [DONE]\n\n']) {
      async function* chunks() { yield Buffer.from(text) }
      const consume = async () => { for await (const _ of chatEvents(chunks(), 'chat', 'req')) { /* drain */ } }
      await expect(consume()).rejects.toThrow()
    }
  })

  it('continues a completed Response once, with the original call and no previous instructions', async () => {
    const sent: Record<string, unknown>[] = []
    let attempted = 0
    const f = await ownerFixture({ transport: async function* (req, _, admit) {
      attempted++
      if (!admit()) return
      sent.push(req)
      if (sent.length === 1) yield Buffer.from(frame({ reasoning_content: 'thought' }) +
        frame({ tool_calls: [{ index: 0, id: 'read_42', function: { name: 'read', arguments: '{"n":' } }] }) +
        frame({ tool_calls: [{ index: 0, function: { arguments: '7}' } }] }, 'tool_calls') + 'data: [DONE]\n\n')
      else yield Buffer.from(frame({ content: 'ok' }) + done)
    } })
    try {
      const { token, clientId } = await f.issue('codex-cli', 'openai-responses')
      const ask = (token: string, body: object) => f.post(token, body, '/v1/responses')
      const publicCodes = new Set([
        'UNAUTHORIZED', 'model_denied', 'model_unavailable', 'invalid_request', 'UNSUPPORTED_PARAMETER',
        'UNSUPPORTED_PREVIOUS_RESPONSE_ID', 'INVALID_FUNCTION_CALL_OUTPUT', 'UNMATCHED_TOOL_RESULT',
        'context_length_exceeded', 'RATE_LIMITED', 'LOCAL_SEATS_BUSY', 'DEADLINE_EXCEEDED', 'upstream_error', 'gateway_error',
      ])
      const exchange = async (input: object) => {
        const reply = await ask(token, input).catch(() => undefined)
        const body = await reply?.json().catch(() => undefined) as { id?: string; error?: { code?: unknown } } | null | undefined
        const code = body?.error?.code
        let error = 'none'
        if (!reply) error = 'fetch_failed'
        else if (body === undefined) error = 'invalid_json'
        else if (typeof code === 'string' && publicCodes.has(code)) error = code
        else if (!reply.ok || body?.error) error = 'other_error'
        return { id: body?.id, outcome: { status: reply?.status ?? null, attempted, received: sent.length, error } }
      }
      const first = await exchange({ instructions: 'not replayed', input: 'question', include: ['reasoning.encrypted_content'] })
      expect(first.outcome, 'Initial response').toEqual({ status: 200, attempted: 1, received: 1, error: 'none' })
      expect(first.id).toMatch(/^resp_/)
      const next = { input: [{ type: 'function_call_output', call_id: 'read_42', output: 'file' }], previous_response_id: first.id, store: false }
      const second = await exchange(next)
      expect(second.outcome, 'Continuation after ' + JSON.stringify(first.outcome))
        .toEqual({ status: 200, attempted: 2, received: 2, error: 'none' })
      expect(second.id).toMatch(/^resp_/)
      expect(sent[1]!.messages).toEqual([{ role: 'user', content: 'question' },
        { role: 'assistant', reasoning_content: 'thought', content: null, tool_calls: [
          { id: 'read_42', type: 'function', function: { name: 'read', arguments: '{"n":7}' } },
        ] }, { role: 'tool', tool_call_id: 'read_42', content: 'file' }])
      expect((await ask(token, { input: 'again', previous_response_id: second.id })).status).toBe(400)
      const replacement = await f.command({ kind: 'gatewayRotateClient', clientId })
      expect((await ask(replacement.token, next)).status).toBe(400)
      expect((await ask(replacement.token, { input: [{ type: 'reasoning', encrypted_content: 'opaque' }] })).status).toBe(400)
      expect(sent).toHaveLength(2)
    } finally { await f.close() }
  })

  it('counts without resolving credentials or taking a lease, and sends a note in place of a picture that no account can show', async () => {
    const f = await ownerFixture()
    try {
      const { token } = await f.issue('claude-code', 'anthropic-messages')
      const body = { model, messages: [{ role: 'user', content: 'count' }] }
      const count = await fetch(f.baseUrl + '/v1/messages/count_tokens', { method: 'POST', headers: {
        'x-api-key': token, 'anthropic-version': '2023-06-01' }, body: JSON.stringify(body) })
      expect(count.headers.get('X-Smart-Flash-Token-Count')).toBe('estimate-v1')
      expect(f.resolved).toEqual([])
      expect(f.lines.seatsOut()).toBe(0)
      const chat = await f.issue('hermes', 'openai-chat')
      const image = { type: 'image_url', image_url: { url: 'https://example.invalid/image' } }
      const answer = await f.post(chat.token, { messages: [{ role: 'user', content: [image] }] })
      await answer.text()
      expect(answer.status).toBe(200)
      expect(f.sent).toHaveLength(1)
      expect(f.sent[0]!.messages).toEqual([{ role: 'user', content: expect.stringContaining('takes no images') }])
    } finally { await f.close() }
  })
})
