// The seams between the 0.6.18 parts. Each part is covered by its own suite.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { formats } from '../../../scripts/cli/usage.mjs'
import { CUSTOM_PAYG_UNAVAILABLE, PLAN_WITHOUT_FLASH, createChannelRegistry, customUnavailable, discoverChannels } from '../../../subscription/channels.ts'
import { toChatRequest } from '../../../subscription/gateway-request.ts'
import { decodeMessagesRequest } from '../../../subscription/harness/anthropic-messages.mjs'
import { checkModelControls } from '../../../subscription/harness/model-controls.mjs'
import { takesContextWindow } from '../../../subscription/harness/templates/index.mjs'
import { formatQuotaProbeResult } from '../../../subscription/probe-format-i18n.mjs'
import { CATALOG_PROFILES_0615, getCatalogProfile, resolveProfileBinding } from '../../../subscription/profiles/catalog-0615.mjs'
import { describeModel, gatewayProduct, gatewayQuota } from '../../../subscription/profiles/gateway-policy.ts'
import { createQuotaGet } from '../../../subscription/quota-adapters/http.mjs'
import { dispatchQuotaRead } from '../../../subscription/quota-adapters/registry.mjs'
import { runQuotaReadProbe } from '../../../subscription/quota-probe.mjs'
import { home, run } from '../0616/harness/e-cli/fixtures.mjs'

const T0 = Date.UTC(2027, 0, 1), HOUR = 3_600_000
const FLASH = 'deepseek-v4.1-flash-1214'
const REGIONS = [['minimax-m-plan-cn', 'cn', 'https://api.minimax.cn'], ['minimax-m-plan-global', 'global', 'https://api.minimax.io']]
const REMAINS = '/backend/account/token_plan/remains_percent'
const reply = {
  base_resp: { status_code: 0 }, model_remains: [{ model_name: 'general',
    current_interval_status: 1, current_interval_used_percent: '8%', end_time: T0 + HOUR,
    current_weekly_status: 1, current_weekly_used_percent: '24.5%', weekly_end_time: T0 + 24 * HOUR }],
}
const row = (baseURL, model = FLASH) => ({ api: 'openai-completions', baseURL, apiKeyEnv: 'KEY', models: [{ id: model }] })

