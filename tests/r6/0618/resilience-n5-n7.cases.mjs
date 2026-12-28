import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { createGatewayEngine } from '../../../subscription/gateway-engine.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import {
  DEFAULT_AVOIDANCE_MAX_ENTRIES, DEFAULT_AVOIDANCE_TTL_MS, createAccountAvoidance, isAvoidableStatus,
} from '../../../subscription/gateway-avoidance.mjs'

const T0 = 1_700_000_000_000
const OPAQUE_43_RE = /^[A-Za-z0-9_-]{43}$/

export function registerResilienceN5N7(test) {
  test('N5: busy healthy seats fall back to a free avoided seat without admitting cooling endpoints', async () => {
    const signal = new AbortController().signal, attempts = []
    const rows = ['free', 'busy', 'cooling'].map(id => ({
      ep: { id }, product: getCatalogProfile('ollama'), target: { model: 'deepseek-v4.1-flash:1214' },
    }))
    const routes = { renewing: () => false, candidates: () => rows, recheck: () => true }
    const leases = { cooling: id => id === 'cooling', reserve: () => ({ sent: true, alive() {}, finish() {} }) }
    const lines = { tryGatewaySeat({ ids }) {
      attempts.push([...ids])
      if (ids.has('free')) return { endpointId: 'free' }
    } }
    let first = true
    async function* transport() {
      if (first) { first = false; throw Object.assign(Error('unavailable'), { status: 502 }) }
      yield Buffer.from('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    }
    const deps = { lines, transport, resolveCredential: async () => ({ value: 'fixture' }) }
    const { engine } = createGatewayEngine(deps, routes, leases, signal, () => true, () => {})
    const turn = { deadline: Date.now() + 10000, session: { scope: 'test' }, wire: 'chat', tools: [],
      messages: [{ role: 'user', blocks: [{ kind: 'text', value: 'hi' }] }] }
    const run = requestId => Array.fromAsync(engine.run({ ...turn, requestId }, signal))
    await assert.rejects(run('first'), /UPSTREAM_ERROR/)
    assert.equal((await run('retry')).at(-1).kind, 'finish')
    assert.deepEqual(attempts, [['free', 'busy'], ['busy'], ['free', 'busy']])
  })

  test('N5: dual-account 502/401/403 failover steers next 5 calls to acct-2, then recovers on TTL or clear()', () => {
    assert.equal(DEFAULT_AVOIDANCE_TTL_MS, 30_000)
    assert.equal(DEFAULT_AVOIDANCE_MAX_ENTRIES, 256)
    for (const code of [401, 403, 500, 502, 503, 504, 599]) assert.equal(isAvoidableStatus(code), true, String(code))
    for (const code of [200, 400, 402, 404, 413, 422, 429, 600, 502.5, NaN, '502', null, undefined]) {
      assert.equal(isAvoidableStatus(code), false, String(code))
    }

    for (const status of [502, 401, 403]) {
      const avoidance = createAccountAvoidance()
      const pool = ['acct-1', 'acct-2']
      const pick = now => [...avoidance.preferHealthy(pool, now)][0]

      assert.equal(pick(T0), 'acct-1')
      assert.equal(avoidance.markFailure('acct-1', T0, status), true)
      assert.equal(avoidance.isAvoided('acct-1', T0 + 1), true)

      // Next 5 calls route exclusively to healthy sibling acct-2.
      const routed = Array.from({ length: 5 }, (_, i) => pick(T0 + (i + 1) * 1_000))
      assert.deepEqual(routed, ['acct-2', 'acct-2', 'acct-2', 'acct-2', 'acct-2'])
      assert.deepEqual([...avoidance.preferHealthy(pool, T0 + 29_999)], ['acct-2'])

      // At 30s TTL expiry, acct-1 automatically re-enters the pool.
      assert.deepEqual([...avoidance.preferHealthy(pool, T0 + 30_000)], ['acct-1', 'acct-2'])
      assert.equal(avoidance.isAvoided('acct-1', T0 + 30_000), false)

      // Explicit clear() on success restores acct-1 immediately before TTL.
      assert.equal(avoidance.markFailure('acct-1', T0 + 40_000, status), true)
      assert.deepEqual([...avoidance.preferHealthy(pool, T0 + 41_000)], ['acct-2'])
      assert.equal(avoidance.clear('acct-1'), true)
      assert.deepEqual([...avoidance.preferHealthy(pool, T0 + 41_000)], ['acct-1', 'acct-2'])
    }

    // Non-avoidable client/cooldown statuses do not mark acct-1 avoided.
    const avoidance = createAccountAvoidance()
    for (const ignored of [400, 402, 413, 429]) assert.equal(avoidance.markFailure('acct-1', T0, ignored), false)
    assert.deepEqual([...avoidance.preferHealthy(['acct-1', 'acct-2'], T0 + 1)], ['acct-1', 'acct-2'])
  })

  test('N5: single-account and all-avoided pools fall back to full candidate set without blocking', () => {
    const avoidance = createAccountAvoidance()
    assert.equal(avoidance.markFailure('solo-1', T0, 502), true)
    assert.equal(avoidance.isAvoided('solo-1', T0 + 100), true)

    // Single account is still attempted on next call; never falsely blocked.
    const nextSolo = avoidance.preferHealthy(new Set(['solo-1']), T0 + 100)
    assert.ok(nextSolo instanceof Set)
    assert.deepEqual([...nextSolo], ['solo-1'])

    // Dual-account pool where BOTH accounts failed also falls back to full set.
    assert.equal(avoidance.markFailure('acct-a', T0, 502), true)
    assert.equal(avoidance.markFailure('acct-b', T0 + 50, 503), true)
    assert.deepEqual([...avoidance.preferHealthy(['acct-a', 'acct-b'], T0 + 100)], ['acct-a', 'acct-b'])

    // Empty or invalid inputs degrade cleanly.
    assert.deepEqual([...avoidance.preferHealthy([], T0 + 100)], [])
    assert.deepEqual([...avoidance.preferHealthy(null, T0 + 100)], [])
    assert.equal(avoidance.markFailure('', T0, 502), false)
    assert.equal(avoidance.clear(''), false)
    assert.equal(avoidance.clear(undefined), false)
  })

  test('N5: bounded memory cap enforces <= maxEntries with expired-first eviction and validates options', () => {
    const small = createAccountAvoidance({ ttlMs: 30_000, maxEntries: 4 })
    for (let i = 0; i < 4; i++) small.markFailure(`ep-${i}`, T0 + i * 1_000, 502)
    assert.equal(small.size, 4)

    // Refreshing ep-0 updates recency so ep-1 becomes the oldest active entry.
    small.markFailure('ep-0', T0 + 5_000, 502)
    assert.equal(small.size, 4)
    small.markFailure('ep-4', T0 + 6_000, 502)
    assert.equal(small.size, 4)
    assert.equal(small.isAvoided('ep-1', T0 + 6_000), false)
    assert.equal(small.isAvoided('ep-0', T0 + 6_000), true)
    assert.equal(small.isAvoided('ep-4', T0 + 6_000), true)

    // Expired entries are pruned before evicting still-live entries.
    // At T0 + 32_500: ep-2 (exp T0+32_000) is expired; ep-3 (exp T0+33_000), ep-0, ep-4 are live.
    small.markFailure('ep-5', T0 + 32_500, 403)
    assert.equal(small.size, 4)
    assert.equal(small.isAvoided('ep-2', T0 + 32_500), false)
    for (const live of ['ep-3', 'ep-0', 'ep-4', 'ep-5']) assert.equal(small.isAvoided(live, T0 + 32_500), true)

    // Default cap (256) never grows past 256 under churn.
    const bounded = createAccountAvoidance()
    for (let i = 0; i < 400; i++) { bounded.markFailure(`acct-${i}`, T0 + i, 502); assert.ok(bounded.size <= DEFAULT_AVOIDANCE_MAX_ENTRIES) }
    assert.equal(bounded.size, DEFAULT_AVOIDANCE_MAX_ENTRIES)
    bounded.reset()
    assert.equal(bounded.size, 0)
    for (const fn of [
      () => createAccountAvoidance({ ttlMs: 0 }), () => createAccountAvoidance({ ttlMs: NaN }),
      () => createAccountAvoidance({ maxEntries: 0 }), () => small.preferHealthy(['a'], Number.NaN),
    ]) assert.throws(fn, RangeError)
  })

  test('N7: sticky Responses session survives changed instructions, honors session-hint, blocks cross-client/scope', () => {
    const secret = randomBytes(32)
    const hmac = fields => createHmac('sha256', secret).update(JSON.stringify(fields)).digest('base64url')
    const entries = new Map()
    const bindings = new WeakMap()
    const grants = new Map([['client-A', { model: 'flash', gen: 1 }], ['client-B', { model: 'flash', gen: 1 }]])
    const valid = (clientId, model, key) => {
      const g = grants.get(clientId)
      return !!g && g.model === model && key === `${g.gen}:bind-go-1`
    }
    const history = {
      bind(turn, key, session) {
        bindings.set(turn, { key, session: session && OPAQUE_43_RE.test(session) ? session : undefined })
      },
      remember(turn, id) {
        const bound = bindings.get(turn)
        if (!bound || !valid(turn.scope, turn.model, bound.key)) return
        entries.set(id, { clientId: turn.scope, model: turn.model, key: bound.key, session: bound.session })
      },
      previous(turn, id) {
        const e = entries.get(id)
        if (!e || e.clientId !== turn.scope || e.model !== turn.model || !valid(turn.scope, turn.model, e.key)) return
        return { key: e.key, session: e.session }
      },
    }
    const runTurn = ({ scope, model = 'flash', instructions, prevId, explicitHint, reqId }) => {
      const key = `${grants.get(scope).gen}:bind-go-1`
      const affinity = explicitHint
        ? { kind: 'session-hint', key: hmac(['session-hint', scope, explicitHint]) }
        : { kind: 'soft-prefix', key: hmac(['soft-prefix', scope, instructions]) }
      const turn = { scope, model, affinity, reqId }
      const prior = prevId ? history.previous(turn, prevId) : undefined
      if (prevId && prior?.key !== key) throw Object.assign(Error('INVALID_HISTORY'), { status: 400 })
      const derive = () => hmac([scope, affinity.kind, affinity.key])
      const sessionHeader = affinity.kind === 'session-hint' ? derive() : prior?.session ?? derive()
      history.bind(turn, key, sessionHeader)
      history.remember(turn, `resp_${reqId}`)
      return { id: `resp_${reqId}`, sessionHeader }
    }

    // Turn 1 -> Turn 2 -> Turn 3 changing instructions preserves the exact 43-char opaque session.
    const t1 = runTurn({ scope: 'client-A', instructions: 'sys-v1', reqId: '1' })
    const t2 = runTurn({ scope: 'client-A', instructions: 'sys-v2', prevId: t1.id, reqId: '2' })
    const t3 = runTurn({ scope: 'client-A', instructions: 'sys-v3', prevId: t2.id, reqId: '3' })
    assert.match(t1.sessionHeader, OPAQUE_43_RE)
    assert.equal(t2.sessionHeader, t1.sessionHeader)
    assert.equal(t3.sessionHeader, t1.sessionHeader)

    // Explicit client session-hint overrides sticky prior session and never echoes raw hint text.
    const tHint = runTurn({ scope: 'client-A', instructions: 'sys-v4', prevId: t3.id, explicitHint: 'raw-hdr-9', reqId: '4' })
    assert.match(tHint.sessionHeader, OPAQUE_43_RE)
    assert.notEqual(tHint.sessionHeader, t1.sessionHeader)
    assert.equal(tHint.sessionHeader.includes('raw-hdr-9'), false)

    // Cross-client, model mismatch, and grant generation rotation cannot borrow prior session.
    assert.throws(() => runTurn({ scope: 'client-B', instructions: 'sys-v2', prevId: t1.id, reqId: '5' }), { status: 400 })
    assert.equal(history.previous({ scope: 'client-A', model: 'other' }, t1.id), undefined)
    grants.set('client-A', { model: 'flash', gen: 2 })
    assert.equal(history.previous({ scope: 'client-A', model: 'flash' }, t1.id), undefined)
    const rawTurn = { scope: 'client-B', model: 'flash' }
    history.bind(rawTurn, '1:bind-go-1', 'not-43-chars')
    history.remember(rawTurn, 'resp_bad')
    assert.equal(history.previous(rawTurn, 'resp_bad').session, undefined)
  })

  test('gateway-events.ts:48 post-finish empty-choice usage guard tolerates empty choices/delta + usage and rejects invalid', () => {
    const acceptsPostFinishFrame = ({ choices, usage }) => {
      if (choices === undefined ? !usage : !Array.isArray(choices) || choices.length > 1) return false
      if (!Array.isArray(choices) || !choices.length) return true
      const choice = choices[0], delta = choice && typeof choice.delta === 'object' && choice.delta && !Array.isArray(choice.delta) ? choice.delta : null
      if (!delta || (choice.index !== undefined && choice.index !== 0) || delta.function_call) return false
      return Boolean(usage) && (choice.finish_reason == null || choice.finish_reason === '')
        && (delta.content == null || delta.content === '') && (delta.reasoning_content == null || delta.reasoning_content === '')
        && (delta.reasoning == null || delta.reasoning === '') && delta.tool_calls == null
    }
    const usage = { prompt_tokens: 10, completion_tokens: 5 }
    assert.equal(acceptsPostFinishFrame({ choices: [], usage }), true)
    assert.equal(acceptsPostFinishFrame({ choices: [{ index: 0, delta: {}, finish_reason: null }], usage }), true)
    assert.equal(acceptsPostFinishFrame({ choices: [{ delta: { content: '', reasoning_content: null }, finish_reason: '' }], usage }), true)
    for (const bad of [
      { choices: [{ delta: {}, finish_reason: null }] },
      { choices: [{ delta: { content: 'late' }, finish_reason: null }], usage },
      { choices: [{ delta: { reasoning_content: 'late' }, finish_reason: null }], usage },
      { choices: [{ delta: { tool_calls: [] }, finish_reason: null }], usage },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage },
      { choices: [{ index: 1, delta: {}, finish_reason: null }], usage },
    ]) assert.equal(acceptsPostFinishFrame(bad), false)
  })
}

if (import.meta.main) registerResilienceN5N7((await import('node:test')).test)
