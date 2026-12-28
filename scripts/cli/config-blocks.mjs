import { requireOption } from './usage.mjs'

export function valid(ok) { requireOption(ok, 'CONFIG_INVALID') }
export function consistent(ok) { requireOption(ok, 'CONFIG_CONFLICT') }
export function safeKey(key) { valid(!['__proto__', 'prototype', 'constructor'].includes(key)) }
export const mapping = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * Two clients rewrite our entry themselves. Cline updates its date and keeps the model picked last, and VS Code replaces
 * the name of the saved key. Return the entry without these, so that none of them counts as an edit by the user.
 */
export function settled(id, value) {
  if (id === 'cline' && mapping(value?.settings)) {
    const { updatedAt, tokenSource, settings: { model, reasoning, ...settings }, ...rest } = value
    return { ...rest, settings }
  }
  if (id === 'copilot-byok' && isSecret(value?.apiKey)) return { ...value, apiKey: '' }
  return value
}
export const isSecret = value => typeof value === 'string' && /^\$\{input:chat\.lm\.secret\.[\w-]+\}$/.test(value)

function put(table, key, value) {
  safeKey(key)
  valid(!Object.hasOwn(table, key))
  table[key] = value
}

// Recognize a deliberately small, single-line scalar subset. Never expand references.
function quoted(raw, yaml) {
  if (raw[0] === "'") {
    valid(yaml ? /^'(?:[^']|'')*'$/.test(raw) : /^'[^']*'$/.test(raw))
    return raw.slice(1, -1).replaceAll("''", "'")
  }
  if (!yaml) raw = raw.replace(/\\\\|\\U([\da-fA-F]{8})/g, (match, hex) =>
    hex ? JSON.stringify(String.fromCodePoint(parseInt(hex, 16))).slice(1, -1) : match).replaceAll('\t', '\\t')
  valid(/^"(?:[^"\\]|\\(?:["\\bfnrt]|u[\da-fA-F]{4}))*"$/.test(raw))
  const text = JSON.parse(raw)
  valid(!/[\uD800-\uDFFF]/u.test(text))
  return text
}

function scalar(raw, yaml) {
  if (/^['"]/.test(raw)) return quoted(raw, yaml)
  if (/^(?:true|false)$/.test(raw)) return raw === 'true'
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) {
    valid(Number.isFinite(Number(raw)))
    return Number(raw)
  }
  valid(yaml)
  if (raw === 'null') return null
  if (raw === '{}') return {}
  if (raw === '[]') return []
  // Hermes seeds toolsets with lists of bare names. Keep flow mappings,
  // references and nested collections outside this subset.
  if (raw.startsWith('[')) {
    valid(raw.endsWith(']'))
    return raw.slice(1, -1).split(',').map(item => {
      const name = item.trim()
      valid(/^[A-Za-z_][\w.-]*$/.test(name))
      return scalar(name, true)
    })
  }
  if (/^\$\{\{ secrets\.[A-Za-z_]\w* \}\}$/.test(raw)) return raw
  valid(/^[\p{L}\p{N}_./$+~-][^{}[\]]*$/u.test(raw) && !/:(?:\s|$)|^-(?:\s|$)/.test(raw))
  valid(!/^(?:true|false|null|~|\.nan|[+-]?\.inf)$/i.test(raw))
  return raw
}

// Quoted strings can contain #. Outside them it begins a comment.
// Quotes only open a quoted token at token start (line start, after `- `, or after `: `),
// so apostrophes inside plain scalars (e.g. `user's config`) do not spoof quoted spans.
function lineBody(line) {
  let quote, atStart = true, hasColon = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i++
      else if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") i++
        else quote = undefined
      }
    } else if (ch === '#' && (i === 0 || line[i - 1] === ' ')) {
      return line.slice(0, i).trimEnd()
    } else if ((ch === '"' || ch === "'") && atStart) {
      quote = ch
      atStart = false
    } else {
      if (ch === ' ') continue
      if (atStart && !hasColon && ch === '-' && (i + 1 === line.length || line[i + 1] === ' ')) continue
      if (!hasColon && ch === ':' && (i + 1 === line.length || line[i + 1] === ' ')) {
        hasColon = true
        atStart = true
      } else atStart = false
    }
  }
  valid(!quote)
  return line.trimEnd()
}

