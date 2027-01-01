import { getCatalogProfile } from './catalog-0615.mjs'

/* Published links and prices, bundled with each release and never fetched. Every date is the day that page was read,
 * so a release that did not re-read a page keeps its old date. A missing price stays missing: [] or no field, never 0. */

/** A console page where the signed-in user acts on this plan. */
const app = (kind, href) => ({ kind, href, direct: true })
/** Anything else: instructions, a price page, a console's front door, or an address no saved page confirms. */
const page = (kind, href) => ({ kind, href, direct: false })

/** Full prices only. A row is [tier, amount, period = 'month', unit = 'account']. */
const fees = (currency, asOf, source, rows) =>
  rows.map(([tier, amount, period = 'month', unit = 'account']) => ({ tier, amount, currency, period, unit, asOf, source }))

const DAY_15 = '2026-12-15', DAY_27 = '2026-12-27', DAY_28 = '2026-12-28'
const ALIYUN = 'https://help.aliyun.com/zh/model-studio/', ALIBABA = 'https://www.alibabacloud.com/help/en/model-studio/'
const ARK = 'https://docs.volcengine.com/docs/ark/', QIANFAN = 'https://cloud.baidu.com/doc/qianfan/s/'
const GO_DOCS = 'https://opencode.ai/docs/console/go/', KIMI_DOCS = 'https://www.kimi.com/code/docs/en/kimi-code/'
const MIMO = 'https://mimo.mi.com/docs/', MIMO_PRICE = `${MIMO}en/price/token-plan`
const STEP_CN = 'https://platform.stepfun.com/docs/zh/', STEP_GLOBAL = 'https://platform.stepfun.ai/docs/en/'
const TENCENT = 'https://cloud.tencent.com/document/product/1823/'

const mimoGlobal = {
  asOf: DAY_28,
  links: [
    { ...page('key', `${MIMO}zh-CN/tokenplan/Token%20Plan/quick-access`), lang: 'zh' },
    page('pricing', MIMO_PRICE),
    { ...page('terms', `${MIMO}zh-CN/quick-start/terms/user-agreement`), lang: 'zh' },
    { ...page('setup', `${MIMO}zh-CN/integration/deepseek-harness`), lang: 'zh' },
  ],
  fees: fees('USD', DAY_28, MIMO_PRICE, [['Lite', 6], ['Standard', 16], ['Pro', 50], ['Max', 100]]),
}

