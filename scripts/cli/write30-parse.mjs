export const MAX_BYTES = 1024 * 1024

export class Write30Error extends Error {
  constructor(code, message = code) { super(message); this.code = code }
}

export const fail = (ok, code = 'CONFIG_INVALID') => { if (!ok) throw new Write30Error(code) }
export const isMap = v => v !== null && typeof v === 'object' && !Array.isArray(v)
export const safeKey = k => fail(!['__proto__', 'prototype', 'constructor'].includes(k))

function quoted(raw, yaml) {
  if (raw[0] === "'") {
    fail(yaml ? /^'(?:[^']|'')*'$/.test(raw) : /^'[^']*'$/.test(raw))
    return raw.slice(1, -1).replaceAll("''", "'")
  }
  fail(/^"(?:[^"\\]|\\(?:["\\bfnrt]|u[\da-fA-F]{4}))*"$/.test(raw))
  const text = JSON.parse(raw)
  fail(!/[\uD800-\uDFFF]/u.test(text))
  return text
}

// Strip // and /* */ comments while preserving exact character offsets and line breaks.
export function stripJsoncComments(source) {
  let i = 0, last = 0
  const n = source.length, parts = []
  while (i < n) {
    const ch = source[i]
    if (ch === '"') {
      let closed = false
      i++
      while (i < n) {
        if (source[i] === '\\') i += 2
        else if (source[i] === '"') { i++; closed = true; break }
        else i++
      }
      fail(closed && i <= n)
    } else if (ch === '/' && source[i + 1] === '/') {
      const start = i
      i += 2
      while (i < n && source[i] !== '\n' && source[i] !== '\r') i++
      parts.push(source.slice(last, start), ' '.repeat(i - start))
      last = i
    } else if (ch === '/' && source[i + 1] === '*') {
      const start = i
      let closed = false
      i += 2
      while (i < n) {
        if (source[i] === '*' && source[i + 1] === '/') { i += 2; closed = true; break }
        i++
      }
      fail(closed)
      parts.push(source.slice(last, start), source.slice(start, i).replace(/[^\r\n]/g, ' '))
      last = i
    } else i++
  }
  if (!parts.length) return source
  parts.push(source.slice(last))
  return parts.join('')
}

function stripJsoncTrailingCommas(noComments) {
  let last = 0, prev = ''
  const n = noComments.length, parts = []
  for (let i = 0; i < n; i++) {
    const ch = noComments[i]
    if (ch === '"') {
      i++
      while (i < n) {
        if (noComments[i] === '\\') i += 2
        else if (noComments[i] === '"') break
        else i++
      }
      prev = '"'
      continue
    }
    if (ch === ',' && prev && !'{[,:'.includes(prev)) {
      let j = i + 1
      while (j < n && (noComments[j] === ' ' || noComments[j] === '\t' || noComments[j] === '\r' || noComments[j] === '\n')) j++
      if (noComments[j] === '}' || noComments[j] === ']') {
        parts.push(noComments.slice(last, i), ' ')
        last = i + 1
        prev = ','
        continue
      }
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') prev = ch
  }
  if (!parts.length) return noComments
  parts.push(noComments.slice(last))
  return parts.join('')
}

// Unmodified callers omit the client. Keep those calls strict until they pass the ID.
export function parseJson(source, id = 'openclaw', onField) {
  const clean = id === 'zed' ? stripJsoncTrailingCommas(stripJsoncComments(source)) : source
  const root = JSON.parse(clean)
  fail(isMap(root))
  const tokens = clean.matchAll(/"(?:[^"\\]|\\.)*"|[^\s,:\[\]{}"]+|[\[\]{}]/g)
  const offsets = new WeakMap()
  const visit = (value, depth) => {
    fail(depth < 80)
    const token = tokens.next().value, first = token[0]
    if (first === '[') {
      for (const item of value) visit(item, depth + 1)
      const end = tokens.next().value
      fail(end[0] === ']')
      offsets.set(value, end.index)
    } else if (first === '{') {
      const seen = new Set()
      for (let t = tokens.next().value; ; t = tokens.next().value) {
        if (t[0] === '}') { offsets.set(value, t.index); break }
        const key = JSON.parse(t[0])
        safeKey(key)
        if (id === 'openclaw') fail(key !== '$include', 'CONFIG_CONFLICT')
        fail(!seen.has(key))
        seen.add(key)
        const start = visit(value[key], depth + 1)
        onField?.(value, key, start)
      }
    } else fail(typeof value !== 'number' || Number.isFinite(value))
    return token.index
  }
  visit(root, 0)
  fail(tokens.next().done)
  return { root, offsets }
}

function stripComment(line, yaml) {
  let quote
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (quote === '"' && ch === '\\') i++
      else if (quote === "'" && yaml && ch === "'" && line[i + 1] === "'") i++
      else if (ch === quote) quote = undefined
    } else if ((ch === '"' || ch === "'") && (!yaml ||
        /^\s*(?:-\s*)?$|:\s+$|(?:\[|,)\s*$/.test(line.slice(0, i)))) {
      quote = ch // F-06: only start YAML quotes at token boundaries, never on mid-scalar apostrophes.
    } else if (ch === '#' && (!yaml || i === 0 || line[i - 1] === ' ')) {
      return line.slice(0, i).trimEnd()
    }
  }
  fail(!quote)
  return line.trimEnd()
}

