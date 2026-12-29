import { invalid, normalizeResponseFormat, normalizeToolChoice, validateThinking } from './request-controls.mjs'

const allows = (list, value) => Array.isArray(list) && list.includes(value)
const betaParams = new Map([
  ['context-management-2025-06-27', 'context_management'],
  ['effort-2025-11-24', 'output_config.effort'],
])

function checkBetas(value, policy, thinking) {
  if (value === undefined) return
  const entries = Array.isArray(value) ? value : [value]
  for (const entry of entries) {
    if (typeof entry !== 'string') invalid('INVALID_BETA')
    for (const flag of entry.split(',')) {
      const trimmed = flag.trim()
      // OMP always advertises interleaving. No thinking blocks can interleave in this mode.
      if (trimmed === 'interleaved-thinking-2025-05-14' && (!thinking || thinking.type === 'disabled')) continue
      // Anthropic prompt caching is GA and messages-input already validates cache_control blocks. The other one only names the client.
      if (['prompt-caching-2024-07-31', 'claude-code-20250219'].includes(trimmed)) continue
      if (!allows(policy.allowedBetas, trimmed)) invalid('UNSUPPORTED_BETA', betaParams.get(trimmed))
    }
  }
}

function checkThinking(wire, c, policy, capabilities) {
  if (c.thinking !== undefined) validateThinking(c.thinking, c.maxTokens)
  const mode = c.thinking?.type
  if (mode && mode !== 'disabled') {
    if (capabilities.reasoning === false || !(allows(policy.thinkingModes, mode) || mode === 'adaptive')) {
      invalid('UNSUPPORTED_THINKING', wire === 'messages' ? 'thinking.type.' + mode : undefined)
    }
    if (c.thinking.display && !allows(policy.thinkingModes, c.thinking.display)) invalid('UNSUPPORTED_THINKING')
    if (c.toolChoice === 'required' || c.toolChoice?.type === 'function') invalid('UNSUPPORTED_TOOL_CHOICE')
    if ((c.temperature !== undefined && c.temperature !== 1) || c.topK !== undefined ||
        (c.topP !== undefined && c.topP < 0.95)) invalid('INVALID_SAMPLING')
  }
  const effort = c.reasoningEffort ?? c.reasoning?.effort
  const enabled = c.reasoning?.enabled
  if (enabled !== undefined && typeof enabled !== 'boolean') invalid('INVALID_REASONING')
  if (enabled === true && effort === 'none') invalid('INVALID_REASONING')
  if (enabled === false && effort != null) invalid('INVALID_REASONING')
  for (const requested of [effort, c.reasoning?.summary, enabled === true && !effort ? 'enabled' : undefined]) {
    if (requested == null || requested === 'none') continue
    if (capabilities.reasoning === false || !allows(policy.thinkingModes, requested)) {
      invalid('UNSUPPORTED_REASONING', wire === 'messages' ? 'output_config.effort' : undefined)
    }
  }
}

function checkReplay(turn, policy, capabilities) {
  const field = 'reasoning.encrypted_content'
  const { include, ...controls } = turn.controls ?? {}
  if (include !== undefined && (!Array.isArray(include) || include.some(key => key !== field))) invalid('UNSUPPORTED_INCLUDE')
  if (capabilities.reasoning !== false && allows(policy.thinkingModes, field)) return turn
  // Codex asks for ciphertext if available even on plain models. Actual input
  // ciphertext, unlike this output selector, cannot be silently discarded.
  if (turn.messages.some(m => m.blocks.some(b => b.kind === 'reasoning' && b.value?.encrypted_content != null))) {
    invalid('UNSUPPORTED_REASONING')
  }
  return include?.length ? { ...turn, controls } : turn
}

// "Adaptive" and "auto" let the model decide. Claude Code and Codex send them to every model they do not know. A model that cannot think gets neither.
function decided(turn, policy, capabilities) {
  const { summary, ...rest } = turn.controls?.reasoning ?? {}
  if (summary === 'auto' && capabilities.reasoning === false) return { ...turn, controls: { ...turn.controls, reasoning: rest } }
  if (turn.controls?.thinking?.type !== 'adaptive') return turn
  if (capabilities.reasoning !== false && ['adaptive', 'enabled'].some(mode => allows(policy.thinkingModes, mode))) return turn
  const { thinking, ...controls } = turn.controls
  return { ...turn, controls }
}

export function checkModelControls(input, row) {
  const policy = row?.policy?.[input.wire] ?? {}, capabilities = row?.capabilities ?? {}
  const turn = decided(input, policy, capabilities), { wire, controls: c = {}, tools = [] } = turn
  const limit = row?.maxOutputTokens
  if (c.maxTokens !== undefined && (!Number.isSafeInteger(c.maxTokens) || c.maxTokens < 1 ||
      (Number.isSafeInteger(limit) && limit > 0 && c.maxTokens > limit))) invalid('INVALID_MAX_TOKENS')
  if (c.stream && capabilities.streaming === false) invalid('UNSUPPORTED_PARAMETER')
  if (tools.length && capabilities.toolWires !== undefined && !allows(capabilities.toolWires, wire)) {
    invalid('UNSUPPORTED_TOOL_TYPE')
  }
  if (c.toolChoice !== undefined) {
    // All decoded choices have the flat Responses shape, including Chat and Messages.
    const choice = normalizeToolChoice('responses', c.toolChoice, tools)
    const mode = choice.type ?? choice
    if (mode === 'none') {
      if (Array.isArray(policy.toolChoices) && policy.toolChoices.includes('auto') && !policy.toolChoices.includes('none')) {
        invalid('UNSUPPORTED_TOOL_CHOICE')
      }
    } else if (mode !== 'auto' && !allows(policy.toolChoices, mode)) invalid('UNSUPPORTED_TOOL_CHOICE')
  }
  if (c.parallelToolCalls !== undefined) {
    if (typeof c.parallelToolCalls !== 'boolean') invalid('INVALID_PARALLEL_TOOL_CALLS')
    if (policy.parallelToolCalls !== true || (c.parallelToolCalls && capabilities.parallel_tool_calls === false)) {
      invalid('UNSUPPORTED_PARALLEL_TOOL_CALLS')
    }
  }
  if (c.responseFormat !== undefined) {
    const { type } = normalizeResponseFormat(wire === 'gemini' ? wire : 'responses', c.responseFormat)
    if (type !== 'text' && (!allows(policy.responseFormats, type) || capabilities[type] === false)) {
      invalid('UNSUPPORTED_RESPONSE_FORMAT')
    }
  }
  if (policy.strictSchema !== true && (c.responseFormat?.strict || tools.some(tool => tool?.strict))) {
    invalid('UNSUPPORTED_STRICT_SCHEMA')
  }
  checkBetas(c.anthropicBeta, policy, c.thinking)
  checkThinking(wire, c, policy, capabilities)
  if (wire === 'responses') return { turn: checkReplay(turn, policy, capabilities) }
  const field = policy.reasoningField
  if (wire === 'chat' && capabilities.reasoning !== false && c.reasoning?.enabled !== false &&
      ['reasoning_content', 'reasoning'].includes(field)) {
    return { turn, reasoningField: field }
  }
  return { turn }
}
