/** What a key looks like: the one place that knows. Every guard asks here and differs only in how strict it is:
 * `hideSecrets` cuts the key out of a sentence (errors); `keyStub` and `typedKey` refuse a sentence for the panel and a
 * name the user types; `holdsKey` and `holdsSecret` refuse an id, a code or a field name (run log, differences.json and
 * its card); `tokenLike` is for DSH's own login token. A route id has channels.ts's rule (`isLiveRouteId`). Pure, no
 * Node: the panel bundle uses it too. */

/** A shape starts where no letter or digit stands before it, so `_`, `-` and `.` cut a key like any mark (`KEY_sk-…`), and
 * so does an encoded one (`Bearer%20sk-…`). */
const EDGE = '(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2}))'
/** Vendor prefixes, any case: OpenAI style, GitHub, GitLab, Slack, Groq, Hugging Face, xAI, Stripe webhooks, npm. */
const PREFIX = '(?:sk|pk|rk|ak|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)'

/** The shapes as one regex source. `tail`: how many key characters after a prefix make a key (an error: 10; a field
 * name or a line id, where a key is short: 6). A dot counts inside a key (`sk-v1.…`). */
function secretShape(tail: number): string {
  return [
    `${EDGE}Bearer\\s+[A-Za-z0-9._~+/=-]{8,}`,
    `${EDGE}oc_sk_[A-Za-z0-9._-]{${tail},}`,
    `${EDGE}${PREFIX}[-_][A-Za-z0-9._-]{${tail},}`,
    `${EDGE}(?:syn|cmd|oc)_(?=[A-Za-z._-]*\\d)[A-Za-z0-9._-]{${tail},}`,
    `${EDGE}(?:AKIA|ASIA)[A-Z0-9]{12,}`,
    `${EDGE}AIza[A-Za-z0-9_-]{${tail},}`,
    `${EDGE}eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}(?:\\.[A-Za-z0-9_-]+)?`,
    // Ollama Cloud has no prefix: 32 hex digits, a dot, the rest.
    `${EDGE}[0-9a-f]{32}\\.[A-Za-z0-9_-]{${tail},}`,
  ].join('|')
}
/** A secret by where it stands, whatever it looks like: `user:pass@` in an address, and a value behind a word that names it
 * (`x-api-key: …`, `"password":"…"`, `?key=…`, `Basic …`). Such a value has 12 characters or more, letters and digits
 * among them, so "password: field required" stays as it is. */
const NAMES = '(?:(?:api|access|secret|private)[ _-]?key|token|secret|pass(?:word|wd|phrase)|authorization|cookie|[?&]key)(?:\\s+provided)?'
const AUTH_HDR = String.raw`(?<=\bauthorization[\\"']*\s*[:=]\s*[\\"']*(?:bearer|token|apikey|basic)\s+)[^\s,;'"` + '`' + String.raw`\}\\]+`
const KEY_HDR = String.raw`(?<=\b(?:x-api-key|api-key|x-auth-token|x-goog-api-key|anthropic-api-key)[\\"']*\s*[:=]\s*[\\"']*)[^\s,;'"` + '`' + String.raw`\}\\]+`
const PLACED = String.raw`(?<=:\/\/)[\w.~!$&()*+,;=:%\\-]+(?=@)|(?=[\w.~+/%=-])(?<=${NAMES}[\\"']*\s*[:=]\s*[\\"']*|basic\s+)(?=[A-Za-z._~+/%=-]*\d)(?=[\d._~+/%=-]*[A-Za-z])[A-Za-z0-9._~+/%=-]{12,}`
export const SECRET_SHAPES = new RegExp(`${secretShape(10)}|${EDGE}tp-(?=[A-Za-z0-9]*\\d)[A-Za-z0-9]{16,}|${AUTH_HDR}|${KEY_HDR}|${PLACED}`, 'gi')
/** Every secret shape in `text` as ***: for text that may hold an upstream error and goes to the panel. */
export const hideSecrets = (text: string): string => text.replace(SECRET_SHAPES, '***')

