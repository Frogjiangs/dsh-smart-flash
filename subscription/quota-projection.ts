import type { LiveBinding } from './contracts.ts'
import type { QuotaReading, Target } from './native.mjs'

export function projectQuotaBinding(target: Target, st: QuotaReading & { account: string }, checkedAt: number): LiveBinding {
  return {
    route: target.route, provider: target.ref, model: target.model, baseURL: target.baseURL, account: st.account,
    checkedAt, eligible: st.eligible,
    ...(st.reason ? { reason: st.reason === 'OFFICIAL_BALANCE_INSUFFICIENT' ? '官方余额不足' : st.reason } : {}),
    ...(st.quotaUnknown ? { quotaUnknown: true } : {}), ...(st.transientError ? { transientError: true } : {}),
    ...(st.prepaid ? { prepaid: true } : {}),
    ...(st.billingUnverified ? { billingUnverified: true } : {}),
    ...(st.windows ? { windows: st.windows } : {}), ...(st.proof ? { proof: st.proof } : {}),
    ...(st.includedUsd === undefined ? {} : { includedUsd: st.includedUsd }),
    ...(st.allowanceUsd === undefined ? {} : { allowanceUsd: st.allowanceUsd }),
    ...(st.resetsAt ? { resetsAt: st.resetsAt } : {}),
    ...(st.balanceCny === undefined ? {} : { balanceCny: st.balanceCny }),
    ...(st.balanceUsd === undefined ? {} : { balanceUsd: st.balanceUsd }),
  }
}
