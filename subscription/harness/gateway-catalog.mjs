import { isModelId } from './gateway-target.mjs'

const core = ['chat', 'responses', 'messages']
const positive = n => Number.isSafeInteger(n) && n > 0
const record = value => value && typeof value === 'object' && !Array.isArray(value)

function publicCapabilities(row, wires, mounted) {
  const source = row.capabilities
  const tools = source.toolWires
  const toolWires = wires.filter(w => mounted.toolWires.includes(w) &&
    (tools === undefined || (Array.isArray(tools) && tools.includes(w))))
  const caps = { wires, toolWires }
  const all = predicate => wires.every(w => mounted.toolWires.includes(w) && predicate(row.policy?.[w] ?? {}, w))
  if (typeof source.streaming === 'boolean') caps.streaming = source.streaming
  if (typeof source.reasoning === 'boolean') {
    caps.reasoning = source.reasoning && all((policy, wire) => wire === 'chat'
      ? ['reasoning', 'reasoning_content'].includes(policy.reasoningField)
      : policy.thinkingModes?.some(mode => mode !== 'disabled') === true)
  }
  for (const format of ['json_object', 'json_schema']) {
    if (typeof source[format] === 'boolean') {
      caps[format] = source[format] && all(policy => policy.responseFormats?.includes(format) === true)
    }
  }
  if (typeof source.parallel_tool_calls === 'boolean') {
    caps.parallel_tool_calls = source.parallel_tool_calls && all((policy, wire) =>
      toolWires.includes(wire) && policy.parallelToolCalls === true)
  }
  return caps
}

function project(row, wires, mounted) {
  const model = { id: row.id, object: 'model', created: positive(row.created) ? row.created : 0, owned_by: 'smart-flash' }
  if (positive(row.contextWindow)) model.context_window = row.contextWindow
  if (positive(row.maxOutputTokens)) model.max_output_tokens = row.maxOutputTokens
  if (typeof row.images === 'boolean') {
    const modalities = row.images ? ['text', 'image'] : ['text']
    model.input_modalities = modalities
    model.architecture = { input_modalities: [...modalities] }
  }
  if (row.capabilities) model.capabilities = publicCapabilities(row, wires, mounted)
  return model
}

// One exact identity per scope. A duplicate invalidates all occurrences, including a third.
export function createGatewayCatalog(rows, mounted) {
  if (!Array.isArray(rows)) throw new TypeError('Invalid model catalogue')
  const seen = new Set(), catalog = new Map()
  for (const item of rows) {
    const row = typeof item === 'string' ? { id: item } : item
    if (!record(row) || !isModelId(row.id)) continue
    const { id, capabilities } = row
    if (seen.has(id)) {
      catalog.delete(id)
      continue
    }
    seen.add(id)
    if (capabilities !== undefined && !record(capabilities)) continue
    const allowed = capabilities?.wires === undefined ? core : capabilities.wires
    if (!Array.isArray(allowed)) continue
    const wires = core.filter(wire => allowed.includes(wire))
    if (allowed.includes('gemini') && mounted.toolWires.includes('gemini') && !id.includes('/')) wires.push('gemini')
    if (wires.length) catalog.set(id, { row, wires, model: project(row, wires, mounted) })
  }
  return catalog
}
