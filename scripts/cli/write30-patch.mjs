import { isDeepStrictEqual as same } from 'node:util'
import { isWrite30, renderWrite30Recipe, write30Intent } from '../../subscription/harness/templates/write30-recipes.mjs'
import { MAX_BYTES, Write30Error, fail, isMap, parseJson, parseToml, parseYamlSeq, stripJsoncComments } from './write30-parse.mjs'

export { MAX_BYTES, Write30Error, parseJson, parseToml, parseYamlSeq }

// Compare the entire provider, including the protocol, endpoint and token limits.
export function isPreviousZedProvider(actual, expected) {
  const model = expected.available_models?.[0]
  if (expected.available_models?.length !== 1 || !model?.capabilities) return false
  const { parallel_tool_calls, prompt_cache_key, ...capabilities } = model.capabilities
  return parallel_tool_calls === false && prompt_cache_key === false &&
    same(actual, { ...expected, available_models: [{ ...model, capabilities }] })
}

// Used only after the gateway has checked the saved entry. The normal CLI still refuses a mismatch.
// The JSONC parser preserves offsets and decodes escaped field names, including an escaped "images".
export function enableModelImages(bytes, id, wire) {
  const text = bytes.toString('utf8'), bom = text.startsWith('\uFEFF') ? 1 : 0
  const starts = new WeakMap()
  const { root, offsets } = parseJson(text.slice(bom), id, (parent, key, at) => {
    if (key === (id === 'zed' ? 'images' : 'input')) starts.set(parent, at + bom)
  })
  if (id === 'openclaw') {
    const model = root.models?.providers?.['smart-flash']?.models?.[0]
    if (!same(model?.input, ['text'])) return
    const start = starts.get(model), close = offsets.get(model.input) + bom
    fail(text[start] === '[' && text[close] === ']', 'CONFIG_CHANGED')
    const at = text.slice(0, close).trimEnd().length
    const gap = text.slice(start + 1, at).match(/^\s*/)[0]
    return Buffer.from(text.slice(0, at) + ',' + gap + '"image"' + text.slice(at))
  }
  const bucket = wire === 'messages' ? 'anthropic_compatible' : 'openai_compatible'
  const caps = root.language_models?.[bucket]?.smart_flash?.available_models?.[0]?.capabilities
  if (caps?.images !== false) return
  const at = starts.get(caps)
  fail(at !== undefined && text.startsWith('false', at), 'CONFIG_CHANGED')
  return Buffer.from(text.slice(0, at) + 'true' + text.slice(at + 5))
}

function appendJsonFields(text, id, closeAt, anchor, fields, depth, nl) {
  const noComments = id === 'zed' ? stripJsoncComments(text) : text
  let at = closeAt
  while (at > 0 && /[ \t\r\n]/.test(text[at - 1])) at--
  if (text[at - 1] === '{') at = closeAt
  const pad = '  '.repeat(depth)
  const compact = !text.trimEnd().includes('\n')
  const member = compact ? JSON.stringify(fields).slice(1, -1)
    : JSON.stringify(fields, null, 2).slice(1, -1).trimEnd().replaceAll('\n', nl + pad)
  const tail = (!compact && at === closeAt ? nl + pad : '') + text.slice(at)
  if (!Object.keys(anchor).length) return text.slice(0, at) + member + tail
  let lastCode = closeAt - 1
  while (lastCode >= 0 && /[ \t\r\n]/.test(noComments[lastCode])) lastCode--
  return noComments[lastCode] === ','
    ? text.slice(0, at) + member + tail
    : text.slice(0, lastCode + 1) + ',' + text.slice(lastCode + 1, at) + member + tail
}

