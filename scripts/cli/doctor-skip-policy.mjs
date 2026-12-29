import { isWrite30 } from '../../subscription/harness/templates/write30-recipes.mjs'
import { extractWrite30Sizes } from './write30-patch.mjs'
import { ownedSizes } from './community-write.mjs'

// Aider stores just the model name and a loopback api_base.
export const AIDER_SF_RE = /api_base\s*:\s*["']?http:\/\/127\.0\.0\.1:\d{1,5}(?:\/v1)?["']?/
const spelling = /smart[ _-]flash/i

function isNullclawSmartFlash(bytes, port) {
  try {
    const root = JSON.parse(Buffer.from(bytes).toString('utf8').replace(/^\uFEFF/, ''))
    const entry = root?.models?.providers?.anthropic
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).length !== 1) return false
    return port !== undefined
      ? entry.base_url === 'http://127.0.0.1:' + port
      : typeof entry.base_url === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(entry.base_url)
  } catch { return false }
}

/** Search raw bytes, so comments, tables, block text or a UTF-16 file cannot hide the name. */
export function mentionsSmartFlash(bytes, id, port) {
  const text = Buffer.from(bytes).toString('latin1').replaceAll('\0', '')
  // The Cline and mini-SWE-agent files are ours by name. NullClaw only writes a single-key loopback base_url under anthropic.
  return spelling.test(text) || id === 'cline' || id === 'mini-swe-agent'
    || (id === 'aider' && AIDER_SF_RE.test(text))
    || (id === 'nullclaw' && isNullclawSmartFlash(bytes, port))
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
