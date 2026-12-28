/** Pure secret and local-path redaction helpers extracted from `failures.ts` (acyclic DAG). */
import { SECRET_SHAPES, hideSecrets } from './secret-shape.ts'

/** ASCII-only lower case, the same length as the text whatever else it holds (`'İ'.toLowerCase()` is two characters). */
const fold = (s: string): string => s.replace(/[A-Z]+/g, c => c.toLowerCase())

/** Errors are cut to this length before redaction, so one huge upstream body cannot hold the main thread. */
export const REDACT_MAX_CHARS = 8_000
/** A piece of a known key this long or longer gives it away (truncated echoes). */
const KEY_PIECE = 10
/** Runs that may hold a percent-encoded key; linear to match. */
const URL_RUN = /[A-Za-z0-9._~%+-]{6,}/g

/** Secrets told by where they stand, whatever they look like (letters only, short), beside secret-shape.ts:
 * an `Authorization` value with another scheme or none; a quoted value after a quoted header name, as a list or a dump of
 * headers holds it (`["x-api-key","…"]`, `{"x-api-key":["…"]}`); an address parameter whose name says so (`?key=`, `&sig=`),
 * unless its value is a short word (`?key=public`). */
const PLACED_SECRETS = new RegExp([
  String.raw`(?<=authorization[\\"']*\s*[:=]\s*[\\"']*(?:token|api[-_]?key|key|bearer)\s+)[A-Za-z0-9._~+/=-]{8,}`,
  String.raw`(?<=\bauthorization\s{0,4}[:=]\s{0,4})[A-Za-z0-9._~+/=-]{16,}`,
  String.raw`(?<=(?:authorization|api-key|x-auth-token)\\?["']\s{0,4}[:,]\s{0,4}\[?\s{0,4}\\?["'])(?!authorization|[a-z-]*api-key|x-auth-token)[^"'\\]{8,}`,
  String.raw`(?<=[?&](?:amp;)?[\w.-]{0,40}(?:key|token|secret|signature|sig|password|passwd|pwd|auth|credential)=)(?![a-z]{1,7}(?![^&#\s"'<>\\]))[^&#\s"'<>\\]+`,
].join('|'), 'gi')

/** A path on this computer (it names the user), whole when quoted. */
const LOCAL = String.raw`(?:(?<![A-Za-z])[A-Za-z]:[\\/]|(?<![\w/.])/(?:Users|home)/)`
export const LOCAL_PATH = new RegExp(`(['"])${LOCAL}[^'"\\n]*\\1|${LOCAL}[^\\s'"]*`, 'g')
/** Marks nobody sees: control (tab and line ends stay), direction, no width (the joiners in emoji stay). They go before
 * keys are looked for: a key cut by one is whole again. */
export const UNSEEN = /[\0-\x08\v\f\x0e-\x1f\x7f-\x9f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g

/** Replace each known key (raw, any-case URL-encoded, Base64, with Bearer, any 10+ character piece) and anything
 * secret-shaped with ***. Words in `keep` (error codes, line and provider names) are never cut by a piece or a shape.
 * A matched piece is extended before scanning the rest of the message. */
export function redactSecrets(text: string, secrets: readonly string[] = [], keep: readonly string[] = []): string {
  const input = text.length > REDACT_MAX_CHARS ? `${text.slice(0, REDACT_MAX_CHARS)}…` : text
  const keys = secrets.map(k => (typeof k === 'string' ? k.trim() : '')).filter(k => k.length >= 6)
  const decoded = input.includes('%')
    ? input.replace(URL_RUN, run => {
      if (!/%[0-9a-fA-F]{2}/.test(run)) return run
      let plain: string
      try { plain = decodeURIComponent(run) } catch { return run }
      return plainRedact(plain, keys, []) !== plain ? '***' : run
    })
    : input
  return plainRedact(decoded, keys, keep)
}

function plainRedact(text: string, keys: readonly string[], keep: readonly string[]): string {
  const lower = fold(text)
  const hide = new Uint8Array(text.length)
  const kept = new Uint8Array(text.length)
  for (const word of keep) {
    const w = typeof word === 'string' ? fold(word) : ''
    // A word that is itself secret-shaped or holds part of a key shields nothing.
    if (w.length < 3 || plainRedact(word, keys, []) !== word) continue
    for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + 1)) kept.fill(1, at, at + w.length)
  }
  const cover = (from: number, to: number, force: boolean): void => {
    for (let i = from; i < to; i++) if (force || kept[i] === 0) hide[i] = 1
  }
  for (const key of keys) {
    // Whole key in any encoding: always hidden, even where it overlaps a kept word.
    const buf = Buffer.from(key)
    for (const v of [key, encodeURIComponent(key), buf.toString('base64'), buf.toString('base64url'), Buffer.from(`Bearer ${key}`).toString('base64')]) {
      const w = fold(v)
      for (let at = lower.indexOf(w); at >= 0; at = lower.indexOf(w, at + w.length)) cover(at, at + w.length, true)
    }
    // Pieces: one pass over the text, each hit as long as the key goes on.
    const k = fold(key)
    for (let j = 0, end = KEY_PIECE; end <= lower.length; end = j + KEY_PIECE) {
      if (!k.includes(lower.slice(j, end))) { j++; continue }
      while (end < lower.length && k.includes(lower.slice(j, end + 1))) end++
      cover(j, end, false)
      j = end
    }
  }
  for (const re of [SECRET_SHAPES, PLACED_SECRETS]) for (const m of text.matchAll(re)) cover(m.index, m.index + m[0].length, false)
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (hide[i] === 0) out += text[i]
    else if (hide[i - 1] !== 1) out += '***'
  }
  return keep.length === 0 ? hideSecrets(out) : out
}
