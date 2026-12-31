import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { CATALOG_SUBSCRIPTION_PLANS, peakHoursFor } from '../../../subscription/profiles/builtin.ts'
import { CATALOG_PROFILES_0615, getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { formatQuotaProbeResult } from '../../../subscription/probe-format-i18n.mjs'
import { guideFor } from '../../../subscription/profiles/plan-guide.mjs'

const ROUTES = CATALOG_SUBSCRIPTION_PLANS.map(p => p.route)
const each = fn => { for (const route of ROUTES) fn(guideFor(route), route) }
const isDay = text => /^\d{4}-\d{2}-\d{2}$/.test(text) && new Date(text).toISOString().startsWith(text)
const isHttps = text => { const url = new URL(text); return url.protocol === 'https:' && url.href === text && !url.username && !url.port }
const link = (route, kind) => guideFor(route).links.find(l => l.kind === kind)

test('every offered plan has a guide under its route, provider name, catalog ID and aliases', () => {
  assert.equal(ROUTES.length, 23)
  for (const { route, provider } of CATALOG_SUBSCRIPTION_PLANS) {
    const guide = guideFor(route), profile = getCatalogProfile(route)
    assert(guide, route)
    for (const name of [provider, profile.id, ...profile.aliases]) assert.equal(guideFor(name), guide, name)
  }
})

test('plans that are not offered have no guide, even when they share an address with one that is', () => {
  const offered = new Set(ROUTES.map(route => getCatalogProfile(route).id))
  const others = CATALOG_PROFILES_0615.filter(p => !offered.has(p.id)).map(p => p.id)
  assert(others.includes('qwen-token-plan') && others.includes('qwen-bailian-token-cn') && others.includes('deepseek-official'))
  for (const id of [...others, '', 'nope', 'constructor', '__proto__', undefined, null, 1]) assert.equal(guideFor(id), undefined, String(id))
})

test('links are HTTPS, with one per kind and each address once', () => {
  const kinds = new Set(['key', 'usage', 'pricing', 'terms', 'setup', 'management'])
  each(({ asOf, links }, route) => {
    assert(isDay(asOf), route)
    assert(links.some(l => l.kind === 'key') && links.some(l => l.kind === 'pricing'), route)
    assert.equal(new Set(links.map(l => l.kind)).size, links.length, route)
    assert.equal(new Set(links.map(l => l.href)).size, links.length, route)
    for (const l of links) assert(kinds.has(l.kind) && isHttps(l.href) && typeof l.direct === 'boolean', `${route} ${l.href}`)
  })
})

test('only console pages are direct, never instructions, prices, terms or a front door', () => {
  each(({ links }, route) => {
    for (const { kind, href, direct } of links) if (direct) {
      assert(['key', 'usage', 'management'].includes(kind), `${route} ${kind}`)
      const { hostname, pathname } = new URL(href)
      assert(pathname.length > 1 && !/(^|\.)(docs|help)\.|github/.test(hostname) && !/\/docs?\//.test(pathname), href)
    }
  })
  // The rest open instructions or a front door first, or no saved page confirms them.
  assert.deepEqual(ROUTES.filter(route => link(route, 'key').direct).sort(), [
    'chutes-subscription', 'minimax-m-plan-cn', 'minimax-m-plan-global', 'ollama', 'qwen-token-plan-individual',
    'qwen-token-plan-individual-cn', 'stepfun-step-plan-cn', 'tencent-tokenhub-personal', 'zenmux-builder',
  ])
})

test('a management key is listed only where a separate key reads usage', () => {
  each((_, route) => {
    const { quotaCredential } = getCatalogProfile(route), management = link(route, 'management')
    assert.equal(management?.href, quotaCredential && `https://${quotaCredential.keyPage}`, route)
    if (management) assert.notEqual(management.href, link(route, 'key').href)
  })
})

test('Chutes gives a local eligibility threshold, not an offer to buy or top up', () => {
  for (const lang of ['zh','en']) {
    const words = detailReason => formatQuotaProbeResult({ adapterId: 'chutes-subscription', ok: false, detailReason }, lang).text
    const both = words('CHUTES_NO_SUBSCRIPTION') + ' ' + words('CHUTES_TIER_TOO_LOW')
    assert.doesNotMatch(both, /请.{0,8}(开通|升级)|\$(?:3|5|20)\b|subscribe to|upgrade to|plus \(/i)
    assert.match(both, lang === 'zh' ? /本版|本插件|Smart Flash/ : /Smart Flash/)
    assert.match(both, lang === 'zh' ? /不要.*充值/ : /do not (?:add|top up|buy)/i)
    assert.match(words('CHUTES_ME_FORBIDDEN'), /chutes\.ai\/account\/access\//)
  }
})

test('fees are full prices in the currency, period and unit the provider uses', () => {
  each(({ asOf, fees }, route) => {
    assert.equal(new Set(fees.map(f => f.tier + f.period)).size, fees.length, route)
    assert(new Set(fees.map(f => f.currency)).size <= 1, route)
    for (const f of fees) {
      assert(f.tier && f.amount > 0 && ['month', 'year'].includes(f.period) && ['account', 'seat', 'team'].includes(f.unit), route)
      assert(isDay(f.asOf) && f.asOf >= asOf && isHttps(f.source), route)
      if (f.period === 'year') {
        const month = fees.find(m => m.tier === f.tier && m.period === 'month' && m.unit === f.unit)
        assert(f.amount > month.amount && f.amount < month.amount * 12, `${route} ${f.tier}`)
      }
    }
  })
  const row = (route, tier, period = 'month') => {
    const f = guideFor(route).fees.find(x => x.tier === tier && x.period === period)
    return [f.amount, f.currency, f.unit]
  }
  assert.deepEqual(row('go', 'Go Teams'), [20, 'USD', 'seat'])
  assert.deepEqual(row('ollama', 'Team'), [500, 'USD', 'team'])
  assert.deepEqual(row('stepfun-step-plan-cn', 'Plus'), [99, 'CNY', 'account'])
  assert.deepEqual(row('stepfun-step-plan-global', 'Flash Plus'), [13.99, 'USD', 'account'])
  assert.deepEqual(row('stepfun-step-plan-cn', 'Max', 'year'), [4266, 'CNY', 'account'])
  assert.deepEqual([row('mimo', 'Lite'), row('mimo-sgp', 'Lite')], [[39, 'CNY', 'account'], [6, 'USD', 'account']])
})

test('an unconfirmed price stays empty', () => {
  assert.deepEqual(ROUTES.filter(route => !guideFor(route).fees.length).sort(), [
    'chutes-subscription', 'kimi-code-plan-cn', 'kimi-code-plan-global', 'minimax-m-plan-cn', 'minimax-m-plan-global',
    'nanogpt-subscription', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn', 'synthetic', 'venice-subscription',
  ])
  // Command Code's $1 tier cannot be used here, and ZenMux Starter has no archived price.
  assert.deepEqual(guideFor('command-code').fees.map(f => f.tier), ['GOAT', 'Pro'])
  assert.deepEqual(guideFor('zenmux').fees.map(f => f.tier), ['Max', 'Ultra'])
})

test('allowance rates list only the four plans with archived prices for the exact Flash model', () => {
  assert.deepEqual(ROUTES.filter(route => guideFor(route).rate).sort(), ['command-code', 'go', 'ollama', 'tencent-tokenhub-personal'])
  for (const route of ['go', 'ollama', 'command-code']) {
    const { asOf, rate } = guideFor(route)
    assert.equal(rate.model, CATALOG_SUBSCRIPTION_PLANS.find(p => p.route === route).model)
    assert(isDay(rate.asOf) && rate.asOf >= asOf && isHttps(rate.source))
    assert.equal(rate.currency, 'USD')
    assert.deepEqual([rate.regular.input, rate.regular.output], [0.15, 0.6])
    assert(peakHoursFor(route).length)
    assert.deepEqual(rate.peak, Object.fromEntries(Object.entries(rate.regular).map(([k, v]) => [k, v * 2])))
    assert.equal('cacheWrite' in rate.regular, false)
    assert.equal(rate.regular.cacheRead, route === 'command-code' ? undefined : 0.003)
  }
  assert.equal('cacheRead' in guideFor('command-code').rate.regular, false)
})

test('Tencent shows list prices in yuan, with credit use and usage rules kept distinct from a subscription fee', () => {
  const id = 'tencent-tokenhub-personal', guide = guideFor(id), rate = guide.rate
  assert.equal(rate.currency, 'CNY')
  assert.equal(rate.model, 'deepseek-v4.1-flash-1214')
  assert.equal(rate.model, CATALOG_SUBSCRIPTION_PLANS.find(p => p.route === id).model)
  assert.equal(rate.source, 'https://cloud.tencent.com/document/product/1823/133811')
  assert.equal(rate.asOf, '2026-12-28')
  assert.equal(rate.creditsPerYuan, 20)
  assert.deepEqual(rate.regular, { input: 1, output: 4, cacheRead: 0.02 })
  assert.deepEqual(rate.peak, { input: 2, output: 8, cacheRead: 0.04 })
  assert.equal(link(id, 'usage').href, 'https://cloud.tencent.com/document/product/1823/130119')
  assert.equal(link(id, 'pricing').also, 'terms')
  assert.equal(link(id, 'pricing').href, 'https://cloud.tencent.com/document/product/1823/130060')
  assert.equal(link('zenmux', 'key').also, 'usage')
  assert.deepEqual(guide.fees.map(f => f.amount), [39, 99, 299, 599])
})

test('the newer Ollama archive dates only the pages that were checked', () => {
  const guide = guideFor('ollama')
  assert.equal(guide.asOf, '2026-12-15')
  assert.equal(guide.rate.asOf, '2026-12-28')
  assert.equal(guide.rate.previousAsOf, '2026-12-15')
  each(({ rate }) => {
    if (rate?.previousAsOf) {
      const gap = Date.parse(rate.asOf) - Date.parse(rate.previousAsOf)
      assert(gap > 0 && gap < 90 * 86400_000, 'price verifications must overlap')
    }
  })
  assert(guide.fees.length && guide.fees.every(f => f.asOf === '2026-12-28'))
  assert.equal(guideFor('go').rate.asOf, '2026-12-15')
})

test('stored reference links distinguish instructions from the key console', () => {
  for (const [id, href] of [['command-code', 'https://commandcode.ai/docs/provider'],
    ['synthetic', 'https://dev.synthetic.new/docs/api/getting-started']]) {
    assert.equal(link(id, 'key').href, href)
    assert.equal(link(id, 'key').direct, false)
    assert.equal('https://' + CATALOG_SUBSCRIPTION_PLANS.find(p => p.route === id).keyPage, href)
  }
})

test('guides are frozen all the way down', () => {
  const walk = value => {
    if (!value || typeof value !== 'object') return
    assert(Object.isFrozen(value))
    Object.values(value).forEach(walk)
  }
  each(walk)
})

test('the module only reads the catalog: no Node module and no request', () => {
  const source = readFileSync(new URL('../../../subscription/profiles/plan-guide.mjs', import.meta.url), 'utf8')
  assert.deepEqual([...source.matchAll(/\bfrom '([^']+)'/g)].map(m => m[1]), ['./catalog-0615.mjs'])
  assert.doesNotMatch(source, /\bfetch\(|\bimport\(|\brequire\(|XMLHttpRequest|process\./)
})