export function registerIntegration(test) {
  test('every suite in this folder is registered, so Vitest and node --test run the same cases', () => {
    const folder = new URL('./', import.meta.url), text = name => readFileSync(new URL(name, folder), 'utf8')
    const exported = [...text('suites.mjs').matchAll(/from '\.\/(.+?)'/g)].map(m => m[1])
    const cases = readdirSync(folder).filter(name => name.endsWith('.cases.mjs'))
    assert.deepEqual(exported.sort(), cases.sort())
    for (const name of cases) assert.doesNotMatch(text(name), /^import .*'node:test'/m, name)
  })

  test('probe names the regional MiniMax plans and lists the models of a plan instead of a bare model error', async () => {
    const fetchImpl = async () => assert.fail('no request')
    const probe = async (adapterId, config) => {
      const result = await runQuotaReadProbe({ adapterId, config, apiKey: 'sk-cp-fixture', fetchImpl, now: T0 })
      return [result, ...['en', 'zh'].map(lang => formatQuotaProbeResult(result, lang).text)]
    }
    const [unclear, ...asked] = await probe('minimax')
    assert.deepEqual([unclear.state, unclear.reasonCode, unclear.detailReason, unclear.redactedEndpoint],
      ['unsupported', 'METER_UNAVAILABLE', 'PLAN_REGION_REQUIRED', undefined])
    assert.deepEqual(unclear.choices, REGIONS.map(([id]) => id))
    assert.match(asked[0], /Plans: minimax-m-plan-cn, minimax-m-plan-global/)
    assert.match(asked[1], /可选套餐：minimax-m-plan-cn、minimax-m-plan-global/)
    for (const [id] of REGIONS) {
      const [wrong, en, zh] = await probe(id, { model: FLASH })
      assert.deepEqual([wrong.reasonCode, wrong.detailReason], ['MODEL_NOT_FOUND', 'MODEL_NOT_ALLOWED'])
      assert.match(en, /Model not in this plan[\s\S]*Models in this plan: DeepSeek-Flash, MiniMax-M4, MiniMax-M3\.1-Flash/)
      assert.match(zh, /此套餐不含所填模型[\s\S]*此套餐的模型：DeepSeek-Flash、MiniMax-M4、MiniMax-M3\.1-Flash/)
      assert.doesNotMatch(en + zh, /Model not found|未找到匹配模型/)
    }
  })

  test('a Bailian Coding account saved with Flash under 0.6.17 is told about the model, not pay-as-you-go', () => {
    const cn = 'https://coding.dashscope.aliyuncs.com/v1', intl = 'https://coding-intl.dashscope.aliyuncs.com/v1'
    const rows = { 'bailian-coding-cn': row(cn), 'bailian-coding-plan': row(intl), 'my-bailian': row(cn), relay: row('https://api.example.com/v1') }
    const saved = Object.keys(rows).map(id => ({ route: id === 'my-bailian' ? 'bailian-coding-cn' : id, providerRef: id, baseURL: rows[id].baseURL }))
    for (const bindings of [[], saved]) {
      const registry = createChannelRegistry(() => rows, () => bindings)
      const boundProviders = new Map(bindings.map(b => [b.providerRef, { route: b.route, enabled: true }]))
      for (const item of discoverChannels(rows, registry, { boundProviders })) {
        const reason = item.providerId === 'relay' ? CUSTOM_PAYG_UNAVAILABLE : PLAN_WITHOUT_FLASH
        assert.deepEqual([item.status, item.enabled, item.reason], ['excluded', false, reason], item.providerId)
        // INV-05: only the explanation differs. The line keeps every lock of an unproven paid provider.
        const channel = registry.get(item.route)
        assert.deepEqual([channel.custom, channel.billing, customUnavailable(channel)], [true, 'payg', reason])
      }
    }
    for (const id of ['bailian-coding-cn', 'bailian-coding-plan', 'my-bailian'])
      assert.equal(resolveProfileBinding({ providerId: id, ...rows[id] }).reason, 'MODEL_NOT_ALLOWED')
  })

  test('Messages accepts the interleaved flag with thinking on for Flash plans only', () => {
    // Fields and flags sent by Qwen Code 0.32.0. OpenCode v2 sends the same flag.
    const turn = betas => decodeMessagesRequest({ model: FLASH, max_tokens: 64000, temperature: 1, stream: true, betas,
      messages: [{ role: 'user', content: 'Hi' }], thinking: { type: 'enabled', budget_tokens: 63999 }, output_config: { effort: 'high' } })
    const check = (id, betas) => checkModelControls(turn(betas), describeModel(FLASH, [{ product: getCatalogProfile(id) }], ['messages']))
    const flags = ['interleaved-thinking-2025-05-14', 'effort-2025-11-24']
    assert.equal(check('go', flags).turn.controls.thinking.type, 'enabled')
    for (const [id, betas] of [['go', [...flags, 'other-2025-01-01']], ['mimo', flags]])
      assert.throws(() => check(id, betas), { code: 'UNSUPPORTED_BETA' })
  })

  test('Auggie keeps its Bridge name and junie aliases junie-cli while jetbrains stays on jetbrains-ai', async () => {
    for (const [name, client] of Object.entries({
      auggie: 'auggie', 'augment-cli': 'auggie', AUGGIE: 'auggie', augment: 'augment', 'augment-code': 'augment', cursor: 'cursor', agy: 'antigravity',
    })) for (const lang of ['en', 'zh']) {
      const { ok, snippet, clientId } = await run(['init', name, '--lang', lang], {})
      assert.equal(ok, true, name)
      assert.ok(snippet.includes('init --client ' + client + ' --lang ' + lang), name)
      assert.equal(clientId, client === 'auggie' ? 'augment' : client)
    }
    assert.equal((await run(['init', 'junie'], {})).clientId, 'junie-cli')
    assert.equal((await run(['init', 'junie-cli'], {})).clientId, 'junie-cli')
    assert.equal((await run(['init', 'jetbrains'], {})).clientId, 'jetbrains-ai')
    assert.equal((await run(['init', 'jetbrains', '--write'], {})).error, 'WRITE_UNSUPPORTED')
    await home(async deps => {
      const dry = await run(['init', 'junie', '--write', '--dry-run'], deps)
      assert.deepEqual([dry.ok, dry.clientId], [true, 'junie-cli'])
    })
  })

  test('--context-window is accepted by exactly the clients for which the panel writes it', () => home(async deps => {
    for (const id of Object.keys(formats)) {
      const result = await run(['init', id, '--write', '--dry-run', '--context-window', '200000'], deps)
      // Codex keeps the number in the profile of the start command, and the panel writes that one.
      assert.equal(result.error, takesContextWindow(id) ? undefined : 'args', id)
    }
  }))

  test('developer turns reach every admitted product as system messages, without changing the turn', () => {
    const block = value => [{ kind: 'text', value }]
    const turn = { wire: 'responses', tools: [], messages: [
      { role: 'developer', blocks: block('Rule') }, { role: 'user', blocks: block('Hi') }] }
    const roles = supportsDeveloperRole =>
      toChatRequest(turn, { target: { model: 'm' }, product: { ...getCatalogProfile('go'), supportsDeveloperRole } }).messages.map(m => m.role)
    for (const flag of [undefined, false]) assert.deepEqual(roles(flag), ['system', 'user'])
    assert.deepEqual(roles(true), ['developer', 'user'])
    assert.equal(turn.messages[0].role, 'developer')
    for (const p of CATALOG_PROFILES_0615) if (/^(?:qwen|bailian)/.test(p.id)) assert.equal(p.supportsDeveloperRole, false, p.id)
  })

  test('MiniMax reads each region only from its own host and never clears the billing warning', async () => {
    for (const [id, variant, origin] of REGIONS) {
      const calls = []
      const fetchImpl = async url => { calls.push(url); return { status: 200, json: async () => reply } }
      const probe = config => runQuotaReadProbe({ adapterId: id, apiKey: 'sk-cp-fixture', config, fetchImpl, now: T0 })
      const result = await probe()
      assert.deepEqual([result.ok, result.redactedEndpoint, result.billingGuard, result.overageWarning],
        [true, origin + REMAINS, 'warn-hybrid', 'paid-credit-packs-auto-deducted'])
      assert.deepEqual(result.windows.map(w => [w.key, w.percent]), [['rolling', 8], ['weekly', 24.5]])
      assert.match(formatQuotaProbeResult(result, 'en').warning, /paid credit packs.*only after you confirm it/)
      assert.match(formatQuotaProbeResult(result, 'zh').warning, /接着扣你买的积分包.*勾上确认，才会用它/)
      const other = variant === 'cn' ? 'global' : 'cn'
      for (const config of [{ variant: other }, { variant: other, baseURL: getCatalogProfile('minimax-m-plan-' + other).exactBases[0] },
        { baseURL: 'https://api-us.minimax.io/v1' }, { variant: '__proto__' }]) {
        const denied = await probe(config)
        assert.deepEqual([denied.state, denied.detailReason, denied.redactedEndpoint], ['forbidden', 'UNAPPROVED_PROVIDER_TARGET', origin + REMAINS])
      }
      assert.equal((await runQuotaReadProbe({ adapterId: id, apiKey: 'sk-api-fixture', fetchImpl, now: T0 })).reasonCode, 'AUTH_INVALID')
      assert.deepEqual(calls, [origin + REMAINS])
    }
    // The pay-as-you-go provider names are not plans.
    for (const id of ['minimax', 'minimax-cn']) assert.equal(getCatalogProfile(id), undefined)
  })

  test('MiniMax keeps the reason of a real transport failure', async () => {
    for (const [status, headers, state, reason, retryAfterMs] of [
      [401, {}, 'auth', 'AUTH_INVALID'], [429, { 'retry-after': '3' }, 'rate', 'RATE_LIMITED', 3000], [302, {}, 'forbidden', 'REDIRECT_BLOCKED']]) {
      let looked = 0
      const io = { lookup: async () => { looked++; return [{ address: '8.8.8.8' }] }, transport: () => ({ status, headers }), now: () => T0 }
      const read = token => dispatchQuotaRead('minimax', { variant: 'global', now: T0,
        get: createQuotaGet({ adapterId: 'minimax', variant: 'global', baseURL: 'https://api.minimax.io/v1', token }, io) })
      const reading = await read('sk-cp-fixture')
      assert.deepEqual([reading.state, reading.reason, reading.retryAfterMs, reading.spendPolicy], [state, reason, retryAfterMs, 'unknown'])
      assert.equal((await read('sk-api-fixture')).reason, 'INVALID_CREDENTIAL')
      assert.equal(looked, 1)
    }
  })

  test('new plans stay off by default, unproven and outside the gateway', () => {
    const team = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'
    const rows = {
      'qwen-token-plan-individual': row(team), 'my-qwen': row(team), 'qwen-token-plan-individual-cn': { apiKeyEnv: 'KEY' },
      plan: row('https://api.minimax.cn/v1', 'DeepSeek-Flash'), 'minimax-cn': row('https://api.minimax.cn/v1', 'DeepSeek-Flash'),
      'bailian-coding-cn': row('https://coding.dashscope.aliyuncs.com/v1', 'qwen3.7-plus'),
    }
    const found = discoverChannels(rows, createChannelRegistry(() => rows))
    assert.deepEqual(Object.fromEntries(found.map(d => [d.providerId, [d.route, d.billing, d.enabled]])), {
      'my-qwen': ['qwen-token-plan-individual', 'unknown', false], plan: ['minimax-m-plan-cn', 'unknown', false],
      'qwen-token-plan-individual': ['qwen-token-plan-individual', 'unknown', false],
      'qwen-token-plan-individual-cn': ['qwen-token-plan-individual-cn', 'unknown', false],
    })
    // Unproven plans stay outside the gateway; consent-gated plans stay blocked without explicit owner consent.
    const meter = { eligible: true, checkedAt: T0, windows: [{ key: 'weekly', status: 'ok', percent: 1, resetsAt: new Date(T0 + HOUR).toISOString() }] }
    for (const id of [...REGIONS.map(([r]) => r), 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn']) {
      assert.ok(gatewayProduct(id), id)
      assert.equal(gatewayQuota(getCatalogProfile(id), meter, false, T0), false, id)
    }
    for (const id of ['qwen-token-plan', 'qwen-token-plan-cn', 'bailian-coding-plan', 'bailian-coding-cn']) {
      assert.equal(gatewayProduct(id), undefined, id)
      assert.equal(gatewayQuota(getCatalogProfile(id), meter, true, T0), false, id)
    }
    assert.equal(resolveProfileBinding({ providerId: 'minimax-cn', ...rows['minimax-cn'] }).reason, 'PROVIDER_MISMATCH')
  })
}
