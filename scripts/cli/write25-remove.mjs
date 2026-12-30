import { isDeepStrictEqual as same } from 'node:util'
import { sorted } from './config-blocks.mjs'
import { isPreviousZedProvider } from './write30-patch.mjs'
import { renderWrite30Recipe } from '../../subscription/harness/templates/write30-recipes.mjs'
import {
  MAX_BYTES, Write30Error, fail, isMap, parseJson, parseToml, parseYamlSeq, stripJsoncComments,
} from './write30-parse.mjs'

const compatible = ok => fail(ok, 'CONFIG_CONFLICT')

// Build the expected document in memory. Never delete a modified provider or model.
function detach(root, path, expected, record, keep = false) {
  const parts = path.split('.'), leaf = parts.pop()
  let parent = root
  for (const key of parts) {
    if (!Object.hasOwn(parent, key)) return
    parent = parent[key]
    compatible(isMap(parent))
  }
  if (!Object.hasOwn(parent, leaf)) return
  const entry = parent[leaf]
  compatible(record ? isMap(entry) : same(entry, expected) ||
    (path === 'language_models.openai_compatible.smart_flash' && isPreviousZedProvider(entry, expected)))
  if (!keep) delete parent[leaf]
  record?.(path, sorted(entry), keep)
  return keep ? undefined : entry
}

const trimLeft = (left, right) => (/^\r?\n/.test(right) ? left.trimEnd() : left.replace(/[ \t]+$/, '')) + right

// The parser gives the exact closing brace of each owned object. Walk string
// tokens to find its key, ignoring braces in strings, comments, and escaped key spellings.
function memberStart(noComments, end) {
  const stack = []
  let key
  for (const token of noComments.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token[0] === '{') stack.push(key)
    else if (token[0] === '}') {
      const start = stack.pop()
      if (token.index === end && start !== undefined) return start
    } else key = token.index
  }
  throw new Write30Error('CONFIG_INVALID')
}

function cutMember(text, end, jsonc) {
  const noComments = jsonc ? stripJsoncComments(text) : text
  const start = memberStart(noComments, end)
  const left = text.slice(0, start), right = text.slice(end + 1)
  if (left.trimEnd().endsWith(',')) {
    const comma = left.lastIndexOf(',')
    if (noComments[comma] === ',') return left.slice(0, comma) + right
  }
  if (right.trimStart().startsWith(',')) return left + right.slice(right.indexOf(',') + 1).trimStart()
  if (jsonc) {
    const rightCode = noComments.slice(end + 1)
    if (rightCode.trimStart().startsWith(',')) {
      const comma = rightCode.indexOf(',')
      return left + right.slice(0, comma) + right.slice(comma + 1)
    }
    const leftCode = noComments.slice(0, start)
    if (leftCode.trimEnd().endsWith(',')) {
      const comma = leftCode.lastIndexOf(',')
      return trimLeft(left.slice(0, comma) + left.slice(comma + 1), right)
    }
    return trimLeft(left, right)
  }
  return left.trimEnd() + right
}

// Walk back up the recipe path, never beyond the first object this connection inserted.
// An unrelated key or a user's JSONC comment makes that level theirs to keep.
function addedEnd(source, clean, root, offsets, path, added, entry) {
  let end = offsets.get(entry)
  if (!added || added === path) return end
  const names = path.split('.'), chain = [root]
  let cutStart = source === clean ? 0 : memberStart(clean, end)
  for (const name of names.slice(0, -1)) chain.push(chain.at(-1)[name])
  for (let i = chain.length - 1; i >= added.split('.').length; i--) {
    const node = chain[i], close = offsets.get(node)
    if (Object.keys(node).length) break
    if (source !== clean) {
      const start = memberStart(clean, close)
      // Only comments outside the member already being removed still need their containing object.
      if (source.slice(start, cutStart) !== clean.slice(start, cutStart) ||
          source.slice(end + 1, close) !== clean.slice(end + 1, close)) break
      cutStart = start
    }
    delete chain[i - 1][names[i - 1]]
    end = close
  }
  return end
}

