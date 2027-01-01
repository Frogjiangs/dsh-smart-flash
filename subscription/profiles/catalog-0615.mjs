import { BAILIAN_PROFILES_0618 } from './bailian-profiles.mjs'
import { CHUTES_PROFILES } from './chutes-profiles.mjs'
import { KIMI_PROFILES_0619, isValidKimiCodeKey } from './glm-kimi-profiles.mjs'
import { MINIMAX_PROFILES_0618, isValidMiniMaxSubscriptionKey } from './minimax-profiles.mjs'
import { STEPFUN_PROFILES } from './stepfun-profiles.mjs'
import { TENCENT_QIANFAN_PROFILES, isValidTencentTokenPlanKey } from './tencent-profiles.mjs'
import { VENICE_PROFILES } from './venice-profiles.mjs'
import { ZENMUX_PROFILES, isValidZenMuxSubscriptionKey } from './zenmux-profiles.mjs'

export function isValidCredentialForKind(kind, secret) {
  if (typeof secret !== 'string' || !/^[!-~]+$/.test(secret)) return false
  if (kind === 'bearer-tp') return secret.startsWith('tp-') && secret.length > 3
  if (kind === 'bearer-sk-sp') return secret.startsWith('sk-sp-') && secret.length > 6
  if (kind === 'bearer-sk-tp') return isValidTencentTokenPlanKey(secret)
  if (kind === 'bearer-sk-kimi') return isValidKimiCodeKey(secret)
  if (kind === 'bearer-sk-cp') return isValidMiniMaxSubscriptionKey(secret)
  if (kind === 'bearer-sk-ss-v1') return isValidZenMuxSubscriptionKey(secret)
  if (/^sk-(?:mg-v1|ss-v1|nano-mgmt)-/.test(secret)) return false
  return kind === 'bearer-ark' || kind === 'bearer'
}

