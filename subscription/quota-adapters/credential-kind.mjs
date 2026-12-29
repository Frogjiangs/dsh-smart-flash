// Shared by the packaged CLI, the client and the host.
export function isManagementKey(value) {
  return typeof value === 'string' && /^sk-(?:mg-v1|nano-mgmt)-/.test(value)
}

export function validateQuotaCredential(kind, value) {
  if (kind !== 'bearer-sk-mg-v1' && kind !== 'bearer-sk-nano-mgmt') return false
  const prefix = kind.slice('bearer-'.length) + '-'
  return typeof value === 'string' && value.startsWith(prefix) && value.length > prefix.length && /^[!-~]+$/.test(value)
}
