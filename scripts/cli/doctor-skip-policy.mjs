import { isWrite30 } from '../../subscription/harness/templates/write30-recipes.mjs'
import { extractWrite30Sizes } from './write30-patch.mjs'
import { ownedSizes } from './community-write.mjs'

// Aider stores just the model name and a loopback api_base.
export const AIDER_SF_RE = /api_base\s*:\s*["']?http:\/\/127\.0\.0\.1:\d{1,5}(?:\/v1)?["']?/
const spelling = /smart[ _-]flash/i

/** Detect a UTF-16 BOM at the start of raw bytes: 'utf16le' (FF FE), 'utf16be' (FE FF), or null. */
export function detectUtf16Bom(bytes) {
  if (!bytes || bytes.length < 2) return null
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf16be'
  return null
}

/** Decode a config buffer honoring UTF-16 LE/BE BOMs (FF FE / FE FF) and UTF-8 BOM. */
export function decodeConfigBytes(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const bom = detectUtf16Bom(buf)
  if (bom === 'utf16le') {
    const body = buf.subarray(2)
    return body.subarray(0, body.length & ~1).toString('utf16le')
  }
  if (bom === 'utf16be') {
    const even = (buf.length - 2) & ~1
    if (!even) return ''
    const swapped = Buffer.from(buf.subarray(2, 2 + even))
    swapped.swap16()
    return swapped.toString('utf16le')
  }
  return buf.toString('utf8').replace(/^\uFEFF/, '')
}

function isNullclawSmartFlash(bytes, port) {
  try {
    const root = JSON.parse(decodeConfigBytes(bytes))
    const entry = root?.models?.providers?.anthropic
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== 1) return false
    return port !== undefined
      ? entry.base_url === 'http://127.0.0.1:' + port
      : typeof entry.base_url === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(entry.base_url)
  } catch { return false }
}

/** Decode UTF-16 BOM files explicitly and fall back to raw bytes so comments, tables or UTF-16 cannot hide the name. */
export function mentionsSmartFlash(bytes, id, port) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const text = detectUtf16Bom(buf) ? decodeConfigBytes(buf) : buf.toString('latin1').replaceAll('\0', '')
  // The Cline and mini-SWE-agent files are ours by name. NullClaw only writes a single-key loopback base_url under anthropic.
  return spelling.test(text) || id === 'cline' || id === 'mini-swe-agent'
    || (id === 'aider' && AIDER_SF_RE.test(text))
    || (id === 'nullclaw' && isNullclawSmartFlash(buf, port))
}

/**
 * Used only when no client was named. Return the skip code for a client that was never connected,
 * or undefined if one of its files mentions Smart Flash and needs the normal strict check.
 *   CONFIG_MISSING    every possible file was read or is absent, and none mentions Smart Flash
 *   CONFIG_UNCHECKED  a custom, linked, oversized or unreadable location could not be read
 */
export function skipCode(resolveTarget, snapshot, port) {
  let target
  try { target = resolveTarget() } catch { return 'CONFIG_UNCHECKED' }
  // Read each file alone. A second settings file is a conflict only for a connected client.
  const alone = { ...target, competing: [], legacy: [], guards: [] }
  let unread = false
  for (const file of [target.file, ...target.competing, ...target.legacy ?? []]) {
    try {
      const { bytes } = snapshot(alone, file)
      if (bytes && mentionsSmartFlash(bytes, target.id, port)) return undefined
    } catch { unread = true }
  }
  return unread ? 'CONFIG_UNCHECKED' : 'CONFIG_MISSING'
}

/** The settings an existing entry may have been written with on this wire. */
export function variants(id, settings, bytes) {
  if (isWrite30(id)) {
    const opts = { ...settings, ...extractWrite30Sizes(id, settings.wire, bytes, settings.model) }
    // doctor is read-only and has no --images flag. Both Zed templates are valid.
    return id === 'zed' ? [opts, { ...opts, images: true }] : [opts]
  }
  const versions = id === 'opencode' && settings.wire === 'chat' ? [settings, { ...settings, opencodeVersion: 1 }] : [settings]
  return versions.flatMap(base => [base, ...ownedSizes(id, base, bytes).map(extra => ({ ...base, ...extra }))])
}

/** Combine the results of all wires and variants of one client. */
export function verdict(id, results, required) {
  if (results.includes('unchanged')) return ['pass', 'OK']
  // OpenCode v1 and v2 exclude each other, so one of them always conflicts there.
  const free = results.includes('missing') && (id === 'opencode' || !results.includes('conflict'))
  return free ? [required ? 'fail' : 'skip', 'CONFIG_MISSING'] : ['fail', 'CONFIG_CONFLICT']
}

/**
 * Files that block a write. An old file matters only while the current one does not exist:
 * Oh My Pi leaves models.json behind after migrating to models.yml.
 */
export function blockingFiles({ file, competing, legacy = [] }, exists) {
  return exists(file) ? competing : [...competing, ...legacy]
}
