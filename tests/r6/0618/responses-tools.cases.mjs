// Run with `node --test`. SF_ROOT=<repo> tests an unfixed checkout (Red -> Green).
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const norm = p => (process.platform === 'win32' ? p.toLowerCase() : p)
const sfRoot = process.env.SF_ROOT ? resolve(process.env.SF_ROOT) : undefined
const inRepo = !sfRoot && existsSync(join(here, 'subscription/harness/gateway-server.mjs'))
const roots = sfRoot ? [sfRoot] : inRepo ? [here]
  : [here, resolve(here, '../../repo/integrate-0618/dsh-smart-flash'), resolve(here, '../../repo/base/dsh-smart-flash')]
const locate = rel => roots.map(r => join(r, rel)).find(existsSync)
if (!inRepo) registerHooks({
  resolve(specifier, context, next) {
    if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith('file:')) {
      const parent = resolve(fileURLToPath(context.parentURL))
      const base = roots.find(r => norm(parent).startsWith(norm(r + sep)))
      const hit = base && locate(join(dirname(relative(base, parent)), specifier))
      if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
const load = rel => import(pathToFileURL(locate(rel)).href)
const [{ decodeResponsesRequest, createResponsesStreamEncoder, aggregateResponsesResponse },
  { createSseParser }, { createGateway, createFullGatewayOptions }] = inRepo
  ? await Promise.all([
    import('../../../subscription/harness/openai-responses.mjs'),
    import('../../../subscription/harness/sse.mjs'),
    import('../../../subscription/harness/gateway-server.mjs'),
  ])
  : await Promise.all(['subscription/harness/openai-responses.mjs',
    'subscription/harness/sse.mjs', 'subscription/harness/gateway-server.mjs'].map(load))

const MODEL = 'deepseek-v4.1-flash-1214'
const parseSse = raw => { const p = createSseParser(); return [...p.push(raw), ...p.flush()].map(f => JSON.parse(f.data)) }
function checkStrictResponse(resp, status, model = MODEL) {
  assert.equal(typeof resp.id, 'string')
  assert.ok(resp.id.length > 0 && resp.object === 'response' && typeof resp.created_at === 'number')
  assert.equal(resp.status, status)
  assert.equal(resp.model, model)
  assert.ok(Array.isArray(resp.output))
  assert.deepEqual(resp.tools, [])
}

export function registerResponsesTools(test) {
  test('makeResp includes required tools: [] on created, in_progress, completed, incomplete, and failed frames', () => {
    const events = [
      { kind: 'start', id: 'resp_junie_1' },
      { kind: 'open', index: 0, block: { kind: 'call', id: 'call_open_1', name: 'open_entire_file', value: '' } },
      { kind: 'delta', index: 0, field: 'args', data: '{"path":"item.txt"}' },
      { kind: 'close', index: 0 },
      { kind: 'usage', usage: { input: 24, output: 12 } },
      { kind: 'finish', reason: 'tool' },
    ]
    const enc = createResponsesStreamEncoder({ model: MODEL, createdAt: 1700000000 })
    const frames = parseSse(events.flatMap(e => enc.push(e)).join(''))
    const created = frames.find(f => f.type === 'response.created')
    const inProg = frames.find(f => f.type === 'response.in_progress')
    const done = frames.find(f => f.type === 'response.completed')
    checkStrictResponse(created.response, 'in_progress')
    checkStrictResponse(inProg.response, 'in_progress')
    checkStrictResponse(done.response, 'completed')
    assert.deepEqual(done.response.usage, { input_tokens: 24, output_tokens: 12, total_tokens: 36,
      input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } })
    assert.notEqual(created.response.tools, done.response.tools)
    assert.deepEqual(aggregateResponsesResponse(events, { model: MODEL, createdAt: 1700000000 }), done.response)

    for (const [reason, incReason] of [['length', 'max_output_tokens'], ['filter', 'content_filter']]) {
      const inc = aggregateResponsesResponse([
        { kind: 'open', index: 0, block: { kind: 'text', value: 'cut' } }, { kind: 'finish', reason },
      ], { model: MODEL, createdAt: 1700000000 })
      checkStrictResponse(inc, 'incomplete')
      assert.deepEqual(inc.incomplete_details, { reason: incReason })
    }
    const failEnc = createResponsesStreamEncoder({ model: MODEL, createdAt: 1700000000 })
    failEnc.push({ kind: 'start', id: 'resp_fail_1' })
    const [failed] = parseSse(failEnc.push({ kind: 'error', code: 'UPSTREAM_ERR' }).join(''))
    assert.equal(failed.type, 'response.failed')
    checkStrictResponse(failed.response, 'failed')
    assert.deepEqual(failed.response.error, { code: 'UPSTREAM_ERR', message: 'UPSTREAM_ERR' })
  })

  test('live loopback /v1/responses emits tools: [] in SSE and JSON while preserving P1-1 instructions unshift', async () => {
    const turn = decodeResponsesRequest({
      model: MODEL, previous_response_id: 'resp_prev', instructions: 'Sys', input: 'next',
    }, { resolvePreviousResponse: () => [{ role: 'user', blocks: [{ kind: 'text', value: 'prev' }] }] })
    assert.deepEqual(turn.messages.map(m => m.role), ['system', 'user', 'user'])

    const engine = { async *run() {
      yield { kind: 'start', id: 'resp_gw_1' }; yield { kind: 'open', index: 0, block: { kind: 'text', value: 'OK' } }
      yield { kind: 'close', index: 0 }; yield { kind: 'usage', usage: { input: 10, output: 5 } }; yield { kind: 'finish', reason: 'stop' }
    } }
    const gw = await createGateway(engine, createFullGatewayOptions({ listModels: () => [{ id: MODEL }] }))
    try {
      const tok = gw.issueToken('junie-cli')
      const body = { model: MODEL, input: 'hi', tools: [{ type: 'function', name: 'open_entire_file', parameters: { type: 'object' } }] }
      const post = stream => fetch(gw.baseUrl + '/v1/responses', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok },
        body: JSON.stringify({ ...body, stream }),
      })
      const sseRes = await post(true)
      assert.equal(sseRes.status, 200)
      const frames = parseSse(await sseRes.text())
      for (const f of frames.filter(x => x.response)) checkStrictResponse(f.response, f.type === 'response.completed' ? 'completed' : 'in_progress')
      const jsonRes = await post(false)
      assert.equal(jsonRes.status, 200)
      checkStrictResponse(await jsonRes.json(), 'completed')
    } finally { await gw.close() }
  })
}

if (import.meta.main) registerResponsesTools((await import('node:test')).test)
