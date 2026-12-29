// Normalize public options once. No client settings, environment or files are read.
export const json = value => JSON.stringify(value, null, 2)

// Zed 1.33 rejects the whole OpenAI provider if either boolean is missing.
export function zedCapabilities(wire, images = false) {
  if (wire === 'messages') return { tools: true, images, prompt_caching: false }
  return { tools: true, images, parallel_tool_calls: false, prompt_cache_key: false,
    ...(wire === 'responses' && { chat_completions: false }) }
}

const RESERVED_MODELS = new Set(['__proto__', 'prototype', 'constructor', 'true', 'false', 'null'])
const READONLY_PARAMETERS = new Set([
  'status', 'ARGC', 'HISTCMD', 'LINENO', 'PPID', 'TTYIDLE', 'zsh_eval_context', 'ZSH_EVAL_CONTEXT', 'ZSH_SUBSHELL',
  'UID', 'EUID', 'BASHOPTS', 'SHELLOPTS', 'BASH_VERSINFO',
])

export function validateTokenName(name, lang) {
  if (READONLY_PARAMETERS.has(name)) {
    throw new TypeError(lang === 'zh' ? '请指定可写的环境变量名。' : 'Expected a writable environment variable name')
  }
  if (typeof name !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name) || name.length === 43) {
    throw new TypeError(lang === 'zh' ? '请指定环境变量名。' : 'Expected an environment variable name')
  }
}

export function validateModel(model, lang) {
  if (typeof model !== 'string' || RESERVED_MODELS.has(model) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9.:_+/-]{0,127}$/.test(model) ||
      /^[a-zA-Z0-9_-]{43}$/.test(model)) {
    throw new TypeError(lang === 'zh' ? '请指定模型标识。' : 'Expected a model ID')
  }
}

export function settingsFor(row, {
  lang = 'en', wire = row.defaultWire, port, model, shell, tokenEnvVar = 'SMART_FLASH_TOKEN',
  tokenEnv = tokenEnvVar, opencodeVersion = 2, maxContextTokens, contextWindow: knownWindow = maxContextTokens,
  maxOutputTokens, images,
}) {
  const zh = lang === 'zh', contextWindow = knownWindow ?? 128000
  if (shell !== undefined && !row.shells.includes(shell)) {
    throw new RangeError(zh ? '此客户端不支持所选命令行。' : 'Invalid client shell')
  }
  if ((row.transport === 'http' ? !row.wires.includes(wire) : wire !== null) ||
      (row.id === 'opencode' && opencodeVersion === 1 && wire !== 'chat')) {
    const message = zh ? '此客户端不支持所选协议。' : 'Unsupported wire for this client'
    throw Object.assign(new RangeError('UNSUPPORTED_WIRE: ' + message), { code: 'UNSUPPORTED_WIRE' })
  }
  if (row.transport !== 'http') return { id: row.id, lang, wire: null }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(zh ? '端口无效。' : 'Invalid port')
  }
  validateModel(model, lang)
  if (wire === 'gemini' && model.includes('/')) {
    throw new TypeError(zh ? 'Gemini 模型标识不能包含斜杠。' : 'Expected a Gemini model ID without slashes')
  }
  validateTokenName(tokenEnv, lang)
  if (row.id === 'opencode' && ![1, 2].includes(opencodeVersion)) {
    throw new RangeError(zh ? 'OpenCode 版本应为 1 或 2。' : 'Expected OpenCode version 1 or 2')
  }
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1) {
    throw new RangeError(zh ? '上下文窗口无效。' : 'Invalid context window')
  }
  if (maxOutputTokens !== undefined && (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1)) {
    throw new RangeError(zh ? '输出上限无效。' : 'Invalid output limit')
  }
  const origin = 'http://127.0.0.1:' + port
  const base = wire === 'chat' || wire === 'responses' ? origin + '/v1' : origin
  return {
    id: row.id, lang, wire, model, origin, base, tokenEnv, shell: shell ?? 'sh', contextWindow, opencodeVersion,
    // Only a window somebody reported. Clients with a guess of their own keep it otherwise.
    ...(knownWindow && { knownWindow }),
    // Clients reserve the whole output limit inside the context window. Leave at least half of it for input.
    ...(maxOutputTokens && { maxOutputTokens: Math.min(maxOutputTokens, Math.ceil(contextWindow / 2)) }),
    // Whether the model can look at pictures. Many clients keep them back unless told so.
    ...(images === true && { images }),
    endpoint: origin + {
      chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages',
      gemini: '/v1beta/models/' + model + ':generateContent',
    }[wire],
  }
}

// Pi and OpenClaw share API identifiers but use different secret reference syntax.
export function modelProvider({ wire, base, tokenEnv, model, contextWindow, knownWindow, maxOutputTokens, images }, pi = false) {
  const api = {
    chat: 'openai-completions', responses: 'openai-responses',
    messages: 'anthropic-messages', gemini: 'google-generative-ai',
  }[wire]
  return {
    ...(pi && { name: 'Smart Flash' }), baseUrl: wire === 'gemini' ? base + '/v1beta' : base,
    api, apiKey: pi ? '$' + tokenEnv : '${' + tokenEnv + '}',
    models: [{ id: model, name: model, ...(images && { input: ['text', 'image'] }), ...(!pi ? { contextWindow } : {
      ...(knownWindow && { contextWindow: knownWindow }), ...(maxOutputTokens && { maxTokens: maxOutputTokens }),
    }) }],
  }
}

/** The two fields OpenCode 1, Kilo Code and MiMo Code look at before they send a picture. */
const sees = { attachment: true, modalities: { input: ['text', 'image'], output: ['text'] } }

export function compatibleProvider({ wire, base, tokenEnv, model, images }) {
  const messages = wire === 'messages'
  return {
    npm: messages ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
    name: 'Smart Flash',
    // The AI SDK appends /messages to this base.
    options: { baseURL: messages ? base + '/v1' : base, apiKey: '{env:' + tokenEnv + '}' },
    models: { [model]: { name: model, ...(images && sees) } },
  }
}

export function manualProfile({ lang, wire, model, base, tokenEnv }) {
  const provider = wire === 'messages' ? 'Anthropic' : wire === 'gemini' ? 'Google Gemini' : 'OpenAI Compatible'
  return lang === 'zh' ? [
    '提供商 = ' + provider, '基础地址 = ' + base, '模型标识 = ' + model,
    '仅在当前进程内从 ' + tokenEnv + ' 传入密钥。若客户端要求保存密钥，请跳过此步骤。',
  ].join('\n') : [
    'Provider = ' + provider, 'Base URL = ' + base, 'Model ID = ' + model,
    'Bind ' + tokenEnv + ' in memory for this session. Skip setup if the client requires saving a key.',
  ].join('\n')
}
