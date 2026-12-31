/** Fixed diagnostics shared by discovery, the account row and the chat. No configured URL crosses the boundary. */
export const ADDRESS_ISSUES = {
  SUBSCRIPTION_TRAILING_SLASH: [
    '订阅地址末尾有多余的斜杠',
    '请到 DSH「设置 → 模型」把供应商地址末尾的斜杠减到一个，再刷新用量',
  ],
  SUBSCRIPTION_URL_FORMAT: [
    '订阅地址格式不符合套餐要求',
    '请到 DSH「设置 → 模型」核对供应商地址，https 和域名用小写，省略默认端口',
  ],
  SUBSCRIPTION_MODEL_URL: [
    '模型的单独地址与套餐地址不一致',
    '请先备份 DSH 配置，再移除该模型多余的 baseURL，保留供应商地址并刷新用量',
  ],
} as const

export type AddressIssue = keyof typeof ADDRESS_ISSUES
export const ADDRESS_CODES = Object.keys(ADDRESS_ISSUES) as AddressIssue[]
export const isAddressIssue = (code: unknown): code is AddressIssue =>
  typeof code === 'string' && Object.hasOwn(ADDRESS_ISSUES, code)

export function addressHelp(issue: AddressIssue) {
  const [summary, next] = ADDRESS_ISSUES[issue]
  return summary + '。' + next + '。'
}

/** Preserve the transport error for callers that classify it. Only the presentation layer needs the detail. */
export function addressIssueOf(error: unknown): AddressIssue | undefined {
  return error instanceof Error && error.message === 'UNAPPROVED_PROVIDER_TARGET' && isAddressIssue(error.cause)
    ? error.cause : undefined
}