const GUIDES = freeze({
  'opencode-go': {
    asOf: DAY_15,
    links: [
      page('key', 'https://opencode.ai/docs/console/api/#personal-api-keys'),
      page('usage', `${GO_DOCS}#usage-limits`),
      page('pricing', 'https://opencode.ai/console/go'),
      page('terms', 'https://opencode.ai/legal/terms-of-service'),
      page('setup', 'https://opencode.ai/docs/console/harnesses'),
    ],
    fees: fees('USD', DAY_15, GO_DOCS, [
      ['Go', 10], ['Go', 108, 'year'], ['Go Plus', 40], ['Go Plus', 432, 'year'], ['Go Teams', 20, 'month', 'seat'],
    ]),
    rate: {
      model: 'deepseek-v4.1-flash', currency: 'USD', asOf: DAY_15, source: 'https://opencode.ai/inference/go/v1/models',
      regular: { input: 0.15, output: 0.6, cacheRead: 0.003 }, peak: { input: 0.3, output: 1.2, cacheRead: 0.006 },
    },
  },
  'ollama-cloud': {
    asOf: DAY_15,
    links: [
      app('key', 'https://ollama.com/settings/keys'),
      app('usage', 'https://ollama.com/dashboard'),
      page('pricing', 'https://ollama.com/pricing'),
      page('terms', 'https://ollama.com/terms'),
      page('setup', 'https://docs.ollama.com/api/openai-compatibility'),
    ],
    fees: fees('USD', DAY_28, 'https://ollama.com/pricing', [
      ['Pro', 20], ['Pro', 200, 'year'], ['Max', 100], ['Team', 500, 'month', 'team'],
    ]),
    rate: {
      model: 'deepseek-v4.1-flash:1214', currency: 'USD', previousAsOf: DAY_15, asOf: DAY_28, source: 'https://ollama.com/pricing',
      regular: { input: 0.15, output: 0.6, cacheRead: 0.003 }, peak: { input: 0.3, output: 1.2, cacheRead: 0.006 },
    },
  },
  'qwen-token-plan-individual': {
    asOf: DAY_27,
    links: [
      app('key', 'https://modelstudio.console.alibabacloud.com/subscription/token-plan/personal'),
      page('usage', `${ALIBABA}token-plan-usage-quota`),
      page('pricing', `${ALIBABA}token-plan-personal-overview`),
      page('setup', `${ALIBABA}deepseek-harness`),
    ],
    fees: [],
  },
  'qwen-token-plan-individual-cn': {
    asOf: DAY_27,
    links: [
      app('key', 'https://bailian.console.aliyun.com/cn-beijing/subscription/token-plan/personal'),
      page('usage', `${ALIYUN}token-plan-usage-quota`),
      page('pricing', `${ALIYUN}token-plan-personal-overview`),
      page('terms', `${ALIYUN}token-plan-permissions-and-usage`),
      page('setup', `${ALIYUN}deepseek-harness`),
    ],
    fees: [],
  },
  'command-code': {
    asOf: DAY_28,
    links: [
      page('key', 'https://commandcode.ai/docs/provider'),
      page('pricing', 'https://commandcode.ai/docs/resources/pricing-limits'),
      page('terms', 'https://commandcode.ai/terms'),
    ],
    fees: fees('USD', DAY_28, 'https://commandcode.ai/docs/resources/pricing-limits', [['GOAT', 10], ['Pro', 20]]),
    rate: {
      model: 'deepseek/deepseek-v4.1-flash', currency: 'USD', asOf: DAY_28,
      source: 'https://commandcode.ai/models/deepseek-v4-1-flash',
      regular: { input: 0.15, output: 0.6 }, peak: { input: 0.3, output: 1.2 },
    },
  },
  synthetic: {
    asOf: DAY_28,
    links: [
      page('key', 'https://dev.synthetic.new/docs/api/getting-started'),
      page('usage', 'https://dev.synthetic.new/docs/synthetic/quotas'),
      page('pricing', 'https://synthetic.new/pricing'),
    ],
    fees: [],
  },
  'nanogpt-subscription': {
    asOf: DAY_28,
    links: [
      page('key', 'https://nano-gpt.com/api'),
      app('usage', 'https://nano-gpt.com/balance'),
      page('pricing', 'https://nano-gpt.com/pricing'),
      page('terms', 'https://nano-gpt.com/legal/terms-of-service'),
    ],
    fees: [],
  },
  'mimo-cn-personal': {
    asOf: DAY_28,
    links: [
      page('key', `${MIMO}zh-CN/tokenplan/Token%20Plan/quick-access`),
      page('usage', `${MIMO}zh-CN/api/asset/credits-get`),
      page('pricing', `${MIMO}zh-CN/price/token-plan`),
      page('terms', `${MIMO}zh-CN/tokenplan/Token%20Plan/subscription`),
      page('setup', `${MIMO}zh-CN/integration/deepseek-harness`),
    ],
    fees: fees('CNY', DAY_28, `${MIMO}zh-CN/price/token-plan`, [['Lite', 39], ['Standard', 99], ['Pro', 329], ['Max', 659]]),
  },
  'mimo-sgp': mimoGlobal,
  'mimo-ams': mimoGlobal,
  'stepfun-step-plan-cn': {
    asOf: DAY_28,
    links: [
      app('key', 'https://platform.stepfun.com/interface-key'),
      app('usage', 'https://platform.stepfun.com/account-overview'),
      page('pricing', `${STEP_CN}step-plan/pricing`),
      page('terms', `${STEP_CN}agreement/step-plan`),
      page('setup', `${STEP_CN}guides/developer/integrations/deepseek-harness`),
    ],
    fees: fees('CNY', DAY_28, `${STEP_CN}step-plan/pricing`, [
      ['Plus', 99], ['Plus', 936, 'year'], ['Pro', 199], ['Pro', 1860, 'year'], ['Max', 399], ['Max', 4266, 'year'],
    ]),
  },
  'stepfun-step-plan-global': {
    asOf: DAY_28,
    links: [
      { ...page('key', 'https://platform.stepfun.ai/step-plan'), destination: 'plan' },
      page('pricing', `${STEP_GLOBAL}step-plan/overview`),
      page('terms', `${STEP_GLOBAL}step-plan/paid-service-agreement`),
      page('setup', `${STEP_GLOBAL}guides/developer/integrations/deepseek-harness`),
    ],
    fees: fees('USD', DAY_28, `${STEP_GLOBAL}step-plan/overview`, [
      ['Flash Plus', 13.99], ['Flash Plus', 129.99, 'year'], ['Flash Pro', 29], ['Flash Pro', 289, 'year'],
      ['Flash Max', 59], ['Flash Max', 589, 'year'],
    ]),
  },
  'chutes-subscription': {
    asOf: DAY_27,
    links: [
      app('key', 'https://chutes.ai/account/access/'),
      app('usage', 'https://chutes.ai/account/usage/'),
      { ...page('pricing', 'https://chutes.ai/pricing/'), destination: 'prepaid' },
      page('terms', 'https://chutes.ai/terms/'),
      page('setup', 'https://chutes.ai/docs/getting-started/first-api-request/'),
    ],
    fees: [],
  },
  'venice-subscription': {
    asOf: DAY_28,
    links: [
      page('key', 'https://venice.ai/settings/api'),
      page('usage', 'https://docs.venice.ai/api-reference/endpoint/api_keys/rate_limits'),
      page('pricing', 'https://docs.venice.ai/pricing'),
      page('terms', 'https://venice.ai/legal/tos'),
    ],
    fees: [],
  },
  'minimax-m-plan-cn': {
    asOf: DAY_15,
    links: [
      app('key', 'https://platform.minimax.cn/console/plan'),
      app('usage', 'https://platform.minimax.cn/console/usage'),
      page('pricing', 'https://www.minimax.cn/m-plan'),
      page('terms', 'https://platform.minimax.cn/protocol/user-agreement'),
      page('setup', 'https://platform.minimax.cn/docs/m-plan/other-tools'),
    ],
    fees: [],
  },
  'minimax-m-plan-global': {
    asOf: DAY_15,
    links: [
      app('key', 'https://platform.minimax.io/console/plan'),
      app('usage', 'https://platform.minimax.io/console/usage'),
      page('pricing', 'https://www.minimax.io/pricing'),
      page('terms', 'https://platform.minimax.io/protocol/terms-of-service'),
      page('setup', 'https://platform.minimax.io/docs/m-plan/other-tools'),
    ],
    fees: [],
  },
  'tencent-tokenhub-personal': {
    asOf: DAY_28,
    links: [
      app('key', 'https://console.cloud.tencent.com/tokenhub/tokenplan/common'),
      page('usage', `${TENCENT}130119`),
      { ...page('pricing', `${TENCENT}130060`), also: 'terms' },
      page('setup', `${TENCENT}136046`),
    ],
    fees: fees('CNY', DAY_28, `${TENCENT}130060`, [['Lite', 39], ['Standard', 99], ['Pro', 299], ['Max', 599]]),
    // Archived list prices only. No verified end date for the temporary discount.
    rate: {
      model: 'deepseek-v4.1-flash-1214', currency: 'CNY', creditsPerYuan: 20, asOf: DAY_28,
      source: `${TENCENT}133811`,
      regular: { input: 1, output: 4, cacheRead: 0.02 }, peak: { input: 2, output: 8, cacheRead: 0.04 },
    },
  },
  'baidu-qianfan-token-personal': {
    asOf: DAY_28,
    links: [
      page('key', `${QIANFAN}kmracfgi2`),
      page('usage', 'https://console.bce.baidu.com/qianfan/'),
      page('pricing', `${QIANFAN}Dmrabu8b6`),
      page('terms', `${QIANFAN}Cmh4stmpy`),
      page('setup', `${QIANFAN}Rmszi9dmd`),
    ],
    fees: fees('CNY', DAY_28, `${QIANFAN}Dmrabu8b6`, [['Mini', 9.9], ['Lite', 39], ['Standard', 100], ['Pro', 200], ['Max', 600]]),
  },
  'zenmux-builder': {
    asOf: DAY_28,
    links: [
      { ...app('key', 'https://zenmux.ai/platform/subscription'), also: 'usage' },
      app('management', 'https://zenmux.ai/platform/management'),
      page('pricing', 'https://zenmux.ai/pricing/subscription'),
      page('terms', 'https://zenmux.ai/docs/guide/subscription.html'),
      page('setup', 'https://zenmux.ai/docs/guide/quickstart.html'),
    ],
    fees: fees('USD', DAY_28, 'https://zenmux.ai/pricing/subscription', [['Max', 100], ['Ultra', 200]]),
  },
  'kimi-code-plan-cn': {
    asOf: DAY_15,
    links: [
      { ...page('key', 'https://www.kimi.com/code/console'), destination: 'console' },
      page('pricing', 'https://www.kimi.com/code/docs/kimi-code/membership.html'),
      page('terms', `${KIMI_DOCS}community-guidelines.html`),
    ],
    fees: [],
  },
  'kimi-code-plan-global': {
    asOf: DAY_27,
    links: [
      { ...page('key', 'https://www.kimi.ai/code/console'), destination: 'console' },
      page('pricing', `${KIMI_DOCS}membership.html`),
      page('terms', `${KIMI_DOCS}community-guidelines.html`),
    ],
    fees: [],
  },
  'volcengine-ark-coding': {
    asOf: DAY_28,
    links: [
      { ...page('key', 'https://console.volcengine.com/ark'), destination: 'console' },
      page('usage', `${ARK}coding-plan-personal-faq?lang=zh`),
      page('pricing', `${ARK}coding-plan-personal-plan-overview?lang=zh`),
      page('terms', `${ARK}subscription-package-service-terms-conditions?lang=zh`),
      page('setup', `${ARK}coding-plan-personal-ai-deepseek-harness?lang=zh`),
    ],
    fees: fees('CNY', DAY_28, `${ARK}coding-plan-personal-plan-overview?lang=zh`, [['Lite', 40], ['Pro', 200]]),
  },
  'volcengine-ark-agent': {
    asOf: DAY_28,
    links: [
      { ...page('key', 'https://console.volcengine.com/ark'), destination: 'console' },
      page('usage', `${ARK}get-afp-usage-api?lang=zh`),
      page('pricing', `${ARK}agent-plan-personal-plan-overview?lang=zh`),
      page('terms', `${ARK}subscription-package-service-terms-conditions?lang=zh`),
      page('setup', `${ARK}agent-plan-personal-deepseek-harness?lang=zh`),
    ],
    fees: fees('CNY', DAY_28, `${ARK}agent-plan-personal-plan-overview?lang=zh`, [
      ['Small', 40], ['Medium', 200], ['Large', 500], ['Max', 1000],
    ]),
  },
})

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) Object.values(Object.freeze(value)).forEach(freeze)
  return value
}

/** Takes a route, catalog ID or alias. Undefined for plans the add dialog does not offer, such as team plans on a shared address. */
export function guideFor(route) {
  const id = getCatalogProfile(route)?.id
  return id && Object.hasOwn(GUIDES, id) ? GUIDES[id] : undefined
}

/** Ages the rates, not the list of links. Rechecked, unchanged rates still cover earlier requests. */
export const PRICE_DAYS = 90
export function rateWindow(sheet, at) {
  const asOf = sheet.previousAsOf && at < Date.parse(sheet.asOf) ? sheet.previousAsOf : sheet.asOf
  const since = Date.parse(asOf), expires = since + PRICE_DAYS * 86_400_000
  return { asOf, since, expires, expired: at >= expires }
}

export function planRateWindow(route, at) {
  const plan = guideFor(route)
  return plan && rateWindow(plan.rate ?? plan, at)
}