/**
 * Every header and assignment of a TOML text with its place, without comments. An array, a table in braces or a long
 * string may go on over several lines, and none of these lines is a row of its own.
 */
const tomlString = /"""(?:[^\\]|\\[^])*?"{3,5}|'''[^]*?'{3,5}|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/
const tomlAtom = new RegExp('^(?:' + tomlString.source + String.raw`|\d{4}-\d\d-\d\d \d\d:\d\d:\d\d[\d.:+Zz-]*|[\w.:+-]+)`)
export function tomlRows(source) {
  const token = new RegExp(tomlString.source + String.raw`|#[^\n]*|[[\]{}\n]|[^"'#[\]{}\n]+`, 'gy')
  const rows = []
  let start = 0, open = 0, body = '', comments = '', at = 0
  const close = end => {
    if (body.trim()) rows.push({ start, end, body: body.trim(), comments })
    start = end
    body = comments = ''
  }
  for (const { 0: text, index } of source.matchAll(token)) {
    at = index + text.length
    if (text === '\n' && !open) { close(at); continue }
    if (/^[[{]$/.test(text)) open++
    if (/^[\]}]$/.test(text)) valid(--open >= 0)
    // Only a comment or a string may hold a space of another kind.
    if (text.startsWith('#')) comments += text + (source[at] === '\n' ? '\n' : '')
    else { valid(/^['"]|^[\S \t\r\n]*$/.test(text)); body += text }
  }
  valid(at === source.length && !open)
  close(at)
  return rows
}

export function tomlKeys(text) {
  const path = []
  for (;;) {
    const part = /^\s*([A-Za-z0-9_-]+|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')\s*/.exec(text)
    valid(part && path.length < 64)
    const key = /^['"]/.test(part[1]) ? quoted(part[1], false) : part[1]
    safeKey(key)
    path.push(key)
    text = text.slice(part[0].length)
    if (!text.startsWith('.')) return [path, text]
    text = text.slice(1)
  }
}

// The values around our entry only have to come out the same before and after. Dates and unusual numbers or strings stay text.
function tomlValue(text, sealed) {
  const next = () => { text = text.trimStart(); return text[0] }
  const take = ch => { valid(next() === ch); text = text.slice(1) }
  function value(depth) {
    valid(depth < 64 && next())
    if (text[0] !== '[' && text[0] !== '{') {
      const raw = tomlAtom.exec(text)?.[0]
      valid(raw)
      text = text.slice(raw.length)
      return /^(?:"""|''')|\\[^"\\bfnrtuU]/.test(raw) || /^(?!-?(?:0|[1-9]\d*)(?:\.\d+)?$)[\d+-]/.test(raw) ? raw : scalar(raw, false)
    }
    const list = text[0] === '[' && [], box = list || {}, end = list ? ']' : '}'
    sealed.add(box)
    text = text.slice(1)
    while (next() !== end) {
      if (list) list.push(value(depth + 1))
      else {
        const [path, rest] = tomlKeys(text)
        text = rest
        take('=')
        assign(box, path, value(depth + 1))
      }
      if (next() !== end) take(',')
    }
    text = text.slice(1)
    return box
  }
  const result = value(0)
  valid(!text.trim())
  return result
}

function assign(table, path, value, sealed) {
  const [key, ...rest] = path
  if (!rest.length) return put(table, key, value)
  if (!Object.hasOwn(table, key)) table[key] = {}
  valid(mapping(table[key]) && !sealed?.has(table[key]))
  assign(table[key], rest, value, sealed)
}

export function parseToml(source, id) {
  const codex = id === 'codex-cli'
  // A later header below an array of tables belongs to its last item. A table in braces takes no additions.
  const root = {}, declared = new Set(), lists = new Set(), sealed = new WeakSet()
  let table = root
  for (const { body } of tomlRows(source)) {
    if (!body.startsWith('[')) {
      const [path, rest] = tomlKeys(body)
      // Our entry in any other form would be there twice.
      if (codex && ((table === root && path[0] === 'model_providers' && (path.length === 1 || path[1] === 'smart_flash')) ||
          (table === root.model_providers && path[0] === 'smart_flash'))) consistent(false)
      valid(rest.startsWith('='))
      assign(table, path, tomlValue(rest.slice(1), sealed), sealed)
      continue
    }
    const many = body.startsWith('[[')
    valid(body.endsWith(many ? ']]' : ']'))
    const [path, rest] = tomlKeys(body.slice(many ? 2 : 1, many ? -2 : -1))
    valid(!rest)
    if (codex && path[0] === 'model_providers' && path[1] === 'smart_flash') consistent(path.length === 2 && !many && !/['"]/.test(body))
    table = root
    const item = many && path.pop()
    for (const part of path) {
      if (!Object.hasOwn(table, part)) table[part] = {}
      table = lists.has(table[part]) ? table[part].at(-1) : table[part]
      valid(mapping(table) && !sealed.has(table))
    }
    if (many) {
      if (!Object.hasOwn(table, item)) lists.add(table[item] = [])
      valid(lists.has(table[item]))
      table[item].push(table = {})
    }
    valid(!declared.has(table))
    declared.add(table)
  }
  return { root, offset: source.length }
}

export function parseYaml(source, id) {
  const lines = [], bounds = {}
  let offset = 0, start = 0, indent = 2
  valid(!/[\t\u0085\u2028\u2029]|(?:^|\n) *[^\S \r\n]/u.test(source))
  for (const chunk of source.split('\n')) {
    const raw = lineBody(chunk.replace(/\r$/, ''))
    const body = raw.trimStart(), depth = raw.length - body.length
    if (body) {
      if (/^-(?: |$)/.test(body)) {
        lines.push({ depth, start, item: true })
        const rest = body.slice(1).trimStart()
        if (rest) lines.push({ depth: raw.length - rest.length, start, body: rest })
      } else lines.push({ depth, start, body })
    }
    start += chunk.length + 1
  }
  let index = 0
  function block(depth, level) {
    valid(level <= 64)
    const sequence = lines[index].item, node = sequence ? [] : {}
    while (index < lines.length && lines[index].depth === depth && lines[index].item === sequence) {
      const line = lines[index++]
      if (sequence) {
        valid(lines[index]?.depth > depth)
        node.push(block(lines[index].depth, level + 1))
        continue
      }
      const pair = /^([A-Za-z_][\w.-]*|"(?:[^"\\]|\\.)*"):(?: +(.+))?$/.exec(line.body)
      if (!pair && level && !Object.keys(node).length && !line.body.includes(': ')) return scalar(line.body, true)
      valid(pair)
      const [, name, raw] = pair
      const key = name.startsWith('"') ? quoted(name, true) : name
      valid(name.startsWith('"') || !['<<', 'null', 'false', 'true'].includes(key))
      const next = lines[index]
      const child = next && (next.depth > depth || (next.depth === depth && next.item))
      valid(!raw || !next || next.depth <= depth)
      const value = raw ? scalar(raw, true) : child ? block(next.depth, level + 1) : null
      put(node, key, value)
      if (level) continue
      const end = lines[index]?.start ?? source.length
      if (key === 'models') {
        // The Continue model writer can only append to a block sequence.
        if (id === 'continue') valid(!raw?.startsWith('['))
        if (child) indent = next.depth
        offset = end
      } else if (key === 'providers' && raw === '{}') {
        // Replace only the braces and insert after any comment on this line.
        const newline = source.indexOf('\n', line.start)
        bounds.emptyStart = line.start + line.body.length - raw.length
        bounds.offset = newline === -1 ? source.length : newline + 1
        bounds.indent = 2
      } else if (key === 'providers') {
        bounds.offset = end
        bounds.indent = next?.depth
      }
    }
    return node
  }
  const root = lines.length ? block(0, 0) : {}
  valid(index === lines.length && mapping(root))
  return { root, bounds, offset: Object.hasOwn(root, 'models') ? offset : source.length, indent }
}

/** One spelling for every order of the keys. */
export const sorted = value => JSON.stringify(value, (_, item) => mapping(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item)