function patchJson(source, id, recipe, nl, fresh) {
  const pairs = recipe.operation === 'insert-multi'
    ? recipe.ownedPaths.map(p => [p, recipe.value[p]]) : [[recipe.ownedPath, recipe.value]]
  if (fresh) {
    const out = {}
    for (const [path, val] of pairs) {
      let cur = out
      const parts = path.split('.')
      for (const k of parts.slice(0, -1)) cur = (cur[k] ??= {})
      cur[parts.at(-1)] = val
    }
    return { text: JSON.stringify(out, null, 2).replaceAll('\n', nl) + nl, expected: out,
      jsonAdded: pairs.map(([path]) => path.split('.')[0]) }
  }
  const { root: initial, offsets } = parseJson(source, id)
  if (id === 'openclaw') {
    fail(!Object.hasOwn(initial, '$include'), 'CONFIG_CONFLICT')
    if (isMap(initial.models)) {
      fail(!Object.hasOwn(initial.models, '$include') && initial.models.mode !== 'replace', 'CONFIG_CONFLICT')
      if (isMap(initial.models.providers)) fail(!Object.hasOwn(initial.models.providers, '$include'), 'CONFIG_CONFLICT')
    }
  }
  const pending = []
  for (const [path, val] of pairs) {
    let cur = initial, exists = true
    const parts = path.split('.')
    for (const k of parts.slice(0, -1)) {
      if (!Object.hasOwn(cur, k)) { exists = false; break }
      fail(isMap(cur[k]), 'CONFIG_CONFLICT')
      cur = cur[k]
    }
    if (exists && Object.hasOwn(cur, parts.at(-1))) {
      const current = cur[parts.at(-1)]
      if (id === 'zed' && isPreviousZedProvider(current, val)) {
        const capabilities = current.available_models[0].capabilities
        const fields = { parallel_tool_calls: false, prompt_cache_key: false }
        const text = appendJsonFields(source, id, offsets.get(capabilities), capabilities, fields, parts.length + 3, nl)
        Object.assign(capabilities, fields)
        return { text, expected: initial, old: true }
      }
      fail(same(current, val), 'CONFIG_CONFLICT')
    } else pending.push([path, val])
  }
  if (!pending.length) return undefined
  // Only prefixes actually inserted by this write belong to the panel connection.
  const jsonAdded = []
  let text = source, expected = initial
  for (const [path, val] of pending) {
    const doc = parseJson(text, id), parts = path.split('.')
    let anchor = doc.root, depth = 0
    while (depth < parts.length - 1 && Object.hasOwn(anchor, parts[depth])) { anchor = anchor[parts[depth]]; depth++ }
    jsonAdded.push(parts.slice(0, depth + 1).join('.'))
    let nested = val
    for (let i = parts.length - 1; i > depth; i--) nested = { [parts[i]]: nested }
    text = appendJsonFields(text, id, doc.offsets.get(anchor), anchor, { [parts[depth]]: nested }, depth, nl)
    anchor[parts[depth]] = nested
    expected = doc.root
  }
  return { text, expected, jsonAdded }
}

function patchToml(source, recipe, nl) {
  const { root } = parseToml(source), empty = Object.keys(root).length === 0
  if (!empty) fail(root.schema_version === 4, 'CONFIG_CONFLICT')
  let cur = root
  for (const seg of ['providers', 'models', 'custom']) {
    if (Object.hasOwn(cur, seg)) { fail(isMap(cur[seg]), 'CONFIG_CONFLICT'); cur = cur[seg] }
    else cur = (cur[seg] = {})
  }
  if (Object.hasOwn(cur, 'smart_flash')) {
    fail(same(cur.smart_flash, recipe.value), 'CONFIG_CONFLICT')
    return undefined
  }
  cur.smart_flash = recipe.value
  if (empty) root.schema_version = 4
  const rows = Object.entries(recipe.value).map(([k, v]) => k + ' = ' + JSON.stringify(v))
  const block = (empty ? ['schema_version = 4', '', '[providers.models.custom.smart_flash]', ...rows]
    : ['[providers.models.custom.smart_flash]', ...rows]).join(nl) + nl
  const sep = !source ? '' : source.endsWith(nl + nl) ? '' : source.endsWith(nl) ? nl : nl + nl
  return { text: source + sep + block, expected: root }
}

