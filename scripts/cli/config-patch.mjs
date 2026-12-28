import { isDeepStrictEqual as same } from 'node:util'
import { yamlProvider } from '../../subscription/harness/templates/cli-agents.mjs'
import { isCommunity } from '../../subscription/harness/templates/community-plan.mjs'
import { continueRows } from '../../subscription/harness/templates/ide-extensions.mjs'
import { renderHarnessPlan } from '../../subscription/harness/templates/index.mjs'
import { isWrite30 } from '../../subscription/harness/templates/write30-recipes.mjs'
import { planWrite30Patch } from './write30-patch.mjs'
import { CliError, formats, withWriteErrors } from './usage.mjs'
import { communityEdit, communityParser, communityPaths } from './community-write.mjs'
import { consistent, isSecret, mapping, parseToml, parseYaml, safeKey, tomlRows, valid } from './config-blocks.mjs'

export const maxBytes = 1024 * 1024

/** 0.6.18 to 0.8.0 ended the Codex entry with these, so Codex gave up at the first busy answer. */
export const oldCodexRows = ['request_max_retries = 0', 'stream_max_retries = 0']

// JSON.parse verifies syntax. Walk its token stream in source order to find closing
// braces and brackets and catch duplicate names, including names written with Unicode escapes.
function parseJson(source, id) {
  const root = JSON.parse(source)
  // VS Code keeps a list. Every other client keeps an object.
  valid(id === 'copilot-byok' ? Array.isArray(root) : mapping(root))
  const tokens = source.matchAll(/"(?:[^"\\]|\\.)*"|[^\s,:\[\]{}"]+|[\[\]{}]/g)
  const offsets = new WeakMap()
  function visit(value, depth) {
    valid(depth < 80)
    const first = tokens.next().value[0]
    if (first === '[') {
      for (const item of value) visit(item, depth + 1)
      const end = tokens.next().value
      valid(end[0] === ']')
      offsets.set(value, end.index)
    } else if (first === '{') {
      const seen = new Set()
      for (let token = tokens.next().value; ; token = tokens.next().value) {
        if (token[0] === '}') {
          offsets.set(value, token.index)
          break
        }
        const key = JSON.parse(token[0])
        safeKey(key)
        valid(!seen.has(key))
        seen.add(key)
        visit(value[key], depth + 1)
      }
    } else valid(typeof value !== 'number' || Number.isFinite(value))
  }
  visit(root, 0)
  valid(tokens.next().done)
  return { root, offsets }
}

export function ownedPath(id, settings) {
  if (isWrite30(id)) return withWriteErrors(() => renderHarnessPlan(id, settings).patch.ownedPaths)
  if (isCommunity(id)) return communityPaths(id, settings)
  if (id === 'pi' || id === 'oh-my-pi') return 'providers.smart-flash'
  if (id === 'continue') return 'models[Smart Flash]'
  if (id === 'codex-cli') return 'model_providers.smart_flash'
  return (settings.opencodeVersion === 1 ? 'provider' : 'providers') + '.smart_flash'
}

// Render again from the fixed templates. An injected recipe can never supply a different value.
function validateIntent(id, settings, patch) {
  valid(Object.hasOwn(formats, id) && same(patch, renderHarnessPlan(id, settings).patch))
}

const codexTable = value => ['[model_providers.smart_flash]', ...Object.entries(value).map(([k, v]) => k + ' = ' + JSON.stringify(v))]

function provider(document, path, value, nl) {
  const [key, name] = path.split('.')
  const { root, offsets } = document
  if (offsets && name === 'smart_flash') consistent(!Object.hasOwn(root, key === 'provider' ? 'providers' : 'provider'))
  const missing = !Object.hasOwn(root, key)
  if (missing) root[key] = {}
  const container = root[key]
  consistent(mapping(container))
  if (Object.hasOwn(container, name)) {
    consistent(same(container[name], value))
    return
  }
  const parent = missing ? root : container
  const comma = Object.keys(parent).length > Number(missing) ? ',' : ''
  container[name] = value
  if (document.bounds) {
    const indent = ' '.repeat(document.bounds.indent ?? 2)
    const rows = missing ? ['providers:'] : []
    rows.push(...yamlProvider(name, value, indent))
    return { offset: document.bounds.offset ?? document.length, emptyStart: document.bounds.emptyStart, text: rows.join(nl) + nl }
  }
  if (!offsets) {
    return { offset: document.offset, text: [...codexTable(value), ''].join(nl) }
  }
  const member = missing ? { [key]: container } : { [name]: value }
  const body = JSON.stringify(member, null, 2).slice(1, -1).replaceAll('\n', nl)
  return { offset: offsets.get(parent), text: comma + body }
}