function cutJson(source, { root, offsets }, recipe, record, jsonAdded) {
  if (recipe.id === 'openclaw') {
    compatible(root.models?.mode !== 'replace')
    for (const node of [root, root.models, root.models?.providers]) {
      if (isMap(node)) compatible(!Object.hasOwn(node, '$include'))
    }
  }
  const ends = [], jsonc = recipe.id === 'zed'
  const clean = jsonc ? stripJsoncComments(source) : source
  if (jsonAdded) compatible(jsonAdded.every(p => recipe.ownedPaths.some(path => path === p || path.startsWith(p + '.'))))
  for (const path of recipe.ownedPaths) {
    const value = recipe.operation === 'insert-multi' ? recipe.value[path] : recipe.value
    const added = jsonAdded?.find(p => path === p || path.startsWith(p + '.'))
    const entry = detach(root, path, value, record, !!jsonAdded && !added)
    if (entry) ends.push(addedEnd(source, clean, root, offsets, path, added, entry))
  }
  // Descending offsets also handle either ordering of the two Nanobot keys.
  return ends.sort((a, b) => b - a).reduce((text, end) => cutMember(text, end, jsonc), source)
}

function cutBlock(source, root, recipe, record) {
  const yaml = recipe.format === 'yaml'
  let index = -1
  if (yaml) {
    for (const [i, model] of root.entries()) {
      compatible(isMap(model) && typeof model.name === 'string')
      if (model.name !== recipe.value.name) continue
      compatible(index === -1 && (record || same(model, recipe.value)))
      index = i
    }
    if (index === -1) return source
    record?.(recipe.ownedPath, sorted(root[index]))
    root.splice(index, 1)
  } else {
    if (!Object.keys(root).length) return source
    compatible(root.schema_version === 4)
    if (!detach(root, recipe.ownedPath, recipe.value, record)) return source
  }
  let active = false, item = 0, removedStart = -1, removedEnd = -1, keptInSection = false
  const lines = source.split(/(?<=\n)/)
  const out = lines.map((line, i) => {
    if (yaml && /^-(?:\s|$)/.test(line)) active = item++ === index
    if (!yaml && /^[ \t]*\[/.test(line)) {
      const header = parseToml(line).root
      active = Boolean(header.providers?.models?.custom?.smart_flash)
      if (active && removedStart === -1) removedStart = i
    }
    if (!active || /^\s*(?:#|$)/.test(line)) return line
    removedEnd = i
    // Generated values contain no '#'. Keep any trailing user comment.
    if (line.includes('#')) { keptInSection = true; return line.slice(line.indexOf('#')) }
    return ''
  })
  // Collapse the separator blank line before our removed TOML table when another blank line already separates the next section.
  if (!yaml && !keptInSection && removedStart > 0 && removedEnd >= removedStart
    && !lines.slice(removedStart, removedEnd + 1).some(l => /^\s*#/.test(l))
    && /^[ \t]*\r?\n$/.test(out[removedStart - 1] ?? '')
    && /^[ \t]*\r?\n$/.test(out[removedEnd + 1] ?? '')) {
    out[removedStart - 1] = ''
  }
  return out.join('')
}

/** Pass the original write options. Never plan an insertion to discover absence. */
export function planWrite25Remove(original, id, opts = {}) {
  return removal(original, id, opts)
}

// The host verifies the meaning of these entries against its receipt before it may use nextBytes.
// The standalone remove command above always requires the current recipe to match.
export function inspectWrite25Entry(original, id, opts, record, jsonAdded) {
  return removal(original, id, opts, record, jsonAdded)
}

function removal(original, id, opts, record, jsonAdded) {
  const recipe = renderWrite30Recipe(id, opts)
  const bytes = original === undefined ? undefined : Buffer.from(original)
  const absent = { status: 'absent', nextBytes: bytes, changed: false }
  if (bytes === undefined) return absent
  try {
    fail(bytes.length <= MAX_BYTES)
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
    const source = raw.slice(bom.length)
    fail(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFEFF]|\r(?!\n)/.test(source))
    fail(!source.includes('\r\n') || !/(?<!\r)\n/.test(source))
    const parse = { json: parseJson, toml: parseToml, yaml: parseYamlSeq }[recipe.format]
    const doc = parse(source, id)
    const next = recipe.format === 'json'
      ? cutJson(source, doc, recipe, record, jsonAdded)
      : cutBlock(source, doc.root, recipe, record)
    if (next === source) return absent
    const remaining = parse(next, id).root
    if (recipe.format === 'toml') {
      // Implicit ancestors disappear with their last child table.
      const providers = remaining.providers ??= {}
      const models = providers.models ??= {}
      models.custom ??= {}
    }
    fail(same(remaining, doc.root))
    return { status: 'removed', nextBytes: Buffer.from(bom + next), changed: true }
  } catch (err) {
    if (err instanceof Write30Error) throw err
    throw new Write30Error('CONFIG_INVALID')
  }
}