export const DEFAULT_SESSION_HEADER = 'x-opencode-session'
const FLASH_1214 = 'deepseek-v4.1-flash-1214'
const VISION = Object.freeze(['text', 'image'])
const NANOGPT_FLASH_MODELS = Object.freeze([
  'deepseek/deepseek-v4.1-flash-1214',
  'deepseek/deepseek-v4.1-flash-1214:thinking',
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-v4.1-flash:thinking',
  'deepseek/deepseek-v4-flash-latest',
  'deepseek/deepseek-v4-flash-latest:thinking',
  'deepseek/deepseek-v4-flash-latest-thinking',
  'deepseek-v4-flash-latest',
  'deepseek-v4-flash-latest:thinking',
  'deepseek-v4-flash-latest-thinking',
])
const NANOGPT_MODEL_SPECS = Object.freeze({
  'deepseek/deepseek-v4.1-flash-1214': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
  'deepseek/deepseek-v4.1-flash-1214:thinking': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
  'deepseek/deepseek-v4.1-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
  'deepseek/deepseek-v4.1-flash:thinking': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
})
const SYNTHETIC_MODEL_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  'deepseek-v4.1-flash-1214': 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214',
  'deepseek/deepseek-v4.1-flash-1214': 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214',
  'deepseek-ai/DeepSeek-V4.1-Flash-1214': 'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214',
}))
const SYNTHETIC_MODEL_SPECS = Object.freeze({
  'hf:deepseek-ai/DeepSeek-V4.1-Flash-1214': Object.freeze({ input: VISION, contextWindow: 524_288, maxTokens: 65_536 }),
  'syn:large:text': Object.freeze({ input: VISION, contextWindow: 524_288, maxTokens: 65_536 }),
  'infinite:small:vision': Object.freeze({ input: VISION, contextWindow: 524_288, maxTokens: 65_536 }),
})
const COMMAND_CODE_MODEL_SPECS = Object.freeze({
  'deepseek/deepseek-v4.1-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
  'deepseek/deepseek-v4.1-flash-1214': Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
  [FLASH_1214]: Object.freeze({ input: VISION, contextWindow: 1_000_000 }),
})
const MIMO_KEY_GUIDE = 'mimo.mi.com/docs/zh-CN/tokenplan/Token%20Plan/quick-access'
const MIMO_MODELS = Object.freeze(['mimo-v2.6-flash', 'mimo-v2.6-pro', 'mimo-v2.6-pro-ultraspeed'])
const MIMO_MODEL_SPECS = Object.freeze({
  'mimo-v2.6-flash': Object.freeze({ input: VISION, contextWindow: 1_048_576, maxTokens: 131_072 }),
  'mimo-v2.6-pro': Object.freeze({ input: VISION, contextWindow: 1_048_576, maxTokens: 131_072 }),
  'mimo-v2.6-pro-ultraspeed': Object.freeze({ input: VISION, contextWindow: 1_048_576, maxTokens: 131_072 }),
})
const MIMO_TOS = Object.freeze({
  zh: '小米说明：套餐额度只能在编程工具里用，禁止用于自动化脚本和应用后端。',
  en: 'Xiaomi says plan quota is for coding tools only, not for automation scripts or app backends.',
})
const MIMO_GLOBAL_NOTE = Object.freeze({
  zh: '要用 tp- 开头的个人版密钥（拒收 ttp- 团队密钥和按量域）。套餐只有 MiMo V2.6 模型，没有 Flash 1214。官方的查余量说明只写了中国区，“只扣套餐、用完就停”也没写明适用海外，尚未用真海外账号核实。读不到余量就不会用它。',
  en: 'Needs a personal tp- key (rejects ttp- team keys and pay-as-you-go domains). MiMo V2.6 models only, not Flash 1214. Xiaomi documents the quota check for China only and does not say that plan-only billing applies overseas. Not yet verified with a live overseas account, so it is used only while its quota can be read.',
})
const MIMO_SGP_NOTE = Object.freeze({
  zh: '新加坡节点（token-plan-sgp）；请按小米控制台显示的接口域名选择，若为 token-plan-ams 请改选阿姆斯特丹。' + MIMO_GLOBAL_NOTE.zh,
  en: 'Singapore region (token-plan-sgp); match the endpoint host shown in your MiMo console, or choose AMS for token-plan-ams. ' + MIMO_GLOBAL_NOTE.en,
})
const MIMO_AMS_NOTE = Object.freeze({
  zh: '欧洲阿姆斯特丹节点（token-plan-ams）；请按小米控制台显示的接口域名选择，若为 token-plan-sgp 请改选新加坡。' + MIMO_GLOBAL_NOTE.zh,
  en: 'Europe / Amsterdam region (token-plan-ams); match the endpoint host shown in your MiMo console, or choose SGP for token-plan-sgp. ' + MIMO_GLOBAL_NOTE.en,
})
const PEAK_STD = Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])])
const PEAK_OLLAMA = Object.freeze([Object.freeze([12, 18])])
const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]))

const TOKEN_PLAN = {
  credentialKind: 'bearer-sk-sp', enrollment: 'opt-in', billingBoundary: 'requires-proof',
  overageWarning: 'paid-addon-packs-auto-deducted', scope: 'seat', peakRules: PEAK_STD,
  supportsDeveloperRole: false,
}

function def(spec) {
  const quota = spec.quota ?? 'none'
  const meterMode = spec.meterMode ?? (quota === 'none' ? 'none' : 'http')
  return Object.freeze({
    api: 'openai-completions', credentialKind: 'bearer', enrollment: 'opt-in', allowBuiltinBare: false,
    meterMode, quota, scope: 'account', defaultLimit: 2, sharedAccountCache: false,
    quotaDisplay: meterMode === 'none' ? 'none' : 'windows',
    ...spec,
    defaultProvider: spec.defaultProvider ?? spec.id,
    aliases: Object.freeze([...(spec.aliases ?? EMPTY)]),
    exactBases: Object.freeze([...spec.exactBases]),
    providerIds: Object.freeze([...(spec.providerIds ?? [spec.id])]),
    supportedModelIds: Object.freeze([...spec.supportedModelIds]),
    flash1214Ids: Object.freeze([...(spec.flash1214Ids ?? spec.supportedModelIds)]),
    peakRules: spec.peakRules ? Object.freeze(spec.peakRules.map(w => Object.freeze([...w]))) : EMPTY,
  })
}

