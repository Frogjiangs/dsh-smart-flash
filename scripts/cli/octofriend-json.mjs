// Octofriend rewrites JSON to JSON5 on first use. Accept the forms its writer emits
// and keep original character offsets so a connection edit never reprints user data.
import { mapping, safeKey, valid } from './config-blocks.mjs'

function string(token) {
  if (token[0] === '"') return JSON.parse(token)
  const inner = token.slice(1, -1).replace(/\\.|"/g, s => s === "\\'" ? "'" : s === '"' ? '\\"' : s)
  return JSON.parse('"' + inner + '"')
}

export function parseOctofriend(source) {
  const tokens = /\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_$][\w$]*|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/uy
  const offsets = new WeakMap(), nodes = new WeakMap()
  let pos = 0, start, token
  function read() {
    while (pos < source.length) {
      start = pos
      const match = tokens.exec(source)
      valid(match && match.index === pos)
      pos = tokens.lastIndex
      token = match[0]
      if (!/^\s|^\//.test(token)) return
    }
    start = pos
    token = undefined
  }

  function value(depth) {
    valid(depth < 80 && token !== undefined)
    if (token !== '{' && token !== '[') {
      if (/^['"]/.test(token)) return string(token)
      const scalar = JSON.parse(token)
      valid(typeof scalar !== 'number' || Number.isFinite(scalar))
      return scalar
    }
    const array = token === '[', last = array ? ']' : '}', open = start
    const result = array ? [] : {}, kids = new Map()
    let offset = pos
    read()
    while (token !== last) {
      const from = start
      let key = kids.size
      if (!array) {
        valid(token !== undefined && /^['"A-Za-z_$]/.test(token))
        key = /^['"]/.test(token) ? string(token) : token
        safeKey(key)
        valid(!kids.has(key))
        read()
        valid(token === ':')
        read()
      }
      result[key] = value(depth + 1)
      offset = pos
      read()
      kids.set(key, { start: from, end: offset, comma: token === ',' ? start : undefined })
      if (token === last) break
      valid(token === ',')
      read()
    }
    // Insert before any trailing comma and its surrounding whitespace or comments.
    offsets.set(result, offset)
    nodes.set(result, { open, close: start, kids })
    return result
  }
  read()
  const root = value(0)
  read()
  valid(mapping(root) && token === undefined)
  return { root, offsets, nodes, json5: true }
}
