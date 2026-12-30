/** What an answered but failed usage check says about the account, for the words in the chat (panel-view.ts) and on the account
 * page (client-quota.ts). Nothing is sent, stopped or read because of it. A code that says nothing sure is not listed. */
const HOLD = Object.freeze({
  BILLING_DENIED: 'billing', SUBSCRIPTION_UNPROVEN: 'billing',
  CHUTES_NO_SUBSCRIPTION: 'terms', CHUTES_TIER_TOO_LOW: 'terms', CHUTES_BALANCE_POSITIVE: 'terms', CHUTES_INVOICE_ENABLED: 'terms',
  VENICE_USD_BALANCE_POSITIVE: 'terms',
  AUTH_INVALID: 'usage-key', // readers.mjs says INVALID_CREDENTIAL when the key also sends the chats.
  FORBIDDEN: 'refused', SERVICE_HTTP_403: 'refused', CHUTES_ME_FORBIDDEN: 'refused',
})
export function readHold(reason, quota) {
  // Command Code fails with this code when its reply cannot be read: that is the page, not the account.
  if (reason === 'SUBSCRIPTION_UNPROVEN' && quota === 'command-code') return undefined
  return typeof reason === 'string' && Object.hasOwn(HOLD, reason) ? HOLD[reason] : undefined
}
