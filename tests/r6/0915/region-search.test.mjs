import assert from 'node:assert/strict'
import test from 'node:test'
import { listSources } from '../../../subscription/account-plan.ts'
import { filterAccountSources } from '../../../subscription/setup-address.ts'

const account = displayName => ({ displayName, baseURL: 'https://gateway.example/v1', api: 'openai-completions', apiKeyEnv: 'OWN_API_KEY', models: [{ id: 'own-model' }] })
function search(q, stored = {}) {
  const rows = Object.entries(stored).map(([provider, p]) => ({ provider, displayName: p.displayName, settingsNs: 'llm-pi-ai' }))
  const r = filterAccountSources(listSources(rows, stored, new Set(), { includeCatalog: true }).sources, true, '', q)
  // The dialog selects a unique result by itself and opens its key field.
  return { routes: r.matches.map(s => s.route).sort(), selected: !r.limit && !r.byHost && r.matches.length === 1 }
}
const families = [
  [['小米', 'mimo', '小米mimo', '小米 MiMo'], ['xiaomi-token-plan-cn'], ['xiaomi-token-plan-ams', 'xiaomi-token-plan-sgp']],
  [['阶跃', 'stepfun', 'jyx'], ['stepfun-step-plan-cn'], ['stepfun-step-plan-global']],
  [['minimax', '稀宇', '稀宇minimax'], ['minimax-m-plan-cn'], ['minimax-m-plan-global']],
  [['kimi', '月之暗面'], ['kimi-code-plan-cn'], ['kimi-code-plan-global']],
  [['百炼', '通义', 'qwen'], ['qwen-token-plan-individual-cn'], ['qwen-token-plan-individual']],
]
const china = ['中国区', '中国大陆', '国内', '国内版', '国区', '大陆'], abroad = ['国际区', '国际版', '国际', '海外', '海外版', '国外', '境外']

test('everyday region names find the same regional plan, with or without a space', () => {
  for (const [brands, cn, intl] of families) for (const brand of brands) {
    for (const [names, want] of [[china, cn], [abroad, intl]]) for (const name of names) for (const q of [brand + ' ' + name, brand + name]) {
      assert.deepEqual(search(q).routes, want, q)
    }
    assert.deepEqual(search(brand + ' china').routes, cn, brand)
    assert.deepEqual(search(brand + ' overseas').routes, intl, brand)
    assert.deepEqual(search(brand + ' 国内 海外').routes, [], brand)
  }
})

test('a brand without a region lists every region and waits for a choice', () => {
  for (const [brands, cn, intl] of families) for (const brand of brands) {
    assert.deepEqual(search(brand), { routes: [...cn, ...intl].sort(), selected: false }, brand)
  }
})

test('an account name chosen by the user is matched literally and never by a region synonym or loose characters', () => {
  const stored = { 'custom-2': account('备用1号'), 'team-b': account('数据C组'), 'custom-7': account('海外中转') }
  for (const q of ['2号', 'B组', '国外中转', '中转 国际', '7中转']) assert.deepEqual(search(q, stored), { routes: [], selected: false }, q)
  for (const [q, route] of [['1号', 'custom-2'], ['C组', 'team-b'], ['海外中转', 'custom-7'], ['中转 海外', 'custom-7']]) {
    assert.deepEqual(search(q, stored), { routes: [route], selected: true }, q)
  }
})
