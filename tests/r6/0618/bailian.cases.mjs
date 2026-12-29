import assert from 'node:assert/strict'
import {
  BAILIAN_CODING_MODELS,
  BAILIAN_EXCLUDED_REINSTATED_IDS,
  BAILIAN_PROFILES_0618,
  BAILIAN_TOKEN_INDIVIDUAL_MODELS,
  FLASH_1214,
  canAdmitBailianToGateway,
  getBailianProfile,
  getBailianProfilesByBase,
  isBailianCredential,
  normalizeUpstreamRoles,
  resolveBailianBinding,
} from '../../../subscription/profiles/bailian-profiles.mjs'

const T0 = Date.UTC(2027, 0, 1)
const VALID_PROOF = Object.freeze({ state: 'active', spendPolicy: 'subscription-only', validUntil: T0 + 60_000 })

export function registerBailian(test) {
  test('Coding Plan CN/Global accept all 6 verified models and reject deepseek-v4.1-flash-1214', () => {
    const expected6 = ['qwen3.7-plus', 'qwen3.6-plus', 'qwen3.5-plus', 'kimi-k2.5', 'glm-5', 'MiniMax-M2.5']
    assert.deepEqual([...BAILIAN_CODING_MODELS], expected6)
    for (const [id, baseURL] of [
      ['bailian-coding-plan', 'https://coding-intl.dashscope.aliyuncs.com/v1'],
      ['bailian-coding-cn', 'https://coding.dashscope.aliyuncs.com/v1'],
    ]) {
      const p = getBailianProfile(id)
      assert.ok(p && Object.isFrozen(p))
      assert.deepEqual([...p.supportedModelIds], expected6)
      assert.deepEqual([...p.flash1214Ids], [])
      assert.deepEqual(
        [p.tier, p.credentialKind, p.quota, p.meterMode, p.supportsDeveloperRole, p.billingBoundary, p.overageWarning, p.interactiveOnly, p.paidAddonPacks],
        ['B', 'bearer-sk-sp', 'none', 'none', false, 'requires-proof', 'interactive-coding-tools-only', true, false],
      )
      for (const model of expected6) {
        const ok = resolveBailianBinding({ baseURL, api: 'openai-completions', token: 'sk-sp-valid-123', model })
        assert.deepEqual([ok.ok, ok.profile.id, ok.model, ok.isFlash1214, ok.classification], [true, id, model, false, 'unverified'])
      }
      const custom = resolveBailianBinding({ providerId: 'my-bailian', baseURL, api: 'openai-completions', token: 'sk-sp-valid-123', model: 'glm-5' })
      assert.deepEqual([custom.ok, custom.profile.id, custom.classification], [true, id, 'unverified'])
      assert.equal(resolveBailianBinding({ baseURL, api: 'openai-completions', token: 'sk-sp-valid-123', model: FLASH_1214 }).reason, 'MODEL_NOT_ALLOWED')
      assert.equal(resolveBailianBinding({ baseURL, api: 'openai-completions', token: 'sk-sp-valid-123', model: 'qwen3.7-plus', requireFlash1214: true }).reason, 'FLASH_1214_NOT_SUPPORTED')
      assert.equal(resolveBailianBinding({ baseURL, api: 'anthropic-messages', token: 'sk-sp-valid-123', model: 'qwen3.7-plus' }).reason, 'UNSUPPORTED_API')
      assert.equal(resolveBailianBinding({ baseURL, api: 'openai-completions', token: 'sk-sp-valid-123' }).reason, 'MODEL_MISSING')
      assert.equal(resolveBailianBinding({ providerId: id, token: 'sk-sp-valid-123' }).reason, 'BARE_NOT_ALLOWED')
      assert.equal(canAdmitBailianToGateway(p, undefined, T0), false)
      assert.equal(canAdmitBailianToGateway(p, VALID_PROOF, T0), false)
    }
    assert.equal(getBailianProfile('bailian-coding-global'), getBailianProfile('bailian-coding-plan'))
    assert.equal(resolveBailianBinding({ providerId: 'bailian-coding-global', token: 'sk-sp-valid-123' }).reason, 'BARE_NOT_ALLOWED')
  })

  test('all Bailian profiles reject sk- PAYG keys and require sk-sp- subscription keys', () => {
    for (const bad of ['', 'sk-', 'sk-payg-123456', 'sk-sp-', 'sk-cp-123456', 'tp-123456', 'sk-sp-bad key', 'sk-sp-bad\n', null, undefined, 42]) {
      assert.equal(isBailianCredential(bad), false, String(bad))
    }
    assert.equal(isBailianCredential('sk-sp-a'), true)
    assert.equal(isBailianCredential('sk-sp-0123456789abcdef'), true)
    for (const p of BAILIAN_PROFILES_0618) {
      const base = { baseURL: p.exactBases[0], api: p.api, model: p.supportedModelIds[0] }
      for (const badToken of ['sk-ordinary-payg-key', 'sk-sp-', '', 'sk-sp-has space', undefined]) {
        const res = resolveBailianBinding({ ...base, token: badToken })
        assert.deepEqual([res.ok, res.reason], [false, 'AUTH_INVALID'], `${p.id}:${String(badToken)}`)
      }
      const ok = resolveBailianBinding({ ...base, token: 'sk-sp-subscription-ok' })
      assert.equal(ok.ok, true, p.id)
      assert.equal('token' in ok, false)
    }
  })

  test('Token Plan Individual CN/Global admit Flash 1214 as 4-tier mixed with per-account consent, never auto-admit to gateway', () => {
    assert.deepEqual([...BAILIAN_EXCLUDED_REINSTATED_IDS], ['qwen-token-plan-individual', 'qwen-token-plan-individual-cn'])
    assert.equal(BAILIAN_TOKEN_INDIVIDUAL_MODELS[0], FLASH_1214)
    const cases = [
      [
        'qwen-token-plan-individual',
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
        'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      ],
      [
        'qwen-token-plan-individual-cn',
        'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
        'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
      ],
    ]
    for (const [id, maasBase, aliasBase, wrongRegionBase] of cases) {
      const p = getBailianProfile(id)
      assert.ok(p && Object.isFrozen(p))
      assert.deepEqual(
        [p.tier, p.credentialKind, p.quota, p.meterMode, p.supportsDeveloperRole, p.billingBoundary, p.overageConsent, p.overageWarning, p.allowBuiltinBare, p.scope, p.paidAddonPacks],
        ['B', 'bearer-sk-sp', 'none', 'none', false, 'mixed', 'bailian-personal-plan', 'bailian-personal-unmetered', true, 'account', true],
      )
      assert.deepEqual([...p.flash1214Ids], [FLASH_1214])
      assert.ok(p.supportedModelIds.includes(FLASH_1214))

      // Built-in bare DSH config defaults to Flash 1214 and stays mixed (consent required).
      const bare = resolveBailianBinding({ providerId: id, token: 'sk-sp-indiv-key' })
      assert.deepEqual([bare.ok, bare.bare, bare.baseURL, bare.model, bare.isFlash1214, bare.classification], [true, true, maasBase, FLASH_1214, true, 'mixed'])

      // Both verified regional bases resolve cleanly with explicit Flash 1214 requirement.
      for (const baseURL of [maasBase, aliasBase]) {
        assert.equal(getBailianProfilesByBase(baseURL)[0].id, id)
        const ok = resolveBailianBinding({ providerId: id, baseURL, api: 'openai-completions', token: 'sk-sp-indiv-key', model: FLASH_1214, requireFlash1214: true })
        assert.deepEqual([ok.ok, ok.profile.id, ok.model, ok.isFlash1214, ok.classification], [true, id, FLASH_1214, true, 'mixed'])
      }
      const prioritized = resolveBailianBinding({ providerId: id, token: 'sk-sp-indiv-key', models: [{ id: 'qwen4-max' }, { id: FLASH_1214 }] })
      assert.deepEqual([prioritized.ok, prioritized.model, prioritized.isFlash1214], [true, FLASH_1214, true])
      assert.equal(resolveBailianBinding({ providerId: id, token: 'sk-sp-indiv-key', models: [{ id: 'qwen4-max' }], requireFlash1214: true }).reason, 'MODEL_NOT_ALLOWED')

      // Cross-region base, cross-product base and team-exclusive models are rejected.
      assert.equal(resolveBailianBinding({ providerId: id, baseURL: wrongRegionBase, api: 'openai-completions', token: 'sk-sp-indiv-key', model: FLASH_1214 }).reason, 'PROVIDER_MISMATCH')
      assert.equal(resolveBailianBinding({ providerId: id, baseURL: 'https://coding.dashscope.aliyuncs.com/v1', api: 'openai-completions', token: 'sk-sp-indiv-key', model: 'qwen3.7-plus' }).reason, 'PROVIDER_MISMATCH')
      for (const teamOnly of ['kimi-k2.5', 'MiniMax-M2.5', 'qwen3.6-plus', 'glm-5']) {
        assert.equal(resolveBailianBinding({ providerId: id, baseURL: maasBase, api: 'openai-completions', token: 'sk-sp-indiv-key', model: teamOnly }).reason, 'MODEL_NOT_ALLOWED')
      }

      // INV-05: unmetered plan never auto-admits to gateway via proof alone (requires explicit per-account consent).
      assert.equal(canAdmitBailianToGateway(p, undefined, T0), false)
      assert.equal(canAdmitBailianToGateway(p, { state: 'active', spendPolicy: 'unknown', validUntil: T0 + 60_000 }, T0), false)
      assert.equal(canAdmitBailianToGateway(p, VALID_PROOF, T0), false)
    }
  })

  test('INV-05 gateway gate blocks requires-proof without valid active subscription-only proof', () => {
    const meteredReqProof = { interactiveOnly: false, meterMode: 'http', billingBoundary: 'requires-proof' }
    assert.equal(canAdmitBailianToGateway(meteredReqProof, undefined, T0), false)
    assert.equal(canAdmitBailianToGateway(meteredReqProof, { state: 'expired', spendPolicy: 'subscription-only', validUntil: T0 + 60_000 }, T0), false)
    assert.equal(canAdmitBailianToGateway(meteredReqProof, { state: 'active', spendPolicy: 'balance-allowed', validUntil: T0 + 60_000 }, T0), false)
    assert.equal(canAdmitBailianToGateway(meteredReqProof, { state: 'active', spendPolicy: 'subscription-only', validUntil: T0 }, T0), false)
    assert.equal(canAdmitBailianToGateway(meteredReqProof, VALID_PROOF, T0), true)
  })

  test('PAYG DashScope/Workspace bases, Anthropic paths, malformed URLs and prototype keys are rejected', () => {
    for (const badBase of [
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      'https://ws-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic',
    ]) {
      assert.deepEqual(getBailianProfilesByBase(badBase), [])
      assert.equal(resolveBailianBinding({ baseURL: badBase, api: 'openai-completions', token: 'sk-sp-ok', model: FLASH_1214 }).reason, 'UNKNOWN_ENDPOINT')
    }
    for (const invalidUrl of [
      'http://coding.dashscope.aliyuncs.com/v1',
      'https://coding.dashscope.aliyuncs.com:443/v1',
      'https://coding.dashscope.aliyuncs.com/v1?api_key=sk-sp-x',
      'https://coding.dashscope.aliyuncs.com/./v1',
    ]) {
      assert.equal(resolveBailianBinding({ baseURL: invalidUrl, api: 'openai-completions', token: 'sk-sp-ok', model: 'qwen3.7-plus' }).reason, 'INVALID_BASE_URL')
    }
    for (const protoKey of ['__proto__', 'constructor', 'toString']) {
      assert.equal(getBailianProfile(protoKey), undefined)
      assert.equal(resolveBailianBinding({ providerId: protoKey }).reason, 'UNKNOWN_ENDPOINT')
    }
  })

  test('normalizeUpstreamRoles folds developer -> system only when supportsDeveloperRole === false without mutating input', () => {
    const dev1 = Object.freeze({ role: 'developer', content: 'Rule 1', name: 'policy' })
    const dev2 = Object.freeze({ role: 'developer', content: 'Rule 2' })
    const userMsg = Object.freeze({ role: 'user', content: 'Hello' })
    const asstMsg = Object.freeze({ role: 'assistant', content: null, tool_calls: Object.freeze([{ id: 'c1' }]) })
    const toolMsg = Object.freeze({ role: 'tool', tool_call_id: 'c1', content: 'ok' })
    const input = Object.freeze([dev1, userMsg, dev2, asstMsg, toolMsg])

    // supportsDeveloperRole === false folds every developer -> system without mutating input or elements.
    const folded = normalizeUpstreamRoles(input, { supportsDeveloperRole: false })
    assert.notEqual(folded, input)
    assert.notEqual(folded[0], dev1)
    assert.deepEqual(folded[0], { role: 'system', content: 'Rule 1', name: 'policy' })
    assert.deepEqual(folded[2], { role: 'system', content: 'Rule 2' })
    assert.equal(dev1.role, 'developer')
    assert.equal(dev2.role, 'developer')
    assert.equal(folded[1], userMsg)
    assert.equal(folded[3], asstMsg)
    assert.equal(folded[4], toolMsg)

    // supportsDeveloperRole === true, omitted, {}, or null leaves developer role untouched and non-mutating.
    for (const opts of [{ supportsDeveloperRole: true }, {}, undefined, null]) {
      const untouched = normalizeUpstreamRoles(input, opts)
      assert.notEqual(untouched, input)
      assert.deepEqual(untouched, input)
      assert.equal(untouched[0].role, 'developer')
      assert.equal(untouched[0], dev1)
    }

    assert.deepEqual(normalizeUpstreamRoles(null, { supportsDeveloperRole: false }), [])
  })
}
