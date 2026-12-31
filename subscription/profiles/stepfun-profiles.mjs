export const STEPFUN_MODELS = Object.freeze([
  'deepseek-v4.1-flash',
  'step-5',
  'step-3.7-flash',
  'step-3.5-flash',
  'step-3.5-flash-2603',
])
export const STEPFUN_FLASH_1214_IDS = Object.freeze(['deepseek-v4.1-flash'])
export const STEPFUN_REJECTED_PAYG_BASES = Object.freeze([
  'https://api.stepfun.com/v1',
  'https://api.stepfun.ai/v1',
  'https://api.stepfun.com/step_plan',
  'https://api.stepfun.ai/step_plan',
])

const PEAK_STD = Object.freeze([Object.freeze([1, 4]), Object.freeze([6, 10])])
const VISION = Object.freeze(['text', 'image'])
const TEXT_ONLY = Object.freeze(['text'])
const STEPFUN_MODEL_SPECS = Object.freeze({
  'deepseek-v4.1-flash': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 384_000 }),
  'step-5': Object.freeze({ input: VISION, contextWindow: 1_000_000, maxTokens: 65_536 }),
  'step-3.7-flash': Object.freeze({ input: VISION, contextWindow: 262_144 }),
  'step-3.5-flash': Object.freeze({ input: TEXT_ONLY, contextWindow: 262_144 }),
  'step-3.5-flash-2603': Object.freeze({ input: TEXT_ONLY, contextWindow: 262_144 }),
})
const SHARED = {
  api: 'openai-completions',
  credentialKind: 'bearer',
  enrollment: 'opt-in',
  allowBuiltinBare: false,
  supportedModelIds: STEPFUN_MODELS,
  flash1214Ids: STEPFUN_FLASH_1214_IDS,
  modelSpecs: STEPFUN_MODEL_SPECS,
  scope: 'account',
  peakRules: PEAK_STD,
  defaultLimit: 2,
  sharedAccountCache: false,
  maxOutputCap: 384_000,
}

const TERMS = {
  zh: '阶跃协议：套餐只限本账户自用，不得提供给第三方，也不得用脚本、代理、令牌轮换或批量注册绕过限额。',
  en: 'StepFun’s agreement: for the subscribing account only. No access for third parties, and no scripts, proxies, token rotation or bulk registration to get around limits.',
}

export const STEPFUN_STEP_PLAN_CN = Object.freeze({
  ...SHARED,
  id: 'stepfun-step-plan-cn',
  aliases: Object.freeze(['stepfun-cn', 'stepfun', 'step-plan-cn']),
  variant: 'cn',
  tier: 'A',
  name: 'StepFun Step Plan CN',
  shortName: 'StepFun CN',
  exactBases: Object.freeze(['https://api.stepfun.com/step_plan/v1']),
  defaultProvider: 'stepfun-step-plan-cn',
  providerIds: Object.freeze(['stepfun-step-plan-cn']),
  meterMode: 'http',
  quota: 'stepfun',
  // Personal and organisation credentials share this URL. Only a current personal subscription reading qualifies.
  requireFreshWindows: true,
  billingBoundary: 'hard-stop',
  quotaDisplay: 'windows',
  dailyModelCapRest: true,
  keyPage: 'platform.stepfun.com/interface-key',
  intro: {
    zhName: '阶跃星辰 Step Plan（中国区）', enName: 'StepFun Step Plan CN',
    keywords: ['阶跃星辰', '阶跃', 'jieyuexingchen', 'jieyue', 'jyx', 'step-plan', 'step plan', '中国区'],
    planNote: {
      zh: '只认套餐地址 /step_plan/v1。DeepSeek Flash 每月最多用总额度的 10%，用满后只停这个模型，第二天再试。',
      en: 'Only the plan address /step_plan/v1 is used. DeepSeek Flash is capped at 10% of monthly credits. At the cap, only that model rests and is tried again the next day.',
    },
    tos: TERMS,
  },
})

// The global endpoint verifies account type only. It cannot measure remaining plan credits.
export const STEPFUN_STEP_PLAN_GLOBAL = Object.freeze({
  ...SHARED,
  id: 'stepfun-step-plan-global',
  aliases: Object.freeze(['stepfun-global', 'step-plan-global']),
  variant: 'global',
  tier: 'A',
  name: 'StepFun Step Plan Global',
  shortName: 'StepFun',
  exactBases: Object.freeze(['https://api.stepfun.ai/step_plan/v1']),
  defaultProvider: 'stepfun-step-plan-global',
  providerIds: Object.freeze(['stepfun-step-plan-global']),
  meterMode: 'http',
  quota: 'stepfun-account',
  requirePrepaid: true,
  dailyModelCapRest: true,
  billingBoundary: 'mixed',
  overageConsent: 'stepfun-global-unmetered',
  overageWarning: 'stepfun-global-unmetered',
  quotaDisplay: 'none',
  keyPage: 'platform.stepfun.ai/step-plan',
  intro: {
    zhName: '阶跃星辰 Step Plan（国际区）', enName: 'StepFun Step Plan Global',
    keywords: ['阶跃星辰', '阶跃', '国际区', 'jieyuexingchen', 'jieyue', 'jyx', 'step plan', 'stepfun.ai'],
    planNote: {
      zh: '仅限预付费 Step Plan。查不到余量，先到期的加油包可能先扣。请逐号确认。Flash 月上限为套餐的 10%。',
      en: 'Prepaid Step Plan only. Quota is unavailable and earlier-expiring packs may be used first. Confirm each account. Flash has a 10% monthly cap.',
    },
    tos: TERMS,
  },
})

export const STEPFUN_PROFILES = Object.freeze([STEPFUN_STEP_PLAN_CN, STEPFUN_STEP_PLAN_GLOBAL])