/** The first characters give it away, however little follows. */
const STUB = `${EDGE}(?:(?:sk|pk|rk)-[A-Za-z0-9]|oc_sk_[A-Za-z0-9]|(?:syn|cmd)_(?=[A-Za-z]*\\d)[A-Za-z0-9]{4,}|gh[pousr]_|akia[0-9a-z]{4}|eyj[A-Za-z0-9_-]{4})|bearer\\s`
const STUBS = new RegExp(STUB, 'i')
export const keyStub = (text: string): boolean => STUBS.test(text)
/** Letters and digits in one run too long for a model name, or hex too long for a colour or a date. */
const MIXED = `${EDGE}(?:(?=[A-Za-z]*\\d)(?=\\d*[A-Za-z])[A-Za-z0-9]{20,}|(?=[a-f]*\\d)(?=\\d*[a-f])[0-9a-f]{16,}(?![A-Za-z0-9]))`
const TYPED = new RegExp(`${STUB}|${EDGE}bearer$|${MIXED}`, 'i')
/** Digits, small and capital letters in one run longer than a name. */
const LONG = /(?=[^\d]*\d)(?=[^a-z]*[a-z])(?=[^A-Z]*[A-Z])/
export const typedKey = (text: string): boolean => TYPED.test(text) || (text.match(/[A-Za-z0-9_+/=-]{32,}/g) ?? []).some(run => LONG.test(run))

/** Letters and digits mixed again and again (hex, base62), however `_`, `-` or `.` cut them: a key whatever its prefix. */
function keyLike(text: string): boolean {
  for (const [run] of text.matchAll(/[A-Za-z0-9._-]{8,}/g)) if (/(?:[A-Za-z]+[0-9]+){3}/.test(run.replace(/[._-]/g, ''))) return true
  return false
}
/** A long run is a key unless every part of it reads as text: one case, CamelCase, a short number (`-2`, `5m`), or a name
 * that owns a digit (`ERR_HTTP2_…`). Twenty small letters on end after a capital are no word (`KEY_…`). */
const READS = /^(?:[A-Z]*|[A-Z]?[a-z]+(?:[A-Z][a-z]{2,}|Go|Id)*|\d{1,3}[a-z]?|v\d{1,2}|HTTP2)$/
function longRun(text: string, min: number): boolean {
  for (const [run] of text.matchAll(/[A-Za-z0-9+/=_-]{20,}/g)) {
    if (run.length < min) continue
    if (/\d{20}|[A-Z].*[a-z]{20}/.test(run) || (/[A-Za-z]/.test(run) && !run.split(/[-_]/).every(part => READS.test(part)))) return true
  }
  return false
}
/** Letters of one case, all over the alphabet: no word is. */
function jumbled(text: string): boolean {
  for (const [run] of text.matchAll(/(?<![A-Za-z])(?:[a-z]{20,}|[A-Z]{20,})(?![A-Za-z])/g)) {
    let bits = 0
    for (const c of new Set(run)) bits -= (run.split(c).length - 1) / run.length * Math.log2((run.split(c).length - 1) / run.length)
    if (bits >= 3.8) return true
  }
  return false
}
const ANY = new RegExp(`${secretShape(6)}|${STUB}|${MIXED}|${EDGE}[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}`, 'i')
/** `min`: from how many characters a run has to read as text; a name the owner chose (run log) gets a little more. */
export const holdsKey = (text: string, min = 20): boolean => ANY.test(text) || keyLike(text) || longRun(text, min) || jumbled(text)

/** An address or a local path, and what no code or field name has a reason to hold. */
const PLACE = /sk-|bearer|@|:\/\/|[a-z]:[\\/]|\\\\[^\\/\s]+\\|\/[a-z0-9._-]+\/|(?:^|[\s"'(=:,])\/[a-z0-9._-]+/i
/** Even inside a word, told by their case or a digit (`SMART_FLASH_LIVE_BROKEN` is a code of ours). */
const INSIDE = /eyJ[A-Za-z0-9_-]{4,}|_(?:live|LIVE)_(?=[a-z]*[A-Z0-9])(?=[A-Z]*[a-z0-9])[A-Za-z0-9]{6,}/
export const holdsSecret = (text: string): boolean => PLACE.test(text) || INSIDE.test(text) || holdsKey(text)

/** Read as text: a word (CamelCase too), a number, `base64`, anything as short as `v4` or `22T03`. keyLike alone misses
 * a short piece of a token (in 16 characters letters and digits may alternate only twice). */
const WORD = /^(?:.{0,5}|base64|[A-Z]{6,19}|[0-9]{6,14}|[A-Z]?[a-z]+(?:[A-Z][a-z]{2,})*)$/
export const tokenLike = (run: string): boolean => keyLike(run) || !run.split(/[^A-Za-z0-9]+/).every(part => WORD.test(part))
