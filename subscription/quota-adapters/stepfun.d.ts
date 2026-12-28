import type { QuotaAdapter, Reading } from './types.mjs'

export declare const STEPFUN_USAGE_PATH: '/step_plan/v1/usage'
export declare const STEPFUN_TARGETS: Readonly<{
  cn: Readonly<{ variant: 'cn'; baseURL: 'https://api.stepfun.com/step_plan/v1'; endpoint: 'https://api.stepfun.com/step_plan/v1/usage' }>
}>
export declare function resolveStepFunUsageEndpoint(binding: unknown): string | undefined
export declare function parseStepFunUsage(data: unknown, observedAt?: number, diff?: (...args: unknown[]) => void): Reading
export declare const stepfunAdapter: QuotaAdapter<'stepfun'>
export default stepfunAdapter
