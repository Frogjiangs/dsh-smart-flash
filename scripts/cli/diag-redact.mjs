const MASK = '[redacted]'
const UNC_MASK = '<UNC_PATH>'
const HEADER = /(\b(?:authorization|x-api-key|x-goog-api-key)\s*[:=]\s*)[^\r\n]+/gi
const QUOTED_HEADER = /(\b(?:authorization|x-api-key|x-goog-api-key)["']\s*[:=]\s*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\r\n]+)/gi
const BEARER = /\bbearer\s+(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"',;]+)/gi
const KEY = /(?:sk-|tp-|ak-|gsk_|xai-|AIza|ghp_|github_pat_)[\w.+/=-]*|[\w-]{43,}/gi
const EMAIL = /(?<![\p{L}\p{N}_.+%-])[\p{L}\p{N}_.+%-]+@[\p{L}\p{N}_.-]+/giu
// Accept native paths, slash-normalized paths, Windows UNC shares and doubled backslashes in JSON.
const UNC = /(?<![\\~A-Za-z0-9._-])(?<!\b[A-Za-z]:)(?:\\{4}|\\{2})[A-Za-z0-9._-]+\\[^\s"'`<>|]+/g
const PROFILE = /(?:[a-z]:)?[\\/]+(?:users|home)[\\/]+[^\\/:"\r\n]+/gi
const IPV4 = /(?:\d{1,3}\.){3}\d{1,3}/g
const IPV6 = /(?=[a-f\d]|::)(?:[a-f\d]{0,4}:){2,8}(?:(?:\d{1,3}\.){3}\d{1,3}|[a-f\d]{0,4})(?:%[\w.-]+)?/gi

function hideIPv6(address) {
  // Keep ::1 and its expanded forms. Colons also occur in timestamps.
  if (/^(?:0{0,4}:){2,7}0{0,3}1$/.test(address)) return address
  return address.includes('::') || address.split(':').length >= 7 ? MASK : address
}

function scrub(text, { home, username } = {}) {
  let value = text.replace(HEADER, '$1' + MASK).replace(QUOTED_HEADER, (_, prefix, raw) => {
    const quote = /^["']/.test(raw) ? raw[0] : ''
    return prefix + quote + MASK + quote
  }).replace(BEARER, MASK)
  if (typeof home === 'string' && home.replace(/[\\/]/g, '')) {
    const parts = home.replace(/[\\/]+$/, '').split(/[\\/]+/)
    const root = parts.map(RegExp.escape).join('[\\\\/]+')
    value = value.replace(new RegExp(root + '(?=$|[\\\\/\\s"\\x27,;])', 'giu'), '~')
  }
  value = value.replace(UNC, UNC_MASK).replace(PROFILE, '~').replace(EMAIL, MASK).replace(IPV6, hideIPv6)
    .replace(IPV4, ip => ip.startsWith('127.') ? ip : MASK).replace(KEY, MASK)
  if (typeof username === 'string' && username) {
    const user = new RegExp(`(?<![\\p{L}\\p{N}])${RegExp.escape(username)}(?![\\p{L}\\p{N}])`, 'giu')
    value = value.replace(user, MASK)
  }
  return value
}

export function assertDiagClean(text) {
  if (typeof text !== 'string' || scrub(text) !== text) throw new Error('DIAG_REDACTION_FAILED')
}

export function redactDiagText(text, options) {
  if (typeof text !== 'string') throw new Error('DIAG_REDACTION_FAILED')
  const result = scrub(text, options)
  assertDiagClean(result)
  return result
}