export const CATALOG_PROFILES_0615 = Object.freeze([
  // Existing built-in & legacy custom-metered profiles
  def({
    id: 'opencode-go', aliases: ['go'], variant: 'default', tier: 'legacy', name: 'OpenCode Go', shortName: 'Go',
    exactBases: ['https://opencode.ai/inference/go/openai/v1'], enrollment: 'auto-builtin', allowBuiltinBare: true,
    supportedModelIds: ['deepseek-v4.1-flash'],
    modelSpecs: Object.freeze({ 'deepseek-v4.1-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 384_000 }) }),
    quota: 'go', billingBoundary: 'mixed',
    keyPage: 'opencode.ai/console', peakRules: PEAK_STD, sessionHeader: DEFAULT_SESSION_HEADER,
    snapshotCheck: 'opencode-go', core: true, sharedAccountCache: true, maxOutputCap: 384_000,
    intro: {
      zhName: 'OpenCode Go', enName: 'OpenCode Go',
      keywords: ['go teams', 'go plus'],
      planNote: {
        zh: '团队版（Go Teams）默认开着 Use balance（超额扣费），先去关掉。',
        en: 'Go Teams turns on “Use balance” by default. Turn it off first.',
      },
      overageSwitch: { // opencode.ai/docs/go, 2026-12-28
        zh: 'OpenCode Go：到控制台的 Go 订阅页，关掉 Use balance。团队版（Go Teams）默认开着。',
        en: 'OpenCode Go: open the Go subscription page in the console and turn off Use balance. Go Teams starts with it on.',
      },
      tos: {
        zh: 'OpenCode 条款：禁止用多账号绕过用量限制。',
        en: 'OpenCode’s terms prohibit using multiple accounts to circumvent usage limits.',
      },
    },
  }),
  def({
    id: 'ollama-cloud', aliases: ['ollama'], variant: 'default', tier: 'legacy', name: 'Ollama Cloud', shortName: 'Ollama',
    exactBases: ['https://ollama.com/v1'], enrollment: 'auto-builtin',
    supportedModelIds: ['deepseek-v4.1-flash:1214'],
    // docs.ollama.com/cloud, 2026-12-15: "Cloud models currently do not support structured outputs", with no exception for json_object.
    // It says nothing about strict tools, so those go out as before.
    modelSpecs: Object.freeze({ 'deepseek-v4.1-flash:1214': Object.freeze({ input: VISION, responseFormats: Object.freeze(['text']), strictTools: true }) }),
    quota: 'ollama', billingBoundary: 'mixed',
    keyPage: 'ollama.com/settings/keys', peakRules: PEAK_OLLAMA, defaultLimit: 3, core: true,
    minUsdWarn: 1, quotaDisplay: 'money',
    intro: {
      zhName: 'Ollama Cloud', enName: 'Ollama Cloud',
      keywords: [],
      planNote: {
        zh: '个人版用完套餐额度后会接着扣另购的余额。团队版（Team）如不想自动充值，请关闭 Auto-reload。',
        en: 'Personal plans use purchased credits after the included allowance runs out. On Team plans, turn off Auto-reload to avoid automatic top-ups.',
      },
      overageSwitch: { // ollama.com/pricing and docs.ollama.com/teams/usage, 2026-12-28
        zh: 'Ollama Cloud：官网没写个人版有单独的开关，套餐额度用完会接着用你另外买的余额。团队版到 ollama.com/dashboard 看 Auto-reload（自动充值）。',
        en: 'Ollama Cloud: its site names no separate switch for personal plans. After the included credits it uses credits you bought. On Team plans, check Auto-reload at ollama.com/dashboard.',
      },
      tos: {
        zh: 'Ollama 条款：禁止用多账号绕过限制。',
        en: 'Ollama’s terms prohibit creating multiple accounts to circumvent restrictions.',
      },
    },
  }),
  // Coding Plan & personal Token Plans precede the team Token Plans so shared URLs resolve to Personal by default;
  // explicit team IDs (qwen-token-plan*, qwen-bailian-token-*) still select their 5-tier disabled team profiles.
  ...BAILIAN_PROFILES_0618,
  def({
    id: 'qwen-token-plan', variant: 'intl-team', tier: 'B', name: 'Qwen Token Plan', shortName: 'Qwen',
    exactBases: ['https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'],
    ...TOKEN_PLAN, allowBuiltinBare: true, maxOutputCap: 384_000,
    supportedModelIds: [FLASH_1214, 'deepseek-v4.1-flash:1214'],
  }),
  def({
    id: 'qwen-token-plan-cn', variant: 'cn-team', tier: 'B', name: 'Qwen Token Plan CN', shortName: 'Qwen CN',
    exactBases: ['https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1'],
    ...TOKEN_PLAN, allowBuiltinBare: true, maxOutputCap: 384_000,
    supportedModelIds: [FLASH_1214, 'deepseek-v4.1-flash:1214'],
  }),
  def({
    id: 'command-code', variant: 'default', tier: 'legacy', name: 'Command Code', shortName: 'CmdCode',
    exactBases: ['https://api.commandcode.ai/provider/v1'],
    supportedModelIds: ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4.1-flash-1214', FLASH_1214],
    modelSpecs: COMMAND_CODE_MODEL_SPECS, quota: 'command-code', strictMeter: true, planErrorHints: true,
    billingBoundary: 'mixed', keyPage: 'commandcode.ai/docs/provider', peakRules: PEAK_STD, sessionHeader: 'CommandCode-Session-Id',
    intro: {
      zhName: 'Command Code', enName: 'Command Code',
      keywords: ['commandcode', 'cmdcode'],
      planNote: {
        zh: 'Go（$1）不支持 Provider API，需 GOAT（$10）及以上套餐；请先在控制台关掉 Auto reload（自动充值），并保持无预充余额。',
        en: 'Go ($1) does not support the Provider API; GOAT ($10) or higher is required. Turn off Auto reload in the console and keep purchased balance at $0.',
      },
      tos: {
        zh: 'Command Code 条款：每人只能有一个账号，多开可能永久封禁。',
        en: 'Command Code’s terms allow one account per person. More than one can lead to a permanent ban.',
      },
    },
  }),
  def({
    id: 'synthetic', variant: 'default', tier: 'legacy', name: 'Synthetic', shortName: 'Synthetic',
    exactBases: ['https://api.synthetic.new/v1', 'https://api.synthetic.new/openai/v1'],
    supportedModelIds: ['hf:deepseek-ai/DeepSeek-V4.1-Flash-1214', 'syn:large:text', 'infinite:small:vision'],
    flash1214Ids: ['hf:deepseek-ai/DeepSeek-V4.1-Flash-1214', 'syn:large:text'],
    modelAliases: SYNTHETIC_MODEL_ALIASES,
    modelSpecs: SYNTHETIC_MODEL_SPECS,
    quota: 'synthetic', billingBoundary: 'mixed', keyPage: 'dev.synthetic.new/docs/api/getting-started', maxOutputCap: 65_536,
    intro: {
      zhName: 'Synthetic', enName: 'Synthetic',
      keywords: ['synthetic.new'],
      planNote: {
        zh: '模型名要带 hf: 或 syn: 前缀。这家也卖按量付费，先核对账单设置。',
        en: 'Model IDs need an hf: or syn: prefix. Synthetic also sells usage-based tokens, so check your billing settings first.',
      },
    },
  }),
  def({
    id: 'deepseek-official', aliases: ['deepseek-api', 'deepseek'], variant: 'default', tier: 'C',
    name: 'DeepSeek 官方余额', shortName: '官方',
    exactBases: ['https://api.deepseek.com', 'https://api.deepseek.com/v1'],
    defaultProvider: 'deepseek', providerIds: ['deepseek', 'deepseek-official'],
    enrollment: 'official-only', allowBuiltinBare: true,
    supportedModelIds: ['deepseek-flash', FLASH_1214], quota: 'deepseek',
    billingBoundary: 'official-only', defaultLimit: 4, quotaDisplay: 'money',
  }),
  // New 0.6.15+ Tier A (opt-in, metered HTTP)
  def({
    id: 'nanogpt-subscription', aliases: ['nanogpt', 'nanogpt-sub'], variant: 'subscription-only', tier: 'A',
    name: 'NanoGPT Subscription', shortName: 'NanoGPT',
    exactBases: ['https://api.nano-gpt.com/api/v1'],
    supportedModelIds: NANOGPT_FLASH_MODELS, modelSpecs: NANOGPT_MODEL_SPECS, quota: 'nanogpt',
    billingBoundary: 'requires-proof', keyPage: 'nano-gpt.com/api',
    intro: {
      zhName: 'NanoGPT 订阅', enName: 'NanoGPT Subscription',
      keywords: ['nano-gpt', 'nano gpt'],
      planNote: {
        zh: '不要在密钥上设 min_quantization，设了会改成按量付费。',
        en: 'Do not set min_quantization on the key. It forces pay-as-you-go billing.',
      },
      tos: {
        zh: 'NanoGPT 订阅仅限个人非商用。一人一号，禁止用多个账号绕过订阅限制。',
        en: 'NanoGPT subscriptions are for personal, non-commercial use only. One account per person. Do not use multiple accounts to bypass limits.',
      },
    },
  }),
  def({
    id: 'mimo-cn-personal', aliases: ['xiaomi-token-plan-cn', 'mimo'], variant: 'cn-personal', tier: 'A',
    name: 'Xiaomi MiMo Token Plan CN', shortName: 'MiMo CN',
    exactBases: ['https://token-plan-cn.xiaomimimo.com/v1'],
    defaultProvider: 'xiaomi-token-plan-cn', providerIds: ['xiaomi-token-plan-cn', 'mimo-cn-personal'],
    credentialKind: 'bearer-tp', supportedModelIds: MIMO_MODELS, flash1214Ids: EMPTY,
    modelSpecs: MIMO_MODEL_SPECS, quota: 'mimo', billingBoundary: 'hard-stop',
    keyPage: MIMO_KEY_GUIDE,
    intro: {
      zhName: '小米 MiMo Token Plan（中国区个人版）', enName: 'Xiaomi MiMo Token Plan CN',
      keywords: ['小米', 'xiaomi', '小米mimo', 'token plan'],
      planNote: {
        zh: '要用 tp- 开头的个人版密钥。套餐只有 MiMo V2.6 模型，没有 Flash 1214。',
        en: 'Needs a personal tp- key. The plan has MiMo V2.6 models only, not Flash 1214.',
      },
      tos: MIMO_TOS,
    },
  }),
  def({
    id: 'mimo-sgp', aliases: ['xiaomi-token-plan-sgp'], variant: 'sgp-personal', tier: 'A',
    name: 'Xiaomi MiMo Token Plan SGP', shortName: 'MiMo SGP',
    exactBases: ['https://token-plan-sgp.xiaomimimo.com/v1'],
    defaultProvider: 'xiaomi-token-plan-sgp', providerIds: ['xiaomi-token-plan-sgp', 'mimo-sgp'],
    credentialKind: 'bearer-tp', supportedModelIds: MIMO_MODELS, flash1214Ids: EMPTY,
    modelSpecs: MIMO_MODEL_SPECS, quota: 'mimo', billingBoundary: 'hard-stop',
    requireFreshWindows: true, keyPage: MIMO_KEY_GUIDE,
    intro: {
      zhName: '小米 MiMo Token Plan（新加坡个人版）', enName: 'Xiaomi MiMo Token Plan SGP',
      keywords: ['小米', 'xiaomi', 'mimo', 'sgp', 'singapore', '新加坡', '海外', 'global', 'token plan'],
      planNote: MIMO_SGP_NOTE, tos: MIMO_TOS,
    },
  }),
  def({
    id: 'mimo-ams', aliases: ['xiaomi-token-plan-ams'], variant: 'ams-personal', tier: 'A',
    name: 'Xiaomi MiMo Token Plan AMS', shortName: 'MiMo AMS',
    exactBases: ['https://token-plan-ams.xiaomimimo.com/v1'],
    defaultProvider: 'xiaomi-token-plan-ams', providerIds: ['xiaomi-token-plan-ams', 'mimo-ams'],
    credentialKind: 'bearer-tp', supportedModelIds: MIMO_MODELS, flash1214Ids: EMPTY,
    modelSpecs: MIMO_MODEL_SPECS, quota: 'mimo', billingBoundary: 'hard-stop',
    requireFreshWindows: true, keyPage: MIMO_KEY_GUIDE,
    intro: {
      zhName: '小米 MiMo Token Plan（阿姆斯特丹个人版）', enName: 'Xiaomi MiMo Token Plan AMS',
      keywords: ['小米', 'xiaomi', 'mimo', 'ams', 'amsterdam', '阿姆斯特丹', '欧洲', '海外', 'global', 'token plan'],
      planNote: MIMO_AMS_NOTE, tos: MIMO_TOS,
    },
  }),
  // StepFun Step Plan (CN metered hard-stop; Global unmetered catalog-only).
  ...STEPFUN_PROFILES,
  // Chutes AI Subscription (dual-endpoint balance <= 0 & no-invoice proof).
  ...CHUTES_PROFILES,
  // Venice.ai Subscription / DIEM (single-endpoint USD === 0 & bundled+DIEM >= $1 proof).
  ...VENICE_PROFILES,
  // MiniMax M Plan (opt-in after user confirms paid credit packs are off; sk-cp- & live meter required).
  ...MINIMAX_PROFILES_0618,
  // Kimi Code. The meter works, but it cannot show whether Extra Usage is off.
  ...KIMI_PROFILES_0619,
  // Tencent TokenHub Personal & Baidu Qianfan Personal (unmetered opt-in after per-account consent).
  ...TENCENT_QIANFAN_PROFILES,
  // ZenMux Builder Plan (strict sk-ss-v1- key, unmetered opt-in after Extra Usage confirmation).
  ...ZENMUX_PROFILES,
  // Tier B catalog-only (5-tier disabled: postpaid overage or team plans)
  def({
    id: 'volcengine-ark-coding', aliases: ['ark-coding', 'doubao-coding'], variant: 'cn-beijing', tier: 'B',
    name: 'Volcengine Ark Coding Plan', shortName: 'Ark', credentialKind: 'bearer-ark',
    exactBases: ['https://ark.cn-beijing.volces.com/api/coding/v3'],
    // Notes say it pauses at the limit, but no official page is saved and postpaid overage is not ruled out.
    supportedModelIds: [FLASH_1214], billingBoundary: 'requires-proof',
    overageWarning: 'ark-coding-overage-unconfirmed', keyPage: 'console.volcengine.com/ark',
    intro: {
      zhName: '火山方舟 Coding Plan（只作参考）', enName: 'Volcengine Ark Coding Plan (reference only)',
      keywords: ['火山方舟', '火山', '方舟', '豆包', 'huoshan', 'fangzhou', 'huoshanfangzhou', 'doubao', 'volces'],
      planNote: {
        zh: '只作参考。现有资料称套餐用完会暂停，不扣余额。官方原文和超额后付费规则尚未核实，余量也查不到。Smart Flash 不会用它发消息。',
        en: 'Reference only. This plan is reported to pause at its limit without charging your balance. The official terms and overage options are unverified. Smart Flash cannot read its quota and will not use it for chat.',
      },
      tos: {
        zh: '火山方舟条款：禁止用拆分多账号、共享凭证、请求聚合、流量转发来扩大用量。',
        en: 'Volcengine Ark’s terms prohibit splitting accounts, sharing credentials, aggregating requests or forwarding traffic to extend usage.',
      },
    },
  }),
  def({
    id: 'volcengine-ark-agent', aliases: ['ark-agent', 'ark-afp'], variant: 'cn-beijing-agent', tier: 'B',
    name: 'Volcengine Ark Agent Plan', shortName: 'Ark Agent', credentialKind: 'bearer-ark',
    exactBases: ['https://ark.cn-beijing.volces.com/api/plan/v3'],
    // With overage on in the console, the same endpoint and key switch to postpaid billing after quota exhaustion.
    supportedModelIds: [FLASH_1214], billingBoundary: 'requires-proof',
    overageWarning: 'verify-overage-postpaid', keyPage: 'console.volcengine.com/ark',
    intro: {
      zhName: '火山方舟 Agent Plan（只作参考）', enName: 'Volcengine Ark Agent Plan (reference only)',
      keywords: ['火山方舟', '火山', '方舟', 'agent', 'afp', 'agent plan', 'volces'],
      planNote: {
        zh: '只作参考。用完默认停。如果在火山控制台打开“超额后付费”，同一把密钥会继续产生费用。这里看不到开关状态，查余量还需要 IAM 密钥。Smart Flash 不会用它发消息。',
        en: 'Reference only. It stops at its limit by default. If you enable postpaid overage in the Volcengine console, the same key can incur extra charges. Smart Flash cannot see that setting. Reading quota requires IAM credentials. Chats never use this plan.',
      },
      tos: {
        zh: '火山方舟条款：禁止用拆分多账号、共享凭证、请求聚合、流量转发来扩大用量。',
        en: 'Volcengine Ark’s terms prohibit splitting accounts, sharing credentials, aggregating requests or forwarding traffic to extend usage.',
      },
    },
  }),
  def({
    id: 'qwen-bailian-token-global', variant: 'ap-southeast-1', tier: 'B',
    name: 'Bailian Token Plan Global', shortName: 'Bailian TP',
    exactBases: ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'],
    ...TOKEN_PLAN, supportedModelIds: [FLASH_1214],
  }),
  def({
    id: 'qwen-bailian-token-cn', variant: 'cn-beijing', tier: 'B',
    name: 'Bailian Token Plan CN', shortName: 'Bailian TP CN',
    exactBases: ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
    ...TOKEN_PLAN, supportedModelIds: [FLASH_1214],
  }),
])

const BY_ID = Object.create(null)
const BY_BASE = Object.create(null)
const BY_DEFAULT_PROVIDER = Object.create(null)
const RESERVED_PROVIDER_OWNER = Object.create(null)
for (const p of CATALOG_PROFILES_0615) {
  BY_ID[p.id] = p
  Object.freeze(p.intro)
  for (const alias of p.aliases) BY_ID[alias] = p
  for (const base of p.exactBases) (BY_BASE[base] ??= []).push(p)
  BY_DEFAULT_PROVIDER[p.defaultProvider.toLowerCase()] = p
  for (const key of [p.id, ...p.aliases, ...p.providerIds]) RESERVED_PROVIDER_OWNER[key.toLowerCase()] = p.id
}
for (const owners of Object.values(BY_BASE)) Object.freeze(owners)
Object.freeze(BY_ID); Object.freeze(BY_BASE); Object.freeze(BY_DEFAULT_PROVIDER); Object.freeze(RESERVED_PROVIDER_OWNER)

// Known non-subscription DSH provider IDs that must never collapse into a catalog profile.
const EXCLUDED_PROVIDER_IDS = new Set([
  'opencode', 'xiaomi', 'openrouter', 'moonshotai', 'moonshotai-cn',
  'zai', 'zai-coding-cn', 'minimax', 'minimax-cn', 'kimi-coding',
])

export function getCatalogProfile(idOrAlias) {
  return typeof idOrAlias === 'string' && Object.hasOwn(BY_ID, idOrAlias) ? BY_ID[idOrAlias] : undefined
}

/** Strict HTTPS exact-base normalizer. Rejects http, ports, userinfo, query, fragment, traversal and `//`. */
export function normalizeExactBase(raw) {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f%]|(?:^|\/)\.(?:\/|$)/.test(raw)) return undefined
  if (!/^https:\/\/[^/\s\\?#]+(?:\/[^?\s\\#]*)?$/i.test(raw)) return undefined
  if (/^https:\/\/[^/]*[@:]/i.test(raw) || /(?:\.\.|%2e|%2f|\/\/)/i.test(raw.slice(8))) return undefined
  let url
  try { url = new URL(raw) } catch { return undefined }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hostname.endsWith('.')) return undefined
  const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname
  return url.origin + path
}

/** The default owner of an address. A reserved provider ID can still select another one in resolveProfileBinding. */
export function getCatalogProfileByBase(baseURL) {
  const norm = normalizeExactBase(baseURL)
  return norm && Object.hasOwn(BY_BASE, norm) ? BY_BASE[norm][0] : undefined
}

function extractModels(input) {
  if (typeof input.model === 'string' && input.model.length > 0) return [input.model]
  if (!Array.isArray(input.models)) return []
  return input.models.map(m => (typeof m === 'string' ? m : typeof m?.id === 'string' ? m.id : '')).filter(Boolean)
}

const CLASSIFICATION = Object.freeze({
  'official-only': 'official-balance', 'hard-stop': 'subscription', 'requires-proof': 'unverified', mixed: 'mixed',
})
const reject = (classification, reason, profile) =>
  Object.freeze({ ok: false, classification, reason, ...(profile ? { profile } : {}) })

/** Pure exact-URL + protocol + exact-model matcher. Same-host PAYG paths and `ep-*` aliases are rejected. */
export function resolveProfileBinding(input = {}) {
  const rawPid = typeof input.providerId === 'string' ? input.providerId.trim().toLowerCase() : ''
  if (rawPid && (EXCLUDED_PROVIDER_IDS.has(rawPid) || rawPid === 'deepseek-account')) return reject('payg-or-unknown', 'PROVIDER_MISMATCH')
  const hasBase = input.baseURL !== undefined
  let profile, baseURL, bare = false
  if (hasBase) {
    baseURL = normalizeExactBase(input.baseURL)
    if (!baseURL) return reject('rejected', 'INVALID_BASE_URL')
    const owners = Object.hasOwn(BY_BASE, baseURL) ? BY_BASE[baseURL] : undefined
    if (!owners) return reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
    // Personal and team plans share an address, so a reserved ID decides. A custom ID gets the first owner.
    const reserved = rawPid && Object.hasOwn(RESERVED_PROVIDER_OWNER, rawPid) ? RESERVED_PROVIDER_OWNER[rawPid] : undefined
    profile = reserved ? owners.find(p => p.id === reserved) : owners[0]
    if (!profile) return reject('rejected', 'PROVIDER_MISMATCH', owners[0])
    if (profile.billingBoundary === 'official-only' && rawPid && RESERVED_PROVIDER_OWNER[rawPid] !== profile.id) {
      return reject('rejected', 'PROVIDER_MISMATCH', profile)
    }
  } else {
    profile = rawPid && Object.hasOwn(BY_DEFAULT_PROVIDER, rawPid) ? BY_DEFAULT_PROVIDER[rawPid] : undefined
    if (!profile) {
      const known = rawPid && Object.hasOwn(RESERVED_PROVIDER_OWNER, rawPid) ? BY_ID[RESERVED_PROVIDER_OWNER[rawPid]] : undefined
      return known ? reject('rejected', 'BARE_NOT_ALLOWED', known) : reject('payg-or-unknown', 'UNKNOWN_ENDPOINT')
    }
    if (!profile.allowBuiltinBare) return reject('rejected', 'BARE_NOT_ALLOWED', profile)
    baseURL = profile.exactBases[0]
    bare = true
  }
  if (input.api !== profile.api && !(bare && input.api === undefined)) {
    return reject('rejected', 'UNSUPPORTED_API', profile)
  }
  // Discovery can omit the credential. A supplied token is checked and never copied into the result.
  if (Object.hasOwn(input, 'token') && !isValidCredentialForKind(profile.credentialKind, input.token))
    return reject('rejected', 'AUTH_INVALID', profile)
  const candidates = extractModels(input)
  const defaultModel = bare && !input.models?.length && input.model === undefined
  const rawEffective = candidates.length ? candidates : (defaultModel ? [profile.supportedModelIds[0]] : [])
  const effective = profile.modelAliases
    ? rawEffective.map(m => Object.hasOwn(profile.modelAliases, m) ? profile.modelAliases[m] : m)
    : rawEffective
  if (!effective.length) return reject('rejected', 'MODEL_MISSING', profile)
  if (input.requireFlash1214 && !profile.flash1214Ids.length) return reject('rejected', 'FLASH_1214_NOT_SUPPORTED', profile)
  const flashHit = effective.find(m => profile.flash1214Ids.includes(m))
  const model = input.requireFlash1214 ? flashHit : (flashHit ?? effective.find(m => profile.supportedModelIds.includes(m)))
  if (!model) return reject('rejected', 'MODEL_NOT_ALLOWED', profile)
  return Object.freeze({
    ok: true, profile, baseURL, model, bare,
    isFlash1214: profile.flash1214Ids.includes(model),
    classification: CLASSIFICATION[profile.billingBoundary],
  })
}
