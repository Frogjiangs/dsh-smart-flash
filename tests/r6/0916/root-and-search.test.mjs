import assert from 'node:assert/strict'
import test from 'node:test'
import { listSources, planAccount } from '../../../subscription/account-plan.ts'
import { customAccountAddress, planCustomAccount } from '../../../subscription/custom-account.ts'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { guideFor } from '../../../subscription/profiles/plan-guide.mjs'
import { catalogSiteRoot, filterAccountSources, inspectAddress, websitePreset } from '../../../subscription/setup-address.ts'

const create = baseURL => planCustomAccount(
  { name: 'My provider', baseURL, model: 'model-a', api: 'openai-completions' },
  { routes: [], names: [], refs: [] },
)
const old = baseURL => ({
  displayName: 'Old site', baseURL, api: 'anthropic-messages', apiKeyEnv: 'OLD_API_KEY', models: [{ id: 'own-model' }],
})
const account = displayName => ({
  displayName, baseURL: 'https://gateway.example/v1', api: 'openai-completions', apiKeyEnv: 'OWN_API_KEY', models: [{ id: 'own-model' }],
})
const sourcesOf = stored => listSources(
  Object.entries(stored).map(([provider, p]) => ({ provider, displayName: p.displayName ?? provider, settingsNs: 'llm-pi-ai' })),
  stored, new Set(), { includeCatalog: true },
).sources

function search(q, stored = {}) {
  const r = filterAccountSources(sourcesOf(stored), true, '', q)
  return { routes: r.matches.map(s => s.route).sort(), selected: !r.limit && !r.byHost && r.matches.length === 1 }
}

