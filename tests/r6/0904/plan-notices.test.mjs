import assert from 'node:assert/strict'
import test from 'node:test'
import { PROBE_I18N, formatQuotaProbeResult, planNoticeKey } from '../../../subscription/probe-format-i18n.mjs'
import { CATALOG_SUBSCRIPTION_PLANS } from '../../../subscription/profiles/builtin.ts'
import { getCatalogProfile, isValidCredentialForKind, resolveProfileBinding } from '../../../subscription/profiles/catalog-0615.mjs'
import { gatewayProduct, gatewayQuota } from '../../../subscription/profiles/gateway-policy.ts'
import { runQuotaReadProbe } from '../../../subscription/quota-probe.mjs'

const CODING = getCatalogProfile('volcengine-ark-coding'), AGENT = getCatalogProfile('volcengine-ark-agent')
const OVERSEAS = [['mimo-sgp', 'sgp'], ['mimo-ams', 'ams']], NOW = Date.UTC(2026, 11, 29, 4)
const notice = (p, lang) => PROBE_I18N[lang][planNoticeKey(p.overageWarning)]
const both = (p, lang) => [p.intro.planNote[lang], notice(p, lang)]

test('Ark Agent says overage can bill the same key once it is turned on', () => {
  for (const text of both(AGENT, 'zh')) assert.match(text, /用完默认停。如果在.*控制台打开“超额后付费”，同一把密钥会继续产生费用/)
  for (const text of both(AGENT, 'en')) assert.match(text, /stops at its limit by default\. If you enable postpaid overage in the .*console.*same key/)
})

test('Ark Coding says what is reported and that it is unconfirmed, without borrowing the Agent risk', () => {
  assert.notEqual(planNoticeKey(CODING.overageWarning), planNoticeKey(AGENT.overageWarning))
  for (const text of both(CODING, 'zh')) {
    assert.match(text, /现有资料称.*用完会暂停，不扣余额。官方原文和超额后付费规则尚未核实/)
    assert.doesNotMatch(text, /Agent|继续扣钱|继续产生费用|开过/)
  }
  for (const text of both(CODING, 'en')) {
    assert.match(text, /reported to pause .*without charging your balance\. The official terms and overage options are unverified/)
    assert.doesNotMatch(text, /Agent|may switch|keep charging|turned on/)
  }
})

test('both Ark plans stay reference only and a probe shows the right notice without a request', async () => {
  for (const p of [CODING, AGENT]) {
    assert.deepEqual([p.tier, p.billingBoundary, p.quota, p.overageConsent], ['B', 'requires-proof', 'none', undefined])
    assert.equal(CATALOG_SUBSCRIPTION_PLANS.find(row => row.route === p.id).joinable, false)
    assert.equal(gatewayProduct(p.id), undefined)
    let calls = 0
    const result = await runQuotaReadProbe({ adapterId: p.id, apiKey: 'fixture-key', now: NOW, fetchImpl: async () => { calls++ } })
    for (const lang of ['en', 'zh']) {
      const shown = formatQuotaProbeResult(result, lang)
      assert.deepEqual([shown.ok, shown.billingGuard, shown.billingGuardLabel], [false, 'warn-hybrid', PROBE_I18N[lang].guardPostpaid])
      assert.equal(shown.warning, notice(p, lang))
      assert(!shown.text.includes(p.overageWarning))
    }
    assert.equal(calls, 0)
  }
})

test('MiMo SGP and AMS say the quota check and plan-only billing are unverified there, and CN does not', () => {
  for (const [id] of OVERSEAS) {
    const { zh, en } = getCatalogProfile(id).intro.planNote
    assert.match(zh, /查余量说明只写了中国区，“只扣套餐、用完就停”也没写明适用海外，尚未用真海外账号核实。读不到余量就不会用它/)
    assert.match(en, /quota check for China only and does not say that plan-only billing applies overseas\. Not yet verified with a live overseas account, so it is used only while its quota can be read/)
  }
  const { zh, en } = getCatalogProfile('mimo-cn-personal').intro.planNote
  assert.doesNotMatch(zh, /海外|核实/)
  assert.doesNotMatch(en, /overseas|verified/i)
})

test('MiMo SGP and AMS still need a live reading, a tp- key and their own plan address', () => {
  for (const [id, region] of OVERSEAS) {
    const p = getCatalogProfile(id), base = `https://token-plan-${region}.xiaomimimo.com/v1`
    // A warning code here would take the plan off the join list.
    assert.deepEqual([p.billingBoundary, p.requireFreshWindows, p.overageWarning, p.exactBases], ['hard-stop', true, undefined, [base]])
    assert.equal(CATALOG_SUBSCRIPTION_PLANS.find(row => row.route === id).joinable, true)
    const meter = { eligible: true, checkedAt: NOW, windows: [{ key: 'period', status: 'ok', percent: 15, resetsAt: new Date(NOW + 86_400_000).toISOString() }] }
    assert.equal(gatewayQuota(p, meter, false, NOW), true)
    for (const bad of [undefined, { ...meter, readFailed: true }, { ...meter, quotaUnknown: true }, { ...meter, stale: true }, { ...meter, windows: [] }])
      assert.equal(gatewayQuota(p, bad, true, NOW), false)
    assert.deepEqual(['tp-fixture', 'ttp-fixture', 'sk-fixture'].map(key => isValidCredentialForKind(p.credentialKind, key)), [true, false, false])
    const bind = baseURL => resolveProfileBinding({ providerId: id, baseURL, api: 'openai-completions', model: 'mimo-v2.6-flash' }).ok
    assert.deepEqual([base, 'https://api.xiaomimimo.com/v1', 'https://token-plan-cn.xiaomimimo.com/v1'].map(bind), [true, false, false])
  }
})

test('a quota response alone does not verify overseas MiMo billing, including old results and provider aliases', async () => {
  const body = {
    object: 'token_plan', plan_code: 'personal', auto_renew: false, claw_enabled: false,
    period: { start_at: '2026-12-01 00:00:00', end_at: '2027-01-01 00:00:00' },
    quota: { total_credits: 100, used_credits: 20, remaining_credits: 80 },
  }
  for (const [id, region] of [...OVERSEAS, ['mimo-cn-personal', 'cn']]) {
    for (const adapterId of [id, ...getCatalogProfile(id).aliases]) {
      const visited = []
      const result = await runQuotaReadProbe({ adapterId, apiKey: 'tp-fixture', now: NOW,
        fetchImpl: async url => { visited.push(url); return { status: 200, json: async () => body } } })
      assert.deepEqual(visited, ['https://token-plan-' + region + '.xiaomimimo.com/v1/platform/token_plan'])
      assert.equal(result.ok, true)
      assert.equal(result.billingGuard, region === 'cn' ? 'subscription-only' : 'warn-hybrid')
      for (const lang of ['en', 'zh']) {
        const d = PROBE_I18N[lang]
        for (const data of [result, { ...result, billingGuard: 'subscription-only' }]) {
          const shown = formatQuotaProbeResult(data, lang)
          assert.equal(shown.billingGuard, result.billingGuard)
          if (region === 'cn') assert.equal(shown.billingGuardLabel, d.guardSubOnly)
          else {
            assert.match(shown.billingGuardLabel, lang === 'zh' ? /海外.*未核实/ : /overseas.*unverified/i)
            assert(!shown.text.includes(d.guardSubOnly))
          }
        }
      }
    }
  }
})