function model(document, value, nl, fresh) {
  const { root, indent, offset } = document
  const missing = !Object.hasOwn(root, 'models')
  if (missing) root.models = []
  consistent(Array.isArray(root.models))
  const names = new Set()
  for (const item of root.models) {
    consistent(mapping(item) && typeof item.name === 'string' && !names.has(item.name))
    names.add(item.name)
    if (item.name === 'Smart Flash') consistent(same(item, value))
  }
  if (names.has('Smart Flash')) return
  root.models.push(value)
  const rows = []
  if (fresh) {
    Object.assign(root, { name: 'Smart Flash', version: '1.0.0', schema: 'v1' })
    rows.push('name: Smart Flash', 'version: 1.0.0', 'schema: v1')
  }
  if (missing) rows.push('models:')
  rows.push(...continueRows(value).map(row => ' '.repeat(indent) + row))
  return { offset, text: rows.join(nl) + nl }
}

/** Without the old rows if the entry is exactly what an older version wrote. Anything the user changed stays a conflict. */
function withoutOldRows(source, value, nl) {
  const entry = codexTable(value).join(nl), old = [entry, ...oldCodexRows].join(nl)
  // A pasted example inside a multiline string is not a provider table.
  if (!source.includes(old)) return
  const at = tomlRows(source).find(row => source.startsWith(old, row.start))?.start
  if (at === undefined) return
  const rest = source.slice(at + old.length)
  if (!rest || rest.startsWith(nl)) return source.slice(0, at) + entry + rest
}

function insert(original, source, edit, nl, bom) {
  const before = source.slice(0, edit.offset)
  const after = source.slice(edit.offset)
  const separator = edit.offset && !before.endsWith('\n') && !after ? nl : ''
  const prefix = Buffer.from(bom + before), suffix = Buffer.from(after)
  let head = before
  if (edit.emptyStart !== undefined) {
    const at = edit.emptyStart
    valid(before.slice(at, at + 2) === '{}')
    head = before.slice(0, at) + before.slice(at + 2)
  }
  const bytes = Buffer.from(bom + head + separator + edit.text + after)
  valid(bytes.length <= maxBytes && prefix.equals(original.subarray(0, prefix.length)) &&
    suffix.equals(original.subarray(original.length - suffix.length)) &&
    suffix.equals(bytes.subarray(bytes.length - suffix.length)))
  return bytes
}

/** After an update VS Code must still find the key it saved, so the new entry keeps the name of that key. */
export function keepSecret(id, before, after) {
  if (id !== 'copilot-byok') return after
  const names = [before, after].map(bytes => JSON.parse(bytes.toString().replace(/^\uFEFF/, '')).find(item => item?.name === 'Smart Flash')?.apiKey)
  if (!names.every(isSecret) || names[0] === names[1]) return after
  // The writer appends our new entry last. Earlier entries may use the same placeholder.
  const at = after.lastIndexOf(names[1])
  consistent(at >= 0)
  return Buffer.concat([after.subarray(0, at), Buffer.from(names[0]), after.subarray(at + names[1].length)])
}

export function planPatch(original, id, patch, settings) {
  try {
    if (isWrite30(id)) {
      const plan = withWriteErrors(() => planWrite30Patch(original, id, settings))
      valid(same(patch, plan.intent))
      return { status: plan.status, bytes: plan.bytes }
    }
    const { format, value } = patch
    validateIntent(id, settings, patch)
    const parse = communityParser(id) ?? { json: parseJson, yaml: parseYaml, toml: parseToml }[format]
    const fresh = original === undefined
    const data = original ?? Buffer.alloc(0)
    valid(data.length <= maxBytes)
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : ''
    const source = raw.slice(bom.length)
    valid(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFEFF]|\r(?!\n)/.test(source))
    const nl = source.includes('\r\n') ? '\r\n' : '\n'
    valid(nl === '\n' || !/(?<!\r)\n/.test(source))
    const current = id === 'codex-cli' ? withoutOldRows(source, value, nl) : undefined
    if (current !== undefined) {
      const plan = planPatch(Buffer.from(bom + current), id, patch, settings)
      consistent(plan.status === 'unchanged')
      return { status: 'updated', bytes: plan.bytes, old: true }
    }
    const document = parse(fresh && format === 'json' ? id === 'copilot-byok' ? '[]' : '{}' : source, id)
    document.length = source.length
    const edit = isCommunity(id) ? communityEdit(document, id, settings, nl, fresh, provider)
      : id === 'continue' ? model(document, value, nl, fresh)
      : provider(document, ownedPath(id, settings), value, nl)
    if (!edit) return { status: 'unchanged', bytes: data }
    const bytes = fresh && format === 'json' ? Buffer.from(JSON.stringify(document.root, null, 2) + nl)
      : insert(data, source, edit, nl, bom)
    valid(bytes.length <= maxBytes && same(parse(bytes.toString('utf8').slice(bom.length), id).root, document.root))
    return { status: fresh ? 'created' : 'updated', bytes }
  } catch (error) {
    if (error instanceof CliError) throw error
    throw new CliError('CONFIG_INVALID')
  }
}