const companyRoots = {
  'aliyun.com': ['qwen-token-plan-individual-cn'],
  'baidu.com': ['baidu-qianfan-token-personal'],
  'tencent.com': ['tencent-tokenhub-personal'],
  'volcengine.com': ['volcengine-ark-agent', 'volcengine-ark-coding'],
  'mi.com': ['xiaomi-token-plan-ams', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp'],
}

test('company root domains cannot be saved as custom chat endpoints', () => {
  for (const [host, plans] of Object.entries(companyRoots)) {
    for (const url of ['https://' + host, 'https://www.' + host, 'https://' + host.toUpperCase() + '/', 'https://' + host + ':443']) {
      assert.equal(customAccountAddress(url), undefined, url)
      assert.deepEqual(create(url), { error: 'address' }, url)
    }
    const info = inspectAddress('https://' + host)
    assert.equal(info.page, true, host)
    assert.deepEqual(info.matches, [], host)
    assert.deepEqual(info.choices.map(p => p.defaultProvider).sort(), plans, host)
    if (host === 'aliyun.com') assert.equal(info.limit, 'bailian')
    for (const q of [host, 'www.' + host, 'https://' + host]) {
      const found = filterAccountSources(sourcesOf({}), true, '', q)
      assert.deepEqual(found.matches.map(s => s.route).sort(), plans, q)
      assert.equal(found.byHost, true, q)
    }
  }
})

test('valid subpaths, non-default ports, and lookalikes on company domains stay savable', () => {
  for (const url of [
    'https://aliyun.com/v1', 'https://www.aliyun.com/compatible-mode/v1', 'https://aliyun.com:8443',
    'https://baidu.com/v1', 'https://baidu.com/v2/chat', 'https://api.baidu.com/v1',
    'https://tencent.com/openai/v1', 'https://gw.tencent.com/v1',
    'https://volcengine.com/api/v3', 'https://volcengine.com:8443',
    'https://mi.com/v1', 'https://gw.mi.com/v1', 'https://mi.com:8443',
    'https://aliyun.com.example.com', 'https://my-mi.com', 'https://baidu.com.cn', 'https://gateway.example/mi.com',
  ]) {
    assert.equal(customAccountAddress(url), url, url)
    assert.equal(create(url).plan?.baseURL, url, url)
    assert.equal(inspectAddress(url).page, false, url)
  }
})

test('existing saved accounts at company roots stay copyable and visible in search', () => {
  for (const [host, plans] of Object.entries(companyRoots)) {
    const rootUrl = 'https://' + host
    const stored = { 'custom-1': old(rootUrl) }, before = structuredClone(stored)
    const sources = sourcesOf(stored), saved = sources.find(s => s.route === 'custom-1')
    assert.equal(catalogSiteRoot(rootUrl), rootUrl, host)
    const copy = planAccount(saved, { name: 'Copy', route: 'custom-1-2' }, undefined)
    assert.equal(copy.baseURL, rootUrl)
    assert.equal(copy.api, 'anthropic-messages')
    assert.deepEqual(copy.profile.models, [{ id: 'own-model' }])
    assert.equal(copy.subscription, undefined)
    const found = filterAccountSources(sources, true, '', rootUrl)
    assert.equal(found.hasSavedRoot, true, host)
    assert.deepEqual(found.matches.map(s => s.route).sort(), ['custom-1', ...plans].sort(), host)
    const preset = websitePreset(copy.baseURL, sources)
    const expected = plans.length === 1 && sources.some(s => s.route === plans[0] && s.subscription) ? plans[0] : undefined
    assert.equal(preset?.defaultProvider, expected, host)
    assert.deepEqual(stored, before)
  }
})

test('concatenated 阶跃stepplan searches find StepFun plans and respect regions', () => {
  for (const q of ['阶跃stepplan', '阶跃StepPlan', '阶跃星辰stepplan', 'stepplan', '阶跃 stepplan']) {
    assert.deepEqual(search(q), { routes: ['stepfun-step-plan-cn', 'stepfun-step-plan-global'], selected: false }, q)
  }
  for (const q of ['阶跃stepplan中国区', '阶跃stepplan国内', '阶跃stepplan china']) {
    assert.deepEqual(search(q), { routes: ['stepfun-step-plan-cn'], selected: true }, q)
  }
  for (const q of ['阶跃stepplan海外', '阶跃stepplan国际区', '阶跃stepplan overseas']) {
    assert.deepEqual(search(q), { routes: ['stepfun-step-plan-global'], selected: true }, q)
  }
  assert.deepEqual(search('阶跃stepplan 国内 海外'), { routes: [], selected: false })
})

test('custom account names stay protected against loose numeric/region/concatenated matches', () => {
  const stored = {
    'custom-2': account('备用1号'),
    'team-b': account('数据C组'),
    'custom-7': account('海外中转'),
    'stepfun-step-plan-cn': account('备用1号'),
  }
  for (const q of ['2号', 'B组', '国外中转', '中转 国际', '7中转', '阶跃备用1号']) {
    assert.deepEqual(search(q, stored), { routes: [], selected: false }, q)
  }
  assert.deepEqual(search('1号', stored), { routes: ['custom-2', 'stepfun-step-plan-cn'], selected: false })
  assert.deepEqual(search('备用1号', stored), { routes: ['custom-2', 'stepfun-step-plan-cn'], selected: false })
  assert.deepEqual(search('C组', stored), { routes: ['team-b'], selected: true })
  assert.deepEqual(search('海外中转', stored), { routes: ['custom-7'], selected: true })
})

test('MiMo SGP and AMS have distinct outer plan notes and label Chinese-only overseas links without inventing URLs', () => {
  const sgp = getCatalogProfile('mimo-sgp'), ams = getCatalogProfile('mimo-ams')
  assert.notEqual(sgp.intro.planNote.zh, ams.intro.planNote.zh)
  assert.notEqual(sgp.intro.planNote.en, ams.intro.planNote.en)
  assert.match(sgp.intro.planNote.zh, /新加坡.*token-plan-sgp/)
  assert.match(ams.intro.planNote.zh, /阿姆斯特丹.*token-plan-ams/)
  assert.match(sgp.intro.planNote.en, /Singapore.*token-plan-sgp/)
  assert.match(ams.intro.planNote.en, /Amsterdam.*token-plan-ams/)
  const verifiedOverseasUrls = new Set([
    'https://mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/quick-access',
    'https://mimo.mi.com/docs/en/price/token-plan',
    'https://mimo.mi.com/docs/zh-CN/quick-start/terms/user-agreement',
    'https://mimo.mi.com/docs/zh-CN/integration/deepseek-harness',
  ])
  for (const id of ['mimo-sgp', 'mimo-ams']) {
    const guide = guideFor(id)
    assert.deepEqual(new Set(guide.links.map(l => l.href)), verifiedOverseasUrls, id)
    for (const link of guide.links) {
      if (link.href.includes('/zh-CN/')) assert.equal(link.lang, 'zh', `${id} ${link.kind}`)
      else assert.equal(link.lang, undefined, `${id} ${link.kind}`)
    }
  }
})
