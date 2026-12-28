/** A-03: Zero-dep fail-closed validator for canonical Smart Flash `cordis.patch.yml`. */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SMART_FLASH_NAME_RE = /^(?:@[^/\s]+\/)?dsh-smart-flash$/
const LEGACY_SIM_RE = /(?:^|\/)smart-flash-simulation$/
const RESERVED_START_RE = /^[&*!@`%?|>]/
const isSeqLine = (text) => text === '-' || /^-\s/.test(text)
const skipWs = (s, i) => { while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++; return i }

function yamlErr(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function stripComment(line, lineNo) {
  let q = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (q === '"') {
      if (ch === '\\') { if (i + 1 >= line.length) throw yamlErr('INVALID_YAML', `unterminated escape on line ${lineNo}`); i++ }
      else if (ch === '"') q = ''
    } else if (q === '\'') {
      if (ch === '\'') { if (line[i + 1] === '\'') i++; else q = '' }
    } else if (ch === '\'' || ch === '"') q = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i)
  }
  if (q) throw yamlErr('INVALID_YAML', `unterminated quote on line ${lineNo}`)
  return line
}

function tokenizeLines(yaml) {
  const lines = []
  let sawContent = false, sawDocStart = false, sawDocEnd = false
  const rawLines = yaml.split(/\r?\n/)
  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1, raw = rawLines[i]
    if (/^[ ]*\t/.test(raw)) throw yamlErr('INVALID_YAML', `tab indentation on line ${lineNo}`)
    const clean = stripComment(raw, lineNo).replace(/[ \t]+$/, '')
    const trimmed = clean.trimStart()
    if (!trimmed) continue
    if (sawDocEnd) throw yamlErr('MULTI_DOCUMENT_YAML', `unexpected content after document end on line ${lineNo}`)
    if (/^---(?:\s|$)/.test(trimmed)) {
      if (sawContent || sawDocStart || trimmed.slice(3).trim()) throw yamlErr('MULTI_DOCUMENT_YAML', `multiple YAML documents on line ${lineNo}`)
      sawDocStart = true; continue
    }
    if (/^\.\.\.(?:\s|$)/.test(trimmed)) {
      if ((!sawContent && !sawDocStart) || trimmed.slice(3).trim()) throw yamlErr('INVALID_YAML', `invalid document end on line ${lineNo}`)
      sawDocEnd = true; continue
    }
    if (trimmed.startsWith('%')) throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `YAML directives unsupported on line ${lineNo}`)
    sawContent = true
    lines.push({ indent: clean.length - trimmed.length, text: trimmed, lineNo })
  }
  return lines
}

function parseQuoted(s, pos, lineNo) {
  const quote = s[pos]
  let i = pos + 1, out = ''
  if (quote === '\'') {
    while (i < s.length) {
      if (s[i] === '\'') { if (s[i + 1] === '\'') { out += '\''; i += 2; continue } return { value: out, next: i + 1 } }
      out += s[i++]
    }
    throw yamlErr('INVALID_YAML', `unterminated single quote on line ${lineNo}`)
  }
  while (i < s.length) {
    const ch = s[i++]
    if (ch === '"') return { value: out, next: i }
    if (ch !== '\\') { out += ch; continue }
    if (i >= s.length) throw yamlErr('INVALID_YAML', `unterminated escape on line ${lineNo}`)
    const esc = s[i++]
    if (esc === '"' || esc === '\\' || esc === '/') out += esc
    else if (esc === 'n') out += '\n'
    else if (esc === 'r') out += '\r'
    else if (esc === 't') out += '\t'
    else if (esc === 'u' && /^[0-9a-fA-F]{4}/.test(s.slice(i, i + 4))) { out += String.fromCharCode(parseInt(s.slice(i, i + 4), 16)); i += 4 }
    else throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `unsupported escape \\${esc} on line ${lineNo}`)
  }
  throw yamlErr('INVALID_YAML', `unterminated double quote on line ${lineNo}`)
}

function parsePlainScalar(raw, lineNo) {
  const s = raw.trim()
  if (!s) throw yamlErr('INVALID_YAML', `empty scalar on line ${lineNo}`)
  if (RESERVED_START_RE.test(s) || /(?:^|\s)[&*][^\s]+/.test(s)) throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `unsupported YAML scalar on line ${lineNo}`)
  if (s === 'null' || s === '~') return null
  if (s === 'true') return true
  if (s === 'false') return false
  return /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s) ? Number(s) : s
}

function parseFlowKey(s, pos, lineNo) {
  const i = skipWs(s, pos)
  if (i >= s.length) throw yamlErr('INVALID_YAML', `expected key on line ${lineNo}`)
  if (s[i] === '\'' || s[i] === '"') {
    const q = parseQuoted(s, i, lineNo), after = skipWs(s, q.next)
    if (s[after] !== ':') throw yamlErr('INVALID_YAML', `expected ':' after key on line ${lineNo}`)
    if (q.value === '<<') throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `merge key unsupported on line ${lineNo}`)
    return { key: q.value, next: after + 1 }
  }
  if (RESERVED_START_RE.test(s[i])) throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `unsupported key syntax on line ${lineNo}`)
  let j = i
  while (j < s.length && !':,{}[]'.includes(s[j])) j++
  if (s[j] !== ':') throw yamlErr('INVALID_YAML', `expected ':' in flow mapping on line ${lineNo}`)
  const key = s.slice(i, j).trim()
  if (!key) throw yamlErr('INVALID_YAML', `empty mapping key on line ${lineNo}`)
  if (key === '<<') throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `merge key unsupported on line ${lineNo}`)
  return { key, next: j + 1 }
}

function parseFlowVal(s, pos, lineNo, inFlow) {
  let i = skipWs(s, pos)
  if (i >= s.length) throw yamlErr('INVALID_YAML', `unexpected end of flow value on line ${lineNo}`)
  const ch = s[i]
  if (ch === '\'' || ch === '"') return parseQuoted(s, i, lineNo)
  if (ch === '[') {
    const arr = []
    i = skipWs(s, i + 1)
    if (s[i] === ']') return { value: arr, next: i + 1 }
    while (i < s.length) {
      const el = parseFlowVal(s, i, lineNo, true)
      arr.push(el.value); i = skipWs(s, el.next)
      if (s[i] === ']') return { value: arr, next: i + 1 }
      if (s[i] !== ',') throw yamlErr('INVALID_YAML', `expected ',' or ']' on line ${lineNo}`)
      i = skipWs(s, i + 1)
      if (s[i] === ']') return { value: arr, next: i + 1 }
    }
    throw yamlErr('INVALID_YAML', `unclosed '[' on line ${lineNo}`)
  }
  if (ch === '{') {
    const map = new Map()
    i = skipWs(s, i + 1)
    if (s[i] === '}') return { value: map, next: i + 1 }
    while (i < s.length) {
      const k = parseFlowKey(s, i, lineNo)
      if (map.has(k.key)) throw yamlErr('DUPLICATE_YAML_KEY', `duplicate key '${k.key}' on line ${lineNo}`)
      const v = parseFlowVal(s, k.next, lineNo, true)
      map.set(k.key, v.value); i = skipWs(s, v.next)
      if (s[i] === '}') return { value: map, next: i + 1 }
      if (s[i] !== ',') throw yamlErr('INVALID_YAML', `expected ',' or '}' on line ${lineNo}`)
      i = skipWs(s, i + 1)
      if (s[i] === '}') return { value: map, next: i + 1 }
    }
    throw yamlErr('INVALID_YAML', `unclosed '{' on line ${lineNo}`)
  }
  if (RESERVED_START_RE.test(ch)) throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `unsupported YAML syntax '${ch}' on line ${lineNo}`)
  if (!inFlow) {
    if (/[{}\[\]]/.test(s.slice(i)) || /:\s|:$/.test(s.slice(i))) throw yamlErr('INVALID_YAML', `malformed inline scalar on line ${lineNo}`)
    return { value: parsePlainScalar(s.slice(i), lineNo), next: s.length }
  }
  let j = i
  while (j < s.length && !',]}[{'.includes(s[j])) j++
  const raw = s.slice(i, j).trim()
  if (!raw || /:\s|:$/.test(raw)) throw yamlErr('INVALID_YAML', `malformed flow scalar on line ${lineNo}`)
  return { value: parsePlainScalar(raw, lineNo), next: j }
}

function parseInlineValue(text, lineNo) {
  const res = parseFlowVal(text, 0, lineNo, false)
  if (skipWs(text, res.next) !== text.length) throw yamlErr('INVALID_YAML', `unexpected trailing tokens on line ${lineNo}`)
  return res.value
}

function splitBlockKeyValue(text, lineNo) {
  if (text[0] === '\'' || text[0] === '"') {
    const q = parseQuoted(text, 0, lineNo), after = skipWs(text, q.next)
    if (text[after] !== ':' || (after + 1 < text.length && !/\s/.test(text[after + 1]))) return null
    if (q.value === '<<') throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `merge key unsupported on line ${lineNo}`)
    return { key: q.value, rest: text.slice(after + 1).trim() }
  }
  if (RESERVED_START_RE.test(text[0])) throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `unsupported YAML syntax '${text[0]}' on line ${lineNo}`)
  for (let i = 0; i < text.length; i++) {
    if ('{[\'"'.includes(text[i])) return null
    if (text[i] === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      const key = text.slice(0, i).trim()
      if (!key) throw yamlErr('INVALID_YAML', `empty mapping key on line ${lineNo}`)
      if (key === '<<') throw yamlErr('UNSUPPORTED_YAML_SYNTAX', `merge key unsupported on line ${lineNo}`)
      return { key, rest: text.slice(i + 1).trim() }
    }
  }
  return null
}

function parseBlock(lines, idx) {
  return isSeqLine(lines[idx].text) ? parseSeq(lines, idx, lines[idx].indent) : parseMap(lines, idx, lines[idx].indent)
}

function parseSeq(lines, idx, seqIndent) {
  const arr = []
  while (idx < lines.length && lines[idx].indent === seqIndent && isSeqLine(lines[idx].text)) {
    const line = lines[idx++], afterDash = line.text.slice(1)
    const leadSpaces = afterDash.length - afterDash.trimStart().length, trimmed = afterDash.trim()
    if (!trimmed) {
      if (idx < lines.length && lines[idx].indent > seqIndent) { const c = parseBlock(lines, idx); arr.push(c.value); idx = c.next }
      else arr.push(null)
      continue
    }
    const itemCol = seqIndent + 1 + leadSpaces
    if (trimmed[0] === '{' || trimmed[0] === '[') {
      arr.push(parseInlineValue(trimmed, line.lineNo))
      if (idx < lines.length && lines[idx].indent > seqIndent) throw yamlErr('INVALID_YAML', `unexpected indentation on line ${lines[idx].lineNo}`)
      continue
    }
    if (isSeqLine(trimmed)) {
      const sub = [{ indent: itemCol, text: trimmed, lineNo: line.lineNo }]
      while (idx < lines.length && lines[idx].indent > seqIndent) sub.push(lines[idx++])
      const c = parseSeq(sub, 0, itemCol)
      if (c.next !== sub.length) throw yamlErr('INVALID_YAML', `invalid nested sequence on line ${sub[c.next].lineNo}`)
      arr.push(c.value); continue
    }
    const kv = splitBlockKeyValue(trimmed, line.lineNo)
    if (kv) { const c = parseMap(lines, idx, itemCol, { kv, lineNo: line.lineNo }); arr.push(c.value); idx = c.next; continue }
    arr.push(parseInlineValue(trimmed, line.lineNo))
    if (idx < lines.length && lines[idx].indent > seqIndent) throw yamlErr('INVALID_YAML', `unexpected indentation on line ${lines[idx].lineNo}`)
  }
  return { value: arr, next: idx }
}

function parseMap(lines, idx, mapIndent, firstEntry) {
  const map = new Map()
  const add = (kv, lineNo, nextIdx) => {
    if (map.has(kv.key)) throw yamlErr('DUPLICATE_YAML_KEY', `duplicate key '${kv.key}' on line ${lineNo}`)
    if (kv.rest) {
      map.set(kv.key, parseInlineValue(kv.rest, lineNo))
      if (nextIdx < lines.length && lines[nextIdx].indent > mapIndent) throw yamlErr('INVALID_YAML', `unexpected indentation on line ${lines[nextIdx].lineNo}`)
      return nextIdx
    }
    if (nextIdx < lines.length && (lines[nextIdx].indent > mapIndent || (lines[nextIdx].indent === mapIndent && isSeqLine(lines[nextIdx].text)))) {
      const c = parseBlock(lines, nextIdx); map.set(kv.key, c.value); return c.next
    }
    map.set(kv.key, null); return nextIdx
  }
  if (firstEntry) idx = add(firstEntry.kv, firstEntry.lineNo, idx)
  while (idx < lines.length && lines[idx].indent === mapIndent) {
    if (isSeqLine(lines[idx].text)) throw yamlErr('INVALID_YAML', `unexpected sequence item on line ${lines[idx].lineNo}`)
    const kv = splitBlockKeyValue(lines[idx].text, lines[idx].lineNo)
    if (!kv) throw yamlErr('INVALID_YAML', `expected mapping key on line ${lines[idx].lineNo}`)
    idx = add(kv, lines[idx].lineNo, idx + 1)
  }
  return { value: map, next: idx }
}

function validateAuxConfig(item, errors, isSlot = false) {
  let ok = true
  for (const k of item.keys()) {
    if (k !== 'id' && k !== 'config') {
      errors.push({ code: 'AUXILIARY_CANDIDATES_NOT_EMPTY', message: `unexpected key '${k}' on auxiliary-model entry` })
      ok = false
    }
  }
  const cfg = item.get('config')
  if (!(cfg instanceof Map)) {
    if (isSlot) return ok
    errors.push({ code: 'AUXILIARY_CANDIDATES_NOT_EMPTY', message: 'auxiliary-model must enforce config.candidates: []' })
    return false
  }
  if (!isSlot || cfg.has('candidates')) {
    const c = cfg.get('candidates')
    if (!Array.isArray(c) || c.length !== 0) {
      errors.push({ code: 'AUXILIARY_CANDIDATES_NOT_EMPTY', message: 'auxiliary-model must enforce config.candidates: []' })
      ok = false
    }
  }
  if (cfg.has('model')) {
    const m = cfg.get('model')
    const allowed = isSlot ? (m === 'auxiliary' || m === 'automatic') : m === 'automatic'
    if (!allowed) {
      errors.push({ code: 'AUXILIARY_MODEL_OVERRIDE', message: 'auxiliary-model config.model must not override paid billing target' })
      ok = false
    }
  }
  for (const k of cfg.keys()) {
    if (k !== 'candidates' && k !== 'model') {
      errors.push({ code: 'UNSUPPORTED_YAML_SYNTAX', message: `unexpected key '${k}' in auxiliary-model config` })
      ok = false
    }
  }
  return ok
}

export function verifyCordisPatchContent(yaml) {
  if (typeof yaml !== 'string' || !yaml.trim()) {
    return { ok: false, mountedIds: [], auxiliaryGuarded: false, errors: [{ code: 'EMPTY_PATCH', message: 'cordis.patch.yml is empty' }] }
  }
  let doc
  try {
    const lines = tokenizeLines(yaml)
    if (!lines.length) return { ok: false, mountedIds: [], auxiliaryGuarded: false, errors: [{ code: 'EMPTY_PATCH', message: 'cordis.patch.yml is empty' }] }
    if (lines.length === 1 && (lines[0].text[0] === '[' || lines[0].text[0] === '{')) doc = parseInlineValue(lines[0].text, lines[0].lineNo)
    else {
      const parsed = parseBlock(lines, 0)
      if (parsed.next !== lines.length) throw yamlErr('INVALID_YAML', `unexpected indentation or token on line ${lines[parsed.next].lineNo}`)
      doc = parsed.value
    }
  } catch (err) {
    return { ok: false, mountedIds: [], auxiliaryGuarded: false, errors: [{ code: err?.code ?? 'INVALID_YAML', message: String(err?.message ?? err) }] }
  }
  if (!Array.isArray(doc) || !doc.length) {
    return { ok: false, mountedIds: [], auxiliaryGuarded: false, errors: [{ code: 'INVALID_YAML', message: 'cordis.patch.yml root must be a non-empty list' }] }
  }
  const errors = [], mountedIds = []
  let auxEntries = 0, auxBad = false, insertBlocks = 0
  const checkEntry = (entry, inInsert) => {
    const id = typeof entry.get('id') === 'string' ? entry.get('id') : ''
    const name = typeof entry.get('name') === 'string' ? entry.get('name') : ''
    if (id.trim() === 'smart-flash-simulation' || LEGACY_SIM_RE.test(name.trim())) {
      errors.push({ code: 'LEGACY_SIMULATION_ID', message: 'must not mount legacy smart-flash-simulation' })
    } else if (inInsert && SMART_FLASH_NAME_RE.test(name) && id === 'smart-flash-subscriptions') {
      mountedIds.push(id)
    }
    if (id === 'auxiliary-model' && inInsert) {
      errors.push({ code: 'MISSING_AUXILIARY_MODEL_GUARD', message: 'patch the existing auxiliary-model at the top level' })
    } else if (id === 'auxiliary-model') {
      auxEntries++
      if (auxEntries > 1) { auxBad = true; errors.push({ code: 'DUPLICATE_YAML_KEY', message: 'duplicate auxiliary-model entry' }) }
      if (!validateAuxConfig(entry, errors, false)) auxBad = true
    } else if (id.startsWith('auxiliary-model-') && !validateAuxConfig(entry, errors, true)) {
      auxBad = true
    }
  }
  for (const item of doc) {
    if (!(item instanceof Map) || !item.size) { errors.push({ code: 'INVALID_YAML', message: 'top-level patch item must be a mapping' }); continue }
    if (item.has('insert')) {
      if (item.size > 1) { errors.push({ code: 'INVALID_YAML', message: 'insert item must not include sibling keys' }); continue }
      insertBlocks++
      if (insertBlocks > 1) errors.push({ code: 'DUPLICATE_YAML_KEY', message: 'duplicate insert block' })
      const inserted = item.get('insert')
      if (!Array.isArray(inserted) || !inserted.every((ch) => ch instanceof Map)) {
        errors.push({ code: 'INVALID_YAML', message: 'insert must be a list of plugin mappings' }); continue
      }
      for (const ch of inserted) checkEntry(ch, true)
      continue
    }
    if (!item.has('id')) { errors.push({ code: 'INVALID_YAML', message: 'top-level patch item must declare insert or id' }); continue }
    checkEntry(item, false)
  }
  if (!mountedIds.length) errors.push({ code: 'MISSING_SMART_FLASH_MOUNT', message: 'must insert dsh-smart-flash as smart-flash-subscriptions' })
  if (mountedIds.length > 1) errors.push({ code: 'DUPLICATE_YAML_KEY', message: 'duplicate smart-flash-subscriptions mount' })
  if (!auxEntries) errors.push({ code: 'MISSING_AUXILIARY_MODEL_GUARD', message: 'must include - id: auxiliary-model with candidates: []' })
  return { ok: errors.length === 0, mountedIds, auxiliaryGuarded: errors.length === 0 && auxEntries === 1 && !auxBad, errors }
}

export const verifyCordisPatchFile = (filePath) => verifyCordisPatchContent(readFileSync(filePath, 'utf8'))

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.argv[2]) { console.error('Usage: node verify-cordis-patch.mjs <cordis.patch.yml>'); process.exit(2) }
  const res = verifyCordisPatchFile(process.argv[2])
  console.log(JSON.stringify(res, null, 2)); process.exit(res.ok ? 0 : 1)
}
