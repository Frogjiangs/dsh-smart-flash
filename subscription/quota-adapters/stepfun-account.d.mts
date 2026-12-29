import type { MeterFailure } from './window.mjs'

export declare const STEPFUN_ACCOUNT_TARGET: Readonly<{
  variant: 'global'
  baseURL: 'https://api.stepfun.ai/step_plan/v1'
  endpoint: 'https://api.stepfun.ai/v1/accounts'
}>

export type StepFunAccount = Readonly<{ ok: true; state: 'prepaid' }>
  | Readonly<{ ok: false; state: 'schema'; reason: 'INVALID_RESPONSE' }>
  | Readonly<{ ok: false; state: 'forbidden'; reason: 'BILLING_DENIED' }>

export type StepFunAccountContext = Readonly<{
  variant: string
  baseURL?: string
  url?: string
  signal?: AbortSignal
  get: (operation: 'accounts', signal?: AbortSignal) => Promise<unknown>
}>

export type StepFunCheck = StepFunAccount | (Readonly<{ ok: false }> & MeterFailure)
export declare const stepfunAccountAdapter: import('./types.mjs').QuotaAdapter<'stepfun-account'>
export declare function parseStepFunAccount(payload: unknown): StepFunAccount
export declare function checkStepFunPrepaid(ctx: StepFunAccountContext): Promise<StepFunCheck>
