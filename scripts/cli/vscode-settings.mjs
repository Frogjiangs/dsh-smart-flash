import { posix, win32 } from 'node:path'
import { isDeepStrictEqual as same } from 'node:util'
import { CliError } from './usage.mjs'
import { MAX_BYTES, Write30Error, fail, parseJson, stripJsoncComments } from './write30-parse.mjs'

export const BYOK_SETTING_KEY = 'chat.agentHost.byokModels.enabled'

/** Derive Code/User/settings.json inside the same validated target directory as chatLanguageModels.json. */
export function vscodeSettingsTarget(copilotTarget, platform = process.platform) {
  const p = platform === 'win32' ? win32 : posix
  const slash = copilotTarget.display.lastIndexOf('/')
  const prefix = slash >= 0 ? copilotTarget.display.slice(0, slash + 1) : ''
  return {
    ...copilotTarget,
    file: p.join(copilotTarget.directory, 'settings.json'),
    display: prefix + 'settings.json',
    competing: [],
    legacy: [],
    guards: [],
  }
}

function decodeText(original) {
  const data = original === undefined ? Buffer.alloc(0) : Buffer.from(original)
  fail(data.length <= MAX_BYTES)
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
  const source = raw.slice(bom.length)
  fail(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFEFF]|\r(?!\n)/.test(source))
  const nl = source.includes('\r\n') ? '\r\n' : '\n'
  return { data, bom, source, nl }
}

function toCliError(err) {
  if (err instanceof CliError) return err
  if (err instanceof Write30Error) return new CliError(err.code)
  return new CliError('CONFIG_INVALID')
}

const member = '"' + BYOK_SETTING_KEY + '": true'
const newSettings = nl => '{' + nl + '  ' + member + nl + '}' + nl

// Add one contiguous member at the start. Other members, trailing commas, comments and line endings stay byte-for-byte.
function firstMember(block, hasOthers, nl) {
  return (block ? nl + '  ' : '') + member + (hasOthers ? block ? ',' : ', ' : '')
}

/** Plan safe JSONC merge of the VS Code switch. */
export function planVscodeByokEnable(original) {
  try {
    if (original === undefined) return { status: 'created', bytes: Buffer.from(newSettings('\n')) }
    const { data, bom, source, nl } = decodeText(original)
    if (!source.trim()) {
      const bytes = Buffer.from(bom + source + newSettings(nl))
      fail(bytes.length <= MAX_BYTES)
      return { status: 'updated', bytes, blank: true }
    }
    const { root } = parseJson(source, 'zed')
    if (Object.hasOwn(root, BYOK_SETTING_KEY)) {
      if (root[BYOK_SETTING_KEY] === true) return { status: 'unchanged', bytes: data }
      throw new CliError('CONFIG_CONFLICT')
    }
    const at = stripJsoncComments(source).indexOf('{') + 1
    const rest = source.slice(at)
    const next = source.slice(0, at) + firstMember(/^[ \t]*\r?\n/.test(rest), Object.keys(root).length > 0, nl) + rest
    const bytes = Buffer.from(bom + next)
    fail(bytes.length <= MAX_BYTES && same(parseJson(next, 'zed').root, { ...root, [BYOK_SETTING_KEY]: true }))
    return { status: 'updated', bytes }
  } catch (err) {
    throw toCliError(err)
  }
}

function findRootTrueEntry(noComments, targetKey) {
  let depth = 0, expectKey = false, pendingKey = null
  for (const token of noComments.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g)) {
    const text = token[0], idx = token.index
    if (text === '{') {
      depth++
      if (depth === 1) expectKey = true
    } else if (text === '}') {
      depth--
      if (depth === 1) expectKey = false
    } else if (text === '[') {
      depth++
    } else if (text === ']') {
      depth--
    } else if (depth === 1) {
      if (text === ',') { expectKey = true; pendingKey = null }
      else if (text === ':') expectKey = false
      else if (expectKey && text[0] === '"') {
        pendingKey = JSON.parse(text) === targetKey ? idx : null
        expectKey = false
      } else if (pendingKey !== null && text === 'true') {
        return { start: pendingKey, end: idx + 4 }
      } else {
        pendingKey = null
      }
    }
  }
  return null
}

function trimLineGap(left, right) {
  const cleanLeft = left.replace(/[ \t]+$/, '')
  if (/^\r?\n/.test(right) && (cleanLeft === '' || /\n$/.test(cleanLeft))) {
    return cleanLeft + right.replace(/^\r?\n/, '')
  }
  return (/^\r?\n/.test(right) ? left.trimEnd() : left.replace(/[ \t]+$/, '')) + right
}

/** Plan safe removal of ONLY `"chat.agentHost.byokModels.enabled": true`, keeping all other settings and comments intact. */
export function planVscodeByokDisable(original, deleteIfOnly = true, blank = false) {
  if (original === undefined) return { status: 'absent', nextBytes: undefined, changed: false }
  try {
    const { data, bom, source, nl } = decodeText(original)
    if (!source.trim()) return { status: 'absent', nextBytes: data, changed: false }
    const doc = parseJson(source, 'zed')
    if (!Object.hasOwn(doc.root, BYOK_SETTING_KEY) || doc.root[BYOK_SETTING_KEY] !== true) {
      return { status: 'absent', nextBytes: data, changed: false }
    }
    const noComments = stripJsoncComments(source)
    if (blank && source.endsWith(newSettings(nl))) {
      const prior = source.slice(0, -newSettings(nl).length)
      if (!prior.trim()) return { status: 'removed', nextBytes: Buffer.from(bom + prior), changed: true }
    }
    if (deleteIfOnly && Object.keys(doc.root).length === 1 && noComments === source) {
      return { status: 'deleted', nextBytes: undefined, changed: true }
    }
    const span = findRootTrueEntry(noComments, BYOK_SETTING_KEY)
    fail(Boolean(span))
    const { start, end } = span
    const others = Object.keys(doc.root).length > 1
    const at = noComments.indexOf('{') + 1
    const own = firstMember(start !== at, others, nl)
    const left = source.slice(0, start), right = source.slice(end)
    const rightCode = noComments.slice(end), leftCode = noComments.slice(0, start)
    let next
    if (source.startsWith(own, at) && (others || !rightCode.trimStart().startsWith(','))) {
      next = source.slice(0, at) + source.slice(at + own.length)
    } else if (rightCode.trimStart().startsWith(',')) {
      const comma = rightCode.indexOf(',')
      next = trimLineGap(left, right.slice(0, comma) + right.slice(comma + 1))
    } else if (leftCode.trimEnd().endsWith(',')) {
      const comma = leftCode.lastIndexOf(',')
      next = trimLineGap(left.slice(0, comma) + left.slice(comma + 1), right)
    } else {
      next = trimLineGap(left, right)
    }
    const expected = { ...doc.root }
    delete expected[BYOK_SETTING_KEY]
    const nextBytes = Buffer.from(bom + next, 'utf8')
    fail(nextBytes.length <= MAX_BYTES && same(parseJson(next, 'zed').root, expected))
    return { status: 'removed', nextBytes, changed: true }
  } catch (err) {
    throw toCliError(err)
  }
}
