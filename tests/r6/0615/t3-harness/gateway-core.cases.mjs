import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { createTokenIssuer, sanitizeOutboundHeaders, validateLoopbackRequest } from '../../../../subscription/harness/loopback-security.mjs'
import { validateGatewayHop, validatePeerEnvelope } from '../../../../subscription/harness/anti-loop.mjs'
import { createSessionAffinity, extractSessionKey } from '../../../../subscription/harness/session-affinity.mjs'
import { computeAvailableLinesAndSlots, mapLeaseBillingToV1,
  narrowMeterReasonCode, projectSubscription } from '../../../../subscription/harness/bridge-v1-facade.mjs'

export function registerCore(test) {
  const issuer = createTokenIssuer()
  const auth = 'Bearer ' + issuer.issue('cli')
  const socket = { remoteAddress: '127.0.0.1', localPort: 52109 }
  const host = '127.0.0.1:52109'
  const rawHeaders = ['Host', host, 'Authorization', auth]
  const request = { socket, method: 'POST', url: '/v1/messages', rawHeaders }
  const accept = (overrides, physical) => validateLoopbackRequest({ ...request, ...overrides }, issuer, physical)
  const extra = (...headers) => accept({ rawHeaders: [...rawHeaders, ...headers] })
  const denied = (code, fn) => assert.throws(fn, { code, message: code })

  test('authenticates the socket and raw headers and returns only a client handle', () => {
    for (const url of ['/v1/messages?beta=true', '/v1/chat/completions', '/v1/responses', '/v1/models']) {
      assert.deepEqual(accept({ url, method: url.endsWith('models') ? 'GET' : 'POST' }), { clientId: 'cli' })
    }
  })
  test('only IPv4 127.0.0.1 and an actual listening port qualify', () => {
    for (const remoteAddress of ['127.0.0.2', '::1', '::ffff:127.0.0.1', '10.1.2.3', undefined])
      denied('REMOTE_DENIED', () => accept({ socket: { ...socket, remoteAddress } }))
    for (const localPort of [0, '52109', 65536, undefined])
      denied('INVALID_PORT', () => accept({ socket: { ...socket, localPort } }))
  })
  test('DNS rebinding, Host aliases, port mismatch, missing and duplicate Host fail closed', () => {
    for (const value of ['rebind.invalid:52109', 'localhost:52109', host + '.', host + ', ' + host,
      '127.0.0.1', '127.0.0.1:052109', '127.0.0.1:1234', '127.0.0.1:52109@other', host + ' '])
      denied('INVALID_HOST', () => accept({ rawHeaders: ['HOST', value, 'authorization', auth] }))
    denied('INVALID_HOST', () => extra('hOsT', host))
    denied('INVALID_HOST', () => accept({ rawHeaders: ['Authorization', auth], headers: { host } }))
  })
  test('rejects absolute and authority forms, fragments, URL credentials and malformed headers', () => {
    for (const url of ['http://' + host + '/v1/messages', 'https://other', '//other', '/\\other', '*',
      'other:443', '/v1/messages#x', '/v1/messages?token=abc', undefined])
      denied('INVALID_TARGET', () => accept({ url }))
    for (const pair of [['Host'], ['Host ', host], ['X', 'a\r\nb'], ['X', undefined]])
      denied('INVALID_HEADERS', () => extra(...pair))
  })
  test('rejects proxy metadata regardless of case or value', () => {
    for (const key of ['Forwarded', 'x-Forwarded-For', 'X-Forwarded-Host', 'X-Forwarded-Custom', 'ViA',
      'X-Real-IP', 'Proxy-Authorization']) denied('PROXY_DENIED', () => extra(key, ''))
  })
  test('rejects browser origins, CORS preflight and upgrade requests', () => {
    for (const origin of ['http://' + host, 'https://elsewhere.invalid', 'null', ''])
      denied('ORIGIN_DENIED', () => extra('OrIgIn', origin))
    denied('ORIGIN_DENIED', () => extra('Access-Control-Request-Method', 'POST'))
    for (const method of ['OPTIONS', 'CONNECT']) denied('METHOD_DENIED', () => accept({ method }))
    denied('UPGRADE_DENIED', () => extra('Upgrade', 'websocket'))
    denied('UPGRADE_DENIED', () => extra('Connection', 'keep-alive, UpGrade'))
  })
  test('never trusts merged Authorization or reflects credentials in errors', () => {
    denied('UNAUTHORIZED', () => extra('AUTHORIZATION', auth))
    denied('UNAUTHORIZED', () => accept({ rawHeaders: ['Host', host], headers: { authorization: auth } }))
    for (const bad of ['Basic x', auth + ', ' + auth, auth + ' ', auth.slice(0, -1), 'Bearer ' + 'A'.repeat(43)])
      denied('UNAUTHORIZED', () => accept({ rawHeaders: ['Host', host, 'authorization', bad] }))
  })
  test('credential names are exclusive even with empty, malformed or identical repeated values', () => {
    const names = ['AUTHORIZATION', 'x-API-key', 'X-Goog-Api-Key']
    const token = auth.slice(7)
    for (const name of names) {
      const value = name === names[0] ? 'bEaReR ' + token : token
      const pairs = ['Host', host, name, value]
      const handle = accept({ rawHeaders: pairs })
      assert.deepEqual(handle, { clientId: 'cli' })
      assert.ok(Object.isFrozen(handle))
      for (const key of names) {
        for (const second of ['', value, key === names[0] ? auth : token]) {
          const codebuddyPair = (name === names[0] && key === names[1] && second === token)
            || (name === names[1] && key === names[0] && second === auth)
          if (codebuddyPair) {
            assert.deepEqual(accept({ rawHeaders: [...pairs, key.toLowerCase(), second] }), { clientId: 'cli' })
            assert.deepEqual(accept({ rawHeaders: [key, second, ...pairs] }), { clientId: 'cli' })
          } else {
            denied('UNAUTHORIZED', () => accept({ rawHeaders: [...pairs, key.toLowerCase(), second] }))
            denied('UNAUTHORIZED', () => accept({ rawHeaders: [key, second, ...pairs] }))
          }
        }
      }
      for (const bad of ['', value + ' ', ' ' + value, value + ',' + value, value.slice(1)]) {
        denied('UNAUTHORIZED', () => accept({ rawHeaders: ['Host', host, name, bad] }))
      }
    }
  })
  test('random 32-byte tokens are isolated by launch and revoked or rotated per client', () => {
    const tokens = createTokenIssuer()
    const first = tokens.issue('first')
    const second = 'Bearer ' + tokens.issue('second')
    assert.equal(Buffer.from(first, 'base64url').length, 32)
    assert.ok(!second.endsWith(first))
    assert.equal(tokens.verify(auth), undefined)
    assert.equal(tokens.verify('Bearer ' + first), 'first')
    const rotated = 'Bearer ' + tokens.issue('first')
    assert.equal(tokens.verify('Bearer ' + first), undefined)
    assert.equal(tokens.verify(rotated), 'first')
    assert.equal(tokens.revoke('first'), true)
    assert.equal(tokens.verify(rotated), undefined)
    assert.equal(tokens.verify(second), 'second')
    tokens.close()
    assert.equal(tokens.verify(second), undefined)
    denied('ISSUER_CLOSED', () => tokens.issue('first'))
  })
  test('verification compares fixed-size digests for all clients on hit and miss', () => {
    const tokens = createTokenIssuer()
    const bearer = 'Bearer ' + tokens.issue('one')
    tokens.issue('two')
    const compare = crypto.timingSafeEqual, lengths = []
    crypto.timingSafeEqual = (a, b) => {
      lengths.push([a.byteLength, b.byteLength])
      return compare(a, b)
    }
    syncBuiltinESMExports()
    try {
      assert.equal(tokens.verify(bearer), 'one')
      assert.equal(tokens.verify(auth), undefined)
      for (const key of ['x-api-key', 'x-goog-api-key']) {
        const withKey = value => validateLoopbackRequest({ ...request, rawHeaders: ['host', host, key, value] }, tokens)
        assert.equal(withKey(bearer.slice(7)).clientId, 'one')
        denied('UNAUTHORIZED', () => withKey(auth.slice(7)))
      }
      assert.deepEqual(lengths, Array(12).fill([32, 32]))
    } finally {
      crypto.timingSafeEqual = compare
      syncBuiltinESMExports()
    }
  })
  test('outbound reconstruction removes credentials, routing, session and unapproved headers', () => {
    const headers = { Authorization: auth, COOKIE: 'private', 'x-api-key': 'private', 'x-goog-api-key': 'private', Host: host,
      Forwarded: 'private', 'X-Forwarded-Host': 'private', via: 'private', 'X-Smart-Flash-Session': 'raw',
      'x-claude-code-session-id': 'raw', 'x-opencode-session': 'raw', 'X-Smart-Flash-Hop': '1',
      'x-smart-flash-future': 'private', 'Content-Type': 'application/json', 'Anthropic-Version': '2023-06-01',
      'anthropic-beta': 'enabled, other', Accept: 'text/plain\r\nCookie: test' }
    const clean = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }
    assert.deepEqual(sanitizeOutboundHeaders(headers), clean)
    assert.deepEqual(sanitizeOutboundHeaders(headers, ['enabled']), { ...clean, 'anthropic-beta': 'enabled' })
    assert.ok(headers.Authorization === auth)
  })

  const nowMs = 1000
  const deadline = nowMs + 60_000
  const grant = { grantId: 'g', generation: 3, workspaceRef: 'space', deadline }
  const envelope = { ...grant, originId: 'A', rootJobId: 'root', parentJobId: 'parent', edgeId: 'edge',
    trace: ['A'], hop: 1, maxHops: 1 }
  const context = { senderId: 'A', receiverId: 'B', grant, nowMs }
  const peer = (fields, overrides) => validatePeerEnvelope({ ...envelope, ...fields }, { ...context, ...overrides })
  const reentry = { routerId: 'R', visitedRouterIds: ['R'] }
  const two = { trace: ['A', 'B'], hop: 2 }

  test('first authenticated peer hop and fresh physical request have independent paths', () => {
    const result = peer({}, { physical: { routerId: 'A', visitedRouterIds: [] } })
    assert.deepEqual(result, envelope)
    assert.ok(Object.isFrozen(result) && Object.isFrozen(result.trace) && result.trace !== envelope.trace)
    assert.deepEqual(extra('x-smart-flash-hop', '0'), { clientId: 'cli' })
  })
  test('enforces Bridge peer-envelope schema, positive integer bounds, and mismatch codes in order', () => {
    for (const field of ['originId', 'rootJobId', 'parentJobId', 'edgeId', 'grantId', 'workspaceRef'])
      for (const bad of ['', 'x'.repeat(129), 'a/b', 'a..b', 'constructor', null])
        denied('INVALID_ENVELOPE', () => peer({ [field]: bad }))
    for (const fields of [{ untrusted: true }, { trace: [] }, { trace: Array(65).fill('A') },
      { hop: 0 }, { hop: 65 }, { maxHops: 0 }, { maxHops: 17 }, { generation: 0 }, { generation: 1.5 }, { generation: 2 ** 53 },
      { deadline: 0 }, { deadline: Infinity }, { trace: ['A', ' ', 'A'], hop: 3 }])
      denied('INVALID_ENVELOPE', () => peer(fields))
    for (const fields of [{ localMax: NaN }, { localMax: 17 }, { nowMs: -1 }, { senderId: 'a..b' }])
      denied('INVALID_ENVELOPE', () => peer({}, fields))
    denied('INVALID_ENVELOPE', () => validatePeerEnvelope(Object.create(envelope), context))
    denied('ENVELOPE_ORIGIN_MISMATCH', () => peer({ originId: 'X', hop: 2 }, { senderId: 'other' }))
    denied('ENVELOPE_SENDER_MISMATCH', () => peer({ hop: 2 }, { senderId: 'other' }))
    denied('ENVELOPE_HOP_MISMATCH', () => peer({ trace: ['A', 'A'], hop: 1 }))
  })
  test('distinguishes ENVELOPE_EXPIRED from INVALID_GRANT and keeps BRIDGE_LOOP before HOP_LIMIT', () => {
    denied('BRIDGE_LOOP', () => peer({ trace: ['A', 'B', 'A'], hop: 3, deadline: 1 }, { receiverId: 'C', grant: undefined }))
    denied('BRIDGE_LOOP', () => peer(two, { senderId: 'B', receiverId: 'A' }))
    denied('BRIDGE_LOOP', () => peer({}, { senderId: 'A', receiverId: 'A' }))
    denied('BRIDGE_LOOP', () => peer(two, { senderId: 'B', receiverId: 'C', physical: reentry }))
    denied('BRIDGE_LOOP', () => accept({}, reentry))
    denied('HOP_LIMIT', () => peer({ ...two, maxHops: 2, deadline: 1 }, { senderId: 'B', receiverId: 'C' }))
    denied('ENVELOPE_EXPIRED', () => peer({ deadline: nowMs }))
    denied('ENVELOPE_EXPIRED', () => peer({ deadline: 1 }, { grant: undefined }))
    for (const fields of [{ grantId: 'other' }, { generation: 2 }, { workspaceRef: 'other' }, { deadline: deadline + 1 }])
      denied('INVALID_GRANT', () => peer(fields))
    denied('INVALID_GRANT', () => peer({}, { grant: undefined }))
    denied('INVALID_GRANT', () => peer({}, { grant: { ...grant, deadline: nowMs } }))
  })
  test('applies the smaller hop ceiling and defaults to one', () => {
    const next = { senderId: 'B', receiverId: 'C' }
    denied('HOP_LIMIT', () => peer({}, { localMax: 0 }))
    denied('HOP_LIMIT', () => peer({ ...two, maxHops: 2 }, next))
    denied('HOP_LIMIT', () => peer(two, { ...next, localMax: 2 }))
    assert.equal(peer({ ...two, maxHops: 2 }, { ...next, localMax: 2 }).hop, 2)
  })
  test('direct hop is absent or exactly one canonical zero', () => {
    const key = 'X-Smart-Flash-Hop'
    assert.equal(validateGatewayHop([]), 0)
    assert.equal(validateGatewayHop([key, '0']), 0)
    for (const value of ['1', '2', '9'.repeat(60)]) denied('BRIDGE_LOOP', () => extra(key, value))
    for (const value of ['', '00', '-0', '-1', 'NaN', '+0', '0.0', ' 0', '0 ', '0, 0', '1e2'])
      denied('INVALID_HOP', () => extra(key, value))
    denied('INVALID_HOP', () => extra(key, '1', key.toLowerCase(), '0'))
    for (const name of ['Trace', 'TraceRef', 'Trace-Id', 'Router-Id'])
      denied('INVALID_TRACE', () => extra('X-Smart-Flash-' + name, 'claimed'))
  })

  const [smart, open, claude] = ['x-smart-flash-session', 'x-opencode-session', 'x-claude-code-session-id']
  const metadata = { user_id: 'user_device42_account_acct42_session_session42' }
  test('session selection follows the declared precedence, including Claude suffixes', () => {
    const headers = { [claude]: 'c', [open]: 'o' }
    assert.equal(extractSessionKey({ ...headers, [smart.toUpperCase()]: 's' }, metadata), 's')
    assert.equal(extractSessionKey(headers, metadata), 'o')
    assert.equal(extractSessionKey({ [claude]: 'c' }, metadata), 'c')
    assert.equal(extractSessionKey({}, metadata), 'session42')
    const data = { device_id: 'd', account_uuid: '', session_id: 'structured' }
    assert.equal(extractSessionKey({}, { user_id: JSON.stringify(data) }), 'structured')
  })
  test('account and device values, duplicates, unrecognized or oversized strings are not keys', () => {
    for (const value of ['account_42', 'device:abc', 'f'.repeat(64), 'a'.repeat(129), ['a', 'b'], 'x, y'])
      assert.equal(extractSessionKey({ [smart]: value }), undefined)
    assert.equal(extractSessionKey({ [smart]: 'a', [smart.toUpperCase()]: 'b' }), undefined)
    for (const user_id of ['raw-id', 'raw_session_suffix', 'user_d_account_a_session_a',
      'user_d_account_a_session_d', '{"account_uuid":"a"}', '{', 'user_' + 'x'.repeat(520) + '_account_a_session_s'])
      assert.equal(extractSessionKey({}, { user_id }), undefined)
  })
  test('explicit hints cannot reuse the known Claude account or device as a session', () => {
    for (const value of ['acct42', 'DEVICE42']) {
      assert.equal(extractSessionKey({ [smart]: value }, metadata), 'session42')
      assert.equal(extractSessionKey({ [open]: value }, { user_id: 'user_device42_account_acct42_session_ACCT42' }), undefined)
    }
    assert.equal(extractSessionKey({ [smart]: 'x'.repeat(128) }).length, 128)
  })
  const secret = Buffer.alloc(32, 7)
  const affinity = createSessionAffinity(secret)
  const scope = { ownerId: 'owner', grantId: 'grant', clientId: 'cli' }
  const msg = (role, value) => ({ role, blocks: [{ kind: 'text', value }] })
  const messages = [msg('system', 'rule'), msg('developer', 'dev'), msg('user', 'start')]
  const turn = { messages, tools: [{ name: 'tool', schema: { a: 1, b: 2 } }] }
  const input = { scope, headers: {}, turn }
  const soft = affinity.resolve(input)
  const resolveTurn = fields => affinity.resolve({ ...input, turn: { ...turn, ...fields } })
  const target = { provider: 'p', model: 'm', cacheDomain: 'd', wire: 'chat', revision: 1 }
  test('soft keys are HMAC-SHA256 over only the canonical, frozen opening', () => {
    const instructions = [['system', [['text', null, 'rule', null]]], ['developer', [['text', null, 'dev', null]]]]
    const data = ['smart-flash/v1', 'soft-prefix', 'owner', 'grant', 'cli', [instructions, turn.tools, 'start']]
    assert.equal(soft.key, crypto.createHmac('sha256', secret).update(JSON.stringify(data)).digest('base64url'))
    assert.deepEqual(resolveTurn({ requestId: 'r', deadline: 1, continuation: { ref: 'r' },
      controls: { previousResponseId: 'r', temperature: 0.9 },
      tools: [{ schema: { b: 2, a: 1 }, name: 'tool' }], messages: [...messages, msg('assistant', 'a'),
        msg('tool', 'b'), msg('user', 'next'), msg('system', 'later')] }), soft)
    const longer = tail => resolveTurn({ messages: [msg('user', 'x'.repeat(256) + tail)] })
    assert.deepEqual(longer('a'), longer('b'))
    for (const i of [0, 1, 2])
      assert.notEqual(resolveTurn({ messages: messages.with(i, msg(messages[i].role, 'other')) }).key, soft.key)
    assert.notEqual(resolveTurn({ tools: [] }).key, soft.key)
  })
  test('block boundaries, tool order and cache controls affect only the frozen prefix', () => {
    const block = messages[0].blocks[0]
    const split = [{ ...block, value: 'ru' }, { ...block, value: 'le' }]
    const key = blocks => resolveTurn({ messages: [{ role: 'system', blocks }, ...messages.slice(1)] }).key
    assert.notEqual(key(split), soft.key)
    assert.notEqual(key([{ ...block, cache: { type: 'ephemeral' } }]), soft.key)
    assert.equal(key([{ ...block, id: 'request', replayRef: 'mutable' }]), soft.key)
    const tools = [...turn.tools, { name: 'second' }]
    assert.notEqual(resolveTurn({ tools }).key, resolveTurn({ tools: [...tools].reverse() }).key)
  })
  test('soft hints cannot create identities, grant sharing, warmups or outbound sessions', () => {
    assert.ok(Object.isFrozen(soft))
    assert.deepEqual(soft, { kind: 'soft-prefix', key: soft.key, branch: soft.branch, sessionIdentity: false,
      warmupEligible: false, sharedGrants: false })
    assert.throws(() => affinity.outbound(soft, target), /SESSION_HINT_REQUIRED/)
    for (const field of Object.keys(scope))
      assert.notEqual(affinity.resolve({ ...input, scope: { ...scope, [field]: 'other' } }).key, soft.key)
    assert.throws(() => createSessionAffinity(Buffer.alloc(31)), /INVALID_POOL_SECRET/)
    assert.notEqual(createSessionAffinity(Buffer.alloc(32, 8)).resolve(input).key, soft.key)
  })
  test('wire identifiers are opaque, profile-bound and stable across gateway token rotation', () => {
    const raw = 'private.session.id'
    const rotating = createTokenIssuer()
    const token = rotating.issue('cli')
    const explicit = { ...input, headers: { [smart]: raw, authorization: 'Bearer ' + token } }
    const hint = affinity.resolve(explicit)
    assert.equal(hint.kind, 'session-hint')
    const wire = affinity.outbound(hint, target)
    const next = createSessionAffinity(secret)
    const after = next.resolve({ ...input, headers: { [smart]: raw, authorization: 'Bearer ' + rotating.issue('cli') } })
    assert.deepEqual(next.outbound(after, target), wire)
    assert.notEqual(wire.prompt_cache_key, wire.sessionHeader)
    for (const value of Object.values(wire)) {
      assert.match(value, /^[a-zA-Z0-9_-]{43}$/)
      assert.ok(!value.includes(raw) && !value.includes(token))
    }
    for (const field of Object.keys(target)) {
      const changed = affinity.outbound(hint, { ...target, [field]: field === 'revision' ? 2 : 'other' })
      assert.notEqual(changed.prompt_cache_key, wire.prompt_cache_key)
      assert.notEqual(changed.sessionHeader, wire.sessionHeader)
    }
  })

  test('lease billing preserves unknown and absent leases', () => {
    assert.deepEqual(['official', 'subscription', 'unknown', undefined, 'other'].map(mapLeaseBillingToV1),
      ['payg', 'subscription', 'unknown', undefined, undefined])
  })
  test('healthy capacity, free slots and session busy vary independently', () => {
    const capacity = computeAvailableLinesAndSlots
    assert.deepEqual(capacity({ healthyCap: 2, occupied: 2, sessionBusy: false }),
      { lines: 2, availableLines: 2, slots: { limit: 2, occupied: 2, available: 0 }, busy: false, officialBalanceServesT3: false })
    const busy = capacity({ healthyCap: 4, userTotalLimit: 2, occupied: 0, sessionBusy: true })
    assert.deepEqual([busy.availableLines, busy.slots.available, busy.busy], [2, 2, true])
    for (const healthyCap of [0, undefined]) {
      const result = capacity({ healthyCap, occupied: 1 })
      assert.deepEqual([Object.hasOwn(result, 'lines'), Object.hasOwn(result, 'availableLines'),
        result.availableLines, result.slots.available], [false, healthyCap === 0, healthyCap, 0])
    }
  })
  const meterAt = percent => ({ eligible: false, checkedAt: 10, windows: [{ key: 'hour', percent, status: 'rate-limited', resetsAt: '' }] })
  test('only exhausted windows report exhaustion on the route, account and nested meter', () => {
    for (const [percent, code] of [[60, undefined], [100, 'QUOTA_EXHAUSTED']]) {
      const meter = { ...meterAt(percent), meterReasonCode: 'METER_UNAVAILABLE' }
      const account = { route: 'go', group: 'g', label: 'A', endpointIds: ['ep'], limit: 2, meterReasonCode: 'METER_UNAVAILABLE',
        limitSource: 'official', inFlight: 0, usable: false, status: { kind: 'rate' }, meter }
      const view = projectSubscription({ pick: 'auto', meters: { go: meter }, accounts: [account] })
      for (const row of [view.accounts[0], view.accounts[0].meter, view.meters.go])
        assert.deepEqual([Object.hasOwn(row, 'meterReasonCode'), row.meterReasonCode], [code !== undefined, code])
      assert.deepEqual(view.accounts[0].endpointIds, ['ep'])
      assert.equal('resetsAt' in view.meters.go.windows[0], false)
    }
  })
  test('v1 projection preserves known zero, work restrictions and the public failure code', () => {
    const dto = { pick: 'auto', meters: {}, workRoutesRestricted: true, subscriptionRoutes: [],
      officialBalanceEnabled: true, lastFailureCode: 'CONTEXT_TOO_LONG' }
    assert.deepEqual(projectSubscription({ ...dto, healthyCap: 0, officialBalanceServesT3: true }),
      { ...dto, availableLines: 0, officialBalanceServesT3: false })
  })
  test('configuration, runtime status and independent exhaustion evidence set the meter reason', () => {
    for (const kind of ['unset', 'gone', 'fault', 'permission', 'floor', 'balance'])
      assert.equal(narrowMeterReasonCode(kind, meterAt(100)), undefined)
    const code = (kind, reason) => narrowMeterReasonCode(kind, { eligible: false, checkedAt: 1, reason })
    assert.equal(code('key', ' NOT_CONFIGURED '), undefined)
    assert.equal(code('signin', 'NOT_CONFIGURED'), 'AUTH_INVALID')
    for (const [kind, expected] of [['key', 'AUTH_INVALID'], ['model', 'MODEL_NOT_FOUND'],
      ['quota', 'QUOTA_EXHAUSTED'], [undefined, 'UNSUPPORTED_QUOTA_KIND']])
      assert.equal(code(kind, 'UNSUPPORTED_QUOTA_KIND'), expected)
    assert.equal(code('unread', 'PROVIDER_REMOVED'), undefined)
    assert.equal(code('unread'), 'METER_UNAVAILABLE')
    assert.equal(narrowMeterReasonCode('quota', meterAt(60)), undefined)
    assert.equal(narrowMeterReasonCode('rate', { ...meterAt(60), includedUsd: 0 }), 'QUOTA_EXHAUSTED')
    assert.equal(narrowMeterReasonCode('rate', { ...meterAt(100), readFailed: true }), undefined)
  })
}