function scalar(raw, yaml) {
  if (/^['"]/.test(raw)) return quoted(raw, yaml)
  if (raw === 'true' || raw === 'false') return raw === 'true'
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw)) { const n = Number(raw); fail(Number.isFinite(n)); return n }
  if (!yaml) {
    fail(/^\[.*\]$/.test(raw))
    const arr = JSON.parse(raw)
    fail(Array.isArray(arr) && arr.every(v => typeof v === 'string' || typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v)))) // F-10: reject non-finite numbers in TOML arrays.
    fail(!raw.includes('\\/') && !/[\uD800-\uDFFF]/u.test(arr.filter(v => typeof v === 'string').join('')))
    return arr
  }
  if (raw === 'null') return null
  if (raw === '{}') return {}
  if (raw === '[]') return []
  if (raw.startsWith('[')) {
    fail(raw.endsWith(']'))
    return raw.slice(1, -1).split(',').map(s => scalar(s.trim(), true))
  }
  fail(/^[\p{L}\p{N}_./$+~-][^{}[\]]*$/u.test(raw) && !/:(?:\s|$)|^-(?:\s|$)/.test(raw))
  fail(!/^(?:true|false|null|~|\.nan|[+-]?\.inf)$/i.test(raw))
  return raw
}

// F-07: target-agnostic TOML parser (supports [[array.tables]] for [[mcp.servers]], zero codex leakage).
export function parseToml(source) {
  fail(!/[^\S \t\r\n]/u.test(source))
  const root = {}, declared = new Set(), tableArrays = new WeakSet()
  let table = root
  for (const line of source.split(/\r?\n/)) {
    const body = stripComment(line, false).trim()
    if (!body) continue
    if (body.startsWith('[')) {
      const isArr = body.startsWith('[[') && body.endsWith(']]')
      fail(isArr ? /^\[\[[^\[\]]+\]\]$/.test(body) : /^\[[^\[\]]+\]$/.test(body))
      let tail = body.slice(isArr ? 2 : 1, isArr ? -2 : -1).trim()
      const path = []
      while (tail) {
        const m = /^([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*(\.|$)/.exec(tail)
        fail(m && path.length < 64)
        const key = /^['"]/.test(m[1]) ? quoted(m[1], false) : m[1]
        safeKey(key); path.push(key); tail = tail.slice(m[0].length).trim(); fail(!m[2] || tail)
      }
      fail(path.length)
      table = root
      for (let i = 0; i < path.length - (isArr ? 1 : 0); i++) {
        const seg = path[i]
        if (!Object.hasOwn(table, seg)) table[seg] = {}
        const next = table[seg]
        table = tableArrays.has(next) && i < path.length - 1 ? next.at(-1) : next
        fail(isMap(table))
      }
      if (isArr) {
        const leaf = path.at(-1)
        // Only [[...]] can create an appendable array. Even a literal [] is closed.
        if (!Object.hasOwn(table, leaf)) {
          table[leaf] = []
          tableArrays.add(table[leaf])
        }
        fail(tableArrays.has(table[leaf]))
        const item = {}
        table[leaf].push(item); table = item
      } else { fail(!declared.has(table)); declared.add(table) }
      continue
    }
    const pair = /^([\w-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*=\s*(.+)$/.exec(body)
    fail(pair)
    const key = /^['"]/.test(pair[1]) ? quoted(pair[1], false) : pair[1]
    safeKey(key); fail(!Object.hasOwn(table, key))
    table[key] = scalar(pair[2], false)
  }
  return { root }
}

// F-06 & F-07: top-level YAML sequence parser for Aider (apostrophe-safe, zero continue leakage).
export function parseYamlSeq(source) {
  fail(!/[\t\u0085\u2028\u2029]|(?:^|\n) *[^\S \r\n]/u.test(source))
  const lines = []
  for (const chunk of source.split('\n')) {
    const raw = stripComment(chunk.replace(/\r$/, ''), true), body = raw.trimStart(), depth = raw.length - body.length
    if (!body) continue
    if (/^-(?: |$)/.test(body)) {
      lines.push({ depth, item: true })
      const rest = body.slice(1).trimStart()
      if (rest) lines.push({ depth: raw.length - rest.length, body: rest })
    } else lines.push({ depth, body })
  }
  let idx = 0
  const block = (depth, level) => {
    fail(level <= 64)
    const seq = Boolean(lines[idx].item), node = seq ? [] : {}
    while (idx < lines.length && lines[idx].depth === depth && Boolean(lines[idx].item) === seq) {
      const line = lines[idx++]
      if (seq) { fail(lines[idx]?.depth > depth); node.push(block(lines[idx].depth, level + 1)); continue }
      const m = /^([A-Za-z_][\w.-]*|"(?:[^"\\]|\\.)*"):(?: +(.+))?$/.exec(line.body)
      if (!m && level && !Object.keys(node).length && !line.body.includes(': ')) return scalar(line.body, true)
      fail(m)
      const isQuoted = m[1].startsWith('"'), key = isQuoted ? quoted(m[1], true) : m[1]
      safeKey(key); fail(isQuoted || !['<<', 'null', 'false', 'true'].includes(key)); fail(!Object.hasOwn(node, key))
      const next = lines[idx], child = next && (next.depth > depth || (next.depth === depth && next.item))
      fail(!m[2] || !next || next.depth <= depth)
      node[key] = m[2] ? scalar(m[2], true) : child ? block(next.depth, level + 1) : null
    }
    return node
  }
  if (!lines.length) return { root: [] }
  fail(lines[0].depth === 0 && lines[0].item)
  const root = block(0, 0)
  fail(idx === lines.length && Array.isArray(root))
  return { root }
}