function patchYaml(source, recipe, nl) {
  const { root } = parseYamlSeq(source), seen = new Set()
  for (const item of root) {
    fail(isMap(item) && typeof item.name === 'string', 'CONFIG_CONFLICT')
    if (item.name === recipe.value.name) {
      fail(!seen.has(item.name) && same(item, recipe.value), 'CONFIG_CONFLICT')
      seen.add(item.name)
    }
  }
  if (seen.has(recipe.value.name)) return undefined
  const sep = !source || source.endsWith(nl) ? '' : nl
  return { text: source + sep + recipe.snippet.replaceAll('\n', nl) + nl, expected: [...root, recipe.value] }
}

export function planWrite30Patch(original, id, opts = {}) {
  const recipe = renderWrite30Recipe(id, opts)
  const intent = write30Intent(id, recipe)
  const fresh = original === undefined
  const data = fresh ? Buffer.alloc(0) : Buffer.isBuffer(original) ? original : Buffer.from(original)
  try {
    fail(data.length <= MAX_BYTES)
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '', source = raw.slice(bom.length)
    fail(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\uFEFF]|\r(?!\n)/.test(source))
    const nl = source.includes('\r\n') ? '\r\n' : '\n'
    fail(nl === '\n' || !/(?<!\r)\n/.test(source))
    const parser = { json: parseJson, toml: parseToml, yaml: parseYamlSeq }[intent.format]
    const patched = intent.format === 'json' ? patchJson(source, id, recipe, nl, fresh)
      : intent.format === 'toml' ? patchToml(source, recipe, nl)
      : patchYaml(source, recipe, nl)
    if (!patched) return { status: 'unchanged', bytes: data, intent }
    const bytes = Buffer.from(bom + patched.text, 'utf8')
    fail(bytes.length <= MAX_BYTES && same(parser(patched.text, id).root, patched.expected))
    return { status: fresh ? 'created' : 'updated', bytes, intent, ...(patched.jsonAdded && { jsonAdded: patched.jsonAdded }), ...(patched.old && { old: true }) }
  } catch (err) {
    if (err instanceof Write30Error) throw err
    throw new Write30Error('CONFIG_INVALID', err?.message ?? 'CONFIG_INVALID')
  }
}

// F-02 & F-04: O(1)/O(k) single-parse extraction from the owned Smart Flash entry only (full 16-digit safe ints).
export function extractWrite30Sizes(id, wire, bytes, model) {
  if (!isWrite30(id)) return {}
  const okInt = v => Number.isSafeInteger(v) && v >= 1 ? v : undefined
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).replace(/^\uFEFF/, '')
    if (id === 'zed') {
      const m = parseJson(text, id).root.language_models?.[wire === 'messages' ? 'anthropic_compatible' : 'openai_compatible']
        ?.smart_flash?.available_models?.[0]
      return { ...(okInt(m?.max_tokens) && { contextWindow: m.max_tokens }), ...(okInt(m?.max_output_tokens) && { maxOutputTokens: m.max_output_tokens }) }
    }
    if (id === 'openclaw') {
      const m = parseJson(text, id).root.models?.providers?.['smart-flash']?.models?.[0]
      return { ...(okInt(m?.contextWindow) && { contextWindow: m.contextWindow }), ...(okInt(m?.maxTokens) && { maxOutputTokens: m.maxTokens }) }
    }
    if (id === 'nanobot') {
      const m = parseJson(text, id).root.modelPresets?.smart_flash
      return { ...(okInt(m?.contextWindowTokens) && { contextWindow: m.contextWindowTokens }), ...(okInt(m?.maxTokens) && { maxOutputTokens: m.maxTokens }) }
    }
    if (id === 'zeroclaw') {
      const m = parseToml(text).root.providers?.models?.custom?.smart_flash
      return { ...(okInt(m?.context_window) && { contextWindow: m.context_window }), ...(okInt(m?.max_tokens) && { maxOutputTokens: m.max_tokens }) }
    }
    const targetName = model ? 'openai/' + model : undefined
    const m = parseYamlSeq(text).root.find(item => targetName ? item?.name === targetName : typeof item?.name === 'string' && item.name.startsWith('openai/'))
    return { ...(okInt(m?.extra_params?.max_tokens) && { maxOutputTokens: m.extra_params.max_tokens }) }
  } catch { return {} }
}
